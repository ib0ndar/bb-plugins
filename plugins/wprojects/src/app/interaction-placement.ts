import {useEffect,useMemo,useRef,useState} from 'react';

/** Freeze placement, never row facts, while a pointer or keyboard target is in use. */
export function useInteractionPlacement<T extends {thread:{id:string}},G extends string>(rows:readonly T[],groupOf:(row:T)=>G) {
 const latest=useRef({rows,groupOf});latest.current={rows,groupOf};
 const interaction=useRef({pointer:false,focus:false});
 const [snapshot,setSnapshot]=useState<{order:Map<string,number>;groups:Map<string,G>}|null>(null);
 const handlers=useMemo(()=>{
  const begin=()=>setSnapshot(previous=>previous??{
   order:new Map(latest.current.rows.map((row,index)=>[row.thread.id,index])),
   groups:new Map(latest.current.rows.map(row=>[row.thread.id,latest.current.groupOf(row)])),
  });
  const release=()=>{if(!interaction.current.pointer&&!interaction.current.focus)setSnapshot(null);};
  return {
   onPointerEnter:()=>{interaction.current.pointer=true;begin();},
   onPointerLeave:()=>{interaction.current.pointer=false;release();},
   onFocusCapture:()=>{interaction.current.focus=true;begin();},
   onBlurCapture:(event:{currentTarget:HTMLElement;relatedTarget:EventTarget|null})=>{
    if(event.relatedTarget instanceof Node&&event.currentTarget.contains(event.relatedTarget))return;
    interaction.current.focus=false;release();
   },
   onPointerUp:(event:{pointerType:string})=>{if(event.pointerType!=='mouse'){interaction.current.pointer=false;release();}},
  };
 },[]);
 useEffect(()=>{
  const clear=()=>{interaction.current={pointer:false,focus:false};setSnapshot(null);};
  window.addEventListener('blur',clear);return()=>window.removeEventListener('blur',clear);
 },[]);
 const placed=snapshot?[...rows].sort((a,b)=>(snapshot.order.get(a.thread.id)??Infinity)-(snapshot.order.get(b.thread.id)??Infinity)):rows;
 return {rows:placed,groupOf:(row:T)=>snapshot?.groups.get(row.thread.id)??groupOf(row),handlers};
}
