import {AsyncResource} from 'node:async_hooks';
import {withoutToolBudget} from './tool-deadline';
import {RpcRefusal} from './rpc-refusal';
import {setImmediate as yieldTurn} from 'node:timers/promises';
/** Call only between units/preparation reads, never between an effect and its receipt.
 * Awaited resolved promises alone do not yield to timers or incoming requests. */
export function recoveryCheckpoint(check:()=>void):()=>Promise<void>{
 let sliceStarted=performance.now();
 return async()=>{
  check();
  if(performance.now()-sliceStarted>=8){await yieldTurn();check();sliceStarted=performance.now();}
 };
}
interface Entry {key:string;lane:Lane;again:boolean;job:()=>Promise<void>;resolve:()=>void;reject:(error:unknown)=>void;promise:Promise<void>;}
/** Admission lanes. Event work (router timers: due delivery and retries; stale
 * ticks) is short and must not wait behind recovery workflows (activation,
 * journal, daily, queue fill, labels), and recovery must not starve events. */
type Lane='events'|'recovery';
const EVENT_KEYS=/^(router-timer:|stale:)/;
export const maintenanceLane=(key:string):Lane=>EVENT_KEYS.test(key)?'events':'recovery';
/** Level-triggered maintenance only. Durable events remain in their journal.
 * Each lane runs two jobs at once; each workflow acquires write ownership
 * separately for each record/page, yielding to foreground between units. */
export class Maintenance {
 private context=new AsyncResource('wprojects-maintenance');
 private entries=new Map<string,Entry>();
 private pending:Record<Lane,Entry[]>={events:[],recovery:[]};
 private active:Record<Lane,number>={events:0,recovery:0};
 private closed=false;
 private readonly unloadRefusal=new RpcRefusal('conflict','WProjects is unloading');
 isUnload(error:unknown):boolean{return error===this.unloadRefusal;}
 readonly checkpoint=recoveryCheckpoint(()=>{if(this.closed)throw this.unloadRefusal;});
 /** Scoped workflows still running: their commits and the effects between them. */
 private tracked=new Set<Promise<unknown>>();
 /** Timers/lifecycle callbacks are distinct events, not level-triggered jobs.
  * They share the neutral activation scope without coalescing their identity.
  * An async scope is tracked until it settles, so `drain` covers an effect
  * that runs between two of its commits (prepare → commit → effect → finalize). */
 scope<T>(run:()=>T):T{
  const result=this.context.runInAsyncScope(()=>withoutToolBudget(run));
  if(result instanceof Promise){const settled=result.then(()=>{},()=>{});this.tracked.add(settled);void settled.then(()=>this.tracked.delete(settled));}
  return result;
 }
 run(key:string,job:()=>Promise<void>):Promise<void>{
  if(this.closed)return Promise.reject(this.unloadRefusal);
  const old=this.entries.get(key);if(old){old.again=true;return old.promise;}
  let resolve!:()=>void,reject!:(e:unknown)=>void;
  const promise=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
  const entry={key,lane:maintenanceLane(key),again:false,job,resolve,reject,promise};this.entries.set(key,entry);this.pending[entry.lane].push(entry);this.pump(entry.lane);return promise;
 }
 private pump(lane:Lane){
  const queue=this.pending[lane];
  while(!this.closed&&this.active[lane]<2&&queue.length){
   const e=queue.shift()!;this.active[lane]++;
   void Promise.resolve().then(()=>this.scope(e.job)).then(()=>{
    this.active[lane]--;
    if(e.again&&!this.closed){e.again=false;queue.push(e);}else{this.entries.delete(e.key);e.resolve();}
    this.pump(lane);
   },error=>{this.active[lane]--;this.entries.delete(e.key);e.reject(error);this.pump(lane);});
  }
 }
 close(){this.closed=true;for(const e of [...this.pending.events.splice(0),...this.pending.recovery.splice(0)]){this.entries.delete(e.key);e.reject(this.unloadRefusal);}}
 /** Running entries and tracked scopes, including ones they start while draining. */
 async drain(){while(this.entries.size||this.tracked.size)await Promise.allSettled([...[...this.entries.values()].map(e=>e.promise),...this.tracked]);}
 async dispose(){this.close();await this.drain();this.context.emitDestroy();}
}
