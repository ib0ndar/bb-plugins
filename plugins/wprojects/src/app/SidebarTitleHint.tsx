import {useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';

/** A clipped row keeps its size while a keyboard user reads its name. Pointer hover and click
 * never show it: sidebar rows have no hover tooltip (owner, 2026-12-05). */
export function SidebarTitleHint(){
  const marker=useRef<HTMLSpanElement>(null);
  const [hint,setHint]=useState<{title:string;left:number;top:number}|null>(null);
  useLayoutEffect(()=>{
    const sidebar=marker.current?.closest('aside');
    if(!sidebar)return;
    let pointer=false;
    const show=(event:Event)=>{
      if(pointer)return;
      const target=event.target instanceof Element?event.target.closest('button'):null;
      const name=target?.querySelector<HTMLElement>('.wp-sidebar-name');
      if(!target||!name||name.clientWidth>=name.scrollWidth){setHint(null);return;}
      const rect=target.getBoundingClientRect();
      setHint({title:name.textContent??'',left:Math.max(4,Math.min(rect.left,window.innerWidth-244)),top:Math.min(rect.bottom+2,window.innerHeight-64)});
    };
    const clear=()=>setHint(null);
    const pressed=()=>{pointer=true;clear();};
    const key=(event:KeyboardEvent)=>{pointer=false;if(event.key==='Escape')clear();};
    sidebar.addEventListener('focusin',show);
    sidebar.addEventListener('focusout',clear);
    sidebar.addEventListener('pointerdown',pressed,true);
    sidebar.addEventListener('keydown',key,true);
    window.addEventListener('scroll',clear,true);
    return ()=>{
      sidebar.removeEventListener('focusin',show);sidebar.removeEventListener('focusout',clear);
      sidebar.removeEventListener('pointerdown',pressed,true);sidebar.removeEventListener('keydown',key,true);
      window.removeEventListener('scroll',clear,true);
    };
  },[]);
  return <><span ref={marker} hidden/>{hint&&createPortal(<span role="tooltip" className="wp-sidebar-title-hint" style={{left:hint.left,top:hint.top}}>{hint.title}</span>,document.body)}</>;
}
