import {MIN_WIDTH,type FillUnit} from "./width-state";

// These internal BB selectors are verified in docs/compatibility.md.
const PANE = "[data-split-pane-id]";
const THREAD = "[data-thread-window]";
const VIEWPORT = "[data-page-scroll-viewport]";
const TIMELINE = '[data-timeline-row-list="top-level"]';
const CENTERED_COLUMN = ".mx-auto.w-full";
const COLUMN_MARK = "data-chat-width-column";
const COMPOSER = ".chat-prompt-box";
const PRIMARY = '[data-app-composer-role="primary"]';
const ROW = "[data-timeline-row-id]";
const ACTIVE = "data-chat-width-active";
const PROPERTY = "--chat-width-max";
const bindings = new Set<() => void>();
export type FillWidth = {mode:"fill";unit:FillUnit;margin:number};
type AppliedWidth = number | FillWidth | null;
const viewportWidths = new Map<HTMLElement,number>();
const viewportListeners = new Set<()=>void>();

export function fillMaxWidth({unit,margin}:FillWidth) {
  if(margin===0)return "none";
  return unit==="px"
    ? `max(${MIN_WIDTH}px, calc(100% - ${margin*2}px))`
    : `max(${MIN_WIDTH}px, ${100-margin*2}%)`;
}

export function subscribeThreadViewports(listener:()=>void) {
  viewportListeners.add(listener);
  return ()=>{viewportListeners.delete(listener);};
}

export function getThreadViewportWidth(paneId:string|null|undefined) {
  if(paneId===null)return null;
  if(paneId===undefined)return viewportWidths.size===1?viewportWidths.values().next().value??null:null;
  for(const [pane,width] of viewportWidths) {
    if(pane.getAttribute("data-split-pane-id")===paneId)return width;
  }
  return null;
}

function setViewportWidth(pane:HTMLElement,width:number|null) {
  if(width===null) {
    if(!viewportWidths.delete(pane))return;
  } else {
    if(viewportWidths.get(pane)===width)return;
    viewportWidths.set(pane,width);
  }
  for(const listener of viewportListeners)listener();
}

function findLayout(pane: HTMLElement) {
  const threads = pane.querySelectorAll<HTMLElement>(THREAD);
  if (threads.length !== 1 || threads[0].closest(PANE) !== pane) return null;
  const thread = threads[0];
  const timelines = thread.querySelectorAll<HTMLElement>(TIMELINE);
  const column = timelines.length===1 ? timelines[0].closest<HTMLElement>(CENTERED_COLUMN) : null;
  const composers = Array.from(thread.querySelectorAll<HTMLElement>(COMPOSER))
    .filter(el=>el.querySelectorAll(PRIMARY).length===1);
  const viewports = thread.querySelectorAll<HTMLElement>(VIEWPORT);
  if (!column || !thread.contains(column) || composers.length!==1 || viewports.length!==1) return null;
  const viewport=viewports[0];
  if(!viewport.contains(column) || !viewport.contains(composers[0]))return null;
  return {pane,thread,viewport,column,composer:composers[0]};
}

type Layout = NonNullable<ReturnType<typeof findLayout>>;

export function bindPane(trigger: HTMLElement, onMeasure?: (width: number) => void) {
  const pane=trigger.closest<HTMLElement>(PANE);
  const layout=pane && findLayout(pane);
  return layout ? bindLayout(layout,onMeasure) : null;
}

