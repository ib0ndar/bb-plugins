import {useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';

/** A clipped row keeps its size while a keyboard or pointer user reads its name. */
export function SidebarTitleHint(){
  const marker=useRef<HTMLSpanElement>(null);
  const [hint,setHint]=useState<{title:string;left:number;top:number}|null>(null);
  useLayoutEffect(()=>{
    const sidebar=marker.current?.closest('aside');
    if(!sidebar)return;
    const show=(event:Event)=>{
      const target=event.target instanceof Element?event.target.closest('button'):null;
      const name=target?.querySelector<HTMLElement>('.wp-sidebar-name');
      if(!target||!name||name.clientWidth>=name.scrollWidth){setHint(null);return;}
      const rect=target.getBoundingClientRect();
      setHint({title:name.textContent??'',left:Math.max(4,Math.min(rect.left,window.innerWidth-244)),top:Math.min(rect.bottom+2,window.innerHeight-64)});
    };
    const clear=()=>setHint(null);
    const escape=(event:KeyboardEvent)=>{if(event.key==='Escape')clear();};
    sidebar.addEventListener('focusin',show);
    sidebar.addEventListener('pointerover',show);
    sidebar.addEventListener('focusout',clear);
    sidebar.addEventListener('pointerleave',clear);
    sidebar.addEventListener('keydown',escape);
    window.addEventListener('scroll',clear,true);
    return ()=>{
      sidebar.removeEventListener('focusin',show);sidebar.removeEventListener('pointerover',show);
      sidebar.removeEventListener('focusout',clear);sidebar.removeEventListener('pointerleave',clear);
      sidebar.removeEventListener('keydown',escape);window.removeEventListener('scroll',clear,true);
    };
  },[]);
  return <><span ref={marker} hidden/>{hint&&createPortal(<span role="tooltip" className="wp-sidebar-title-hint" style={{left:hint.left,top:hint.top}}>{hint.title}</span>,document.body)}</>;
}
