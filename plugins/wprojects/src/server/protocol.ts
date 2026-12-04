import {SendTool} from './send-tool';
import { rhythmPost } from "./rhythm-post";
import {disposalPhase} from './lifecycle-timing';
import { SpawnTool } from './spawn-tool';
import { outcomeSource } from './outcomes';
import {readTasksBoard,compactTasksBoard} from './tasks-board-read';
import {threadGraph} from '../app/thread-plans';

import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import { readStatus } from './read-status';
import { VerifiedClose } from "./verified-close";
import { verificationSchema } from "./verified-close-proof";
import { spawnFailureMessage } from "./spawn-error";
import { toolPhase, toolStage, waitForToolLock, toolScheduling, toolSignal } from './tool-deadline';
import { Maintenance } from './maintenance';
import { OperationScheduler, type OperationPriority } from './operation-scheduler';
import { CloseSweepHost } from "./close-sweep-facts";
import { closeTimings } from "./close-sweep";
import { sweepArgs, sweepView } from "./close-sweep-view";
import { discoverArchive } from './safe-archive';
import { archiveReadPort } from './safe-archive-facts';
import {DirectionQueueService,QueueValidationError,queueToolParameters,queueToolSchema,type SpawnResult} from './direction-queue';
import type {ProfilesView} from '../profiles-types';
import type {CatalogSignal,SpawnArgs,ThreadMetadata} from '../types';
import { restartEnvelope } from "./service-events";
import { Router, type PreparedOutcome } from "./router";
import { wakeSchema } from "./wake-schema";
import { checkRemember, InboxFull, writeProposal } from "./memory-inbox";
import { RpcRefusal } from './rpc-refusal';
import { threadRow } from './thread-row';
import { classifySendError, errorFacts, type SendPhase, type SendWarningPhase } from "./send-result";
import { DEFAULT_SPAWNS_PER_WINDOW, nextWindowSlot } from "./rate-window";
import { ResolutionService, ResolutionRefusal, type ResolutionGuard, type RootWrite } from "./resolution";
import { checkView, closeView, custodyOverrideSchema, custodyRecord, custodyRecordId, decideClose, namedThreads, portUnavailable, receiptSchema, screenshotPaths, subtreeOf, type CloseCustody, type CustodyReport, type Receipt, type ThreadFact } from "./close-custody";
import { SendLane } from "./send-lane";
import { z } from "zod";
import { FileValidationError } from "./file-errors";
import type { OnceDeliveryService } from "./once-delivery";
import {outcomeSchema} from "./outcomes";
import { OwnerTurnLatch } from "./owner-turn";
import { Rotation } from "./rotation";
import { completionSignal, INVALID_SENDER, KV_KEYS, REPORT_MAX_CHARS, TOOL_NAMES, type ChildIdleEvent, type ProjectConfig, type ProjectCounters, type RefusalCode, type ResolverKind, type ServerAdapter, type ThreadRow, type ToolContext, type ToolName, type ToolResult } from "../types";
import { BrainStore, BrainValidationError } from "./brain";
import { catalogSnapshot, refusalProposal } from "./catalog";
import { transitionKey, reconcileCoordinatorLabel } from "./coordinator";
import { authorityFence } from "./authority-fence";
import { isDirection, isHelper } from "./direction-role";
import { usableIds, type CatalogSnapshot } from "./profiles";
import type { ProfilesStore } from "./legacy-profiles-fixture";
import { CatalogLoop } from "./catalog-loop";
import { choices, resolveChoice, TransientProfileError, UnavailableProfileError } from "./profiles-choice";
import { CATALOG_NOT_ADOPTED, ModelsCatalog, type CoordinatorMethod, type Mutation } from "./catalog-contract";

interface PreparedCustody {report:CustodyReport;close:CloseCustody;receipt:Receipt}
const RECEIPT_REQUIRED='A coordinator close needs receipt: {items:[{item, seen:{screenshot:<absolute path>}|{ownerMessage:"<threadId>#msg=<n>"}|{notVisible:<why>}, owner:<open threadId>}]} or {none:<why nothing shipped>}. Run check:true first; name custody:[{ref, owner:<threadId>|falsePositive:true, reason}] for each live reference you keep.';
export const toolSchemas = {
  wprojects_outcome: outcomeSchema,
  wprojects_decide: z.object({outcomeId:z.string().min(1),decision:z.enum(['noted','asked-owner']),note:z.string().trim().min(1).max(300)}).strict(),
  wprojects_queue: queueToolSchema,
  wprojects_sweep: sweepArgs,
  wprojects_wake: wakeSchema,
  // Length and credential checks live in the handler so a refused text gets the explaining answer, not a host validation error.
  wprojects_remember: z.object({ text: z.string() }).strict(),
  wprojects_profiles: z.object({}).strict(),
  wprojects_profile_fork: z.object({ id: z.string().min(1) }).strict(),
  wprojects_profile_revert: z.object({ id: z.string().min(1) }).strict(),
  wprojects_profile_promote: z.object({ id: z.string().min(1) }).strict(),
  wprojects_apply_pack: z.object({ pack: z.string().min(1).max(64) }).strict(),
  wprojects_spawn: z.object({ serviceTier: z.string().min(1).optional(), profile: z.string().min(1).optional(), role: z.string().min(1).max(200), prompt: z.string().min(1).max(32000), title: z.string().max(200).optional(), providerId: z.string().min(1).optional(), model: z.string().min(1).optional(), effort: z.string().min(1).optional(), permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(), baseBranch: z.string().min(1).optional(), direction: z.string().min(1).optional() }).strict(),
  wprojects_send: z.object({ threadId: z.string().min(1), text: z.string().min(1).max(32000), replyToOutcomeId:z.string().min(1).optional(), reworksOutcomeId:z.string().min(1).optional(), replyDisposition:z.enum(['answered','owner-required']).optional() }).strict().refine(a=>!a.reworksOutcomeId||(!a.replyToOutcomeId&&!a.replyDisposition),{message:'Rework cannot be a consultation reply'}).refine(a=>!a.replyDisposition||!!a.replyToOutcomeId,{message:'replyDisposition requires replyToOutcomeId'}),
  wprojects_report: z.object({ threadId: z.string().min(1), consultationCursor: z.string().max(400).optional(), undecidedCursor:z.string().max(2000).regex(/^\d+\/.+$/).refine(v=>Number.isFinite(Number(v.split('/',1)[0]))).optional(), compact:z.boolean().optional() }).strict(),
  wprojects_resolve: z.object({ threadId: z.string().min(1), resolved: z.boolean().optional(), verification: verificationSchema.optional(), reason: z.string().trim().min(1).max(400).optional(), check: z.boolean().optional(), custody: z.array(custodyOverrideSchema).max(50).optional(), receipt: receiptSchema.optional() }).strict().refine(a=>a.verification===undefined||a.resolved!==false,{message:"Verification is for closure only"}).refine(a=>a.reason===undefined||a.resolved===false,{message:"reason is for reopening only"})
    .refine(a=>!a.check||a.resolved===undefined&&a.verification===undefined&&a.reason===undefined&&a.custody===undefined&&a.receipt===undefined,{message:"check:true is read-only: pass it with threadId only"}).refine(a=>a.resolved!==false||a.custody===undefined&&a.receipt===undefined,{message:"custody and receipt are for closure only"}),
  wprojects_pause: z.object({}).strict(), wprojects_resume: z.object({}).strict(),
  wprojects_restart: z.object({ handoff: z.string().min(1).optional(), text: z.string().min(1).max(32000).optional() }).strict(),
  // Bounds are checked by the handler so an empty or oversize post gets the explaining refusal, not a host validation error.
  wprojects_post: z.object({ text: z.string() }).strict(),
};
/** What bb registers for each tool: MCP needs a root `type: "object"` input schema (see `queueToolParameters`), so every entry
 * must be a zod object; handlers still parse `toolSchemas`. */
export const toolParameters = { ...toolSchemas, wprojects_queue: queueToolParameters } satisfies Record<ToolName, z.ZodObject<any, any>>;
export const POST_MAX_CHARS = 4000;
class Refusal extends Error {
  constructor(readonly code: RefusalCode, message: string) { super(message); }
}
export const refuse = (code: RefusalCode, message: string): never => { throw new Refusal(code, message); };
/** A step this long is worth a log line; the plugin has no other timing record. */
const SLOW_MS = 10_000;
const RECENT_INPUTS = 5;
const countersSchema = z.object({ spawnsUsed: z.number().int().nonnegative(), spawnTimes: z.array(z.number().nonnegative()).max(10000).optional(), sendTimes: z.array(z.number().nonnegative()).max(10000).optional(), reportsSent: z.number().default(0).transform(() => 0) });
// Shared task marker for creation, grouped dispatch gating and recovery; standing rules live in the skill.
export const coordinatorPrompt = "Wait for an owner task. If profiles are implicit, offer the owner pack setup in Models first.";

export function restartPrompt(config: ProjectConfig, text = coordinatorPrompt): string {
  return text + (config.coordinator.language ? `\nReply in ${config.coordinator.language}.` : "");
}

export const OWNER_TURN_REOPEN = "Reopen only when the owner asks in this turn, or supply a reason for a verified close within the last 7 days; this turn did not come from the owner.";