function bindLayout({pane,thread,viewport,column,composer}:Layout,onMeasure?:(width:number)=>void) {
  const columns=[column,composer];
  const marks=columns.map(element=>({element,value:element.getAttribute(COLUMN_MARK)}));
  const original={value:pane.style.getPropertyValue(PROPERTY),priority:pane.style.getPropertyPriority(PROPERTY),active:pane.getAttribute(ACTIVE)};
  let disposed=false, frame=0;
  const cancelFrame=()=>{if(frame){cancelAnimationFrame(frame);frame=0;}};
  const measure=()=>onMeasure?.(viewport.clientWidth);
  const observer=typeof ResizeObserver==="undefined"?null:new ResizeObserver(measure);
  observer?.observe(viewport);
  viewport.addEventListener("wheel",cancelFrame,{passive:true});
  viewport.addEventListener("pointerdown",cancelFrame,{passive:true});
  const restore=()=>{
    for(const {element,value} of marks){
      if(value===null)element.removeAttribute(COLUMN_MARK);
      else element.setAttribute(COLUMN_MARK,value);
    }
    if(original.value)pane.style.setProperty(PROPERTY,original.value,original.priority);
    else pane.style.removeProperty(PROPERTY);
    if(original.active===null)pane.removeAttribute(ACTIVE);
    else pane.setAttribute(ACTIVE,original.active);
  };
  const dispose=()=>{
    if(disposed)return;
    disposed=true;cancelFrame();observer?.disconnect();
    viewport.removeEventListener("wheel",cancelFrame);
    viewport.removeEventListener("pointerdown",cancelFrame);
    restore();bindings.delete(dispose);
  };
  bindings.add(dispose);measure();
  return {
    apply(width: AppliedWidth) {
      if(disposed)return;
      cancelFrame();
      const top=viewport.getBoundingClientRect().top;
      const atBottom=viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<=40;
      const anchor=Array.from(thread.querySelectorAll<HTMLElement>(ROW)).find(el=>{
        const r=el.getBoundingClientRect();return r.bottom>top+1 && r.height>0;
      });
      const offset=anchor ? anchor.getBoundingClientRect().top-top : 0;
      if(width===null)restore();
      else {
        for(const element of columns)element.setAttribute(COLUMN_MARK,"");
        pane.style.setProperty(PROPERTY,typeof width==="number"?width+"px":fillMaxWidth(width));pane.setAttribute(ACTIVE,"");
      }
      const reconcile=()=>{
        if(disposed)return;
        if(atBottom)viewport.scrollTop=viewport.scrollHeight;
        else if(anchor?.isConnected)viewport.scrollTop+=anchor.getBoundingClientRect().top-viewport.getBoundingClientRect().top-offset;
        measure();
      };
      reconcile();
      frame=requestAnimationFrame(()=>{reconcile();frame=requestAnimationFrame(()=>{frame=0;reconcile();});});
    },
    dispose,
  };
}
export type PaneBinding = NonNullable<ReturnType<typeof bindPane>>;
export function watchPane(trigger:HTMLElement,onBinding:(binding:PaneBinding|null)=>void,onMeasure?:(width:number)=>void) {
  onBinding(null);
  let binding:PaneBinding|null=null;
  let observer:MutationObserver|null=null;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const stopWaiting=()=>{observer?.disconnect();observer=null;if(timer)clearTimeout(timer);};
  const attempt=()=>{
    binding=bindPane(trigger,onMeasure);
    if(binding){stopWaiting();onBinding(binding);}
  };
  attempt();
  if(!binding){
    const pane=trigger.closest(PANE);
    if(pane){
      observer=new MutationObserver(attempt);
      observer.observe(pane,{childList:true,subtree:true});
      timer=setTimeout(stopWaiting,5000);
    }
  }
  let disposed=false;
  const dispose=()=>{if(disposed)return;disposed=true;stopWaiting();binding?.dispose();bindings.delete(dispose);};
  bindings.add(dispose);
  return dispose;
}
export function disposeLayouts() {for(const dispose of [...bindings])dispose();}

export function watchThreadLayouts(initialWidth:AppliedWidth) {
  const panes=new Map<HTMLElement,{layout:Layout;binding:PaneBinding}>();
  let width=initialWidth;
  const detach=(pane:HTMLElement,binding:PaneBinding)=>{
    binding.dispose();
    panes.delete(pane);
    setViewportWidth(pane,null);
  };
  const sync=()=>{
    const visible=new Set(Array.from(document.querySelectorAll<HTMLElement>(PANE)));
    for(const [pane,{binding}] of panes) {
      if(!visible.has(pane))detach(pane,binding);
    }
    for(const pane of visible) {
      const layout=findLayout(pane);
      const current=panes.get(pane);
      if(current) {
        const previous=current.layout;
        if(layout && layout.thread===previous.thread && layout.viewport===previous.viewport
          && layout.column===previous.column && layout.composer===previous.composer) continue;
        detach(pane,current.binding);
      }
      if(layout) {
        const binding=bindLayout(layout,available=>setViewportWidth(pane,available));
        binding.apply(width);
        panes.set(pane,{layout,binding});
      }
    }
  };
  // Virtual row churn does not change the identity of a conversation layout.
  const structure=[PANE,THREAD,VIEWPORT,TIMELINE,COMPOSER,PRIMARY].join(",");
  const touchesLayout=(node:Node)=>node instanceof Element && (node.matches(structure)||node.querySelector(structure));
  const observer=new MutationObserver(records=>{
    if(records.some(record=>Array.from(record.addedNodes).some(touchesLayout)
      || Array.from(record.removedNodes).some(touchesLayout))) sync();
  });
  observer.observe(document.body,{childList:true,subtree:true});
  sync();
  return {
    apply(next:AppliedWidth) {
      if(width===next)return;
      width=next;
      for(const {binding} of panes.values()) binding.apply(width);
    },
    dispose() {
      observer.disconnect();
      for(const [pane,{binding}] of panes)detach(pane,binding);
    },
  };
}
