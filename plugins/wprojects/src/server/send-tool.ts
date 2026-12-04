import {TOOL_NAMES,type ToolContext,type ToolResult,type ServerAdapter,type ProjectConfig} from '../types';
import {toolSchemas,refuse,type Protocol} from './protocol';
import {authorityFence} from './authority-fence';
import {classifySendError,errorFacts,type SendPhase,type SendWarning,type SendWarningPhase} from './send-result';
import type {SchedulingEvent} from './operation-scheduler';
import {waitForToolLock} from './tool-deadline';

type Host=Awaited<ReturnType<NonNullable<ServerAdapter['prepareHostWrite']>>>;
export interface SendAttempt {phase:SendPhase;target:string;direction:boolean;started?:number;}
interface Dependencies {
 protocol:Protocol;
 refund:(project:string,slot:number)=>Promise<void>;
 failure:(error:unknown,state:SendAttempt)=>Promise<ToolResult<Record<string,unknown>> & Record<string,unknown>>;
 warning:(error:unknown,target:string,phase:SendWarningPhase)=>string;
 now:()=>number;
 slow:(ms:number,target:string)=>void;
}
/** Receipt note when the target was inside an owner turn: what happens next, so nobody retypes or resends. */
const QUEUED_BEHIND_OWNER="The owner's turn is running in the target. Your message is queued behind it and is delivered when that turn ends. Nothing to resend; do not ask the owner to retype it.";
const fenced=()=>Object.assign(Error('target or Project chat changed before the send; nothing was sent, resend'),{notSent:true,code:'fenced'});
function guard(ctx:ToolContext){if(ctx.signal?.aborted)throw Object.assign(Error('Send aborted by the caller before the host call'),{name:'AbortError',notSent:true});}

/** Only claim/final own project state. Native lane, board preparation and host
 * receipt run in the caller's budget/snapshot context without scheduler keys. */
