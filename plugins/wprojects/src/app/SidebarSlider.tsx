import {useId, useLayoutEffect, useRef, useState} from 'react';

/** The host retains all wheel, touch, and native navigation scrolling. */
export function SidebarSlider() {
  const anchor = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLElement | null>(null);
  const drag = useRef<{pointer:number; y:number; offset:number} | null>(null);
  const generated = useId();
  const [track,setTrack] = useState({height:0,thumb:0,top:0,max:0,offset:0,right:0,id:''});
  useLayoutEffect(() => {
    const node = anchor.current;
    if (!node || !window.matchMedia) return;
    const desktop = window.matchMedia('(hover:hover) and (pointer:fine)');
    let owner = node.parentElement;
    while (owner && !['scroll','auto','overlay'].includes(getComputedStyle(owner).overflowY)) owner = owner.parentElement;
    if (!owner || owner === document.documentElement || owner === document.body) return;
    const scroll = owner;
    viewport.current = scroll;
    const previousId = scroll.id;
    if (!previousId) scroll.id = generated;
    const measure = () => {
      const height = scroll.clientHeight;
      const max = Math.max(0,scroll.scrollHeight-height);
      const visible = desktop.matches && max>0 && height>0;
      scroll.toggleAttribute('data-wp-slider',visible);
      const thumb = visible ? Math.min(height,Math.max(24,height*height/scroll.scrollHeight)) : 0;
      const offset = scroll.scrollTop;
      const right = node.getBoundingClientRect().right-scroll.getBoundingClientRect().right+1;
      setTrack({height,thumb,top:max?offset*(height-thumb)/max:0,max,offset,right,id:scroll.id});
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(scroll);
    if (node.parentElement) observer?.observe(node.parentElement);
    measure();
    desktop.addEventListener('change',measure);
    scroll.addEventListener('scroll',measure,{passive:true});
    window.addEventListener('resize',measure);
    return () => {
      observer?.disconnect();
      scroll.removeEventListener('scroll',measure);
      window.removeEventListener('resize',measure);
      desktop.removeEventListener('change',measure);
      scroll.removeAttribute('data-wp-slider');
      if (!previousId && scroll.id===generated) scroll.removeAttribute('id');
      viewport.current=null;
    };
  },[generated]);
  return <div ref={anchor} className="wp-slider-anchor">{track.thumb>0&&<button type="button" role="scrollbar"
    aria-label="Scroll projects and chats" aria-controls={track.id} aria-orientation="vertical"
    aria-valuemin={0} aria-valuemax={track.max} aria-valuenow={Math.round(track.offset)}
    className="wp-sidebar-slider" style={{height:track.thumb,top:track.top,right:track.right}}
    onKeyDown={event=>{
      const scroll=viewport.current;
      if (!scroll) return;
      const targets:Record<string,number>={ArrowDown:scroll.scrollTop+40,ArrowUp:scroll.scrollTop-40,
        PageDown:scroll.scrollTop+track.height,PageUp:scroll.scrollTop-track.height,Home:0,End:track.max};
      if (!(event.key in targets)) return;
      event.preventDefault(); scroll.scrollTop=targets[event.key]!;
    }}
    onPointerDown={event=>{
      if(event.button!==0||!event.isPrimary)return;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.dataset.dragging='true';
      drag.current={pointer:event.pointerId,y:event.clientY,offset:viewport.current?.scrollTop??0};
    }}
    onPointerMove={event=>{
      const start=drag.current;
      if (!start||event.pointerId!==start.pointer||!viewport.current||track.height<=track.thumb)return;
      viewport.current.scrollTop=start.offset+(event.clientY-start.y)*track.max/(track.height-track.thumb);
    }}
    onLostPointerCapture={event=>{delete event.currentTarget.dataset.dragging;drag.current=null;}}
  />}</div>;
}
