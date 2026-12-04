import {useEffect,useState, type ReactNode, type Ref, type UIEventHandler} from 'react';
import * as ScrollArea from '@radix-ui/react-scroll-area';
import './overlay-scroll-area.css';

export function OverlayScrollArea({children,viewportRef,onScroll}:{children:ReactNode;viewportRef?:Ref<HTMLDivElement>;onScroll?:UIEventHandler<HTMLDivElement>}) {
 const [dragging,setDragging]=useState(false);
 useEffect(()=>{
  if(!dragging)return;
  const release=()=>setDragging(false);
  window.addEventListener('pointerup',release);
  window.addEventListener('pointercancel',release);
  return()=>{window.removeEventListener('pointerup',release);window.removeEventListener('pointercancel',release);};
 },[dragging]);
 return <ScrollArea.Root type="auto" className="wp-overlay-scroll min-h-0 flex-1" data-overlay-scroll-area="" data-dragging={dragging||undefined}>
  <ScrollArea.Viewport ref={viewportRef} className="wp-task-scroll" onScroll={onScroll}>{children}</ScrollArea.Viewport>
  <ScrollArea.Scrollbar orientation="vertical" className="wp-overlay-bar" onPointerDownCapture={event=>{if(event.button===0)setDragging(true);}} onLostPointerCapture={()=>setDragging(false)}>
   <ScrollArea.Thumb className="wp-overlay-thumb"/>
  </ScrollArea.Scrollbar>
 </ScrollArea.Root>;
}