export class SendTool {
 private sendAdmissions=new Map<number,{started:number;waitMs:number;ownersAtWait:unknown}>();
 private sendWaiters=new Map<number,unknown>();
 private inflightReplies=new Map<string,symbol>();
 constructor(private deps:Dependencies){}
 observe(event:SchedulingEvent){
    if(event.label===TOOL_NAMES.send||event.label===TOOL_NAMES.send+':final'){
      if(event.phase==='wait')this.sendWaiters.set(event.jobId,event.ownerLabels??[]);
      if(event.phase==='admit'){this.sendAdmissions.set(event.jobId,{started:this.deps.now(),waitMs:event.ms,ownersAtWait:this.sendWaiters.get(event.jobId)??[]});this.sendWaiters.delete(event.jobId);}
      if(event.phase==='cancel')this.sendWaiters.delete(event.jobId);
      if(event.phase==='settle'){
        const start=this.sendAdmissions.get(event.jobId);this.sendAdmissions.delete(event.jobId);
        if(start){const holdMs=this.deps.now()-start.started;if(start.waitMs>=500||holdMs>=500)try{this.deps.protocol.adapter.deliveryLog?.('wprojects-hold '+JSON.stringify({label:event.label,keys:event.keys,priority:event.priority,waitMs:start.waitMs,holdMs,ownersAtWait:start.ownersAtWait}));}catch{/* Diagnostics cannot affect settlement. */}}
      }
    }
 }
 /** Prepare (host reads, no key) → claim (KV, brain, memory, fence) → effect
 * (host write, no key) → finalize (KV). `prepared` is the caller's authority
 * read and the fence snapshot taken before it. */
 async invoke(raw:unknown,ctx:ToolContext,host?:Host,prepared?:{snapshot:(threads:readonly string[])=>()=>boolean;config:ProjectConfig}){
  const {protocol:p}=this.deps,keys=[`project:${ctx.projectId}`];
  const state:SendAttempt={phase:'gate',target:'',direction:false};
  const attempt=Symbol('send'),warnings:SendWarning[]=[];
  let slot:number|undefined,replyId:string|undefined;
  const clear=()=>{if(replyId&&this.inflightReplies.get(replyId)===attempt)this.inflightReplies.delete(replyId);};
  const warn=async(phase:SendWarningPhase,step:()=>Promise<unknown>)=>{try{await step();}catch(error){
   const facts=errorFacts(error);let code=facts.code??facts.name;
   try{code=this.deps.warning(error,state.target,phase);}catch{/* Keep the receipt and warning even if logging fails. */}
   warnings.push({phase,code});
  }};
  const fresh=<T,>(job:()=>Promise<T>)=>p.adapter.commitScope?p.adapter.commitScope(job):p.adapter.outsideListingPass?p.adapter.outsideListingPass(job):job();
  try{
   const snapshot=prepared?.snapshot??authorityFence(p.adapter).snapshot(ctx.projectId);
   guard(ctx);
   const config=prepared?.config??await p.authorized(ctx,true,true);
   state.direction=ctx.threadId!==config.coordinatorThreadId;
   const parsed=toolSchemas.wprojects_send.safeParse(raw);
   if(!parsed.success)throw refuse('invalid-args','Invalid tool arguments');
   const a=parsed.data;
   if(state.direction&&a.threadId===ctx.threadId)throw refuse('not-descendant','Target must be one of your own helpers');
   const {thread:target,metadata:own}=await p.target(ctx,a.threadId,state.direction);
   state.phase='target';state.target=a.threadId;
   const metadata=own??await p.adapter.getMetadata(a.threadId);
   if(metadata.resolved===true||target.archivedAt!=null)throw refuse('resolved',`${target.parentThreadId===ctx.threadId?'Thread':'Subthread'} is resolved. Reopen first.`);
   const dispatch=async(step:()=>Promise<unknown>)=>{try{return await step();}catch(error){throw refuse('invalid-args',error instanceof Error?error.message:'Work dispatch refused');}};
   // Exclusivity is decided in the claim; this early answer only spares the host reads.
   if(a.replyToOutcomeId&&this.inflightReplies.has(a.replyToOutcomeId))throw refuse('conflict','Consultation reply already in progress');
   await dispatch(async()=>{
    if(a.replyToOutcomeId)await p.router.replyAssociation(ctx.threadId,a.threadId,a.replyToOutcomeId);
    else if(a.reworksOutcomeId)await p.router.prepareRework(ctx.threadId,a.threadId,a.reworksOutcomeId);
   });
   const accepted=await waitForToolLock((signal,admitted)=>p.scheduler.group({
    label:TOOL_NAMES.send,priority:'foreground',signal,
    claim:{keys,run:async()=>{
     admitted();
     const claim=async()=>{
      try{
       guard(ctx);
       // Authority is the preparation read plus this comparison: every
       // revocation (transition, replacement, reparent, disable, resolve,
       // archive, delete) bumps the fence that was captured before it.
       const current=await p.committedAuthority(ctx.projectId,config);
       let reply:{outcomeId:string;token:string}|undefined;
       if(a.replyToOutcomeId&&this.inflightReplies.has(a.replyToOutcomeId))throw refuse('conflict','Consultation reply already in progress');
       if(a.replyToOutcomeId){replyId=a.replyToOutcomeId;this.inflightReplies.set(replyId,attempt);reply=await dispatch(()=>p.router.reserveReply(ctx.threadId,a.threadId,replyId!)) as typeof reply;}
       state.phase='reserve';slot=await p.reserveSend(current);
       const fence=snapshot([a.threadId,ctx.threadId]);
       if(!fence())throw fenced();guard(ctx);
       return {a,reply,fence};
      }catch(error){try{if(slot!==undefined)await this.deps.refund(ctx.projectId,slot);}finally{clear();}throw error;}
     };
     return fresh(claim);
    }},
    effect:async({a,reply,fence})=>{
     // The host gate is a read: it runs before the send, never under a key.
     // The owner's live turn in the target is never steered or refused: the instruction queues behind it and is delivered when that turn ends.
     // A failed read is a not-sent gate failure, retryable.
     let behindOwner=false;
     state.phase='gate';try{guard(ctx);if(host)await fresh(()=>host.validate());behindOwner=!reply&&await p.router.ownerTurnOpen(a.threadId);}catch(error){clear();throw error;}
     state.phase='send';guard(ctx);state.started=this.deps.now();
     const run=()=>behindOwner?p.adapter.forwardToChild(a.threadId,a.text,ctx.threadId,reply,ctx.signal,fence,true):p.adapter.forwardToChild(a.threadId,a.text,ctx.threadId,reply,ctx.signal,fence);
     // A provably unsent reply frees its exclusivity before the response, so an
     // immediate resend is not refused; its claim still queues behind the refund.
     const accepted=await (host?host.run(run):run()).catch(error=>{if(classifySendError(state.phase,error)==='not-sent')clear();throw error;});
     try{this.deps.slow(this.deps.now()-state.started,a.threadId);}catch{/* Diagnostics cannot change accepted delivery. */}
     await warn('mark',()=>p.adapter.patchMetadata(a.threadId,{forwarded:true}));
     if(a.reworksOutcomeId)await warn('decision',()=>p.router.outcomes.decide(a.reworksOutcomeId!,'reworked',ctx.threadId));
     if(reply)await warn('reply',()=>p.router.finishReply(reply,a.replyDisposition));
     return {...accepted,behindOwner};
    },
    finalize:{keys,detached:{onError:error=>p.adapter.deliveryLog?.('wprojects-send-finalize '+JSON.stringify({phase:'finalize',...errorFacts(error)}))},run:async(_claim,result)=>{
     try{
      if(result.status==='rejected'&&slot!==undefined&&classifySendError(state.phase,result.reason)==='not-sent')await this.deps.refund(ctx.projectId,slot);
     }finally{clear();}
    }},
   }));
   const delivery=accepted?.delivery==='queued'?'queued':'sent';
   return {ok:true as const,threadId:state.target,delivery,...(delivery==='queued'&&accepted?.behindOwner?{note:QUEUED_BEHIND_OWNER}:{}),...(warnings.length?{warnings}:{})};
  }catch(error){return this.deps.failure(error,state);}
 }
}
