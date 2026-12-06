import * as React from "react";
import {definePluginApp,experimental_usePluginId,useSidebarSplitLayout,type ExperimentalThreadActionTabProps} from "@get-bb/plugin-sdk/app";
import {createWidthStore,isFillMargin,isPreset,isWidth,MIN_FILL_PERCENT,MAX_FILL_PERCENT,MIN_FILL_PIXELS,MAX_FILL_PIXELS,
  MIN_WIDTH,MAX_WIDTH,type FillUnit,type WidthStore,type WidthMode,type Preferences} from "./width-state";
import {getThreadViewportWidth,subscribeThreadViewports,watchThreadLayouts} from "./width-layout";
import "./app.css";

let store: WidthStore | undefined;
function getStore(pluginId:string) {
  return store ??= createWidthStore(pluginId,()=>window.localStorage,window);
}
function useWidthSnapshot() {
  const pluginId=experimental_usePluginId();
  const [state]=React.useState(()=>getStore(pluginId));
  return [state,React.useSyncExternalStore(state.subscribe,state.getSnapshot,state.getSnapshot)] as const;
}
const names:Record<WidthMode,string>={native:"bb default",reading:"Reading",wide:"Wide",fill:"Fill"};
const title="Chat width";
const icon="chat-width/width";
const tab={id:"width",context:{kind:"thread"},availability:"action"} as const;
const appliedWidth=(prefs:Preferences)=>prefs.mode==="native"?null:prefs.mode==="fill"
  ? {mode:"fill" as const,unit:prefs.fillUnit,margin:prefs.fillUnit==="px"?prefs.fillPixels:prefs.fillPercent}
  : prefs[prefs.mode];