export class Protocol {
  readonly scheduler = new OperationScheduler(event=>{
    toolScheduling(event);
    this.sendTool.observe(event);
    if(event.phase==='cancel'&&event.ownerDetails?.length)this.adapter.deliveryLog?.('wprojects-queue-refusal '+JSON.stringify({label:event.label,keys:[...new Set(event.keys.map(key=>key.split(':')[0]!))],waitMs:event.ms,owners:event.ownerDetails}));
  });
  private readonly sendTool = new SendTool({protocol:this,
    refund:(project,slot)=>this.releaseSend(project,slot),
    failure:(error,s)=>this.sendFailure(error,this.typedFailure(error),s.phase,s.target,s.direction,s.started),
    warning:(error,target,phase)=>{this.logFailure(TOOL_NAMES.send,error,target,phase);const facts=errorFacts(error);return facts.code??facts.name;},
    now:()=>this.now(),slow:(ms,target)=>{if(ms>=SLOW_MS)this.logError(new Error(`${TOOL_NAMES.send} slow host call ${ms} ms thread=${target}`));},
  });
  private closing = false;
  readonly maintenance = new Maintenance();
  readonly queues: DirectionQueueService;
  readonly router: Router;
  readonly resolution: ResolutionService;
  readonly verifiedClose: VerifiedClose;
  /** close-and-sweep: the persisted-state read behind `wprojects_sweep` and the daily pass. */
  readonly closeSweep: CloseSweepHost;
  /** Registered from the shell's canonical preferences reader; unknown means Never. */
  archiveRootDays:()=>Promise<number|'never'>=async()=>'never';
  /** Synthetic legacy catalog exposed only by modelsProtocol fixtures. Never instantiated at runtime. */
  declare readonly profiles: ProfilesStore;
  /** The catalog: the Models plugin's models.v1 contract. Frozen files are never written by WProjects. */
  readonly models: ModelsCatalog;
  /** Catalog signals and the recovery tick (`catalog-loop.ts`); entry `register.ts` through `catalogSignal`. */
  readonly catalog: CatalogLoop;
  private readonly spawning: SpawnTool;
  /** Fed by the dispatch hook and `thread.idle` in `register.ts`; read by the reopen gate in `invoke`. */
  readonly ownerTurn: OwnerTurnLatch;
  readonly rotation: Rotation;
  constructor(readonly adapter: ServerAdapter, readonly brain: BrainStore, private output: (id: string) => Promise<string | null>, private now: () => number = () => Date.now(), private logError: (error: unknown) => void = () => {}, private once?: OnceDeliveryService) {
    this.resolution = new ResolutionService(adapter, brain, logError);
    this.ownerTurn = new OwnerTurnLatch(now);
    this.router = new Router(adapter, brain, now, logError, (projectId,job,label,threadId) => threadId ? this.write([`project:${projectId}`,`thread:${threadId}`],job,label,'maintenance') : this.mutate(projectId,job,label,'maintenance'), undefined, once,
      (key,job)=>this.maintenance.run(key,job),this.scheduler);
    this.resolution.onResolved=(projectId,threadId,by)=>this.router.outcomes.closeUndecided(projectId,threadId,by);
    this.router.stale.schedule=(key,job)=>this.maintenance.run(key,job);
    this.rotation = new Rotation({ adapter, brain, router: this.router, ownerTurn: this.ownerTurn, now, logError, queues:p=>this.queues.queues(p), scheduler:this.scheduler, closing:()=>this.closing });
    this.ownerTurn.onThreadActivity = id => this.rotation.noteThreadActivity(id);
    this.ownerTurn.onOwnerActivity = id => { this.rotation.noteOwnerActivity(id); this.verifiedClose.noteOwnerActivity(); };
    this.models = new ModelsCatalog(() => adapter.models);

    this.spawning = new SpawnTool({adapter,brain,scheduler:this.scheduler,now:this.now,logError:this.logError,
      windowCounters:c=>this.windowCounters(c),counters:p=>this.counters(p),directionTarget:(ctx,id)=>this.directionTarget(ctx,id),refuse,
      typedFailure:e=>this.typedFailure(e)});
    this.queues = new DirectionQueueService({adapter,outcomes:adapter.workOutcomes,now,logError,maintenance:(key,job)=>this.maintenance.run(key,job),serial:(projectId,job,hint)=>this.profileWrite(projectId,job,'direction-queue','maintenance',true,hint),
      ready:async p=>{const c=await this.projectReady(p);if(c.paused)refuse('paused','Spawning is paused');if((await this.models.read(c)).implicit)refuse('setup-required','Explicit profiles are required');},
      coordinator:async p=>(await this.brain.read(p,false)).coordinatorThreadId!,
      nodes:async p=>{const graph=await adapter.threadGraph(p);const meta=await adapter.metadataBatch(graph.map(t=>t.id));return new Map(graph.map(t=>[t.id,{resolved:meta[t.id]?.resolved,archived:(t as {archivedAt?:number}).archivedAt!=null}]));},
      spawn:async(p,item,prompt,queueId)=>{const c=await this.projectReady(p);let profiles:ProfilesView;
        // A catalog the queue cannot read or Models has not adopted waits (project scope), as any transient refusal.
        try{profiles=await this.models.spawnView(c,{...item,prompt});}catch(error){if(error instanceof TransientProfileError)return {kind:'refused',scope:'project',code:'failed',message:error.message};throw error;}
        if(profiles.profiles.find(r=>r.id===item.profile)?.explicitOnly)return {kind:'refused',scope:'item',code:'invalid-args',message:'Queue profiles cannot be explicitOnly'};
        return this.spawnManaged(c,profiles,{...item,prompt},{projectId:p,threadId:c.coordinatorThreadId!,signal:toolSignal()},undefined,{queueId,itemId:item.id,claimId:item.start!.claimId});},
    });
    this.catalog = new CatalogLoop({enabled:()=>this.brain.enabledIds(),read:async()=>{const views:Record<string,string>={};for(const id of this.brain.enabledIds()){const {providers,version,...view}=await this.models.read(await this.brain.read(id,false));views[id]=JSON.stringify(view);}return {generation:0,providers:[],key:JSON.stringify(views),views};},
      publish:id=>this.adapter.publishStateChanged(id),pending:ids=>this.queues.pendingWork(ids),kick:(id)=>this.queues.kick(id),
      run:(key,job)=>this.maintenance.run(key,job),isUnload:error=>this.maintenance.isUnload(error),logError,
      adopt:()=>this.models.adoptIfNeeded(),revision:()=>this.models.sourceVersion()});
    this.catalog.start();
    // Design D4: adopt at startup; the catalog triggers and a refused spawn retry while Models is not adopted.
    void this.maintenance.run('catalog-adopt',()=>this.models.adoptIfNeeded()).catch(()=>{});
    this.verifiedClose = new VerifiedClose({adapter,brain,router:this.router,queues:this.queues,resolution:this.resolution,now});
    this.closeSweep = new CloseSweepHost({adapter,brain,router:this.router,queues:this.queues,binding:(projectId,threadId,id,shared)=>this.verifiedClose.binding({projectId,threadId},id,shared),bindingContext:projectId=>this.verifiedClose.sharedContext(projectId),now,logError});
  }
  /** Resource ownership is explicit. The work promise, not its caller's timeout,
   * owns the keys. Each admitted commit exits any inherited listing pass. */
  async write<T>(keys:readonly string[],run:(release:(keys:readonly string[])=>void)=>Promise<T>,label='mutation',priority:OperationPriority='foreground'):Promise<T>{
    const queuedAt=this.now(),ownersAtWait=this.scheduler.owners(keys);
    const enqueue=()=>waitForToolLock((signal,admitted)=>this.scheduler.run(keys,async release=>{
      admitted();
      const started=this.now(),waitMs=started-queuedAt;
      const fresh=()=>this.adapter.commitScope?this.adapter.commitScope(()=>run(release)):this.adapter.outsideListingPass?this.adapter.outsideListingPass(()=>run(release)):run(release);
      try{return await fresh();}finally{const held=this.now()-started;
        if(waitMs>=500||held>=500)try{this.adapter.deliveryLog?.(`wprojects-hold ${JSON.stringify({label,keys,priority,waitMs,holdMs:held,ownersAtWait})}`);}catch{/* Diagnostics cannot affect settlement. */}
        if(held>=SLOW_MS)this.logError(new Error(`${label} held the queue ${held} ms resource=${keys.join(',')}`));}
    },{label,priority,signal}));
    return priority==='maintenance'?this.maintenance.scope(enqueue):enqueue();
  }
  observe<T>(read:()=>Promise<T>):Promise<T>{
    if(this.closing)return Promise.reject(new RpcRefusal('conflict','WProjects is unloading'));
    const observe=this.adapter.displayObservation??this.adapter.archiveObservation;
    return observe?observe(read):read();
  }
  async mutateThread<T>(threadId:string,run:()=>Promise<T>,label='thread-mutation',priority:OperationPriority='foreground'):Promise<T>{
    const resolve=async()=>{const thread=await threadRow(this.adapter,threadId);if(!thread)throw new RpcRefusal('not_found','Thread unavailable');
    return this.write([`project:${thread.projectId}`,`thread:${threadId}`],run,label,priority);};
    return priority==='maintenance'?this.maintenance.scope(resolve):resolve();
  }
  /** Effects that conflict only with the same thread (an outcome, a wake, a child's idle step) own `thread:<id>`,
   * never the project: unrelated project work, however long, cannot delay them. Anything that also needs
   * project-wide state takes both keys (`mutateThread`) or the project key alone (`mutate`). */
  threadWrite<T>(threadId:string,run:()=>Promise<T>,label='thread-write',priority:OperationPriority='foreground'):Promise<T>{
    return this.write([`thread:${threadId}`],run,label,priority);
  }
  mutate<T>(projectId:string,run:()=>Promise<T>,label='mutation',priority:OperationPriority='foreground'):Promise<T>{
    return this.write([`project:${projectId}`],run,label,priority);
  }
  /** Entry of host catalog/config hints; ignored once unloading. */
  catalogSignal(kind:CatalogSignal):void{if(!this.closing)void this.catalog.signal(kind);}
  /** False once unloading: the adapter stops its host lookups. */
  catalogOpen():boolean{return !this.closing;}
  /** Queue and host preparation happen outside the project owner; the commit checks task defaults and queue versions.
   * Legacy catalog hints are ignored: Models owns every provider verdict. */
  async profileWrite<T>(id:string,run:()=>Promise<T>,label='profile-write',priority:OperationPriority='foreground',releaseCatalog=false,hint?:CatalogSnapshot):Promise<T>{
    const prepare=async()=>{
      if(!this.brain.isEnabled(id))throw new RpcRefusal('forbidden','WProjects is off for this project');
      const config=await this.brain.read(id,false);
      const queues=releaseCatalog?await this.queues.queues(id):undefined;
      const queueVersion=queues?JSON.stringify(queues.map(q=>[q.id,q.version])):undefined;
      // Whether queued work may spawn is the Models catalog's verdict (an applied pack lives there, not in the files); an
      // unreadable catalog prepares the host anyway and the spawn refuses transiently.
      const view=releaseCatalog?await this.models.read(config).catch(()=>undefined):undefined;
      const maySpawn=queues?.some(q=>q.items.some(i=>!i.start&&i.cancelledAt===undefined&&(!i.refusal||i.refusal.scope==='project')));
      const host=releaseCatalog&&maySpawn&&!config.paused&&!view?.implicit&&!view?.schemaErrors?.length&&config.coordinatorThreadId?await this.adapter.prepareHostWrite?.(id,config.coordinatorThreadId,true):undefined;
      return this.write([`project:${id}`,'global-profiles'],async release=>{
        if(!this.brain.isEnabled(id))throw new RpcRefusal('forbidden','WProjects is off for this project');
        const current=await this.brain.read(id,false);
        if(JSON.stringify(config.threads)!==JSON.stringify(current.threads))throw new RpcRefusal('conflict','Catalog changed during preparation. Reload before saving.');
        if(queueVersion!==undefined&&queueVersion!==JSON.stringify((await this.queues.queues(id)).map(q=>[q.id,q.version])))throw new RpcRefusal('conflict','Queue changed during preparation');
        if(host){if(current.coordinatorThreadId!==config.coordinatorThreadId)throw new RpcRefusal('conflict','Project chat changed during preparation');await host.validate();}
        if(releaseCatalog)release(['global-profiles']);
        return host?host.run(run):run();
      },label,priority);
    };
    return priority==='maintenance'?this.maintenance.scope(prepare):prepare();
  }

