import { useEffect, useSyncExternalStore } from 'react';
import { useShellNavigation } from '../bb-adapter-app';

let dirty = false;
let pending: (() => void) | null = null;
let revision = 0;
let navigationIntent = 0;
const listeners = new Set<() => void>();
const draftDiscards=new Set<()=>void>();
export function onNavigationDiscard(discard:()=>void){draftDiscards.add(discard);return ()=>{draftDiscards.delete(discard);};}
const notify = () => listeners.forEach(listener => listener());
export function setNavigationDirty(value: boolean) { if (value && !dirty) navigationIntent++; dirty = value; }
export function guardNavigation(action: () => void) {
  navigationIntent++;
  if (dirty) { pending = action; notify(); } else action();
}
export function currentNavigationIntent() { return navigationIntent; }
export function keepEditing() { pending = null; navigationIntent++; notify(); }
export function discardAndNavigate() {
  draftDiscards.forEach(discard=>discard());
  const action = pending; pending = null; dirty = false; revision++; notify(); action?.();
}
export function usePendingNavigation() {
  const snapshot = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => `${pending !== null}:${revision}`);
  useEffect(() => () => { dirty = false; pending = null; navigationIntent++; notify(); }, []);
  return { active: snapshot.startsWith('true:'), revision: Number(snapshot.split(':')[1]) };
}
export function useGuardedNavigation() {
  const nav = useShellNavigation();
  return { route: (path: string, onNavigate?:()=>void, options?:{replace?:boolean}) => guardNavigation(() => {if(options)nav.route(path,options);else nav.route(path);onNavigate?.();}), newChat: (onNavigate?:()=>void) => guardNavigation(() => {nav.newChat();onNavigate?.();}) };
}
