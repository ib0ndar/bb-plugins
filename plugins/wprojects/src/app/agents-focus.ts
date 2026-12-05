import './agents-focus.css';
import { useLayoutEffect, type RefObject } from 'react';

// Header and panel are separate React roots. Requests expire instead of surviving navigation.
const listeners = new Set<() => void>();
let pending: {id: string; kind: 'open' | 'focus'; threadId?:string;unavailable?:()=>void} | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
function request(id: string, kind: 'open' | 'focus', threadId?:string,unavailable?:()=>void) {
  clearTimeout(expiry);
  pending = {id, kind, threadId, unavailable};
  expiry = setTimeout(() => { const expired=pending;pending=undefined;expired?.unavailable?.(); }, 2000);
  listeners.forEach(listener => listener());
}
export function requestAgentsFocus(coordinatorId: string) { request(coordinatorId, 'focus'); }
export function requestAgentsPanel(coordinatorId: string, threadId?:string, unavailable?:()=>void) { request(coordinatorId, 'open',threadId,unavailable); }
export function useAgentsPanelOpen(coordinatorId: string | undefined, open: () => boolean, threadId?:string) {
  useLayoutEffect(() => {
    let frame: number | undefined;
    const consume = () => {
      if (!coordinatorId || pending?.id !== coordinatorId || pending.kind !== 'open' || pending.threadId && pending.threadId!==threadId) return;
      const intent = pending;
      // The coordinator header can mount before the host's tab visibility settles.
      if (open()) { if (pending === intent) pending = undefined; }
      else { cancelAnimationFrame(frame ?? 0); frame = requestAnimationFrame(consume); }
    };
    // Let the destination surface commit its panel controller before opening.
    const schedule=()=>{cancelAnimationFrame(frame ?? 0);frame=requestAnimationFrame(consume);};
    listeners.add(schedule); schedule();
    return () => { listeners.delete(schedule); cancelAnimationFrame(frame ?? 0); };
  }, [coordinatorId, open, threadId]);
}
export function useAgentsFocus(ref: RefObject<HTMLElement | null>, coordinatorId: string) {
  useLayoutEffect(() => {
    let frame: number | undefined;
    const focus = () => {
      if (pending?.id !== coordinatorId || pending.kind !== 'focus' || !ref.current) return;
      cancelAnimationFrame(frame ?? 0);
      frame = requestAnimationFrame(() => {
        if (pending?.id !== coordinatorId || pending.kind !== 'focus' || !ref.current) return;
        pending = undefined;
        ref.current.focus({preventScroll: true});
      });
    };
    listeners.add(focus); focus();
    return () => { listeners.delete(focus); cancelAnimationFrame(frame ?? 0); };
  }, [ref, coordinatorId]);
}