  async catalogWrite<T>(id:string,run:()=>Promise<T>,label='catalog-write'):Promise<T>{
    const providers=await this.adapter.providerCatalog(id);
    return this.mutate(id,()=>this.adapter.withProviderCatalog?this.adapter.withProviderCatalog(id,providers,run):run(),label);
  }
  private readonly resolutions = new SendLane();
  /** Resolve, reopen and verified close (tool and owner RPC). The claim owns
   * `project:`+`thread:` only to compare authority; subtree reads and marks
   * run after it, unkeyed, one at a time per target (in-memory lane). Dispose
   * waits for the open group. A resolve (`revoke`) revokes the root in the
   * commit, before any subtree read: from then on every send, spawn or reminder
   * fenced on it is refused pre-SDK; the walk revokes each member before it
   * reads it. The revocation ends after the marks. */
  async resolveWork<T>(projectId:string,target:string,label:string,check:()=>Promise<void>,work:()=>Promise<T>,revoke=true):Promise<T>{
    const fence=authorityFence(this.adapter);
    return await waitForToolLock((signal,admitted)=>this.scheduler.group({label,priority:'foreground',signal,
      claim:{keys:[`project:${projectId}`,`thread:${target}`],run:async()=>{admitted();await check();return revoke?fence.begin('thread',target):()=>{};}},
      effect:async end=>{try{return await this.resolutions.run(target,work,label);}finally{end();}},
      finalize:{keys:[`thread:${target}`],detached:{onError:error=>this.logError(error)},run:async end=>end()},
    })) as T;
  }
  /** close-custody facts of `target` and its descendants; a bb without the port, or a failing port, fails closed. */
  private async custodyReport(ctx:ToolContext,target:string,paths:string[]):Promise<CustodyReport>{
    const members=subtreeOf((await this.adapter.threadGraph(ctx.projectId)).filter(t=>t.projectId===ctx.projectId),target);
    if(!this.adapter.custodyFacts)return portUnavailable(members);
    try{return await this.adapter.custodyFacts({projectId:ctx.projectId,rootThreadId:target,members,brainDir:this.brain.path(ctx.projectId),paths,signal:ctx.signal});}
    catch(error){this.logError(error);return portUnavailable(members);}
  }
  /** Existence and openness of the threads a close names as owners or message sources, in any project (D3: real owners live in other projects). */
  private async threadFacts(ids:readonly string[]):Promise<Map<string,ThreadFact>>{
    return new Map(await Promise.all(ids.map(async (id):Promise<[string,ThreadFact]>=>{
      const thread=await this.adapter.getThread(id).catch(()=>null);
      if(!thread)return [id,{exists:false}];
      const meta=await this.adapter.getMetadata(id).catch(()=>undefined);
      return [id,{exists:true,resolved:meta?meta.resolved===true:true,archived:thread.archivedAt!=null}];
    })));
  }
  /** The close-custody record (D6), written after the last refusal point, right before the root mark; it outlives a reopen. A replay of the same close rewrites the same id. */
  private async writeCustody(ctx:ToolContext,root:string,closedAt:number,c:PreparedCustody,verifiedCloseId?:string):Promise<string>{
    const id=custodyRecordId(root,closedAt);
    await this.adapter.kvSet(KV_KEYS.closeCustodyPrefix+id,custodyRecord(ctx.threadId,root,closedAt,c.report,c.close,c.receipt,verifiedCloseId));
    return id;
  }
  /** Owner RPC entry: the project comes from a preparation read. */
  async resolveThread<T>(threadId:string,work:()=>Promise<T>,revoke=true):Promise<T>{
    const thread=await threadRow(this.adapter,threadId);if(!thread)throw new RpcRefusal('not_found','Thread unavailable');
    return this.resolveWork(thread.projectId,threadId,'thread-mutation',async()=>{if(this.closing)throw new RpcRefusal('conflict','WProjects is unloading');},work,revoke);
  }
  async dispose(): Promise<void> {
    // Maintenance workflows (and the effects between their commits) finish while
    // the scheduler still admits their commits; new maintenance is refused.
    this.closing = true;this.catalog.dispose();this.maintenance.close();this.queues.dispose();this.router.dispose();
    await this.disposePhase('maintenance',()=>this.maintenance.drain());
    await this.disposePhase('scheduler',()=>this.scheduler.dispose());
    await this.maintenance.dispose();
    await this.disposePhase('once',async()=>{await this.once?.drain();});
  }
  private async disposePhase(name:string,run:()=>Promise<void>):Promise<void>{
    await disposalPhase(line=>this.adapter.deliveryLog?.(line),name,run);
  }
  /** Caller holds serial, shared by the coordinator tool and owner UI RPC. */
  async setResolved(threadId:string,resolved:boolean,projectId?:string,coordinatorId?:string,by?:ResolverKind,guard?:ResolutionGuard,root?:RootWrite) {
    const result=await this.resolution.set(threadId,resolved,projectId,coordinatorId,by,undefined,guard,root);
    await this.queueThreadChanged(threadId);
    return result;
  }
  async counters(projectId: string): Promise<ProjectCounters> {
    return countersSchema.parse(await this.adapter.kvGet(KV_KEYS.countersPrefix + projectId) ?? { spawnsUsed: 0, reportsSent: 0 });
  }
  async windowCounters(config: ProjectConfig): Promise<ProjectCounters> {
    const counters = await this.counters(config.projectId);
    const now = this.now();
    const duration = config.caps.windowMs ?? 3600000;
    let changed = false;
    for (const key of ["spawnTimes", "sendTimes"] as const) {
      const timestamps = counters[key];
      if (!timestamps) continue;
      const normalized = timestamps.map(t => Math.min(t, now)).filter(t => t > now - duration);
      if (normalized.length !== timestamps.length || normalized.some((t, i) => t !== timestamps[i])) changed = true;
      counters[key] = normalized;
    }
    if (changed) { await this.adapter.kvSet(KV_KEYS.countersPrefix + config.projectId, counters); this.adapter.publishStateChanged(config.projectId); }
    return counters;
  }
  async reserveSend(config: ProjectConfig): Promise<number> {
    const counters = await this.windowCounters(config);
    const times = counters.sendTimes ?? [];
    const limit = config.caps.sendsPerWindow ?? 120;
    if (times.length >= limit) {
      const next = nextWindowSlot(times, limit, config.caps.windowMs ?? 3600000);
      return refuse("cap-reached", `Send rate limit reached. Next slot: ${next === null ? "unavailable" : new Date(next).toISOString()}`);
    }
    const at = this.now();
    counters.sendTimes = [...times, at];
    await this.adapter.kvSet(KV_KEYS.countersPrefix + config.projectId, counters);
    this.adapter.publishStateChanged(config.projectId);
    return at;
  }
  /** Gives back the slot a provably unsent message reserved. A failure here only costs the slot, so it is logged, never raised. */
  private async releaseSend(projectId: string, at: number): Promise<void> {
    try {
      const counters = await this.counters(projectId);
      const times = counters.sendTimes ?? [];
      const index = times.lastIndexOf(at);
      if (index < 0) return;
      counters.sendTimes = times.filter((_, i) => i !== index);
      await this.adapter.kvSet(KV_KEYS.countersPrefix + projectId, counters);
      this.adapter.publishStateChanged(projectId);
    } catch (error) { this.logError(error); }
  }
  /** One entry per failed step: tool, phase, target, error name and status or code. Never the message, which can echo the input. */
  private logFailure(tool: string, error: unknown, threadId: string, phase?: SendPhase | SendWarningPhase, elapsedMs?: number): void {
    const { name, status, code } = errorFacts(error);
    this.logError(new Error(`${tool}${phase ? ` phase=${phase}` : ""} thread=${threadId} error=${name}${status !== undefined ? ` status=${status}` : ""}${code !== undefined ? ` code=${code}` : ""}${elapsedMs !== undefined ? ` after=${elapsedMs}ms` : ""}`));
  }
  /** The answer for a send that threw. Typed refusals are answers, not exceptions, and are not logged; anything else is logged once and classified. */
  private async sendFailure(error: unknown, typed: ToolResult<object> | undefined, phase: SendPhase, threadId: string, fromDirection: boolean, hostStartedAt: number | undefined): Promise<ToolResult<Record<string, unknown>> & Record<string, unknown>> {
    if (typed && !typed.ok && phase !== "send") return { ...typed, delivery: "not-sent", phase };
    this.logFailure(TOOL_NAMES.send, error, threadId, phase, hostStartedAt === undefined ? undefined : this.now() - hostStartedAt);
    const { name, status, code } = errorFacts(error);
    if (classifySendError(phase, error) === "unknown") {
      const attemptedAt = hostStartedAt ?? this.now();
      return { ok: false, refusal: "delivery-unknown", delivery: "unknown", phase, attemptedAt, message: `Send outcome unknown: the host call failed (${name}${status !== undefined ? ` ${status}` : ""}) and the message may have been delivered. Do not resend yet: call wprojects_report on the target and look in recentInputs (your own inputs to it, newest first, text head only) for your text with at >= attemptedAt (${attemptedAt}); an older entry with the same text is an earlier send. Resend only if it is absent.` };
    }
    const message = code === 'fenced' ? "target or Project chat changed before the send; nothing was sent, resend" : code === INVALID_SENDER ? `Send was not delivered: ${fromDirection ? "this direction" : "the Project chat"} is not a valid sender. Restart it and try again.`
      : phase !== "send" ? `Send was not delivered: it failed while ${phase === "gate" ? "checking the caller" : phase === "target" ? "reading the target" : "reserving a send slot"}, so nothing was sent. Try again.`
      : `Send was not delivered: the host rejected the message${status !== undefined ? ` (HTTP ${status}${code ? ` ${code}` : ""})` : ""}. Nothing was sent; fix the cause and resend.`;
    return { ok: false, refusal: "failed", delivery: "not-sent", phase, message };
  }
  /** The coordinator, or with `allowDirection` also a live direction of it (rechecked from the current parent chain on every call; no cached grant). */
  async authorized(ctx: ToolContext, checkInstructions = true, allowDirection = false): Promise<ProjectConfig> {
    if (!this.brain.isEnabled(ctx.projectId)) return refuse("not-enabled", "WProjects mode is not enabled for this project");
    const config = await this.brain.read(ctx.projectId, checkInstructions);
    const coordinator = config.coordinatorThreadId === ctx.threadId;
    if (!coordinator && !allowDirection) return refuse("not-coordinator", "Only Project chat may call this tool");
    const caller = await threadRow(this.adapter, ctx.threadId);
    if (!caller || caller.projectId !== ctx.projectId) return refuse("not-coordinator", "Caller does not belong to this project");
    if (!coordinator) {
      const meta = await this.adapter.getMetadata(ctx.threadId);
      if (meta.coordinatorThreadId === config.coordinatorThreadId && isHelper(meta)) return refuse("not-executor", "You are a helper. Only a task's executor starts or manages threads, and helpers sit one level below it. Finish your part and end your turn with the result; if the work is too big, report the remainder as a scope-change outcome once that operation is available (2a), otherwise state it in your result, so your executor can ask the coordinator to split the task.");
      if (!config.coordinatorThreadId || meta.coordinatorThreadId !== config.coordinatorThreadId || !isDirection(caller, meta)) return refuse("not-coordinator", "Only Project chat or a direction may call this tool");
      if (meta.resolved === true || caller.archivedAt != null) return refuse("resolved", "This direction is resolved.");
    }
    if (await this.adapter.kvGet(transitionKey(ctx.projectId))) return refuse("failed", `Project chat replacement pending. Run: bb wprojects coordinator ${ctx.projectId} --recover`);
    return config;
  }
  /** The in-commit half of `authorized`: brain and KV only. Host reads ran in
   * preparation; the fence captured before them covers every revocation. */
  async committedAuthority(projectId: string, prepared: ProjectConfig): Promise<ProjectConfig> {
    if (!this.brain.isEnabled(projectId)) return refuse("not-enabled", "WProjects mode is not enabled for this project");
    const config = await this.brain.read(projectId, false);
    if (config.coordinatorThreadId !== prepared.coordinatorThreadId) return refuse("failed", "Project chat changed during preparation. Try again.");
    if (await this.adapter.kvGet(transitionKey(projectId))) return refuse("failed", `Project chat replacement pending. Run: bb wprojects coordinator ${projectId} --recover`);
    return config;
  }
  /** Reading the catalog is open to the project's task threads; fork, revert and promote change what every spawn runs on, so they stay with the coordinator (`write`). */
  async profileAuthorized(ctx: ToolContext, write = false, checkInstructions = true): Promise<ProjectConfig> {
    if (!this.brain.isEnabled(ctx.projectId)) return refuse("not-enabled", "WProjects mode is not enabled for this project");
    const config = await this.brain.read(ctx.projectId, checkInstructions);
    const caller = await threadRow(this.adapter, ctx.threadId);
    if (!caller || caller.projectId !== ctx.projectId || !config.coordinatorThreadId) return refuse("not-coordinator", "Caller does not belong to this project");
    if (ctx.threadId !== config.coordinatorThreadId) {
      if (write) return refuse("not-coordinator", "Only Project chat may change profiles");
      const meta = await this.adapter.getMetadata(ctx.threadId);
      if (!meta.projectChild || meta.coordinatorThreadId !== config.coordinatorThreadId || !await this.adapter.isDescendant(ctx.threadId, config.coordinatorThreadId)) return refuse("not-coordinator", "Caller is not a project task thread");
    }
    return config;
  }
  /** `own`: the caller is a direction, so the target must also name it as its spawn-time owner (the parent chain alone is mutable). */
  /** Returns the row and, when read for `own`, the metadata, so callers do not read them again. */
  async target(ctx: ToolContext, id: string, own = false): Promise<{thread:ThreadRow;metadata?:ThreadMetadata}> {
    const target = await threadRow(this.adapter, id);
    if (!target) return refuse("unknown-thread", "Could not find the requested ID");
    if (target.projectId !== ctx.projectId || !await this.adapter.isDescendant(id, ctx.threadId)) return refuse("not-descendant", "Target must belong to this project’s Threads");
    if (!own) return {thread:target};
    const metadata = await this.adapter.getMetadata(id);
    if (metadata.directionThreadId !== ctx.threadId) return refuse("not-descendant", "Target must be one of your own helpers");
    return {thread:target,metadata};
  }
  /** A direction is an unresolved, unarchived managed child whose parent is this coordinator; a helper cannot be one. */
  private async directionTarget(ctx: ToolContext, id: string): Promise<void> {
    const target = await threadRow(this.adapter, id);
    const meta = target && await this.adapter.getMetadata(id);
    if (!target || target.projectId !== ctx.projectId || !meta || meta.coordinatorThreadId !== ctx.threadId || !isDirection(target, meta))
      return refuse("not-descendant", "direction must be a task Thread started by this Project chat");
    if (meta.resolved === true || target.archivedAt != null) return refuse("resolved", "direction is resolved. Reopen it first or choose another direction.");
  }
  /** Ownership by conflicting effect. An outcome and a wake touch only the caller's own thread state;
   * a resolve changes the target thread and project-wide close state, so it takes both. */
  private toolKeys(name:ToolName,raw:unknown,ctx:ToolContext):string[]{
    if(name===TOOL_NAMES.decide){
      const parsed=toolSchemas.wprojects_decide.safeParse(raw);
      if(!parsed.success)return refuse('invalid-args','Invalid decision arguments');
      let source:ReturnType<typeof outcomeSource>;
      try{source=outcomeSource(parsed.data.outcomeId);}catch{return refuse('invalid-args','Invalid outcome id');}
      if(source.projectId!==ctx.projectId)return refuse('invalid-args','Outcome belongs to another project');
      return [`thread:${source.threadId}`];
    }
    if(name===TOOL_NAMES.outcome||name===TOOL_NAMES.wake)return [`thread:${ctx.threadId}`];
    if(name===TOOL_NAMES.resolve){const parsed=toolSchemas.wprojects_resolve.safeParse(raw);if(parsed.success)return [`project:${ctx.projectId}`,`thread:${parsed.data.threadId}`];}
    return [`project:${ctx.projectId}`];
  }
  async invoke(name: ToolName, raw: unknown, ctx: ToolContext, createdBy?: "owner"): Promise<ToolResult<object>> {
    // Reopen requires an owner turn or the reasoned recent-verified-close exception.
    // A project that is not enabled keeps the ordinary not-enabled refusal, so the guard order matches every other tool.
    const resolving = name === TOOL_NAMES.resolve && this.brain.isEnabled(ctx.projectId) ? toolSchemas.wprojects_resolve.safeParse(raw) : undefined;
    if (resolving?.success && resolving.data.resolved === false && !this.ownerTurn.active(ctx.threadId) &&
        resolving.data.reason === undefined) return { ok: false, refusal: "failed", message: OWNER_TURN_REOPEN }; // a reasoned reopen reaches the in-lock check, which alone decides the recent-verified-close exception
    if(!this.brain.isEnabled(ctx.projectId))return {ok:false,refusal:'not-enabled',message:'WProjects mode is not enabled for this project'};
    toolPhase('preflight');
    if(name===TOOL_NAMES.decide)try{await this.brain.read(ctx.projectId,false);}catch(error){const typed=this.typedFailure(error);if(typed)return typed;throw error;}
    let prepared:{view:ProfilesView;version:string;threads:string}|undefined;
    let queueViews:ProfilesView[]|undefined;
    if(name===TOOL_NAMES.spawn||name===TOOL_NAMES.queue){
      try{
        const config=await this.authorized(ctx,true,name===TOOL_NAMES.spawn);
        // Models answers every spawn (`resolve`, then `effective` at the same revision) before any key or capacity: a
        // missing plugin, another contract or mirror mode refuses here, transiently (model-catalog-plugin D2).
        const spawn=name===TOOL_NAMES.spawn?toolSchemas.wprojects_spawn.safeParse(raw):undefined;
        const view=await (spawn?.success?this.models.spawnView(config,spawn.data,ctx.signal):this.models.read(config));
        const queue=name===TOOL_NAMES.queue?queueToolSchema.safeParse(raw):undefined;
        if(queue?.success&&queue.data.action==='add'){
          queueViews=[];
          for(const item of queue.data.items)queueViews.push(await this.models.spawnView(config,item,ctx.signal));
          if(queueViews.some(v=>v.version!==view.version))throw new TransientProfileError('Catalog changed during queue preparation. Re-read before retrying.');
        }
        const version=view.version;
        prepared={view,version,threads:JSON.stringify(config.threads)};
      }catch(error){const typed=this.typedFailure(error);if(typed)return typed;throw error;}
    }
    let host:Awaited<ReturnType<NonNullable<ServerAdapter['prepareHostWrite']>>>|undefined,authority:{snapshot:(threads:readonly string[])=>()=>boolean;config:ProjectConfig}|undefined;
    if(name===TOOL_NAMES.spawn||name===TOOL_NAMES.send)try{
      const snapshot=authorityFence(this.adapter).snapshot(ctx.projectId);
      const config=await this.authorized(ctx,true,true);authority={snapshot,config};
      if(config.coordinatorThreadId&&(name!==TOOL_NAMES.spawn||toolSchemas.wprojects_spawn.safeParse(raw).success&&!config.paused&&!prepared?.view.implicit&&!prepared?.view.schemaErrors?.length))host=await this.adapter.prepareHostWrite?.(ctx.projectId,config.coordinatorThreadId,name===TOOL_NAMES.spawn);
    }catch(error){const typed=typeof error==='object'&&error!==null&&'hostPreparationRefusal' in error&&error.hostPreparationRefusal===true
        ?{ok:false as const,refusal:'failed' as const,message:error instanceof Error?error.message:'Host preparation unavailable. The operation did not begin.'}:this.typedFailure(error);
      if(name===TOOL_NAMES.send)return this.sendFailure(error,typed,'gate','',false,undefined);
      if(typed)return typed;this.logFailure(name,error,ctx.threadId);return {ok:false,refusal:'failed',message:spawnFailureMessage(error)};
    }
    if(name===TOOL_NAMES.send)return this.sendTool.invoke(raw,ctx,host,authority);
    // An invalid resolve only reads and refuses: no key, so its authority reads are not in a commit.
    if(name===TOOL_NAMES.resolve&&resolving&&!resolving.success)return this.invokeUnlocked(name,raw,ctx,createdBy);
    if(name===TOOL_NAMES.resolve&&resolving?.success)try{
      // Prepare authority and target membership, compare them in the claim,
      // then resolve unkeyed; every mark re-checks the captured fence.
      const target=resolving.data.threadId,snapshot=authorityFence(this.adapter).snapshot(ctx.projectId);
      const config=await this.authorized(ctx,true,false);await this.target(ctx,target,false);
      // close-custody: read before the claim (no lock, no write); a refusal writes nothing.
      const a=resolving.data;let custody:PreparedCustody|undefined;
      if(a.check){const view={check:true,...checkView(await this.custodyReport(ctx,target,[]))};return {ok:true,...view};}
      if(a.resolved!==false){
        if(!a.receipt)return {ok:false,refusal:'failed',message:RECEIPT_REQUIRED};
        const report=await this.custodyReport(ctx,target,screenshotPaths(a.receipt));
        const decision=decideClose(report,a.custody,a.receipt,await this.threadFacts(namedThreads(a.custody,a.receipt)));
        if(!decision.ok){const found={hits:decision.hits,checked:report.checked};return {ok:false,refusal:'failed',message:decision.message,...found};}
        custody={report,close:decision.close,receipt:a.receipt};
      }
      const fence=snapshot([ctx.threadId]),fenced=()=>refuse('failed','Project chat changed during preparation. Try again.');
      const guard:ResolutionGuard={beforeWrite:async()=>{if(!fence())fenced();},written:()=>{}};
      return await this.resolveWork(ctx.projectId,target,name,async()=>{ctx.signal?.throwIfAborted();await this.committedAuthority(ctx.projectId,config);if(!fence())fenced();},
        ()=>this.invokeUnlocked(name,raw,ctx,createdBy,undefined,{config,guard,custody}),resolving.data.resolved!==false);
    }catch(error){const typed=this.typedFailure(error);if(typed)return typed;throw error;}
    if(name===TOOL_NAMES.outcome&&outcomeSchema.safeParse(raw).success)try{
      // Prepare membership and the active turn unkeyed; the thread-keyed commit is KV only.
      await this.brain.read(ctx.projectId,false);
      let outcome:PreparedOutcome;
      try{outcome=await this.router.prepareOutcome(ctx,raw);}catch(error){return {ok:false as const,refusal:'failed' as const,message:error instanceof Error?error.message:'Outcome submission failed'};}
      return await this.write(this.toolKeys(name,raw,ctx),()=>this.invokeUnlocked(name,raw,ctx,createdBy,undefined,undefined,outcome),name);
    }catch(error){const typed=this.typedFailure(error);if(typed)return typed;throw error;}
    // The coordinator catalog tools forward to Models, which owns the write (task 3.8): WProjects holds no key for them.
    const readOnly = name===TOOL_NAMES.profiles||name===TOOL_NAMES.report||name===TOOL_NAMES.sweep||name===TOOL_NAMES.post||name===TOOL_NAMES.profilePromote||name===TOOL_NAMES.profileFork||name===TOOL_NAMES.profileRevert||name===TOOL_NAMES.applyPack||(name===TOOL_NAMES.queue&&queueToolSchema.safeParse(raw).success&&(raw as {action:string}).action==='list');
    const execute=async (release?:(keys:readonly string[])=>void) => {
      toolPhase('preflight');
      if(prepared){
        const config=await this.brain.read(ctx.projectId,false);
        // The Models revision is not re-read here: a plugin RPC is host I/O, which a commit may not do, and Models
        // serialises its own writes. Preparation pinned resolve and effective to one revision (spawnView).
        if(prepared.threads!==JSON.stringify(config.threads))
          return {ok:false as const,refusal:'failed' as const,message:'Catalog or task defaults changed before commit. Re-read before retrying.'};
      }
      release?.(['global-profiles']);
      await host?.validate();
      const run=()=>{
        const read=()=>this.invokeUnlocked(name,raw,ctx,createdBy,prepared?.view,undefined,undefined,queueViews);
        return (name===TOOL_NAMES.report||name===TOOL_NAMES.sweep)&&this.adapter.listingPass?this.adapter.listingPass(read):read();
      };
      const result = await (host?host.run(run):run());
      return result;
    };
    let result:ToolResult<Record<string,unknown>> & Record<string,unknown>;
    try{result=await (name===TOOL_NAMES.spawn?this.spawnNative(raw,ctx,prepared,host,authority!,createdBy):readOnly?this.observe(()=>execute()):prepared?this.write([`project:${ctx.projectId}`,'global-profiles'],execute,name):this.write(this.toolKeys(name,raw,ctx),()=>execute(),name));}catch(error){const typed=this.typedFailure(error);if(typed)return typed;throw error;}
      if (name === TOOL_NAMES.spawn && !result.ok && !["not-enabled", "not-coordinator", "not-executor", "setup-required"].includes(result.refusal)) {
        try {
          const config = await this.authorized(ctx, true, true);
          const parsed = toolSchemas.wprojects_spawn.safeParse(raw);
          if (parsed.success) {
            const current = prepared?.view??await this.models.read(config);
            if (current.implicit) {
              const response={ ...result, catalog: { ...catalogSnapshot(current), profiles: [], setupRequired: true, packs: await this.packIds() } };return response;
            }
            const { catalog, proposal } = await refusalProposal(config, parsed.data, this.models, this.adapter,prepared?.version===await this.models.sourceVersion()?prepared.view:undefined);
            const response={ ...result, catalog, proposal };return response;
          }
        } catch { /* Keep the original refusal if its fresh catalog cannot be read. */ }
      }
    if(name===TOOL_NAMES.queue&&!readOnly&&result.ok){
      try{const response={...result,pass:await this.queues.fill(ctx.projectId,job=>this.profileWrite(ctx.projectId,async()=>{await this.authorized(ctx);return job();},name,'foreground',true))};return response;}
      catch(error){
        // The mutation already committed. Preserve its IDs even if optional dispatch fails.
        this.logFailure(name,error,ctx.threadId);
        const typed=this.typedFailure(error);
        const response={...result,pass:{started:[],stopped:{scope:'project',code:'failed',message:typed&&!typed.ok?typed.message:'Queue dispatch failed; the mutation is saved. Inspect the queue before retrying.'}}};
        return response;
      }
    }
    return result;
  }
  /** The rows a report shows, from the thread index: the thread, the coordinator and the direction subtree above or at the
   * thread, archived rows included (the Tasks row reads them). */
  private async reportRows(config:ProjectConfig,threadId:string):Promise<string[]>{
    const coordinatorId=config.coordinatorThreadId!,graph=await this.adapter.threadGraph(config.projectId),byId=new Map(graph.map(t=>[t.id,t]));
    let root=byId.get(threadId);
    for(let depth=0;root&&root.parentThreadId!==coordinatorId&&depth<12;depth++)root=root.parentThreadId?byId.get(root.parentThreadId):undefined;
    const subtree=root?[root,...threadGraph(root.id,graph.map(t=>({...t,parentId:t.parentThreadId})))]:[];
    return [...new Set([threadId,coordinatorId,...subtree.map(t=>t.id)])];
  }
  private async report(a:z.infer<typeof toolSchemas.wprojects_report>,ctx:ToolContext,config:ProjectConfig):Promise<ToolResult<Record<string, unknown>> & Record<string, unknown>>{
    if(a.compact)return {ok:true,tasksBoard:compactTasksBoard(await toolStage('report.tasksBoard',()=>readTasksBoard(this.adapter,config,{threadId:a.threadId})))};
    const threadRead=toolStage('report.thread',()=>this.adapter.getThread(a.threadId));
    const [thread,text,recentInputs,latestWork,tasksBoard,metadata,outcome,derived,undecided,consultations]=await Promise.all([
      threadRead,
      toolStage('report.output',()=>this.output(a.threadId)),
      toolStage('report.recentInputs',()=>this.adapter.recentInputs(a.threadId,ctx.threadId,RECENT_INPUTS).catch(error=>{this.logFailure(TOOL_NAMES.report,error,a.threadId);return null;})),
      toolStage('report.latestWork',()=>this.router.outcomes.latestWorkOutcome(ctx.projectId,a.threadId)),
      toolStage('report.tasksBoard',()=>readTasksBoard(this.adapter,config,{threadId:a.threadId})),
      toolStage('report.metadata',()=>this.adapter.getMetadata(a.threadId)),
      toolStage('report.outcome',async()=>this.router.taskView((await threadRead)!)),
      toolStage('report.derived',()=>this.router.derived(config,a.threadId)),
      toolStage('report.undecided',()=>this.router.outcomes.undecided(ctx.projectId,a.threadId,a.undecidedCursor).catch(error=>{this.logFailure(TOOL_NAMES.report,error,a.threadId);return null;})),
      toolStage('report.consultations',()=>this.router.outcomes.consultations(ctx.projectId,a.threadId,a.consultationCursor)),
    ]);
    if(latestWork.reminder){const {lastText:_,...reminder}=latestWork.reminder;latestWork.reminder=reminder;}
    return {ok:true,...readStatus('report'),tasksBoard,threadId:a.threadId,recentInputs,"completion-signal":completionSignal(thread!.providerId),status:thread!.status,text:text?.slice(0,REPORT_MAX_CHARS)??null,truncated:(text?.length??0)>REPORT_MAX_CHARS,metadata,outcome,derived,latestWork,consultations,undecided};
  }
  private async invokeUnlocked(name: ToolName, raw: unknown, ctx: ToolContext, createdBy?: "owner",preparedProfiles?:ProfilesView,prepared?:{config:ProjectConfig;guard:ResolutionGuard;custody?:PreparedCustody},preparedOutcome?:PreparedOutcome,queueViews?:ProfilesView[]): Promise<ToolResult<Record<string, unknown>> & Record<string, unknown>> {
      try {
        // A timed-out caller must never start a mutation after leaving the queue.
        ctx.signal?.throwIfAborted();
        if ([TOOL_NAMES.profiles, TOOL_NAMES.profileFork, TOOL_NAMES.profileRevert, TOOL_NAMES.profilePromote, TOOL_NAMES.applyPack].includes(name as typeof TOOL_NAMES.profileFork)) {
          // Setting the pack keeps the old preset gate: Project chat only, not while its replacement is pending, and
          // allowed when the project is paused or instructions.md is oversized.
          const config = name === TOOL_NAMES.applyPack ? await this.authorized(ctx, false) : await this.profileAuthorized(ctx, name !== TOOL_NAMES.profiles);
          if (name === TOOL_NAMES.profiles) {
            if (!toolSchemas.wprojects_profiles.safeParse(raw).success) return refuse("invalid-args", "Invalid tool arguments");
            const view = await toolStage('profiles.catalog',()=>this.models.read(config, "all"));
            const snapshot = catalogSnapshot(view), adoption = this.models.adoption;
            const packs = view.implicit ? await this.packs() : [];
            return { ok: true, ...snapshot, ...(adoption ? { adoption } : {}), ...(view.implicit ? { setupRequired: true, packs: packs.map(p => p.id), packChoices: packs.map(p => ({ id: p.id, label: p.name, ...(p.recommended ? { recommended: true } : {}) })) } : {}), profiles: view.implicit ? [] : snapshot.profiles.filter(r => usableIds(view).includes(r.id)) };
          }
          const parsed = toolSchemas[name as typeof TOOL_NAMES.profileFork | typeof TOOL_NAMES.applyPack].safeParse(raw);
          if (!parsed.success) return refuse("invalid-args", name === TOOL_NAMES.profileFork ? "wprojects_profile_fork takes only id: change the fork's values in Models (the Models page or bb models)" : name === TOOL_NAMES.applyPack ? "Name one pack id from wprojects_profiles" : "Invalid profile arguments");
          // Coordinator-only above; Models applies the write (or the proposal) and refuses it in mirror mode.
          const method: CoordinatorMethod = name === TOOL_NAMES.profileFork ? "fork" : name === TOOL_NAMES.profileRevert ? "revert" : name === TOOL_NAMES.applyPack ? "applyPack" : "promoteRequest";
          const input = "pack" in parsed.data ? { projectId: config.projectId, pack: parsed.data.pack } : { projectId: config.projectId, id: parsed.data.id };
          const result = forwarded(await this.models.mutate(method, input));
          // Models wrote the catalog, so the legacy store's `onChanged` does not fire: publish and retry queued work here.
          if (result.ok && method !== "promoteRequest") { this.adapter.publishStateChanged(config.projectId); if (!config.paused) this.queues.kick(config.projectId); }
          // A promotion request returns its proposal flat: the tool raises the owner's native confirmation from it.
          return result.ok && method === "promoteRequest" ? { ok: true, ...(result.proposal as object) } : result;
        }
        if(name===TOOL_NAMES.outcome){
          if(!this.brain.isEnabled(ctx.projectId))return refuse('not-enabled','WProjects mode is not enabled for this project');
          await this.brain.read(ctx.projectId,false);
          const checked=outcomeSchema.safeParse(raw);if(!checked.success)return refuse('invalid-args',checked.error.issues.map(i=>i.message).join('; '));
          try{return await (preparedOutcome?this.router.commitOutcome(ctx,preparedOutcome):this.router.submitOutcome(ctx,raw));}catch(error){return refuse('failed',error instanceof Error?error.message:'Outcome submission failed');}
        }
        if (name === TOOL_NAMES.wake) return await this.router.wake(ctx, raw);
        if (name === TOOL_NAMES.remember) {
          // The coordinator or a validated managed descendant, for itself only; the proposal waits in its inbox folder and wakes nobody.
          await this.profileAuthorized(ctx, false, false);
          const parsed = toolSchemas.wprojects_remember.safeParse(raw);
          const checked = checkRemember(parsed.success ? parsed.data.text : undefined);
          if (!checked.ok) return refuse("invalid-args", checked.message);
          let file: string;
          try { file = await writeProposal(this.brain.path(ctx.projectId), ctx.threadId, checked.text, new Date(this.now())); }
          catch (error) { if (error instanceof InboxFull) return refuse("invalid-args", error.message); throw error; }
          this.adapter.publishStateChanged(ctx.projectId);
          return { ok: true, file, message: "Stored in the memory inbox. The coordinator decides whether to keep it." };
        }
        // A post is the coordinator's only owner-visible channel from a background turn, so a broken instructions.md must not refuse it.
        const subtreeTool = name === TOOL_NAMES.decide || name === TOOL_NAMES.spawn || name === TOOL_NAMES.send || name === TOOL_NAMES.report || name === TOOL_NAMES.restart;
        const config = prepared?.config ?? await this.authorized(ctx, name !== TOOL_NAMES.pause && name !== TOOL_NAMES.resume && name !== TOOL_NAMES.post, subtreeTool);
        const coordinatorId = config.coordinatorThreadId!;
        const fromDirection = ctx.threadId !== coordinatorId;
        if(name===TOOL_NAMES.decide){
          const a=toolSchemas.wprojects_decide.parse(raw);
          const record=await this.router.outcomes.readOutcome(ctx.projectId,a.outcomeId);
          if(!record||record.kind==='question'||!await this.router.outcomes.routedTo!(record,ctx.threadId))return refuse('invalid-args','Only the current direct parent can decide a non-question outcome');
          return {ok:true,decision:await this.router.outcomes.decide(a.outcomeId,a.decision,ctx.threadId,a.note)};
        }
        if (name === TOOL_NAMES.post) {
          const parsed = toolSchemas.wprojects_post.safeParse(raw);
          if (!parsed.success || !parsed.data.text.trim() || parsed.data.text.length > POST_MAX_CHARS) return refuse("invalid-args", `Post text is empty or longer than ${POST_MAX_CHARS} characters.`);
          // The post tool runs as an observation (no project lock); its rhythm account writes leave that scope, as a commit
          // does. RhythmStore serializes its own read-modify-writes per project, so no lock is needed for them.
          const check = () => rhythmPost(this.router.rhythm, this.adapter, ctx, config, this.now());
          const held = await (this.adapter.commitScope ? this.adapter.commitScope(check) : check());
          if (held) return refuse(held.code, held.message);
          return { ok: true, message: "Posted." };
        }
        if(name===TOOL_NAMES.sweep){
          const argsRead=sweepArgs.parse(raw);
          if(argsRead.section==='undecided'){
            const page=await this.router.outcomes.undecided(ctx.projectId,ctx.threadId,argsRead.cursor);
            return {ok:true,...readStatus('sweep'),counts:{undecided:page.total},sections:{undecided:{rows:page.items,total:page.total,cursor:page.nextCursor}}};
          }
          if(argsRead.section==='tasksBoard'){
            const board=await toolStage('tasksBoard.read',()=>readTasksBoard(this.adapter,config,{cursor:argsRead.cursor}));
            return argsRead.compact?{ok:true,tasksBoard:compactTasksBoard(board)}:{ok:true,...readStatus('sweep'),tasksBoard:board};
          }
          if(argsRead.section==='archiveCandidates'||argsRead.section==='archiveBlocked'){
            const days=await this.archiveRootDays();
            const discovery=await toolStage('sweep.archive',()=>discoverArchive(archiveReadPort(this.adapter,this.router,this.queues),ctx.projectId,ctx.threadId,this.now(),days,argsRead.cursor));
            return {ok:true,...readStatus('sweep'),archive:discovery};
          }
        }
        const needsProfiles=name===TOOL_NAMES.spawn||name===TOOL_NAMES.queue;
        // Report/send/pause/sweep do not consume catalog choices at all.
        const profiles = needsProfiles?(preparedProfiles??await this.models.read(config)):undefined!;
        const schema = toolSchemas[name];
        if (!schema) return refuse("invalid-args", "Unknown WProjects tool");
        const parsed = schema.safeParse(raw);
        if (!parsed.success && name===TOOL_NAMES.queue)return refuse("invalid-args",`Queue arguments: ${parsed.error.message.slice(0,1000)}`);
        if (!parsed.success && name===TOOL_NAMES.resolve)return refuse("invalid-args",`Resolve arguments: ${parsed.error.issues.map(i=>`${i.path.join('.')||'arguments'}: ${i.message}`).join('; ').slice(0,1000)}`);
        if (!parsed.success) return refuse("invalid-args", "Invalid tool arguments");
        const args = parsed.data;
        if ("threadId" in args) {
          if (fromDirection && args.threadId === ctx.threadId) return refuse("not-descendant", "Target must be one of your own helpers");
          if (!prepared) await this.target(ctx, args.threadId, fromDirection);
        }
        if (name === TOOL_NAMES.spawn) {
          const result=await this.spawnManaged(config,profiles,toolSchemas.wprojects_spawn.parse(args),ctx,createdBy);
          if(result.kind==='started')return result.response;
          if(result.kind==='refused')return result.response??{ok:false,refusal:result.code as RefusalCode,message:result.message};
          return {ok:false,refusal:'failed',message:result.message};
        }
        if(name===TOOL_NAMES.sweep){
          const sweepRead=sweepArgs.parse(args);
          const state=await this.adapter.kvGet<{lastDeliveredAt?:number}>(KV_KEYS.closeSweepPrefix+ctx.projectId);
          const {quietMs}=closeTimings(await this.adapter.kvGet(KV_KEYS.closeConfig));
          const view=sweepView(await this.closeSweep.facts(ctx.projectId,config,sweepRead.section==='pendingVerification'),sweepArgs.parse(args),{now:this.now(),quietMs,lastDeliveredAt:state?.lastDeliveredAt??0});
          if(sweepRead.section)return view;
          let page:Awaited<ReturnType<typeof this.router.outcomes.undecided>>;
          try{page=await this.router.outcomes.undecided(ctx.projectId,ctx.threadId);}catch(error){this.logFailure(TOOL_NAMES.sweep,error,ctx.threadId);return view;}
          return {...view,omitted:view.omitted?.filter(s=>s!=='undecided'),counts:{undecided:page.total},sections:{...view.sections,undecided:{rows:page.items,total:page.total,cursor:page.nextCursor}}};
        }
        if(name===TOOL_NAMES.queue){
          const a=queueToolSchema.parse(args);
          if(a.action==='list'){const graph=await this.adapter.threadGraph(ctx.projectId);const meta=await this.adapter.metadataBatch(graph.map(t=>t.id));const view=await this.queues.view(ctx.projectId,config.paused,new Map(graph.map(t=>[t.id,{resolved:meta[t.id]?.resolved,archived:(t as {archivedAt?:number}).archivedAt!=null}])),a.queueId);return {ok:true,...view};}
          let extra:Record<string,unknown>={};
          if(a.action==='create')extra={queueId:(await this.queues.create(ctx.projectId,a.name,a.goal)).id};
          if(a.action==='add'){
            for(const [index,i] of a.items.entries()){await this.brain.role(ctx.projectId,i.role);if(profiles.implicit||!profiles.profiles.some(r=>r.id===i.profile&&r.enabled&&!r.explicitOnly)||profiles.excluded.some(r=>r.id===i.profile))return refuse('invalid-args','Name an enabled usable non-explicitOnly profile');const resolved=queueViews?.[index];if(!resolved)return refuse("failed","Queue catalog preparation unavailable; retry.");const candidates=choices(config,i,resolved,[]);let usable=false;for(const c of candidates){try{resolveChoice(c,resolved,i.effort);usable=true;break;}catch{}}if(!usable)return refuse('invalid-args','No profile candidate supports the requested effort');}
            extra={itemIds:await this.queues.add(ctx.projectId,a.queueId,a.items,a.before)};
          }
          if(a.action==='cancel')await this.queues.cancel(ctx.projectId,a.queueId,a.itemId);
          if(a.action==='release'){await this.queues.release(ctx.projectId,a.queueId,a.itemId);extra={warning:'A thread created later for the released claim is an ordinary managed child; inspect and resolve it.'};}
          if(a.action==='concurrency'){await this.queues.concurrency(ctx.projectId,a.value);extra={concurrency:a.value};}
          return {ok:true,...extra};
        }
        if (name === TOOL_NAMES.report) {
          const a = toolSchemas.wprojects_report.parse(args);
          // Row pass first: the report's rows are read fresh with one named read and applied to the index; derived, the Tasks
          // row and every idle signal below are built from them. No project listing.
          const rows=await this.reportRows(config,a.threadId);
          return await (this.adapter.rowPass?this.adapter.rowPass(config.projectId,rows,()=>this.report(a,ctx,config)):this.report(a,ctx,config));
        }
        if (name === TOOL_NAMES.resolve) {
          const a = toolSchemas.wprojects_resolve.parse(args);
          if (!ctx.projectId) throw new RpcRefusal("forbidden", "Project required");
          const custody = prepared?.custody;
          if (a.resolved !== false && !custody) return refuse("failed", RECEIPT_REQUIRED); // every coordinator close passed the custody check before the claim
          if (a.verification !== undefined) {
            try {
              let recordId = "";
              const result = await this.verifiedClose.close(ctx,a.threadId,a.verification,async(closedAt,operationId)=>({closeCustodyId:recordId=await this.writeCustody(ctx,a.threadId,closedAt,custody!,operationId)}));
              await this.queueThreadChanged(a.threadId);
              const view = closeView(custody!.close, recordId);
              return result.ok ? {...result,ok:true,custody:view} : {...result,ok:false,refusal:"failed",message:"Verified close is incomplete; inspect member receipts before retrying",custody:view};
            } catch(error) { if(error instanceof RpcRefusal)return refuse('failed',error.message);throw error; }
          }
          // Only reopen uses the owner-turn latch before and inside the lock.
          let recent: string | undefined;
          if (a.resolved === false && !this.ownerTurn.active(ctx.threadId)) {
            // Narrow exception: a verified close of this coordinator's direction inside the reopen window, with a reason; facts are read fresh here, inside the lock.
            if (a.resolved === false && a.reason !== undefined) { try { recent = await this.verifiedClose.recentVerifiedClose(ctx, a.threadId); } catch (error) { if (!(error instanceof RpcRefusal)) throw error; } }
            if (!recent) return refuse("failed", OWNER_TURN_REOPEN);
            await this.verifiedClose.noteRecentReopen(ctx, recent, a.reason);
          }
          let note: string | undefined, recordId: string | undefined;
          const root = custody && (async () => ({ closeCustodyId: recordId = await this.writeCustody(ctx, a.threadId, this.now(), custody) }));
          try { note = await this.setResolved(a.threadId, a.resolved !== false, ctx.projectId, ctx.threadId, "tool", prepared?.guard, root || undefined); }
          catch (error) { if (recent) await this.verifiedClose.noteRecentReopen(ctx, recent, undefined).catch(() => {}); throw error; }
          return { ok: true, ...(note ? { note } : {}), ...(custody && recordId ? { custody: closeView(custody.close, recordId) } : {}) };
        }
        if (name === TOOL_NAMES.pause || name === TOOL_NAMES.resume) {
          config.paused = name === TOOL_NAMES.pause;
          await this.brain.save(config);
          if(!config.paused)this.queues.kick(ctx.projectId);
          return { ok: true, paused: config.paused };
        }
        const restart = toolSchemas.wprojects_restart.parse(args);
        if (!restart.handoff) return refuse("invalid-args", "Write a handoff file under handoff/ first and pass its path as handoff.");
        let seed;
        try {seed=await restartEnvelope(this.brain.path(ctx.projectId),restart.handoff,{note:restart.text,language:config.coordinator.language});}
        catch(error){return refuse("invalid-args",`Invalid handoff: ${error instanceof Error ? error.message : String(error)}`);}
        await this.reserveSend(config);
        this.rotation.noteThreadActivity(ctx.threadId);
        await this.adapter.restartCoordinator(ctx.threadId, JSON.stringify(seed));
        if (fromDirection) return {ok:true};
        try { await reconcileCoordinatorLabel(this.adapter, this.brain, ctx.projectId); } catch (error) { this.logError(error); }
        return { ok: true };
      } catch (error) {
        const typed = this.typedFailure(error);
        if (typed) return typed;
        this.logFailure(name, error, ctx.threadId);
        return { ok: false, refusal: "failed", message: "WProjects operation failed; inspect the project configuration and bb plugin logs" };
      }
  }
  /** The answer for errors that already carry a typed refusal; `undefined` for anything else. */
  /** The packs a project without a catalog may take (`wprojects_apply_pack`), from Models; none when it cannot answer. */
  private async packs(): Promise<{ id: string; name: string; recommended?: true }[]> { return this.models.packs().catch(() => []); }
  private async packIds(): Promise<string[]> { return (await this.packs()).map(p => p.id); }
  /** The owner confirmed a promotion natively in the requesting thread: Models applies it, bound to both hashes. */
  async promoteConfirmed(ctx: ToolContext, proposal: { id: string; globalHash: string; forkHash: string }, interactionId: string): Promise<ToolResult<object> & Record<string, unknown>> {
    const config = await this.profileAuthorized(ctx, true);
    ctx.signal?.throwIfAborted();
    const input = { projectId: config.projectId, id: proposal.id };
    const result = forwarded(await this.models.mutate("promoteRequest", { ...input, confirmation: { globalHash: proposal.globalHash, forkHash: proposal.forkHash, interactionId } }));
    // The released answers: `outcome: promoted`, or a conflict with both versions for the owner (Models' refusal carries
    // neither, so the unconfirmed proposal, a read, supplies them).
    if (result.ok) { this.adapter.publishStateChanged(config.projectId); return { ok: true, outcome: "promoted", id: proposal.id, interactionId }; }
    if (result.code === "conflict") {
      const again = await this.models.mutate("promoteRequest", input).catch(() => undefined);
      const current = again?.ok ? (again as { proposal?: { outcome?: string } }).proposal : undefined;
      if (current?.outcome === "conflict") return { ...result, interactionId, ...current };
    }
    return { ...result, interactionId };
  }
  private typedFailure(error: unknown): ToolResult<object> & Record<string, unknown> | undefined {
    if(error instanceof QueueValidationError)return {ok:false,refusal:'invalid-args',message:error.message};
    if (error instanceof ResolutionRefusal) return { ok: false, refusal: "failed", message: error.message };
    if (error instanceof UnavailableProfileError) return { ...error.result };
    // A catalog that cannot answer now (Models absent, another contract, not adopted, a provider read failed).
    if (error instanceof TransientProfileError) return { ok: false, refusal: "failed", message: error.message, transient: true, ...("catalogCode" in error ? { code: error.catalogCode } : {}) };
    if (error instanceof Refusal) return { ok: false, refusal: error.code, message: error.message };
    if (error instanceof BrainValidationError || error instanceof FileValidationError) return { ok: false, refusal: "failed", message: error.message };
    return undefined;
  }
  async projectReady(projectId:string):Promise<ProjectConfig>{
    if(!this.brain.isEnabled(projectId))return refuse('not-enabled','WProjects mode is not enabled');
    const config=await this.brain.read(projectId,true);
    if(!config.coordinatorThreadId||!(await threadRow(this.adapter,config.coordinatorThreadId)))return refuse('failed','Project chat is unavailable');
    if(await this.adapter.kvGet(transitionKey(projectId)))return refuse('failed','Project chat replacement pending');
    return config;
  }
  async queueThreadChanged(id:string){const thread=await threadRow(this.adapter,id);if(thread && (await this.adapter.getMetadata(id)).directionQueue)this.queues.kick(thread.projectId);}
  async spawnManaged(config:ProjectConfig,profiles:ProfilesView,a:SpawnArgs & {direction?:string},ctx:ToolContext,createdBy?:'owner',queueMetadata?:ThreadMetadata['directionQueue']):Promise<SpawnResult>{
    return this.spawning.legacy(config,profiles,a,ctx,createdBy,queueMetadata);
  }
  private async spawnNative(raw:unknown,ctx:ToolContext,prepared:{view:ProfilesView;version:string;threads:string}|undefined,host:Awaited<ReturnType<NonNullable<ServerAdapter['prepareHostWrite']>>>|undefined,authority:{snapshot:(threads:readonly string[])=>()=>boolean;config:ProjectConfig},createdBy?:'owner') {
    try {
      const a=toolSchemas.wprojects_spawn.parse(raw);
      // Caller authority was checked during preparation; only the claim grants
      // creation authority. Inventory needs fresh configuration, not a third host read.
      const config=await this.brain.read(ctx.projectId,false);
      const profiles=prepared?.view??await this.models.spawnView(config,a,ctx.signal);
      const result=await this.spawning.native(config,profiles,a,ctx,async()=>{
        const current=await toolStage('spawn.claim.authority',()=>this.committedAuthority(ctx.projectId,authority.config));
        // In the claim commit: brain and KV only, so the Models revision is not re-read (see execute above).
        if(prepared&&prepared.threads!==JSON.stringify(current.threads))return refuse('failed','Catalog or task defaults changed before commit. Re-read before retrying.');
        return current;
      },host,createdBy,authority.snapshot);
      return result.kind==='started'?result.response:result.kind==='refused'?result.response??{ok:false as const,refusal:result.code as RefusalCode,message:result.message}:{ok:false as const,refusal:'failed' as const,message:result.message};
    }catch(error){return this.typedFailure(error)??{ok:false as const,refusal:'invalid-args' as const,message:error instanceof z.ZodError?error.message:spawnFailureMessage(error)};}
  }
  async idle(event: ChildIdleEvent): Promise<void> {
    const { thread, lastAssistantText } = event;
    if (this.closing) return;
    // The coordinator's own turn end touches project-wide rotation state; a child's touches only that child
    // (reminder, stale episode, outcome observation) and must not wait behind unrelated project work.
    const head = this.brain.isEnabled(thread.projectId) ? await this.brain.read(thread.projectId).catch(() => undefined) : undefined;
    if (head?.coordinatorThreadId === thread.id) {
      await this.maintenance.scope(()=>this.rotation.afterTurn(thread, lastAssistantText)).catch(this.logError);
      return;
    }
    // Membership is a host read: preparation. Each short `thread:` commit
    // compares the fence captured before it instead of reading the host again.
    await this.maintenance.scope(async () => {
      if (!this.brain.isEnabled(thread.projectId)) return;
      const snapshot = authorityFence(this.adapter).snapshot(thread.projectId);
      const coordinator = (await this.brain.read(thread.projectId)).coordinatorThreadId;
      if (!coordinator || thread.id === coordinator || await this.adapter.kvGet(transitionKey(thread.projectId))) return;
      const meta = await this.adapter.getMetadata(thread.id);
      if (!meta.projectChild || meta.coordinatorThreadId !== coordinator || !await this.adapter.isDescendant(thread.id, coordinator)) return;
      const current = snapshot([coordinator, thread.id]);
      // Decisions compare the fence; a started reminder settles through its own
      // unfenced commit, which replaces only its `uncertain` intent.
      await this.router.idle(thread, lastAssistantText, job => this.threadWrite(thread.id, async () => {
        if (!current() || !this.brain.isEnabled(thread.projectId) || (await this.brain.read(thread.projectId)).coordinatorThreadId !== coordinator) return undefined;
        return job();
      }, 'thread-idle', 'maintenance'), current, job => this.threadWrite(thread.id, job, 'thread-idle', 'maintenance'));
      if (meta.directionQueue) this.queues.kick(thread.projectId);
    });
  }
}

/** A Models mutation answer as a WProjects tool result: the contract header dropped, a refusal keeps its code. Mirror
 * mode names the re-import (design D2). */
function forwarded(result: Mutation): ToolResult<object> & Record<string, unknown> {
  const { contract: _c, mode: _m, revision: _r, ...rest } = result;
  if (rest.ok) return rest;
  return { ok: false, refusal: "failed", code: rest.code, ...(rest.code === "mirror-mode" ? { transient: true } : {}), message: rest.code === "mirror-mode" ? CATALOG_NOT_ADOPTED : `${rest.code}: ${rest.reason}`, ...(rest.detail ? { detail: rest.detail } : {}) };
}
