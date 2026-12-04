// Verified completion is a coordinator decision backed by current, bounded evidence.
// Receipt validation is not attestation. The caller must read the primary reports.
import {KV_KEYS,type ServerAdapter,type ThreadMetadata,type ToolContext} from '../types';
import type {BrainStore} from './brain';
import type {Router} from './router';
import type {DirectionQueueService} from './direction-queue';
import type {ResolutionService,RootPatch} from './resolution';
import {transitionKey} from './coordinator';
import {isDirection} from './direction-role';
import {ownerEpisodeOpen} from './outcomes';
import {readWorkOutcome} from './work-outcome-view';
import {isProgress} from './outcome-next';
import {auditKey,auditSchema,verificationSchema,hash,refusal,REOPEN_WINDOW_MS,activeVerifiedClose,type WorkBinding,type CloseAudit} from './verified-close-proof';
export {verificationSchema,activeVerifiedClose,auditKey} from './verified-close-proof';

/** Operation-local only: never cached across sweep calls or used by resolve. */
export interface VerificationReadContext {
 signal?: AbortSignal;
 graph: Awaited<ReturnType<ServerAdapter['threadGraph']>>;
 delivery: Awaited<ReturnType<Router['outcomeDelivery']['snapshot']>>;
 queues: Awaited<ReturnType<DirectionQueueService['queues']>>;
}
/** Bound host fan-out while preserving input order, including the first refusal. */
export async function orderedReads<T,R>(items:readonly T[],limit:number,read:(item:T)=>Promise<R>):Promise<R[]> {
 if(limit===1){const out:R[]=[];for(const item of items)out.push(await read(item));return out;}
 const results:PromiseSettledResult<R>[]=new Array(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
  while(next<items.length){const index=next++;try{results[index]={status:'fulfilled',value:await read(items[index]!) };}catch(reason){results[index]={status:'rejected',reason};}}
 }));
 return results.map(r=>{if(r.status==='rejected')throw r.reason;return r.value;});
}
interface Deps {adapter:ServerAdapter;brain:BrainStore;router:Router;queues:DirectionQueueService;resolution:ResolutionService;now:()=>number}
export class VerifiedClose {
 private ownerEpoch=0;
 constructor(private d:Deps){}
 /** Synchronous invalidation in the owner-input hook, independent of the mutation queue. */
 noteOwnerActivity(){this.ownerEpoch++;}
 private async authority(ctx:ToolContext){
  if(!this.d.brain.isEnabled(ctx.projectId))refusal('project disabled');
  const c=await this.d.brain.read(ctx.projectId,false);
  if(c.coordinatorThreadId!==ctx.threadId||await this.d.adapter.kvGet(transitionKey(ctx.projectId)))refusal('current coordinator required');
  return c;
 }
 /** Shared source binding for sweep and resolve; no ready-card DTO or persisted status. */
 async sharedContext(projectId:string):Promise<VerificationReadContext>{
  const [graph,delivery,queues]=await Promise.all([this.d.adapter.threadGraph(projectId),this.d.router.outcomeDelivery.snapshot(projectId),this.d.queues.queues(projectId)]);
  return {graph,delivery,queues};
 }
 async inspect(ctx:ToolContext,id:string,operationId?:string,shared?:VerificationReadContext){
  const check=()=>shared?.signal?.throwIfAborted();
  check();
  const {adapter:a,router}=this.d,c=await this.authority(ctx);
  check();
  if(!a.workOutcomes)refusal('work facts unavailable');
  const {thread,config}=await this.d.resolution.member(id,ctx.projectId,ctx.threadId);
  check();
  const rootMeta=await a.getMetadata(id);check();
  const cutover=await a.kvGet<{at:number}>(KV_KEYS.directionCutover);check();
  if(!isDirection(thread,rootMeta)||!cutover||thread.createdAt===undefined||thread.createdAt<cutover.at)refusal('eligible post-cutover direction required');
  const graph=shared?.graph??await a.threadGraph(ctx.projectId),ids=[id],seen=new Set(ids);
  for(let i=0;i<ids.length;i++)for(const row of graph)if(row.projectId===ctx.projectId&&row.parentThreadId===ids[i]&&!seen.has(row.id)){seen.add(row.id);ids.push(row.id);}
  check();
  if(ids.length>200)refusal('subtree exceeds 200-member operation bound');
  const delivery=shared?.delivery??await router.outcomeDelivery.snapshot(ctx.projectId);
  const prior=operationId?auditSchema.safeParse(await a.kvGet(auditKey(ctx.projectId,operationId))).data:undefined;
  const queues=shared?.queues??await this.d.queues.queues(ctx.projectId); // unavailable queue facts fail closed
  const starting=new Set(queues.flatMap(q=>q.items.filter(i=>i.start&&!i.start.executorThreadId).map(i=>i.start!.claimId)));
  const members=await orderedReads(ids,shared?6:1,async memberId=>{
   check();
   const t=await a.getThread(memberId);check();
   const root=await a.rootThread(memberId);check();
   const m=await a.getMetadata(memberId);check();
   if(!root||root.projectId!==ctx.projectId||typeof root.pinned!=='boolean')refusal('thread facts unavailable');
   if(!t||t.projectId!==ctx.projectId||memberId===id&&t.parentThreadId!==ctx.threadId||memberId!==id&&!seen.has(t.parentThreadId??''))refusal('subtree identity changed');
   if(m.coordinatorThreadId!==ctx.threadId||!m.projectChild)refusal('unmanaged subtree member');
   const [signals,requests,work,host,route]=await Promise.all([a.idleSignals(memberId),a.pendingRequests(memberId),readWorkOutcome(a.workOutcomes!,ctx.projectId,memberId),a.outcomeHost(memberId),router.view(t,m,delivery)]);
   check();
   const own=!!operationId&&m.verifiedCloseId===operationId&&m.closeReason==='quiet'&&m.closedAt!==undefined;
   if(own&&(!prior||prior.operationId!==operationId||prior.closedAt!==m.closedAt))refusal('missing active audit intent');
   const live=t.archivedAt==null;
   if(memberId===id&&(!live||m.resolved&&!own))refusal('target is already closed');
   if(m.reopenPending)refusal('reopening in progress');
   if(live){
    if(['active','starting','stopping','pending'].includes(t.status)||signals.busy||signals.pending||requests.length||work.running)refusal('subtree is busy or awaiting input');
    if(signals.queuedWork===undefined||typeof signals.backgroundRunning!=='boolean')refusal('work facts incomplete');
    if(signals.queuedWork!=='none'||signals.backgroundRunning||route.retrying||route.sendAt!==undefined)refusal('queued, scheduled or background work');
    if(root!.pinned||m.directionQueue&&starting.has(m.directionQueue.claimId))refusal('pinned or executor starting');
    if(work.outcome?.kind==='question'||(await router.outcomes.consultations(ctx.projectId,memberId)).total>0)refusal('unanswered question');
    if(delivery.view(memberId).queued||delivery.view(memberId).deliveryFailed||route.deliveryDeferred)refusal('undelivered outcome');
    // The same causal episode rule decides whether a coordinator message queues behind the owner's turn.
    if(await ownerEpisodeOpen(router.outcomes,ctx.projectId,memberId,host))refusal('owner-conversation-active');
   }
   return {id:memberId,parentId:t.parentThreadId,meta:m,archived:!live,work,epoch:{id:memberId,parentId:t.parentThreadId,reopenedAt:(own?prior?.members.find(r=>r.id===memberId)?.reopenedAt:m.reopenedAt)??null,latestWorkTurn:work.latestWorkTurn??null,outcomeId:work.outcome?.outcomeId??null,owner:host.ownerEpisode??null,attentionAt:t.latestAttentionAt??null}};
  });
  check();
  const result=members[0]!.work;
  if(result.running||result.state!=='outcome'||result.outcome?.kind!=='result'||isProgress(result.outcome)||!result.latestWorkTurn)refusal('current terminal result required');
  const binding={outcomeId:result.outcome!.outcomeId,latestWorkTurn:result.latestWorkTurn!,revision:hash(members.map(m=>m.epoch).sort((a,b)=>a.id.localeCompare(b.id)))};
  // Recheck current caller config after all asynchronous fact reads.
  await this.authority(ctx);
  return {binding,members,config:c??config};
 }
 async binding(ctx:ToolContext,id:string,shared?:VerificationReadContext):Promise<WorkBinding>{return (await this.inspect(ctx,id,undefined,shared)).binding;}
 /** `custody`: writes the close-custody record right before the root mark (after every check) and returns the root pointer (coordinator close). */
 async close(ctx:ToolContext,id:string,raw:unknown,custody?:(closedAt:number,operationId:string)=>Promise<RootPatch>){
  const proof=verificationSchema.parse(raw),operationId=hash({caller:ctx.threadId,target:id,proof}),key=auditKey(ctx.projectId,operationId),a=this.d.adapter;
  const startEpoch=this.ownerEpoch;
  const check=async()=>{
   const snapshot=await this.inspect(ctx,id,operationId);
   if(hash(snapshot.binding)!==hash({outcomeId:proof.outcomeId,latestWorkTurn:proof.latestWorkTurn,revision:proof.revision}))refusal('result or work revision changed');
   if(proof.waiver)refusal('waiver is retired; omit review to close on your own judgment');
   let verifier,vm;
   // Review is optional; when supplied it must still be an independent managed verifier of this coordinator.
   if(proof.review){
    verifier=await a.getThread(proof.review.threadId);vm=verifier&&await a.getMetadata(verifier.id);
    if(!verifier||verifier.projectId!==ctx.projectId||verifier.id===id||verifier.id===ctx.threadId||!vm?.projectChild||vm.coordinatorThreadId!==ctx.threadId||!await a.isDescendant(verifier.id,ctx.threadId))refusal('independent managed verifier required');
   }
   if(this.ownerEpoch!==startEpoch)refusal('owner activity during close');
   return {...snapshot,verifier,vm};
  };
  const initial=await check(),{verifier,vm}=initial;
  const stored=await a.kvGet(key),parsed=stored===undefined?undefined:auditSchema.parse(stored);
  const audit:CloseAudit=parsed??{version:1,kind:'verified',operationId,projectId:ctx.projectId,threadId:id,callerId:ctx.threadId,createdAt:this.d.now(),closedAt:this.d.now(),verification:proof,...(verifier?{verifier:{id:verifier.id,...(vm?.role?{role:vm.role}:{}),...(vm?.profileId?{profileId:vm.profileId}:{})}}:{}),members:initial.members.map(m=>({id:m.id,state:m.archived||m.meta.resolved&&m.meta.verifiedCloseId!==operationId?'skipped':'pending',...(m.meta.reopenedAt!==undefined?{reopenedAt:m.meta.reopenedAt}:{})})),status:'intent'};
  if(parsed&&(parsed.operationId!==operationId||parsed.threadId!==id||parsed.projectId!==ctx.projectId||hash(parsed.verification)!==hash(proof)))refusal('audit identity mismatch');
  // Reconcile a lost metadata response or final audit write from the durable intent.
  for(const member of initial.members){const receipt=audit.members.find(m=>m.id===member.id);if(!receipt)refusal('subtree changed');if(member.meta.resolved&&member.meta.verifiedCloseId===operationId){if(member.meta.closedAt!==audit.closedAt)refusal('close timestamp changed');receipt!.state='closed';receipt!.closedAt=audit.closedAt;}}
  await a.kvSet(key,audit); // intent failure must produce no effects
  try{
   await this.d.resolution.set(id,true,ctx.projectId,ctx.threadId,'tool',{closeReason:'quiet',closedAt:audit.closedAt,verifiedCloseId:operationId},{
    beforeWrite:async()=>{await check();},
    written:memberId=>{const r=audit.members.find(m=>m.id===memberId)!;r.state='closed';r.closedAt=audit.closedAt;},
   },custody&&(()=>custody(audit.closedAt,operationId)));
   await check();
   audit.status='complete';delete audit.error;
  }catch{
   audit.status='partial';audit.error='Close interrupted; inspect member receipts and current work before retrying';
   // The host may have accepted the write before its response failed. Read back each binding.
   for(const r of audit.members){try{const m=await a.getMetadata(r.id);if(m.resolved&&m.verifiedCloseId===operationId&&m.closedAt===audit.closedAt){r.state='closed';r.closedAt=audit.closedAt;}}catch{/* retain honest unknown/pending */}}
  }
  try{await a.kvSet(key,audit);}catch{return {ok:false,status:'pending-finalization',operationId,auditKey:key,members:audit.members};}
  return {ok:audit.status==='complete',status:audit.status,operationId,auditKey:key,members:audit.members};
 }
 /** Background reopen exception (coordinator-reopen-waiver): the operation id of the active verified close when `id` is a direction of this coordinator verified-closed inside the window, else undefined. Facts come from durable metadata and the audit, read fresh by the caller inside the write lock. */
 async recentVerifiedClose(ctx:ToolContext,id:string):Promise<string|undefined>{
  await this.authority(ctx);
  const {thread}=await this.d.resolution.member(id,ctx.projectId,ctx.threadId),meta=await this.d.adapter.getMetadata(id);
  if(!isDirection(thread,meta)||meta.coordinatorThreadId!==ctx.threadId||thread.archivedAt!=null)return;
  const operationId=await activeVerifiedClose(k=>this.d.adapter.kvGet(k),ctx.projectId,id,meta);
  const age=meta.closedAt===undefined?undefined:this.d.now()-meta.closedAt;
  return operationId&&age!==undefined&&age>=0&&age<=REOPEN_WINDOW_MS?operationId:undefined;
 }
 /** Records (or, with `undo`, withdraws) the autonomous reopen on the verified-close audit, so it stays distinguishable from an owner-instructed one. */
 async noteRecentReopen(ctx:ToolContext,operationId:string,reason:string|undefined):Promise<void>{
  const key=auditKey(ctx.projectId,operationId),audit=auditSchema.parse(await this.d.adapter.kvGet(key));
  // Withdraw only while the close still stands: once the reopen has landed, a later failure (a notification) must not erase its record.
  if(reason===undefined){const m=await this.d.adapter.getMetadata(audit.threadId);if(!(m.resolved&&m.verifiedCloseId===operationId))return;}
  if(reason===undefined)delete audit.reopened;else audit.reopened={at:this.d.now(),by:'coordinator-recent',callerId:ctx.threadId,reason};
  await this.d.adapter.kvSet(key,audit);
 }
}
