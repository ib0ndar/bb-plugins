import type {StateReadCaller,StateRecoveryCause} from '../state-read-caller';
import type {KnownSections,ProjectStateAnswer} from '../types';
import {projectFacts,type Merged} from './project-facts';
import {t} from './strings';
import {onVisible,pageHidden,whenIdle} from './poll';

type Reader={read(fresh:boolean,caller:StateReadCaller,recovery?:StateRecoveryCause,known?:KnownSections):Promise<ProjectStateAnswer|null>;allow():boolean;background:boolean};
/** An older strict server rejects the unknown `known` field (for example after a rollback). Matched by shape: the SDK class stays in the adapter. */
const rejectsVersions=(error:unknown)=>{
 if(typeof error!=='object'||!error||(error as {code?:unknown}).code!=='invalid_input')return false;
 const issues=(error as {issues?:unknown}).issues;
 return issues===undefined||JSON.stringify(issues).includes('known');
};
/** The host could not validate or decode the answer: it does not fit, like a delta against other versions. */
const misfitAnswer=(error:unknown)=>typeof error==='object'&&!!error&&['invalid_output','invalid_response','non_json_result'].includes(String((error as {code?:unknown}).code));
type Entry={id:string;readers:Set<Reader>;running?:Promise<void>;queued?:Promise<void>;queuedReceipt?:number;stopDeadline?:()=>void;stopVisible?:()=>void;consumed:Set<string>;cancelStart?:()=>void;signal:boolean;recovery?:StateRecoveryCause;superseded:boolean;lastMs?:number;lastEnd?:number;cancelDefer?:()=>void;urgent?:StateReadCaller};
const showPending=(recovery?:StateRecoveryCause)=>recovery!=='deadline'&&recovery!=='visibility';
/** Event-driven rebuilds of a heavy project run at a bounded duty cycle: after a read of `lastMs`, the next event read waits
 * `factor × lastMs` (at most `max`), and every event in that wait collapses into one trailing read. Fast reads are never delayed.
 * The gap is learned from the previous read, so events during the first slow read still get one follow-up, and a remount resets it. */
