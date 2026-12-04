import { TOOL_NAMES, type ToolContext, type ToolName } from '../types';
import type { SchedulingEvent } from './operation-scheduler';
import { AsyncLocalStorage } from 'node:async_hooks';
import {observedStage} from './stage-observation';

export const TOOL_TIMEOUT_MS = 8_000;
export const TOOL_QUEUE_TIMEOUT_MS = 2_000;
export interface ToolTiming { stage:string; phase:'start'|'end'; at:number; ms?:number; status?:'ok'|'error'; scheduling?:SchedulingEvent; callerSettled?:boolean; }
const budgets = new AsyncLocalStorage<{ name: string; signal:AbortSignal; queue<T>(enqueue:(signal:AbortSignal,admitted:()=>void)=>Promise<T>):Promise<T>; wait<T>(run: () => Promise<T>): Promise<T>; commit(): void; phase(stage:string):void; span(stage:string):(status:'ok'|'error')=>void; scheduling(event:SchedulingEvent):void }>();

export function withoutToolBudget<T>(run:()=>T):T{return budgets.exit(run);}
export function toolSignal():AbortSignal|undefined{return budgets.getStore()?.signal;}
export function toolScheduling(event:SchedulingEvent):void {budgets.getStore()?.scheduling(event);}

/** Content-free instrumentation only; never changes queue ownership or cancellation. */
export function toolPhase(stage:string):void { budgets.getStore()?.phase(stage); }
export async function toolStage<T>(stage:string,run:()=>Promise<T>):Promise<T> {
  const finish=budgets.getStore()?.span(stage);
  const observed=observedStage(stage);
  try { const result=await run();finish?.('ok');observed?.('ok');return result; }
  catch(error){finish?.('error');observed?.('error');throw error;}
}

/** Queue/preflight work stays bounded. Once a non-idempotent host write starts,
 * preserve its definitive receipt instead of returning a deadline failure that
 * can cause a duplicate. Native cancellation remains live. */
export function beginToolCommit(name: ToolName): void {
  const budget = budgets.getStore();
  if (budget?.name === name) budget.commit();
}

/** Only for an identified native interaction: core has detached the tool with
 * its pending-user result. Human response time is not active tool work. */
export function waitForToolOwner<T>(run: () => Promise<T>): Promise<T> {
  return budgets.getStore()?.wait(run) ?? run();
}

/** Queue time has its own cumulative budget. Admission resumes active time before
 * the mutation callback starts; awaiting the returned commit does not pause it. */
export function waitForToolLock<T>(enqueue:(signal:AbortSignal|undefined,admitted:()=>void)=>Promise<T>):Promise<T>{
  const budget=budgets.getStore();return budget?budget.queue(enqueue):enqueue(undefined,()=>{});
}

/** Bound active work through queue/preflight; spawn/send commit retains its receipt.
 * The serial lock remains held
 * until in-flight work settles: a deadline must never permit concurrent writes.
 * Host effects already in flight may complete; callers must inspect before retry. */
