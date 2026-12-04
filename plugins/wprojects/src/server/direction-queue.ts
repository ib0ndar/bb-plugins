import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {KV_KEYS,type DirectionQueue,type QueueItem,type ServerAdapter,type ToolResult} from '../types';
import type {WorkOutcomePort} from './work-outcome-port';
import type {CatalogSnapshot} from './profiles';
import {readBatches,turnEventLoop} from './read-batches';
import {isProgress,type OutcomeNext} from './outcome-next';
import {itemStatus,projectQueues,queueClosed,type QueueFacts,type QueueNode} from './direction-queue-view';
import {recoveryCheckpoint} from './maintenance';
export const queueItemInput=z.object({title:z.string().min(1).max(200),role:z.string().min(1).max(200),profile:z.string().min(1),prompt:z.string().min(1).max(32000),effort:z.string().min(1).optional(),baseBranch:z.string().min(1).optional()}).strict();
export const queueToolSchema=z.discriminatedUnion('action',[
 z.object({action:z.literal('create'),name:z.string().min(1).max(120),goal:z.string().max(500).optional()}).strict(),
 z.object({action:z.literal('add'),queueId:z.string(),items:z.array(queueItemInput).min(1).max(10),before:z.string().optional()}).strict(),
 ...(['cancel','release'] as const).map(action=>z.object({action:z.literal(action),queueId:z.string(),itemId:z.string()}).strict()),
 z.object({action:z.literal('concurrency'),value:z.number().int().min(1).max(20)}).strict(),z.object({action:z.literal('list'),queueId:z.string().optional()}).strict(),
]);
/** The host-facing (MCP) shape of `wprojects_queue`. MCP requires a tool input schema with root `type: "object"`; the union above
 * converts to a root `oneOf`, which strict MCP clients (Hermes, the Python MCP SDK) reject for the whole server, dropping every bb
 * session tool. So bb receives this flat object and the handler re-checks `queueToolSchema`, which keeps the per-action rules. */
export const queueToolParameters=z.object({
 action:z.enum(['create','add','cancel','release','concurrency','list']),
 name:z.string().min(1).max(120).optional(),goal:z.string().max(500).optional(),queueId:z.string().optional(),
 items:z.array(queueItemInput).min(1).max(10).optional(),before:z.string().optional(),itemId:z.string().optional(),
 value:z.number().int().min(1).max(20).optional(),
}).strict();
export type SpawnResult =
 | {kind:'started';child:{id:string;title?:string};response:ToolResult<Record<string,unknown>> & Record<string,unknown>}
 | {kind:'refused';scope:'project'|'item';code:string;message:string;response?:ToolResult<Record<string,unknown>> & Record<string,unknown>}
 | {kind:'unknown-outcome';message:string}
 | {kind:'created-failed';threadId:string;message:string};
