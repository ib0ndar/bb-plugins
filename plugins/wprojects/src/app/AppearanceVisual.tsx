import { useState } from 'react';
import type { Visual } from '../appearance-contract';
import { ProjectIcon } from '../bb-adapter-app';
export function AppearanceVisual({visual,color='stone',fallback='Folder',size=20,onImageError}:{visual?:Visual;color?:string;fallback?:string;size?:number;onImageError?:()=>void}) {
  const [broken,setBroken]=useState<string>();
  const style={width:size,height:size,flexShrink:0,display:'inline-flex',alignItems:'center',justifyContent:'center',borderRadius:4,overflow:'hidden',fontSize:size-2};
  return <span aria-hidden="true" style={style}>{visual?.kind==='image' && broken!==visual.data ? <img src={visual.data} alt="" style={{width:'100%',height:'100%',objectFit:'contain'}} onError={()=>{setBroken(visual.data);onImageError?.();}}/> : visual?.kind==='emoji' ? visual.emoji : (visual?.kind==='icon'||fallback) ? <ProjectIcon name={visual?.kind==='icon'?visual.icon:fallback} color={color}/> : null}</span>;
}