export async function withToolDeadline<T>(name: string, ctx: ToolContext,
  run: (ctx: ToolContext) => Promise<T>, timeoutMs = TOOL_TIMEOUT_MS, observe?:(timing:ToolTiming)=>void): Promise<T> {
  const controller = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = timeoutMs, startedAt = performance.now(), committed = false;
  let queueRemaining=TOOL_QUEUE_TIMEOUT_MS;
  let stage='queue', stageAt=Date.now(), stageMono=performance.now(), ended=false;
  const spans=new Set<{stage:string;mono:number}>();
  const emit=(timing:ToolTiming)=>{if(!ended)try{observe?.(timing);}catch{/* Diagnostics cannot affect tool results. */}};
  const phase=(next:string)=>{if(ended)return;const at=Date.now();emit({stage,phase:'end',at,ms:performance.now()-stageMono,status:'ok'});stage=next;stageAt=at;stageMono=performance.now();emit({stage,phase:'start',at});};
  emit({stage,phase:'start',at:stageAt});
  let onAbort: () => void = () => {};
  const expire = () => {
    // Reuse the spans that emit toolStage start/end events; phase/queue and
    // scheduler events are not inner stages. Binding diagnostics include an id
    // in server logs only, so expose the content-free stage family here.
    const open=[...new Set([...spans].map(({stage})=>stage.startsWith('sweep.binding.')?'sweep.binding':stage))];
    controller.abort(Object.assign(new Error(
    (name===TOOL_NAMES.spawn&&!committed
      ? `${name} timed out after ${timeoutMs} ms before SDK creation began. No thread was created by this call. The expired call cannot create one later.`
      : name===TOOL_NAMES.send&&!committed
      ? `${name} timed out after ${timeoutMs} ms before the host call began. Nothing was sent by this call and the expired call cannot send later; resend.`
      : name===TOOL_NAMES.outcome
      ? `${name} timed out after ${timeoutMs} ms. Outcome acceptance is unconfirmed; inspect the recorded outcome before retrying.`
      : `${name} timed out after ${timeoutMs} ms. The operation may have completed or may still finish; inspect state before retrying.`)+(open.length?` Open stages: ${open.join(', ')}.`:'')),name===TOOL_NAMES.send&&!committed?{preCommitSend:true}:{}));
  };
  const arm = () => {
    if (committed) return;
    startedAt = performance.now();
    if (remaining <= 0) expire();
    else timer = setTimeout(expire, remaining);
  };
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    arm();
  });
  const pause = () => {
    signal.throwIfAborted();
    clearTimeout(timer); remaining -= performance.now() - startedAt;
    if (remaining <= 0) { expire(); signal.throwIfAborted(); }
  };
  const span=(stage:string)=>{
    if(ended)return (_status:'ok'|'error')=>{};
    const active={stage,mono:performance.now()};spans.add(active);emit({stage,phase:'start',at:Date.now()});
    return (status:'ok'|'error')=>{if(spans.delete(active))emit({stage,phase:'end',at:Date.now(),ms:performance.now()-active.mono,status});};
  };
  const budget = { name, signal, phase, span, scheduling(event:SchedulingEvent){try{observe?.({stage:'scheduler',phase:event.phase==='wait'?'start':'end',at:Date.now(),scheduling:event,callerSettled:ended});}catch{/* Diagnostics never affect ownership. */}}, queue<R>(enqueue:(signal:AbortSignal,admitted:()=>void)=>Promise<R>):Promise<R>{
    pause();phase('queue');
    const queuedAt=performance.now();let admitted=false;
    const queueTimer=setTimeout(()=>controller.abort(new Error(
      `${name} queue wait exceeded ${TOOL_QUEUE_TIMEOUT_MS} ms.`+(name===TOOL_NAMES.spawn?' No thread was created by this call. The expired call cannot create one later.':' Pending work will not start; inspect any earlier effects before retrying.')
    )),Math.max(0,queueRemaining));
    const finish=()=>{if(admitted)return;clearTimeout(queueTimer);queueRemaining-=performance.now()-queuedAt;admitted=true;if(!signal.aborted){phase('preflight');arm();}};
    try{return enqueue(signal,()=>{signal.throwIfAborted();if(performance.now()-queuedAt>=queueRemaining){controller.abort(Error(`${name} queue wait exceeded ${TOOL_QUEUE_TIMEOUT_MS} ms.`));signal.throwIfAborted();}finish();signal.throwIfAborted();}).finally(finish);}
    catch(error){finish();throw error;}
  }, commit() {
    signal.throwIfAborted();
    if (name !== TOOL_NAMES.spawn && name !== TOOL_NAMES.send) throw Error('Only spawn/send may retain a host commit beyond the tool deadline');
    if (!committed) { pause(); committed = true; phase('commit'); }
  }, async wait<R>(read: () => Promise<R>): Promise<R> {
    pause();
    try {
      const result = await read();
      signal.throwIfAborted();
      return result;
    } finally { if (!signal.aborted) arm(); }
  } };
  let status:'ok'|'error'='error';
  try {
    const result=await Promise.race([cancelled, Promise.resolve().then(() => budgets.run(budget, () => {
      signal.throwIfAborted();
      return run({ ...ctx, signal });
    }))]);
    status='ok';return result;
  } finally {
    for(const active of spans)emit({stage:active.stage,phase:'end',at:Date.now(),ms:performance.now()-active.mono,status});
    spans.clear();
    emit({stage,phase:'end',at:Date.now(),ms:performance.now()-stageMono,status});ended=true;
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
