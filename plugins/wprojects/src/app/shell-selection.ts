import { useEffect, useSyncExternalStore } from 'react';

let selected: {owner:symbol;projectId:string|null}|null=null;
const listeners=new Set<()=>void>();
const notify=()=>listeners.forEach(listener=>listener());
export function usePublishedProject(projectId:string|null) {
  useEffect(()=>{
    const owner=Symbol('project-page');selected={owner,projectId};notify();
    return ()=>{if(selected?.owner===owner){selected=null;notify();}};
  },[projectId]);
}
export function usePublishedProjectId() {
  return useSyncExternalStore(listener=>{listeners.add(listener);return()=>{listeners.delete(listener);}},()=>selected?.projectId??null);
}
