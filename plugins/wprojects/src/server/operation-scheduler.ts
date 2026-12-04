import {AsyncLocalStorage,AsyncResource} from 'node:async_hooks';
import {RpcRefusal} from './rpc-refusal';
import {withoutToolBudget} from './tool-deadline';
import {TimingMetrics} from './timing-metrics';
import {runCommit} from './commit-context';
const operationContext=new AsyncLocalStorage<string>();
export const operationLabel=()=>operationContext.getStore();
export interface OperationGroup<C,R> extends OperationOptions {claim:{keys:readonly string[];run:()=>Promise<C|undefined>};effect:(claim:C)=>Promise<R>;finalize:{keys:readonly string[];run:(claim:C,result:PromiseSettledResult<R>)=>Promise<void>;detached?:{onError:(error:unknown)=>void}};}

/** In-memory write ownership. Keys are explicit resources, never a default global tail.
 * Admission takes an entire key set atomically; an executing job owns it until its
 * real promise settles, independently of caller cancellation or response expiry. */
export type OperationPriority = 'foreground'|'maintenance';
export interface OperationOptions {label:string;priority?:OperationPriority;signal?:AbortSignal;}
export interface SchedulingEvent {jobId:number;label:string;keys:readonly string[];priority:OperationPriority;phase:'wait'|'admit'|'cancel'|'settle';owners:number[];ownerLabels?:{jobId:number;label:string}[];ownerDetails?:{label:string;keys:string[];holdMs:number}[];ms:number;}
interface Job {finalGroup?:symbol;started?:number;context:AsyncResource;id:number;keys:string[];priority:OperationPriority;label:string;at:number;signal?:AbortSignal;cancel:()=>void;start:()=>void;reject:(e:unknown)=>void;}
const overlaps=(a:readonly string[],b:readonly string[])=>a.some(k=>b.includes(k));
export class OperationScheduler {
 private pending:Job[]=[];
 private active=new Map<string,Job>();
 private running=new Set<Promise<unknown>>();
 private debt=new Map<string,number>();
 private closed=false;
 private groups=new Map<symbol,Promise<void>>();
 private metrics=new TimingMetrics();
 diagnostics(){return this.metrics.snapshot();}
 private nextId=0;
 constructor(private observe:(event:SchedulingEvent)=>void=()=>{},private clock:()=>number=()=>performance.now()){}
 owners(keys:readonly string[]):{jobId:number;label:string}[]{
  return [...new Set(keys.flatMap(k=>this.active.has(k)?[this.active.get(k)!]:[]))].map(job=>({jobId:job.id,label:job.label}));
 }
 private emit(job:Job,phase:SchedulingEvent['phase']){
  const ownerLabels=this.owners(job.keys).filter(owner=>owner.jobId!==job.id);
  const ownerDetails=[...new Set(job.keys.flatMap(key=>{const owner=this.active.get(key);return owner&&owner!==job?[owner]:[];}))].map(owner=>({label:owner.label,keys:[...new Set(owner.keys.filter(key=>this.active.get(key)===owner).map(key=>key.split(':')[0]!))],holdMs:this.clock()-(owner.started??this.clock())}));
  try{job.context.runInAsyncScope(()=>this.observe({jobId:job.id,label:job.label,keys:job.keys,priority:job.priority,phase,
   owners:ownerLabels.map(owner=>owner.jobId),ownerLabels,ownerDetails,ms:this.clock()-job.at}));}catch{/* Instrumentation cannot affect ownership. */}
 }
 run<T>(keys:readonly string[],run:(release:(keys:readonly string[])=>void)=>Promise<T>,options:OperationOptions):Promise<T>{
  return this.enqueue(keys,run,options);
 }
 private enqueue<T>(keys:readonly string[],run:(release:(keys:readonly string[])=>void)=>Promise<T>,options:OperationOptions,finalGroup?:symbol):Promise<T>{
  if(this.closed&&!(finalGroup&&this.groups.has(finalGroup)))return Promise.reject(new RpcRefusal('conflict','WProjects is unloading'));
  if(!keys.length||keys.some(k=>!k))return Promise.reject(Error('Explicit mutation resource required'));
  const ordered=[...new Set(keys)].sort();
  if(options.signal?.aborted)return Promise.reject(options.signal.reason);
  return new Promise<T>((resolve,reject)=>{
   const job:Job={finalGroup,context:new AsyncResource('wprojects-operation'),id:++this.nextId,keys:ordered,priority:options.priority??'foreground',label:options.label,at:this.clock(),signal:options.signal,reject,
    cancel:()=>{const index=this.pending.indexOf(job);if(index<0)return;this.pending.splice(index,1);this.emit(job,'cancel');options.signal?.removeEventListener('abort',job.cancel);reject(options.signal?.reason);job.context.emitDestroy();this.prune();this.drain();},
    start:()=>{
     options.signal?.removeEventListener('abort',job.cancel);
     job.started=this.clock();
     for(const key of ordered)this.metrics.record(key.split(':')[0]+'/'+job.label,'wait',job.started-job.at);
     for(const key of ordered){this.active.set(key,job);const waiting=this.pending.some(j=>j.priority==='maintenance'&&j.keys.includes(key));
      if(job.priority==='maintenance'||!waiting)this.debt.delete(key);else this.debt.set(key,(this.debt.get(key)??0)+1);}
     this.emit(job,'admit');
     const release=(keys:readonly string[])=>{for(const key of keys){if(this.active.get(key)!==job)throw Error('Cannot release an unowned resource');this.metrics.record(key.split(':')[0]+'/'+job.label,'hold',this.clock()-job.started!);this.active.delete(key);}this.prune();this.drain();};
     const work=Promise.resolve().then(()=>{options.signal?.throwIfAborted();return job.context.runInAsyncScope(()=>operationContext.run(job.label,()=>runCommit(job.label,ordered,()=>ordered.some(key=>this.active.get(key)===job),()=>run(release))));});this.running.add(work);
     const settle=()=>{this.emit(job,'settle');for(const key of ordered)if(this.active.get(key)===job){this.metrics.record(key.split(':')[0]+'/'+job.label,'hold',this.clock()-job.started!);this.active.delete(key);}this.running.delete(work);job.context.emitDestroy();this.prune();this.drain();};
     void work.then(value=>{settle();resolve(value);},error=>{settle();reject(error);});
    }};
   this.pending.push(job);options.signal?.addEventListener('abort',job.cancel,{once:true});this.emit(job,'wait');this.drain();
  });
 }
 /** Only an admitted claim opens a group. Its completion promise spans the
  * unkeyed effect and the owned final, including claims that open during unload. */
 async group<C,R>(input:OperationGroup<C,R>):Promise<R|undefined>{
  const token=Symbol(input.label);let close!:()=>void,observed=false;
  const finished=new Promise<void>(resolve=>{close=resolve;});
  const finish=()=>{this.groups.delete(token);close();};
  try{
   const value=await this.run(input.claim.keys,async()=>{this.groups.set(token,finished);return input.claim.run();},input);
   if(value===undefined)return;
   let result:PromiseSettledResult<R>;
   try{result={status:'fulfilled',value:await operationContext.run(input.label,()=>input.effect(value))};}
   catch(reason){result={status:'rejected',reason};}
   // The async callback captures synchronous enqueue failures, but enqueues now,
   // before the result can reach a caller that may immediately submit more work.
   const final=withoutToolBudget(async()=>this.enqueue(input.finalize.keys,()=>input.finalize.run(value,result),{label:input.label+':final',priority:input.priority},token));
   const detached=input.finalize.detached;
   if(detached){
    observed=true;
    void (async()=>{
     try{await final;}catch(error){try{detached.onError(error);}catch{/* Diagnostics cannot strand ownership. */}}
     finally{finish();}
    })();
   }else await final;
   if(result.status==='rejected')throw result.reason;
   return result.value;
  }finally{if(!observed)finish();}
 }
 private eligible(job:Job):boolean{
  if(job.keys.some(k=>this.active.has(k)))return false;
  // Preserve FIFO among runnable peers. A job blocked on an active project
  // cannot reserve a free shared key and stall independent projects.
  return !this.pending.some(j=>j.id<job.id&&j.priority===job.priority&&!j.keys.some(k=>this.active.has(k))&&overlaps(j.keys,job.keys));
 }
 private drain(){
  for(;;){
   const ready=this.pending.filter(j=>(!this.closed||!!j.finalGroup&&this.groups.has(j.finalGroup))&&this.eligible(j));
   const due=ready.find(j=>j.priority==='maintenance'&&j.keys.some(k=>(this.debt.get(k)??0)>=8));
   const job=due??ready.find(j=>j.priority==='foreground')??ready[0];if(!job)return;
   this.pending.splice(this.pending.indexOf(job),1);job.start();
  }
 }
 private prune(){for(const key of this.debt.keys())if(!this.active.has(key)&&!this.pending.some(j=>j.keys.includes(key)))this.debt.delete(key);}
 async dispose():Promise<void>{
  this.closed=true;
  for(const job of [...this.pending]){if(job.finalGroup&&this.groups.has(job.finalGroup))continue;this.pending.splice(this.pending.indexOf(job),1);this.emit(job,'cancel');job.signal?.removeEventListener('abort',job.cancel);job.reject(new RpcRefusal('conflict','WProjects is unloading'));job.context.emitDestroy();}
  this.drain();
  while(this.running.size||this.groups.size){await Promise.allSettled([...this.running,...this.groups.values()]);this.drain();}
  this.debt.clear();
 }
}