function WidthControl({threadId}:ExperimentalThreadActionTabProps) {
  const [state,{preferences:prefs,persistence}]=useWidthSnapshot();
  const split=useSidebarSplitLayout();
  const panes=split?.panes.filter(pane=>pane.threadId===threadId);
  const paneId=panes?(panes.find(pane=>pane.isFocused)??panes[0])?.paneId??null:undefined;
  const available=React.useSyncExternalStore(subscribeThreadViewports,()=>getThreadViewportWidth(paneId));
  const fillMargin=prefs.fillUnit==="px"?prefs.fillPixels:prefs.fillPercent;
  const adjustment=isPreset(prefs.mode)
    ? {value:prefs[prefs.mode],label:"Max width",unit:"px",min:MIN_WIDTH,max:MAX_WIDTH}
    : prefs.mode==="fill"
      ? {value:fillMargin,label:"Margin on each side",unit:prefs.fillUnit==="px"?"px":"%",
        min:prefs.fillUnit==="px"?MIN_FILL_PIXELS:MIN_FILL_PERCENT,
        max:prefs.fillUnit==="px"?MAX_FILL_PIXELS:MAX_FILL_PERCENT}
      : null;
  const [draft,setDraft]=React.useState<string|null>(null);
  const pending=React.useRef<"valid"|"invalid"|null>(null);
  const id=React.useId();
  const isValid=(value:number)=>prefs.mode==="fill"?isFillMargin(prefs.fillUnit,value):isWidth(value);
  const invalid=draft!==null&&(draft.trim()===""||!isValid(Number(draft)));
  const settle=React.useCallback(()=>{
    if(pending.current==="valid")state.commit();
    if(pending.current==="invalid")state.cancel();
    pending.current=null;
  },[state]);
  React.useEffect(()=>settle,[settle]);
  const finish=()=>{
    settle();
    setDraft(null);
  };
  const select=(mode:WidthMode)=>{
    finish();
    state.select(mode);
  };
  const selectFillUnit=(unit:FillUnit)=>{
    finish();
    state.selectFillUnit(unit);
  };
  const preview=(value:number)=>{
    if(prefs.mode==="fill")state.previewFill(value);
    else state.preview(value);
  };

  return <section className="cw-controls" aria-label={title}>
    <fieldset className="cw-presets" disabled={available===null}>
      <legend className="cw-sr">Width preset</legend>
      {(["reading","wide","fill"] as const).map(mode=><label key={mode} className="cw-choice" data-checked={prefs.mode===mode}>
        <input type="radio" name={id+"-mode"} value={mode} checked={prefs.mode===mode} onChange={()=>select(mode)}/>
        <span>{names[mode]}<small>{mode==="fill"?(fillMargin===0?"Auto":fillMargin+(prefs.fillUnit==="px"?" px":"%")+" sides"):prefs[mode]+" px"}</small></span>
      </label>)}
    </fieldset>
    {prefs.mode==="fill"&&<fieldset className="cw-units" disabled={available===null}>
      <legend>Margin unit</legend>
      <div>{(["px","percent"] as const).map(unit=><label key={unit} data-checked={prefs.fillUnit===unit}>
        <input type="radio" name={id+"-fill-unit"} value={unit} checked={prefs.fillUnit===unit} onChange={()=>selectFillUnit(unit)}/>
        <span>{unit==="px"?"px":"%"}</span>
      </label>)}</div>
    </fieldset>}
    {adjustment!==null&&<div className="cw-adjust">
      <div className="cw-value"><label htmlFor={id+"-number"}>{adjustment.label}</label><div><input id={id+"-number"} type="number" inputMode="numeric" min={adjustment.min} max={adjustment.max} step={1}
        value={draft??adjustment.value} disabled={available===null} aria-invalid={invalid} aria-describedby={id+"-hint"}
        onChange={e=>{
          setDraft(e.target.value);
          const value=e.target.valueAsNumber;
          pending.current=isValid(value)?"valid":"invalid";
          if(pending.current==="valid")preview(value);
        }}
        onBlur={finish} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();finish();}}}/><span>{adjustment.unit}</span></div></div>
      <label className="cw-sr" htmlFor={id+"-slider"}>Adjust {prefs.mode==="fill"?"Fill side margin":names[prefs.mode]+" width"}</label>
      <input id={id+"-slider"} type="range" min={adjustment.min} max={adjustment.max} step={1} value={adjustment.value} disabled={available===null}
        onInput={e=>{setDraft(null);pending.current="valid";preview(e.currentTarget.valueAsNumber);}}
        onPointerUp={finish} onKeyUp={finish} onBlur={finish}/>
      <div className="cw-scale"><span>{adjustment.min}{adjustment.unit==="%"?"%":" px"}</span><span>{adjustment.max}{adjustment.unit==="%"?"%":" px"}</span></div>
    </div>}
    <p className="cw-hint" id={id+"-hint"} aria-live="polite">
      {available===null?"This conversation layout is not supported. bb's layout is unchanged.":
        invalid&&adjustment?"Enter a whole number from "+adjustment.min+" to "+adjustment.max+(adjustment.unit==="%"?"%":" px")+".":
        persistence==="unavailable"?"Not saved on this device. Changes work for this session.":
        prefs.mode==="fill"&&fillMargin===0?"Uses the available pane width. Your saved presets are kept.":
        prefs.mode==="fill"?"Keeps "+fillMargin+(prefs.fillUnit==="px"?" px":"%")+" on each side when space allows.":
        prefs.mode==="native"?"Using bb's layout. Your saved presets are kept.":
        available>0&&adjustment!==null&&adjustment.value>available?"Fits this pane · "+adjustment.value+" px stays saved.":
        "Remembered for "+names[prefs.mode]+" on this device."}
    </p>
    <button type="button" className="cw-native" aria-pressed={prefs.mode==="native"} onClick={()=>select("native")}>Use bb default</button>
  </section>;
}

export default definePluginApp(app=>{
  app.contentScripts.register({id:"width-lifecycle",mount({pluginId}){
    const state=getStore(pluginId);
    const current=()=>appliedWidth(state.getSnapshot().preferences);
    const layouts=watchThreadLayouts(current());
    const unsubscribe=state.subscribe(()=>layouts.apply(current()));
    return ()=>{layouts.dispose();unsubscribe();state.dispose();store=undefined;};
  }});
  app.slots.experimental_tab({...tab,title,icon,layout:"flush",component:WidthControl});
  app.slots.experimental_threadAction({
    id:tab.id,title,icon,group:"chat-width",placement:"header",
    useData:()=>useWidthSnapshot()[1].preferences,
    item:({data,panel})=>({
      label:title,
      icon,
      detail:names[data.mode]+(isPreset(data.mode)?" · "+data[data.mode]+" px":data.mode==="fill"
        && (data.fillUnit==="px"?data.fillPixels:data.fillPercent)>0
        ? " · "+(data.fillUnit==="px"?data.fillPixels+" px":data.fillPercent+"%")+" sides":""),
      run:()=>{panel.openTab({tab});},
    }),
  });
});
