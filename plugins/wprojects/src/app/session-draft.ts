import {onNavigationDiscard} from './navigation-guard';
import {useMounted} from './hooks';
import {useCallback,useEffect,useRef,useState,type SetStateAction} from 'react';
import {z} from 'zod';

export function clearSessionDraft(key:string) {try{sessionStorage.removeItem(key);}catch{/* Storage can be disabled. */}}
/** Recover UI drafts only. Callers retain original versions; recovery never writes to the server. */
export function useSessionDraft<T>(key:string,schema:z.ZodType<T>,initial:T) {
  const mounted=useMounted();
  const [value,setValue]=useState<T>(()=>{try{const text=sessionStorage.getItem(key);return text===null?initial:schema.parse(JSON.parse(text));}catch{return initial;}});
  const current=useRef(value);current.current=value;
  const update=useCallback((action:SetStateAction<T>)=>{
    if(!mounted.current)return;
    const next=typeof action==='function'?(action as (previous:T)=>T)(current.current):action;
    current.current=next;
    try{if(next===undefined)sessionStorage.removeItem(key);else sessionStorage.setItem(key,JSON.stringify(next));}catch{/* Keep the active draft in React state. */}
    setValue(next);
  },[key,mounted]);
  const initialRef=useRef(initial);initialRef.current=initial;
  useEffect(()=>onNavigationDiscard(()=>{update(initialRef.current);clearSessionDraft(key);}),[key,update]);
  return [value,update] as const;
}
export const textDraft=z.string();
export const instructionDrafts=z.partialRecord(z.enum(['goal','instructions']),z.object({text:z.string(),version:z.string(),original:z.string()}));
export const directionDraft=z.object({result:z.string(),task:z.string(),profile:z.string()});
// Recovery accepts incomplete form values; server validation still owns valid profiles.
export const profileUiDraft=z.object({base:z.string(),draft:z.object({
  id:z.string(),name:z.string(),recommendedUse:z.string(),providerId:z.string(),model:z.string(),
  effort:z.object({min:z.string(),default:z.string(),max:z.string()}),permissionMode:z.enum(['accept-edits','auto','full']),
  enabled:z.boolean(),fallback:z.array(z.string()),autoFallback:z.boolean(),explicitOnly:z.boolean(),
  maxConcurrent:z.number().optional(),serviceTier:z.string().optional(),
})}).optional();
