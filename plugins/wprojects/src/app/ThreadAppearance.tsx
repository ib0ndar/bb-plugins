import { resolveChatAccent } from './project-accent';
import { useEffect, useState } from 'react';
import { useStateEvents, useShellRpc } from '../bb-adapter-app';
import { createAppearanceCache } from './appearance-cache';
import { AppearanceVisual } from './AppearanceVisual';
import { IdentityEditor } from './IdentityEditor';
let reader:ReturnType<typeof useShellRpc>;
const cache=createAppearanceCache((entities,revisions)=>reader('appearanceRead',{entities,revisions}));
export function invalidateAppearances(){cache.invalidate();}
export function useThreadAppearance(threadId:string) {
  reader=useShellRpc();const [,update]=useState(0);const entity={kind:'thread' as const,id:threadId};
  useEffect(()=>threadId?cache.subscribe(entity,()=>update(n=>n+1)):undefined,[threadId]);return cache.get(entity);
}
export function ThreadAppearance({threadId,size=20,color}:{threadId:string;size?:number;color?:string}) {
  const record=useThreadAppearance(threadId);
  if(!record || record.visual.kind==='default')return null;
  return <span className="wp-thread-identity"><AppearanceVisual fallback="" visual={record.visual} color={resolveChatAccent(record.accent,color)??'stone'} size={size}/></span>;
}
export function ThreadAppearanceEditorHost(){
  useStateEvents(invalidateAppearances);
  useEffect(()=>{const refresh=()=>{if(document.visibilityState!=='hidden')cache.invalidate();};window.addEventListener('focus',refresh);return()=>window.removeEventListener('focus',refresh);},[]);
  const [target,setTarget]=useState<{id:string;name:string;anchor:HTMLElement|null}>();
  useEffect(()=>{const open=(event:Event)=>setTarget((event as CustomEvent).detail);window.addEventListener('wprojects:appearance',open);return()=>window.removeEventListener('wprojects:appearance',open);},[]);
  return target?<IdentityEditor key={target.id} entity={{kind:'thread',id:target.id}} name={target.name} anchor={target.anchor} onClose={()=>setTarget(undefined)} onSaved={async()=>cache.invalidate()}/>:null;
}
