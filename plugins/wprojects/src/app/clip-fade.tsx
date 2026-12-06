import {useLayoutEffect,useRef} from 'react';

/** Marks a text box `data-clipped` only while its text really overflows it, so the CSS fade sits at the clip edge
 * and a title that fits stays fully opaque (owner, 2026-12-06). One shared ResizeObserver covers every box; the text
 * itself is re-measured when it changes. */
let observer:ResizeObserver|undefined;
const overflows=(el:Element)=>el.scrollWidth>el.clientWidth+1||el.scrollHeight>el.clientHeight+1;
/** A box clips its text itself or through a shrinking child (the sidebar name inside its title). */
function measure(box:Element){
  const el=box as HTMLElement;
  const clipped=overflows(el)||Array.from(el.children).some(overflows);
  if(clipped!==('clipped' in el.dataset)){if(clipped)el.dataset.clipped='';else delete el.dataset.clipped;}
  // A wrapped box cut below its last visible line: that line ends at a word break, often short of the box edge.
  const end=clipped&&el.scrollHeight>el.clientHeight+1?lastLineEnd(el):undefined;
  if(end===undefined)el.style.removeProperty('--wp-fade-end');else el.style.setProperty('--wp-fade-end',`${end}px`);
}
/** Where the last fully visible line's text ends, from the box's left edge. */
function lastLineEnd(el:HTMLElement):number|undefined{
  const range=document.createRange();range.selectNodeContents(el);
  if(typeof range.getClientRects!=='function')return undefined;
  const box=el.getBoundingClientRect();
  const lines=Array.from(range.getClientRects()).filter(rect=>rect.width>0&&rect.bottom<=box.bottom+1);
  if(!lines.length)return undefined;
  const top=Math.max(...lines.map(rect=>rect.top));
  return Math.round(Math.max(...lines.filter(rect=>rect.top>top-2).map(rect=>rect.right))-box.left);
}
/** `content` names what the box shows (its text, plus anything that changes the text's width such as its weight). */
export function useClipFade<T extends HTMLElement>(content:string){
  const ref=useRef<T>(null);
  useLayoutEffect(()=>{
    const box=ref.current;if(!box)return;
    measure(box);
    if(typeof ResizeObserver==='undefined')return;
    observer??=new ResizeObserver(entries=>{for(const entry of entries)measure(entry.target);});
    observer.observe(box);
    return ()=>observer?.unobserve(box);
  },[content]);
  return ref;
}

/** A plain title span with the same fade; for rows that have no richer title. */
export function FadeText({text,className}:{text:string;className:string}){
  return <span ref={useClipFade<HTMLSpanElement>(text)} className={className}>{text}</span>;
}
