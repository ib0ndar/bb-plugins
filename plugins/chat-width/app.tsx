import * as React from "react";
import {definePluginApp,experimental_usePluginId,useSidebarSplitLayout,type ExperimentalThreadActionTabProps} from "@get-bb/plugin-sdk/app";
import {createWidthStore,isPreset,isWidth,MIN_WIDTH,MAX_WIDTH,type WidthStore,type WidthMode,type Preferences} from "./width-state";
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
const appliedWidth=({mode,...prefs}:Preferences)=>mode==="native"?null:mode==="fill"?"fill":prefs[mode];

function WidthControl({threadId}:ExperimentalThreadActionTabProps) {
  const [state,{preferences:prefs,persistence}]=useWidthSnapshot();
  const split=useSidebarSplitLayout();
  const panes=split?.panes.filter(pane=>pane.threadId===threadId);
  const paneId=panes?(panes.find(pane=>pane.isFocused)??panes[0])?.paneId??null:undefined;
  const available=React.useSyncExternalStore(subscribeThreadViewports,()=>getThreadViewportWidth(paneId));
  const width=isPreset(prefs.mode)?prefs[prefs.mode]:null;
  const [draft,setDraft]=React.useState<string|null>(null);
  const pending=React.useRef<"valid"|"invalid"|null>(null);
  const id=React.useId();
  const invalid=draft!==null&&(draft.trim()===""||!isWidth(Number(draft)));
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

  return <section className="cw-controls" aria-label={title}>
    <fieldset className="cw-presets" disabled={available===null}>
      <legend className="cw-sr">Width preset</legend>
      {(["reading","wide","fill"] as const).map(mode=><label key={mode} className="cw-choice" data-checked={prefs.mode===mode}>
        <input type="radio" name={id+"-mode"} value={mode} checked={prefs.mode===mode} onChange={()=>select(mode)}/>
        <span>{names[mode]}<small>{mode==="fill"?"Auto":prefs[mode]+" px"}</small></span>
      </label>)}
    </fieldset>
    {width!==null&&<div className="cw-adjust">
      <div className="cw-value"><label htmlFor={id+"-number"}>Max width</label><div><input id={id+"-number"} type="number" inputMode="numeric" min={MIN_WIDTH} max={MAX_WIDTH} step={1}
        value={draft??width} disabled={available===null} aria-invalid={invalid} aria-describedby={id+"-hint"}
        onChange={e=>{
          setDraft(e.target.value);
          const value=e.target.valueAsNumber;
          pending.current=isWidth(value)?"valid":"invalid";
          if(pending.current==="valid")state.preview(value);
        }}
        onBlur={finish} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();finish();}}}/><span>px</span></div></div>
      <label className="cw-sr" htmlFor={id+"-slider"}>Adjust {names[prefs.mode]} width</label>
      <input id={id+"-slider"} type="range" min={MIN_WIDTH} max={MAX_WIDTH} step={1} value={width} disabled={available===null}
        onInput={e=>{setDraft(null);pending.current="valid";state.preview(e.currentTarget.valueAsNumber);}}
        onPointerUp={finish} onKeyUp={finish} onBlur={finish}/>
      <div className="cw-scale"><span>{MIN_WIDTH} px</span><span>{MAX_WIDTH} px</span></div>
    </div>}
    <p className="cw-hint" id={id+"-hint"} aria-live="polite">
      {available===null?"This conversation layout is not supported. bb's layout is unchanged.":
        invalid?"Enter a whole number from "+MIN_WIDTH+" to "+MAX_WIDTH+" px.":
        persistence==="unavailable"?"Not saved on this device. Changes work for this session.":
        prefs.mode==="fill"?"Uses the available pane width. Your saved presets are kept.":
        prefs.mode==="native"?"Using bb's layout. Your saved presets are kept.":
        available>0&&width!==null&&width>available?"Fits this pane · "+width+" px stays saved.":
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
      detail:names[data.mode]+(isPreset(data.mode)?" · "+data[data.mode]+" px":""),
      run:()=>{panel.openTab({tab});},
    }),
  });
});