export const EVENT_DUTY={threshold:500,factor:2,max:20_000};
const eventGap=(lastMs:number|undefined)=>lastMs===undefined||lastMs<EVENT_DUTY.threshold?0:Math.min(EVENT_DUTY.max,lastMs*EVENT_DUTY.factor);
/** Owns demand and recovery, while projectFacts remains the only display snapshot. */
export function createProjectStateOwner(){
 const entries=new Map<string,Entry>();
 // Cleared for this page lifetime once the server rejects `known`; reads then use the legacy full answer.
 let versions=true;
 const reader=(entry:Entry)=>[...entry.readers].find(value=>value.allow()&&!pageHidden());
 function arm(entry:Entry,state:ProjectStateAnswer|null){
  entry.stopDeadline?.();entry.stopDeadline=undefined;
  const key=state?.nextChangeKey,delay=state?.nextChangeInMs;
  if(!key||delay===undefined||!Number.isFinite(delay)||delay<=0||entry.consumed.has(key)||entry.superseded||entry.queued||!reader(entry))return;
  const due=performance.now()+Math.max(1,delay);let timer:ReturnType<typeof setTimeout>;
  const tick=()=>{
   const remaining=due-performance.now();
   if(remaining>0){timer=setTimeout(tick,Math.min(2147483647,Math.max(1,remaining)));return;}
   entry.stopDeadline=undefined;entry.consumed.add(key);
   if(entries.get(entry.id)===entry)void refresh(entry,'explicit','deadline');
  };
  timer=setTimeout(tick,Math.min(2147483647,Math.max(1,delay)));
  entry.stopDeadline=()=>clearTimeout(timer);
 }
 function start(entry:Entry,receipt?:number,caller:StateReadCaller='explicit',recovery?:StateRecoveryCause):Promise<void>{
  const source=reader(entry);if(!source)return Promise.resolve();
  entry.cancelStart?.();entry.cancelStart=undefined;entry.stopDeadline?.();entry.stopDeadline=undefined;
  entry.cancelDefer?.();// This read covers any event read still waiting out its duty gap.
  const began=performance.now();
  const read=(known?:KnownSections)=>{try{return source.read(true,caller,recovery,known);}catch(error){return Promise.reject(error);}};
  // One read, merged against the held sections: a rejected `known` repeats once without it (and stops sending versions),
  // and an answer that does not fit what is held, or that the host could not validate, drops the held versions and
  // repeats once with `known: {}`; a second failure is an ordinary error for Retry.
  const request=(async():Promise<{answer:ProjectStateAnswer|null;merged:Merged}>=>{
   let known=versions?projectFacts.known(entry.id):undefined,answer:ProjectStateAnswer|null|undefined;
   try{answer=await read(known);}
   catch(error){
    if(known&&rejectsVersions(error)){versions=false;known=undefined;answer=await read();}
    else if(!known||!misfitAnswer(error))throw error;
   }
   let merged=answer===undefined?undefined:projectFacts.merge(entry.id,answer);
   if(!merged&&known){projectFacts.forget(entry.id);answer=await read({});merged=projectFacts.merge(entry.id,answer);}
   if(!merged){projectFacts.forget(entry.id);throw new Error('Project state answer did not fit the held sections');}
   return {answer:answer??null,merged};
  })();
  const token=receipt??projectFacts.begin(entry.id,request,showPending(recovery));
  // An abandoned follow-up admits no RPC; the executing read can still settle it.
  const fence=()=>!reader(entry)?entry.queuedReceipt??token:token;
  const settle=(value:Parameters<typeof projectFacts.set>[1])=>{
   if(!entry.superseded)projectFacts.set(entry.id,value,fence());
  };
  const finished=()=>{entry.lastEnd=performance.now();entry.lastMs=entry.lastEnd-began;};
  const result=request.finally(finished).then(({answer,merged})=>{
   if(!entry.superseded)projectFacts.commit(entry.id,merged,fence());
   arm(entry,answer);
  },error=>{
   const message=error instanceof Error?error.message:t('banner.config.unavailable');
   settle({status:'error',state:projectFacts.get(entry.id).state,
    error:/^(?:project|profiles)\.json:/.test(message)?message:undefined,readError:message});
  });
  entry.running=result;
  void result.then(()=>{
   if(entry.running===result)entry.running=undefined;
   if(!entry.readers.size&&entries.get(entry.id)===entry)entries.delete(entry.id);
  });
  return result;
 }
 function refresh(entry:Entry,caller:StateReadCaller='explicit',recovery?:StateRecoveryCause):Promise<void>{
  if(!reader(entry))return Promise.resolve();
  if(entry.queued)return entry.queued;
  if(!entry.running)return start(entry,undefined,caller,recovery);
  // Fence the old receipt now, not when the queued read eventually starts.
  let receipt:number;
  const queued=entry.running.then(()=>{
   if(entry.queued===queued){entry.queued=undefined;entry.queuedReceipt=undefined;}
   return start(entry,receipt,caller,recovery);
  });
  receipt=projectFacts.begin(entry.id,queued,showPending(recovery));entry.queued=queued;entry.queuedReceipt=receipt;
  void queued.then(()=>{if(entry.queued===queued)entry.queued=undefined;});
  return queued;
 }
 /** True when a plain event read was parked (or is already parked) behind the duty gap; the caller then starts nothing. */
 function defer(entry:Entry):boolean{
  if(entry.cancelDefer)return true;
  if(!reader(entry)||eventGap(entry.lastMs)<=0)return false;
  let timer:ReturnType<typeof setTimeout>|undefined,cancelled=false;
  entry.cancelDefer=()=>{cancelled=true;if(timer!==undefined)clearTimeout(timer);entry.cancelDefer=undefined;};
  const fire=()=>{if(cancelled)return;entry.cancelDefer=undefined;if(entries.get(entry.id)===entry)void refresh(entry,'event');};
  const arm=()=>{
   if(cancelled)return;
   const wait=(entry.lastEnd??0)+eventGap(entry.lastMs)-performance.now();
   if(wait>0)timer=setTimeout(fire,wait);else fire();
  };
  if(entry.running)void entry.running.then(arm);else arm();
  return true;
 }
 function invalidate(id:string,caller:StateReadCaller='event',recovery?:StateRecoveryCause,force=false){
  const entry=entries.get(id);if(!entry)return;
  if(recovery)entry.recovery=recovery;
  // Signals of one tick merge: a forced or non-event demand makes the whole tick immediate, whichever signal came first.
  if(force||caller!=='event')entry.urgent??=caller;
  if(entry.signal)return;entry.signal=true;
  queueMicrotask(()=>{
   entry.signal=false;const cause=entry.recovery,urgent=entry.urgent;entry.recovery=undefined;entry.urgent=undefined;
   if(entries.get(id)!==entry)return;
   if(!urgent&&!cause&&defer(entry))return;
   void refresh(entry,urgent??caller,cause);
  });
 }
 return {
  retain(id:string,source:Reader){
   if(!id)return()=>{};
   let entry=entries.get(id);
   if(!entry||!entry.readers.size){
    // Keep a retiring in-flight entry until settlement so replacement demand can
    // fence it immediately, even when its own first read waits for paint/idle.
    if(entry)entry.superseded=true;
    entry={id,readers:new Set(),signal:false,superseded:false,consumed:new Set()};entries.set(id,entry);
   }
   entry.readers.add(source);
   const current=entry;
   if(current.readers.size===1){
    current.stopVisible=onVisible(()=>invalidate(id,'event','visibility'));
    if(source.background)current.cancelStart=whenIdle(()=>void refresh(current,'explicit','mount'));
    else void refresh(current,'explicit','mount');
   }else if(!source.background&&current.cancelStart){current.cancelStart();current.cancelStart=undefined;void refresh(current,'explicit','mount');}
   return()=>{
    current.readers.delete(source);
    if(!current.readers.size){current.cancelDefer?.();current.stopDeadline?.();current.stopVisible?.();current.cancelStart?.();current.cancelStart=undefined;if(!current.running&&entries.get(id)===current)entries.delete(id);}
   };
  },
  refresh(id:string){const entry=entries.get(id);return entry?refresh(entry,'explicit','retry'):Promise.resolve();},
  replace(id:string){const entry=entries.get(id);if(entry){entry.stopDeadline?.();entry.stopDeadline=undefined;entry.consumed.clear();invalidate(id,'event',undefined,true);}},
  invalidate,
 };
}
export const projectStateOwner=createProjectStateOwner();