export interface PassResult {started:{itemId:string;threadId:string}[];stopped?:{scope:string;code:string;message:string};more?:boolean}
interface QueueDeps {adapter:ServerAdapter;outcomes?:WorkOutcomePort;now:()=>number;coordinator?:(p:string)=>Promise<string>;ready:(projectId:string)=>Promise<void>;nodes:(projectId:string)=>Promise<Map<string,QueueNode>>;spawn:(projectId:string,item:QueueItem,prompt:string,queueId:string)=>Promise<SpawnResult>;serial:<T>(projectId:string,job:()=>Promise<T>,hint?:CatalogSnapshot)=>Promise<T>;maintenance?:(key:string,job:()=>Promise<void>)=>Promise<void>;logError:(e:unknown)=>void}
export class QueueValidationError extends Error {}
const key=(p:string,id:string)=>KV_KEYS.directionQueuePrefix+p+':'+id;
export class DirectionQueueService {
 private closed=false;
 private pending=new Map<string,{again:boolean;hint?:CatalogSnapshot;work?:Promise<void>}>();
 async drain(){await Promise.allSettled([...this.pending.values()].map(e=>e.work));}
 constructor(private d:QueueDeps){}
 dispose(){this.closed=true;}
 async queues(p:string):Promise<DirectionQueue[]>{
  const keys=await this.d.adapter.kvList(KV_KEYS.directionQueuePrefix+p+':');
  // The listing includes closed history, so it turns the loop between bounded batches. Its read-modify-writers never rely on
  // the absence of a turn: each holds the scheduler's `project:<id>` write key (tools, fill and kick via profileWrite, maintainClosed via mutate).
  const rows=await readBatches(keys,k=>this.d.adapter.kvGet<DirectionQueue>(k),8,recoveryCheckpoint(()=>{}));
  for(const q of rows)if(!q||q.schema!==1||q.projectId!==p||!Array.isArray(q.items)||q.items.length>100)throw Error('Unreadable direction queue');
  // The quota counts open queues only: a closed one (`closedAt`) frees its slot until `add` or a reopened executor revives it.
  if((rows as DirectionQueue[]).filter(q=>q.closedAt===undefined).length>50)throw Error('Queue limit 50 exceeded');
  return (rows as DirectionQueue[]).sort((a,b)=>a.createdAt-b.createdAt);
 }
 private async queue(p:string,id:string){const q=(await this.queues(p)).find(q=>q.id===id);if(!q)throw new QueueValidationError('Unknown queue');return q;}
 private async save(q:DirectionQueue){q.version++;await this.d.adapter.kvSet(key(q.projectId,q.id),q);this.d.adapter.publishStateChanged(q.projectId);}
 async create(p:string,name:string,goal?:string){
  z.string().min(1).max(120).parse(name);z.string().max(500).optional().parse(goal);
  if((await this.queues(p)).filter(q=>q.closedAt===undefined).length>=50)throw new QueueValidationError('Queue limit 50 reached');
  const q:DirectionQueue={schema:1,id:randomUUID().replaceAll('-','').slice(0,8),projectId:p,name,goal,createdAt:this.d.now(),version:0,items:[]};await this.save(q);return q;
 }
 async add(p:string,id:string,raw:z.input<typeof queueItemInput>[],before?:string){
  if(raw.length<1||raw.length>10)throw new QueueValidationError('Add requires 1–10 items');
  const input=z.array(queueItemInput).parse(raw);const all=await this.queues(p);const q=all.find(q=>q.id===id);if(!q)throw new QueueValidationError('Unknown queue');
  // Adding revives a closed queue: refuse it while 50 others are open, so the open-queue invariant of `queues()` cannot be broken.
  if(q.closedAt!==undefined&&all.filter(x=>x.closedAt===undefined).length>=50)throw new QueueValidationError('Queue limit 50 reached; close or finish a queue first');
  if(q.items.length+input.length>100)throw new QueueValidationError('Item limit 100 reached');
  let index=q.items.length;
  if(before){index=q.items.findIndex(i=>i.id===before);if(index<0||itemStatus(q.items[index]!,undefined,undefined)!=='queued')throw new QueueValidationError('before must name a queued item');}
  const items=input.map(({prompt,...rest})=>({...rest,id:randomUUID().replaceAll('-','').slice(0,8),addedAt:this.d.now()}));
  for(let n=0;n<items.length;n++)await this.d.adapter.kvSet(KV_KEYS.directionBriefPrefix+p+':'+items[n]!.id,{prompt:input[n]!.prompt});
  q.items.splice(index,0,...items);delete q.closedAt;await this.save(q);return items.map(i=>i.id);
 }
 async cancel(p:string,id:string,itemId:string){const q=await this.queue(p,id);const i=q.items.find(i=>i.id===itemId);if(!i||i.start||i.cancelledAt!==undefined)throw new QueueValidationError('Only queued or blocked items can be cancelled');i.cancelledAt=this.d.now();await this.save(q);}
 async release(p:string,id:string,itemId:string){const q=await this.queue(p,id);const i=q.items.find(i=>i.id===itemId);if(!i?.start||i.start.executorThreadId)throw new QueueValidationError('Only starting items can be released');delete i.start;delete i.refusal;await this.save(q);}
 async concurrency(p:string,value:number){z.number().int().min(1).max(20).parse(value);await this.d.adapter.kvSet(KV_KEYS.directionConfigPrefix+p,{concurrency:value,updatedAt:this.d.now()});this.d.adapter.publishStateChanged(p);}
 async limit(p:string){const c=await this.d.adapter.kvGet<{concurrency:number}>(KV_KEYS.directionConfigPrefix+p);return z.number().int().min(1).max(20).parse(c?.concurrency??5);}
 /** True when the newest work record or the terminal pointer's record is progress (read side; storage unchanged). */
 private async progress(p:string,ids:(string|undefined)[]){
  for(const id of new Set(ids)){
   // The port's view type omits `next`; the stored record carries it.
   const record=id?await this.d.outcomes!.readOutcome(p,id) as {kind:string;next?:OutcomeNext}|undefined:undefined;
   if(record&&isProgress(record))return true;
  }
  return false;
 }
 private async facts(p:string,queues:DirectionQueue[]){
  const facts=new Map<string,QueueFacts>();
  if(this.d.outcomes)for(const id of new Set(queues.flatMap(q=>q.items.flatMap(i=>i.start?.executorThreadId?[i.start.executorThreadId]:[])))){
   const work=await this.d.outcomes.latestWorkOutcome(p,id);let terminal=await this.d.outcomes.latestTerminal(p,id);
   // Progress (`next` self or helper) is stored with a terminal pointer but is not terminal: the executor keeps its slot.
   if(terminal&&!work.running&&await this.progress(p,[work.outcome?.outcomeId,terminal.outcomeId]))terminal=undefined;
   let acceptanceRework=false;
   if(terminal&&work.latestWorkTurn&&!work.running&&work.outcome?.outcomeId!==terminal.outcomeId){
    try{acceptanceRework=await this.d.adapter.isAcceptanceRework?.(id,work.latestWorkTurn,terminal.outcomeId)??false;}
    catch(error){
     // An unread return must not free its slot. Isolate uncertainty to this executor;
     // the rest of the queue remains readable and can use the remaining slots.
     acceptanceRework=true;this.d.logError(error);
    }
   }
   facts.set(id,{work,terminal,acceptanceRework});
  }
  return facts;
 }
 async view(p:string,paused:boolean,nodes:ReadonlyMap<string,QueueNode>,queueId?:string){
  const qs=await this.queues(p);const merged=new Map(nodes);
  const missing=qs.flatMap(q=>q.items.flatMap(i=>i.start?.executorThreadId&&!merged.has(i.start.executorThreadId)?[i.start.executorThreadId]:[]));
  if(missing.length){const graph=await this.d.adapter.threadGraph(p);const known=new Map(graph.map(t=>[t.id,t]));const meta=await this.d.adapter.metadataBatch(missing.filter(id=>known.has(id)));
   for(const id of missing){const t=known.get(id);if(t)merged.set(id,{resolved:meta[id]?.resolved,archived:(t as {archivedAt?:number}).archivedAt!=null});}}
  const limit=await this.limit(p),facts=await this.facts(p,qs);const full=projectQueues(qs.filter(q=>q.closedAt===undefined),limit,paused,merged,facts);
  if(queueId){const q=qs.find(q=>q.id===queueId);if(!q)throw new QueueValidationError('Unknown queue');return {...full,total:1,truncated:false,queues:projectQueues([q],limit,paused,merged,facts).queues};}
  return full;
 }
 /** Recompute `closedAt` in both directions; the record changes in no other field. Runs in the 3a triggers and the daily pass. */
 private async markClosed(qs:DirectionQueue[],nodes:ReadonlyMap<string,QueueNode>,facts:ReadonlyMap<string,QueueFacts>,openCount=qs.filter(q=>q.closedAt===undefined).length){
  let changed=false,open=openCount;
  const closedNow=new Map(qs.map(q=>[q,queueClosed(q,nodes,facts)] as const));
  // Closing first frees slots; a queue is reopened only while an open slot remains (it stays closed, and readable, otherwise).
  for(const q of qs)if(closedNow.get(q)&&q.closedAt===undefined){q.closedAt=this.d.now();open--;await this.d.adapter.kvSet(key(q.projectId,q.id),q);changed=true;}
  for(const q of qs)if(!closedNow.get(q)&&q.closedAt!==undefined&&open<50){delete q.closedAt;open++;await this.d.adapter.kvSet(key(q.projectId,q.id),q);changed=true;}
  if(changed)this.d.adapter.publishStateChanged(qs[0]!.projectId);
 }
 async syncClosed(p:string,onlyId?:string){const all=await this.queues(p),qs=onlyId?all.filter(q=>q.id===onlyId):all;if(!qs.length)return;await this.markClosed(qs,await this.d.nodes(p),await this.facts(p,qs),all.filter(q=>q.closedAt===undefined).length);}
 /** Per queue: prepare (host reads: tree nodes, outcome facts) → a KV-only
  * commit that applies them only if the queue record did not change meanwhile. */
 async maintainClosed(p:string,commit:(job:()=>Promise<void>)=>Promise<void>){
  for(const q of await this.queues(p)){
   if(this.closed)return;
   const nodes=await this.d.nodes(p),facts=await this.facts(p,[q]);
   await commit(async()=>{
    const all=await this.queues(p),current=all.find(x=>x.id===q.id);
    if(current&&JSON.stringify(current)===JSON.stringify(q))await this.markClosed([current],nodes,facts,all.filter(x=>x.closedAt===undefined).length);
   });
  }
 }
 /** The projects among `ids` with work a fill could advance (see `hasPendingWork`), for the catalog loop's recovery
  * passes on every tick: one queue listing for all of them, never one per project. An unreadable queue is logged
  * and skips only its project. Empty after dispose. */
 async pendingWork(ids:string[]):Promise<string[]>{
  const prefix=KV_KEYS.directionQueuePrefix,keys=await this.d.adapter.kvList(prefix),found:string[]=[];
  for(const p of ids){
   if(this.closed)return [];
   try{if(await this.scanPending(p,keys.filter(k=>k.startsWith(prefix+p+':'))))found.push(p);}catch(error){this.d.logError(error);}
  }
  return this.closed?[]:found;
 }
 /** Work a fill could advance: a queued item (not started, not cancelled, no item-scope refusal) or a claim
  * without an executor, which `probe` keeps reconciling. */
 async hasPendingWork(p:string):Promise<boolean>{return this.scanPending(p,await this.d.adapter.kvList(KV_KEYS.directionQueuePrefix+p+':'));}
 /** Unlike `queues`, it reads one row at a time with an event-loop turn before each (KV reads can be synchronous and
  * the listing includes closed history) and stops at the first row with pending work. */
 private async scanPending(p:string,keys:string[]):Promise<boolean>{
  for(const k of keys){
   await turnEventLoop();
   if(this.closed)return false; // dispose during the turn: drain does not wait on the rest of the history
   const q=await this.d.adapter.kvGet<DirectionQueue>(k);
   if(!q||q.schema!==1||q.projectId!==p||!Array.isArray(q.items)||q.items.length>100)throw Error('Unreadable direction queue');
   if(q.items.some(i=>i.start?!i.start.executorThreadId:i.cancelledAt===undefined&&(!i.refusal||i.refusal.scope==='project')))return true;
  }
  return false;
 }
 /** `hint`: a catalog pass snapshot for the next preparation only (consumed by it); it is used while its generation is current. */
 kick(p:string,hint?:CatalogSnapshot):void{
  if(this.closed)return;const old=this.pending.get(p);if(old){old.again=true;if(hint)old.hint=hint;return;}
  const entry:{again:boolean;hint?:CatalogSnapshot;work?:Promise<void>}={again:false,...(hint?{hint}:{})};this.pending.set(p,entry);
  const work=async()=>{for(;;){const hint=entry.hint;delete entry.hint;const result=await this.d.serial(p,()=>this.fillUnlocked(p,1),hint);if(this.closed||!entry.again&&!result.more)break;entry.again=false;}};
  entry.work=(this.d.maintenance?this.d.maintenance('queue:'+p,work):work()).catch(this.d.logError).finally(()=>{this.pending.delete(p);if(entry.again&&!this.closed)this.kick(p);});
 }
 async fill(p:string,commit:<T>(job:()=>Promise<T>)=>Promise<T>):Promise<PassResult>{
  const result:PassResult={started:[]};
  do{const unit=await commit(()=>this.fillUnlocked(p,1));result.started.push(...unit.started);if(unit.stopped)result.stopped=unit.stopped;if(!unit.more||this.closed)return result;}while(!this.closed);
  return result;
 }
 private async probe(p:string,qs:DirectionQueue[]){
  const starting=qs.flatMap(q=>q.items.filter(i=>i.start&&!i.start.executorThreadId).map(i=>({q,i})));
  if(!starting.length)return;
  // The adapter binds to the current coordinator and performs one complete listing for this pass.
  const result=await this.d.adapter.probeQueueClaims?.(p,await this.d.coordinator?.(p)??'',Math.min(...starting.map(({i})=>i.start!.claimedAt)))??{matches:{},complete:false};
  for(const {q,i} of starting){const start=i.start!;const found=result.matches[start.claimId];
   if(found){start.executorThreadId=found;delete start.unconfirmed;await this.save(q);}
   else if(!start.unconfirmed){start.unconfirmed={at:this.d.now(),why:result.complete?'absent':'unreadable'};await this.save(q);}
  }
 }
 async fillUnlocked(p:string,maxAttempts=Infinity):Promise<PassResult>{
  const result:PassResult={started:[]};if(this.closed)return result;
  try{await this.d.ready(p);if(!this.d.outcomes)throw Error('Outcome port is not wired; integration with 2a is required');}
  catch(e){return {...result,stopped:{scope:'project',code:'failed',message:e instanceof Error?e.message:'Project unavailable'}};}
  const qs=await this.queues(p);await this.probe(p,qs);
  const nodes=await this.d.nodes(p),facts=await this.facts(p,qs);const limit=await this.limit(p);
  await this.markClosed(qs,nodes,facts);
  let attempts=0;let occupied=projectQueues(qs,limit,false,nodes,facts).concurrency.occupied;
  while(occupied<limit&&!this.closed){let attempted=false;
   for(const q of qs){if(occupied>=limit||this.closed)break;const i=q.items.find(i=>itemStatus(i,i.start?.executorThreadId?nodes.get(i.start.executorThreadId):undefined,i.start?.executorThreadId?facts.get(i.start.executorThreadId):undefined)==='queued');if(!i)continue;
    if(attempts++>=maxAttempts)return {...result,more:true};
    attempted=true;i.start={claimId:randomUUID().replaceAll('-','').slice(0,8),claimedAt:this.d.now()};delete i.refusal;await this.save(q);
    const brief=await this.d.adapter.kvGet<{prompt:string}>(KV_KEYS.directionBriefPrefix+p+':'+i.id);
    if(this.closed){delete i.start;await this.save(q);return result;}
    const spawn:SpawnResult=brief?await this.d.spawn(p,i,brief.prompt,q.id):{kind:'refused',scope:'item',code:'failed',message:'Missing immutable brief'};
    if(spawn.kind==='started'){i.start.executorThreadId=spawn.child.id;nodes.set(spawn.child.id,{});occupied++;result.started.push({itemId:i.id,threadId:spawn.child.id});}
    else if(spawn.kind==='unknown-outcome'){i.start.unconfirmed={at:this.d.now(),why:'unreadable'};occupied++;await this.save(q);return {...result,stopped:{scope:'project',code:'unknown-outcome',message:spawn.message}};}
    else {delete i.start;i.refusal={scope:spawn.kind==='created-failed'?'created-failed':spawn.scope,code:spawn.kind==='created-failed'?'failed':spawn.code,message:spawn.message.slice(0,1000),at:this.d.now(),...(spawn.kind==='created-failed'?{threadId:spawn.threadId}:{})};
     await this.save(q);if(i.refusal.scope==='project')return {...result,stopped:i.refusal};continue;}
    await this.save(q);
   }if(!attempted)break;
  }this.d.adapter.publishStateChanged(p);return result;
 }
}
