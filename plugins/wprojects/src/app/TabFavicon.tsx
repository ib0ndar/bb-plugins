import { useEffect, useState, useRef } from 'react';
import type { AppearanceRecord } from '../appearance-contract';
import { ShellIcon, useFaviconContext, useShellRpc, useStateEvents } from '../bb-adapter-app';
import { projectAccentColor } from './project-accent';
import { usePublishedProjectId } from './shell-selection';
import { setTabFavicon } from './tab-favicon';

export function faviconUrl(record:AppearanceRecord, icon?:SVGSVGElement|null):string|null {
 const visual=record.visual;
 if(visual.kind==='image')return visual.data;
 if(visual.kind==='emoji'){
  const canvas=document.createElement('canvas');canvas.width=64;canvas.height=64;
  const ctx=canvas.getContext('2d');if(!ctx)return null;
  ctx.font='56px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(visual.emoji,32,34);
  return canvas.toDataURL('image/png');
 }
 const palette=getComputedStyle(document.documentElement);
 const color=projectAccentColor(record.color??'stone').replace(/var\((--[a-z0-9-]+)\)/g,(_,name)=>palette.getPropertyValue(name).trim()||'#737373');
 if(!icon)return null;
 const svg=icon.cloneNode(true) as SVGSVGElement;svg.setAttribute('xmlns','http://www.w3.org/2000/svg');svg.setAttribute('color',color);
 return `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}
export function TabFavicon(){
 const {threadId,projectId}=useFaviconContext();const pageProject=usePublishedProjectId();const rpc=useShellRpc();
 const icon=useRef<HTMLSpanElement>(null);
 const [loaded,setLoaded]=useState<{key:string;record?:AppearanceRecord}>();
 const ownerProject=threadId?projectId:pageProject??projectId;
 const id=threadId??ownerProject;const kind=threadId?'thread':'project';
 // State events rerender the effect through a revision, keeping cancellation local to each read.
 const key=`${kind}:${id}:project:${ownerProject}`;
 const record=loaded?.key===key?loaded.record:undefined;
 const [revision,bump]=useState(0);useStateEvents(()=>bump(n=>n+1),ownerProject);
 useEffect(()=>{setTabFavicon(null);return ()=>setTabFavicon(null);},[id,kind]);
 useEffect(()=>{
  let active=true;
  if(id)void rpc('appearanceRead',{entities:[{kind,id},...(threadId&&ownerProject?[{kind:'project' as const,id:ownerProject}]:[])]}).then(result=>{
   if(!active)return;
   const own=result.records[`${kind}:${id}`];
   setLoaded({key,record:threadId?(own&&own.visual.kind!=='default'?own:result.records[`project:${ownerProject}`]):own});
  }).catch(()=>{if(active)setLoaded({key});});
  return ()=>{active=false;};
 },[id,kind,key,ownerProject,threadId,revision,rpc]);
 useEffect(()=>{setTabFavicon(record?faviconUrl(record,icon.current?.querySelector('svg')):null);},[record]);
 return <span hidden ref={icon}>{record&&(record.visual.kind==='icon'||record.visual.kind==='default')?<ShellIcon name={record.visual.kind==='icon'?record.visual.icon:'Folder'}/>:null}</span>;
}
