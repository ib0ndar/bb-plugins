import {collectStateBoundary} from './state-boundary';
import {displayWorkPort} from './display-work';
import {recoveryCheckpoint} from './maintenance';
import {OperationScheduler} from './operation-scheduler';
import {authorityFence} from './authority-fence';
import {STALLED_AFTER_MS,stalledSummary} from './stalled-turn';
import {readHelperProgress,projectHelperSignals,nativeEdge} from './helper-progress';
import { routeViewAt, RETRY_GRACE_MS } from './route-temporal';
import { t } from '../app/strings';
import { resultPreview } from './report-message';
import type { OutcomeProjection } from './outcome-projection';
import { adoptLegacyOutcomes } from './legacy-outcomes';
import {randomUUID} from "node:crypto";
import {Outcomes,UnknownQuestionRoute,OUTCOME_PREFIXES as OP,outcomeKey,ownerEpisodeOpen,type OutcomeRecord,type PreparedSubmit} from "./outcomes";
export interface PreparedOutcome {submission:PreparedSubmit;coordinatorId:string;current:()=>boolean}
import {OutcomeDelivery,type ThreadCommit} from "./outcome-delivery";
import {adapterOnceDelivery,type OnceDeliveryService} from "./once-delivery";
import {RhythmSlots} from "./rhythm-slots";
import { readBatches } from "./read-batches";
import { deliveryStep, type DeliveryTrace } from './delivery-timing';
// Platform routing (openspec/changes/platform-routing, plan sections 2 and 5): the platform, not agents, hands a finished direction to the
// coordinator. One module owns the digest outbox, its 60 s window, idempotency and wake caps and the failure retry; owner input never holds an upward result.
// SDK argument objects stay in the adapter; every durable fact lives in KV so a restart loses nothing.
import { countInbox } from "./memory-inbox";
import { wakeSchema } from "./wake-schema";
import { readNativePlans } from "./native-plan-read";
import { threadRow } from "./thread-row";
import { threadGraph as subtreeOf } from "../app/thread-plans";
import { KV_KEYS as K, INVALID_SENDER, RUNNING_CHILD_STATUSES, type ChildFailedEvent, type ChildInputEvent, type OutcomeView, type ProjectConfig, type RouteView, type ServerAdapter, type ThreadInfo, type ThreadMetadata, type ThreadRow, type TaskStatusView, type ToolContext, type ToolResult } from "../types";
import type { BrainStore } from "./brain";
import { readRhythm, RhythmStore, type RhythmPort, type SlotItem } from "./rhythm";
import { transitionKey } from "./coordinator";
import { buildDirectionModel, toModelNode, type DirectionModel, type ModelNode, type PanelRow } from "./direction-model";
import { isNoteChip } from "./disposition";
import { isDirection } from "./direction-role";
import { RpcRefusal } from "./rpc-refusal";
import { toolStage, withoutToolBudget } from './tool-deadline';
import {readWorkOutcome,type TurnOutcome} from "./work-outcome-view";
import type {NativeQuestion} from "./waiting";
import { StaleBackground, episodeLive, type StaleEpisode, type StaleOptions } from "./stale-background";

export const DIGEST_WINDOW_MS = 60_000;
export const RETRY_DELAY_MS = 60_000;
/** A scheduled retry that never ran stops counting as Working after this long. */
export { RETRY_GRACE_MS } from './route-temporal';
/** A digest that found no valid sender is tried again after this long. */
export const DELIVERY_RETRY_MS = 5 * 60_000;
export const DELIVERY_RETRY_CAP_MS = 60 * 60_000;
export const DELIVERY_TRIES = 8;
export const WAKE_CAP = 3;
export const WAKE_REFUSAL = "Wake limit reached (3 per episode). End your turn; the owner or coordinator will follow up.";
export const UPWARD_REFUSAL = "Upward messages are not delivered. Call wprojects_outcome for your own result, failure, question or scope change; ask the owner natively when only the owner can decide.";

interface Wake { count: number; dueAt?: number }
const WAKE_HOLD_GRACE_MS = 600_000;
/** Exactly one non-completed plan step, and it is in progress. */
export function singleStepInProgress(plan:unknown):boolean{
  const items=(plan as {current?:{items?:unknown}|null}|undefined)?.current?.items;
  if(!Array.isArray(items))return false;
  const open=items.filter(step=>(step as {status?:unknown}|null)?.status!=='completed');
  return open.length===1&&(open[0] as {status?:unknown}).status==='in_progress';
}
interface Retry { requestId: string; state: "scheduled" | "retried" | "failedTwice" | "seen"; issued: boolean; dueAt: number; refused?: boolean; at?: number; turnId?:string; reason?:string }

const oneLine = (s: string) => s.replace(/\s+/gu, " ").trim();

/** Task axis from host facts; Idle belongs to the coordinator. Unmanaged threads have no task axis. */
function derivedTaskStatus(input: { managed: boolean; resolved: boolean; status: string; pending: boolean; route: RouteView }): TaskStatusView | undefined {
  if (!input.managed) return undefined;
  const result = (taskStatus: TaskStatusView["taskStatus"], nextActor: string | null, taskReason?: string): TaskStatusView => ({ taskStatus, nextActor, ...(taskReason ? { taskReason } : {}) });
  if (input.resolved) return result("done", null);
  if (input.pending) return result("needs-you", "owner");
  if (RUNNING_CHILD_STATUSES.some(status => status === input.status) || input.route.retrying) return result("working", "agent");
  if (input.status === "error") return result("error", "owner", "Error");
  return result("ready", "coordinator", input.route.deliveryDeferred ? "Result waiting for parent choice" : undefined);
}

export class Router {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;
  /** Threads whose scheduled retry effect runs in this process (decided in a commit, cleared after settlement). */
  private readonly retryInflight = new Set<string>();
  private timerAt = new Map<string, number>();
  readonly stale: StaleBackground;
  readonly outcomes: Outcomes;
  readonly outcomeDelivery: OutcomeDelivery;
  /** Coordinator rhythm: the block re-read from project.json on every call, and its durable state. */
  readonly rhythm: RhythmPort;
  /** Slot turns of projects with the rhythm block (design D3); timers keyed `slot:<projectId>`. */
  readonly slots: RhythmSlots;
  constructor(private a: ServerAdapter, private brain: BrainStore, private now: () => number, private log: (e: unknown) => void,
    private serial: <T>(projectId:string,job: () => Promise<T>, label?: string, threadId?: string) => Promise<T>, staleOptions?: StaleOptions, once: OnceDeliveryService = adapterOnceDelivery(a, now),
    private background: (key:string,job:()=>Promise<void>)=>Promise<void> = (_key,job)=>withoutToolBudget(job),private groups:OperationScheduler = new OperationScheduler()) {
    this.outcomes=new Outcomes(a,now);
    this.rhythm={store:new RhythmStore(a,now),read:async projectId=>{const read=readRhythm((await this.brain.read(projectId,false)).rhythm);return read.state==='on'?read.rhythm:undefined;}};
    this.outcomes.routedTo=async(record,parentId,currentParent)=>(currentParent === undefined ? (await threadRow(this.a,record.threadId))?.parentThreadId : currentParent)===parentId&&await this.asks(record,parentId);
    this.outcomes.undecidedFacts=async id=>{
      const thread=await threadRow(this.a,id);
      if(!thread)return null;
      const meta=await this.a.getMetadata(id);
      return {parentId:thread.parentThreadId,resolved:meta.resolved===true,archived:thread.archivedAt!=null};
    };
    this.outcomeDelivery=new OutcomeDelivery(this.outcomes,a,once,now,(projectId,ms)=>this.arm(projectId,ms,`outcome:${projectId}`,async()=>{const c=await this.brain.read(projectId,false);if(c.coordinatorThreadId)await this.flush(c.coordinatorThreadId,1);}), (projectId,target,records,trace)=>this.outcomeRiders(projectId,target,records,trace),
      (projectId,coordinator,job)=>this.serial(projectId,async()=>{if(!await this.deliveryCurrent(projectId,coordinator))return false;await job();return true;},'delivery-unit'),{groups,trackedWait:(projectId,id)=>this.trackedWait(id,projectId),rhythm:this.rhythm});
    this.slots=new RhythmSlots({rhythm:this.rhythm,once,blocked:id=>this.parentAwaitingChoice(id),log:line=>this.a.deliveryLog?.(line),
      coordinator:async projectId=>{const c=(await this.brain.read(projectId,false)).coordinatorThreadId;return c&&await this.deliveryCurrent(projectId,c)?c:undefined;},
      closes:(projectId,coordinator,since,until)=>this.closedDirections(projectId,coordinator,since,until),
      schedule:(projectId,ms)=>this.arm(projectId,ms,`slot:${projectId}`,()=>this.slots.run(projectId))},now);
    this.stale = new StaleBackground(a, brain, now, log, { held: async () => false, root: (t, c) => this.root(t, c), deliver: async (c, text, ids,fence) => {
      if (await this.coordinatorMayBeWriting(c)) return { sender: null, transport: false };
      // Rhythm on: the stale notice is a background turn of its own (final reply hidden, posts counted), never a shown reply.
      if (await this.rhythmOn(c)) return this.deliver(c, text, ids, 'coordinator-background', fence);
      return this.deliver(c, text, ids,'direction-result',fence);
    } }, staleOptions,groups);
  }

  dispose() { this.disposed = true; this.stale.dispose(); for (const timer of this.timers.values()) clearTimeout(timer); this.timers.clear(); this.timerAt.clear(); }

  // ----- reads ---------------------------------------------------------------------------------------------------

  /** Pending outcomes per direction; the directions being evaluated do not count against themselves. */
  async outboxCounts(coordinatorId: string, ignore: ReadonlySet<string> = new Set(), knownProjectId?: string, projection?: OutcomeProjection): Promise<Record<string, number>> {
    const projectId=knownProjectId??(await this.a.getThread(coordinatorId))?.projectId;
    if(!projectId)return {};
    const counts=projection?projection.counts(coordinatorId):await this.outcomeDelivery.counts(projectId,coordinatorId);
    for(const id of ignore)delete counts[id];
    return counts;
  }

  /** Routing facts of one thread for the panel and the report tool. */
  async view(t: ThreadInfo, meta: ThreadMetadata, projection?: OutcomeProjection, parentHeld: (id: string) => Promise<boolean> = id => this.parentAwaitingChoice(id)): Promise<RouteView> {
    const direction = isDirection(t, meta);
    const deferredParent=direction&&t.parentThreadId&&await parentHeld(t.parentThreadId)?t.parentThreadId:undefined;
    const [retry,wake,staleEpisode,delivery]=await Promise.all([
      this.a.kvGet<Retry>(K.routeRetryPrefix+t.id),this.a.kvGet<Wake>(K.routeWakePrefix+t.id),this.a.kvGet<StaleEpisode>(K.routeStalePrefix+t.id),projection?projection.view(t.id,deferredParent):this.outcomeDelivery.view(t.id,t.projectId,deferredParent)]);
    const now = this.now();
    if(retry?.state==="scheduled")collectStateBoundary('retry-grace',t.id,retry.dueAt+RETRY_GRACE_MS,now);
    if(wake?.dueAt!==undefined)collectStateBoundary('wake',t.id,wake.dueAt,now);
    // A stored stale episode compares completed turns; index rows carry none, so read it (memoized, event-invalidated).
    const thread = staleEpisode && t.status === "idle" && this.a.completedTurn ? { ...t, turn: await this.a.completedTurn(t).catch(() => t.turn) } : t;
    const signals = episodeLive(staleEpisode, thread) ? await this.a.idleSignals(t.id) : undefined;
    return routeViewAt({ thread, retry, wake, staleEpisode, signals, delivery }, now);
  }

  /** The thread's row of the read model: the four owner states derived from host facts and the routing facts, no agent claim in it. */
  async taskView(t: ThreadInfo, signals?: { pending: boolean }, knownMeta?: ThreadMetadata, projection?: OutcomeProjection, parentHeld?: (id: string) => Promise<boolean>): Promise<OutcomeView> {
    const meta = knownMeta ?? await this.a.getMetadata(t.id), pending = (signals ?? await this.a.idleSignals(t.id)).pending, route = await this.view(t, meta, projection, parentHeld);
    const taskManaged = !!meta.projectChild && !!t.parentThreadId;
    const task = derivedTaskStatus({ managed: taskManaged, resolved: !!meta.resolved || t.archivedAt != null, status: t.status, pending, route });
    return { ...(meta.role ? { role: meta.role } : {}), ...(meta.reopenedAt !== undefined ? { reopenedAt: meta.reopenedAt } : {}), since: t.updatedAt ?? this.now(), taskManaged, route, ...task };
  }

  /** The caller's project, and `id` a current unresolved managed descendant of its coordinator; refuses with a reason otherwise. */
  async member(ctx: ToolContext, id: string): Promise<ThreadInfo> {
    if (!this.brain.isEnabled(ctx.projectId)) throw new RpcRefusal("forbidden", "Project is disabled");
    const c = await this.brain.read(ctx.projectId, false);
    const t = await this.a.getThread(id);
    const m = t && await this.a.getMetadata(id);
    if (!c.coordinatorThreadId || c.coordinatorThreadId !== ctx.threadId || await this.a.kvGet(transitionKey(ctx.projectId)) || !t || t.projectId !== ctx.projectId || !m?.projectChild || m.coordinatorThreadId !== ctx.threadId || m.resolved || t.archivedAt != null || !await this.a.isDescendant(id, ctx.threadId)) throw new RpcRefusal("forbidden", "Current unresolved managed descendant required");
    return t;
  }

  /** Children, outcome views and the pure direction model from fresh facts; shared by the project read and the digest evaluation. */
  /** `settled`: the project display build; archived threads read their KV through settled reads (README § Settled reads). */
  async readState(config: ProjectConfig, children: readonly ThreadInfo[], metadataOf?: (id: string) => Promise<ThreadMetadata>, ignoreOutbox: ReadonlySet<string> = new Set(), options: {helperProgress?: boolean; display?: boolean; helperScope?: 'project'; settled?: boolean} = {}) {
    const job = () => this.readStatePass(config, children, metadataOf, ignoreOutbox, options.helperProgress !== false, options.display === true, options.helperScope, options.settled === true && options.display === true);
    return this.a.listingPass ? this.a.listingPass(job) : job();
  }

  private async readStatePass(config: ProjectConfig, children: readonly ThreadInfo[], metadataOf: ((id: string) => Promise<ThreadMetadata>) | undefined, ignoreOutbox: ReadonlySet<string>, includeHelperProgress: boolean, display: boolean, helperScope?: 'project', settled = false) {
    const coordinatorId = config.coordinatorThreadId ?? "";
    const cache = settled ? this.a.settled : undefined;
    const settledRead = <T,>(t: Pick<ThreadInfo,'archivedAt'>, job: () => Promise<T>): Promise<T> => cache && t.archivedAt != null ? cache.scope(job) : job();
    const metadata = new Map<string,Promise<ThreadMetadata>>();
    const readMeta = metadataOf ?? ((id:string) => {let read=metadata.get(id);if(!read)metadata.set(id,read=this.a.getMetadata(id));return read;});
    const signals = await toolStage('readState.idleSignals',async()=>this.a.statusSignalsMany ? this.a.statusSignalsMany(children.map(t => t.id)) : this.a.idleSignalsMany ? this.a.idleSignalsMany(children.map(t => t.id)) : undefined);
    const lastResults: Record<string, string> = {};
    const projection = await toolStage('readState.snapshot',()=>this.outcomeDelivery.snapshot(config.projectId,undefined,display?id=>threadRow(this.a,id):undefined));
    // Every direction child asks about the same one to three coordinators; ask once per pass.
    const holds = new Map<string, Promise<boolean>>();
    const parentHeld = (id: string) => { let hold = holds.get(id); if (!hold) holds.set(id, hold = this.parentAwaitingChoice(id)); return hold; };
    const outcomes = Object.fromEntries(await toolStage('readState.outcomes',()=>readBatches(children, async t => [t.id, await settledRead(t, async () => this.taskView(t, signals?.[t.id], await readMeta(t.id), projection, parentHeld))] as const)));
    const cutover = (await this.a.kvGet<{ at: number }>(K.directionCutover))?.at;
    const questions:Record<string,NativeQuestion>={};
    const readQuestion=async(id:string,pending:boolean)=>{
      if(!pending)return;
      const read=await this.a.pendingQuestion?.(id).catch(()=>undefined);
      if(read&&read.coverage!=='complete')this.a.deliveryLog?.(`owner-question-read thread=${id} coverage=${read.coverage}`);
      if(read?.question)questions[id]=read.question;
      else if(pending)questions[id]={kind:'user_question'};
    };
    const nodes: ModelNode[] = await toolStage('readState.nodes',()=>Promise.all(children.map(async t => {
      const meta = await readMeta(t.id), s = signals?.[t.id] ?? await this.a.idleSignals(t.id);
      await readQuestion(t.id,s.pending);
      return toModelNode({ id: t.id, parentId: t.parentThreadId, title: t.title ?? t.id, ...(t.createdAt !== undefined ? { createdAt: t.createdAt } : {}), activityAt: t.updatedAt ?? 0, lastActivityAt: Math.max(t.latestAttentionAt || t.updatedAt || 0, meta.reopenedAt ?? 0),
        status: t.status, pending: s.pending, queued: s.queuedWork ?? "none", backgroundWork: t.status === "idle" && !!s.backgroundRunning, archived: t.archivedAt != null },
        !!meta.resolved, outcomes[t.id], undefined,questions[t.id]);
    })));
    const coordinatorThread=coordinatorId?await (this.a.waitingCoordinator??this.a.getThread)(coordinatorId).catch(()=>null):null;
    const coordinatorSignals=coordinatorThread?await this.a.idleSignals(coordinatorId):undefined;
    await readQuestion(coordinatorId,!!coordinatorSignals?.pending);
    if(coordinatorThread&&questions[coordinatorId]&&!outcomes[coordinatorId])outcomes[coordinatorId]={since:coordinatorThread.updatedAt??0};
    const coordinator=coordinatorThread?toModelNode({id:coordinatorId,parentId:null,title:t('coordinator.title'),activityAt:coordinatorThread.updatedAt??0,status:coordinatorThread.status,pending:!!coordinatorSignals?.pending,backgroundWork:false,archived:coordinatorThread.archivedAt!=null},false,outcomes[coordinatorId],undefined,questions[coordinatorId]):undefined;
    const displayOutbox=await toolStage('readState.outbox',()=>this.outboxCounts(coordinatorId,ignoreOutbox,config.projectId,projection));
    for(const node of nodes)if(node.route?.deliveryDeferred)delete displayOutbox[node.id];
    const options={coordinator,now:this.now(),cutover,outbox:displayOutbox};
    let model=buildDirectionModel(coordinatorId,nodes,options);
    const turnOutcomes:Record<string,TurnOutcome>={};
    const workPort=display?displayWorkPort(this.a,this.outcomes):this.a.workOutcomes;
    const outcomeRows=[...model.ready,...model.quiet,...model.failed,...model.needsYou.filter(row=>nodes.find(n=>n.id===row.id)?.route?.failedTwice)];
    await toolStage('readState.workOutcomes',async()=>{if(this.a.workOutcomes)await readBatches(outcomeRows,async row=>{
      const read=await readWorkOutcome(workPort!,config.projectId,row.id);
      turnOutcomes[row.id]=read;
      const node=nodes.find(n=>n.id===row.id)!;node.turnOutcome=read;
      if(read.outcome)node.lastActivityAt=Math.max(node.lastActivityAt??node.activityAt,read.outcome.createdAt);
      if(!read.hasAnyOutcome&&row.state==='ready'){const legacy=await this.a.kvGet<{text?:string}>(K.lastResultPrefix+row.id);if(legacy?.text)lastResults[row.id]=node.lastResult=resultPreview(legacy.text);}
    });
    });
    model=buildDirectionModel(coordinatorId,nodes,options);
    const helperProgress=includeHelperProgress?await toolStage('readState.helperProgress',()=>readHelperProgress(config.projectId,coordinatorId,children,workPort,id=>this.outcomes.receipt(id),id=>this.a.idleSignals(id),display&&helperScope==='project'?projectHelperSignals(this.a):undefined,settledRead,nativeEdge(this.a),display?this.a.settled:undefined)):{};
    return { outcomes, lastResults, model, cutover,questions,turnOutcomes,projection,nodes,modelOptions:options,helperProgress };
  }

  /** Coordination state, holder, chips and result line; not the Tasks board group. Null outside a managed direction. */
  async derived(config: ProjectConfig, threadId: string): Promise<{ state: string; holder: string | null; chips: unknown[]; resultLine?: string; direction: string } | null> {
    const coordinatorId = config.coordinatorThreadId;
    const t = await threadRow(this.a, threadId);
    if (!coordinatorId || !t) return null;
    const rootRow = await this.root(t, coordinatorId);
    if (!rootRow) return null;
    // This direction and its helpers from the thread index (a report's row pass has just refreshed their rows); siblings
    // cannot change its state. Archived helpers stay in, as the project listing showed them: their activity and live
    // descendants count. No listing and no enrichment: the stale chip reads its completed turn in view.
    const root: ThreadInfo = { ...rootRow, model: null, permissionMode: null, turn: null };
    const graph = (await this.a.threadGraph(t.projectId)).map(g => ({ ...g, parentId: g.parentThreadId }));
    const rows = await Promise.all(subtreeOf(root.id, graph).map(c => threadRow(this.a, c.id)));
    const children: ThreadInfo[] = rows.flatMap(c => c ? [{ ...c, model: null, permissionMode: null, turn: null }] : []);
    const { model } = await this.readState(config, [root, ...children], undefined, undefined, {display:true,helperProgress:false});
    const row = this.rowOf(model, root.id) ?? model.resolved.find(r => r.id === root.id);
    if (!row) return null;
    const holder = row.state === "needsYou" || row.state === "failed" ? "owner" : row.state === "ready" ? "coordinator" : row.state === "working" || row.state === "waiting" ? "agent" : null;
    return { direction: root.id, state: row.state, holder, chips: row.chips, ...(row.resultLine ? { resultLine: row.resultLine } : {}) };
  }

  private async managed(threadId: string): Promise<{ t: ThreadRow; coordinatorId: string; config: ProjectConfig } | null> {
    const t = await threadRow(this.a, threadId);
    if (!t || !this.brain.isEnabled(t.projectId)) return null;
    const config = await this.brain.read(t.projectId, false), coordinatorId = config.coordinatorThreadId;
    if (!coordinatorId || t.id === coordinatorId || await this.a.kvGet(transitionKey(t.projectId))) return null;
    const meta = await this.a.getMetadata(t.id);
    if (!meta.projectChild || meta.coordinatorThreadId !== coordinatorId || !await this.a.isDescendant(t.id, coordinatorId)) return null;
    return { t, coordinatorId, config };
  }

  /** The direction (child of the coordinator) above or at `t`, or null for a thread that is not under one. */
  private async root(t: ThreadRow, coordinatorId: string): Promise<ThreadRow | null> {
    let cur: ThreadRow | null = t;
    for (let depth = 0; cur && depth < 12; depth++) {
      if (cur.parentThreadId === coordinatorId) return cur;
      cur = cur.parentThreadId ? await threadRow(this.a, cur.parentThreadId) : null;
    }
    return null;
  }

  // ----- floor: upward guard, silent policy ---------------------------------------------------------------------

  /** True when an agent-sent input from a managed thread targets one of its ancestors (the coordinator included). */
  async isUpward(projectId: string, senderId: string, targetId: string): Promise<boolean> {
    if (senderId === targetId || !this.brain.isEnabled(projectId)) return false;
    const coordinatorId = this.brain.cachedConfig(projectId)?.coordinatorThreadId;
    if (!coordinatorId || senderId === coordinatorId) return false;
    const meta = await this.a.getMetadata(senderId);
    return !!meta.projectChild && meta.coordinatorThreadId === coordinatorId && await this.a.isDescendant(senderId, targetId);
  }

  // ----- inputs --------------------------------------------------------------------------------------------------

  /** Called for every input sent to a thread: new owner/work input resets retry and wake state. */
  async input(event: Pick<ChildInputEvent, "projectId" | "threadId" | "kind" | "sender"> & { ownerInput?: boolean; consultationReply?:{outcomeId:string;token:string} }): Promise<void> {
    if (this.disposed || event.kind === "internal") return;
    const m = await this.managed(event.threadId);
    if (!m) return;
    const root = await this.root(m.t, m.coordinatorId);
    if (!root) return;
    if(event.consultationReply&&event.sender&&await this.validReply(event.sender,event.threadId,event.consultationReply))return;
    await this.stale.reset(m.t.id);
    if (event.kind === "wake") {
      const wake = await this.a.kvGet<Wake>(K.routeWakePrefix + m.t.id);
      if (wake) await this.a.kvSet(K.routeWakePrefix + m.t.id, { count: wake.count });
      return this.a.publishStateChanged(m.t.projectId);
    }
    // New work or owner input starts a new episode for this thread: the retry marks and the wake count reset.
    const retry = await this.a.kvGet<Retry>(K.routeRetryPrefix + m.t.id);
    // The platform's own retry is a sender-less core send that the dispatch hook sees as owner input; it must not count as owner input.
    if (event.kind === "owner" && retry?.state === "scheduled" && retry.issued) return;
    if (retry && retry.state !== "scheduled") await this.a.kvSet(K.routeRetryPrefix + m.t.id, null);
    await this.a.kvSet(K.routeWakePrefix + m.t.id, null);
    this.a.publishStateChanged(m.t.projectId);
  }

  /** Native identity, never the idle event's plugin clock stamp, controls reminders. */
  /** `commit` owns the thread key for KV steps; membership and outcome facts
   * are read before it and the reminder is sent after it. */
  async idle(thread:ThreadInfo,last:string|null,commit:ThreadCommit=job=>job(),fence?:()=>boolean,settle:ThreadCommit=commit):Promise<void>{
    if(this.disposed)return;
    if(this.brain.isEnabled(thread.projectId)&&(await this.brain.read(thread.projectId,false)).coordinatorThreadId===thread.id){
      await this.rearmDelivery(thread.projectId);return;
    }
    const m=await this.managed(thread.id);if(!m)return;
    await commit(async()=>{await this.retryEnded(m.t);await this.stale.reset(m.t.id);});
    // The turn ended: this thread's own quiet timer, never a project sweep.
    await this.stale.armIdle(m.t.projectId,m.t.id);
    await this.outcomeDelivery.observe(m.t.projectId,m.t.id,last,undefined,commit,fence,settle);
    // The plugin stamp is display history only; never outcome admission or logical turn identity.
    await this.rearmDelivery(m.t.projectId);
  }
  private async retryEnded(t:ThreadRow,guard:()=>void=()=>{}){const retry=await this.a.kvGet<Retry>(K.routeRetryPrefix+t.id);if(t.status==='idle'&&retry?.state==='scheduled'&&retry.issued)await this.writeRetry(t.id,{...retry,state:'retried'},guard);}
  private rowOf(model:DirectionModel,id:string):PanelRow|undefined{return [...model.needsYou,...model.failed,...model.waiting,...model.working,...model.ready,...model.quiet,...model.resolved].find(r=>r.id===id&&!r.earlier);}
  private arm(coordinatorId:string,ms:number,timerKey=coordinatorId,run:()=>Promise<void>=()=>this.flush(coordinatorId)){
    const at=this.now()+Math.max(0,ms);if(this.disposed||(this.timerAt.get(timerKey)??Infinity)<=at)return;
    clearTimeout(this.timers.get(timerKey));this.timerAt.set(timerKey,at);
    const timer=setTimeout(()=>{this.timers.delete(timerKey);this.timerAt.delete(timerKey);void this.background('router-timer:'+timerKey,run).catch(this.log);},Math.max(0,ms));timer.unref?.();this.timers.set(timerKey,timer);
  }
  /** First timer: the 60 s digest window, or the fast deadline (D4) of the record just filed. Only a fresh record's insert passes it; every re-arm of an older record uses the plain window, so no path arms at or before now. */
  private armOutcome(projectId:string,records:readonly Pick<OutcomeRecord,'kind'|'next'|'createdAt'>[]=[]){this.arm(projectId,Math.min(DIGEST_WINDOW_MS,this.outcomeDelivery.nextDueIn(records)),`outcome:${projectId}`,async()=>{const c=await this.brain.read(projectId,false);if(c.coordinatorThreadId)await this.flush(c.coordinatorThreadId,1);});}
  private async deliveryCurrent(projectId:string,coordinator:string){return !this.disposed&&this.brain.isEnabled(projectId)&&(await this.brain.read(projectId,false)).coordinatorThreadId===coordinator&&!await this.a.kvGet(transitionKey(projectId));}
  private async rearmDelivery(projectId:string){
    const coordinator=(await this.brain.read(projectId,false)).coordinatorThreadId;
    if(coordinator)await this.outcomeDelivery.rearm(projectId,coordinator,()=>this.parentAwaitingChoice(coordinator),id=>this.helperWork(id,projectId),()=>this.deliveryCurrent(projectId,coordinator));
    await this.slots.rearm(projectId).catch(this.log);
  }
  /** Directions of the coordinator closed in (since, until]: the closes a slot turn lists. */
  private async closedDirections(projectId:string,coordinator:string,since:number,until:number):Promise<SlotItem[]>{
    const items:SlotItem[]=[];
    for(const t of await this.a.listChildren(coordinator,projectId)){
      if(t.parentThreadId!==coordinator)continue;
      const at=(await this.a.getMetadata(t.id)).resolvedAt;
      if(at!==undefined&&at>since&&at<=until)items.push({threadId:t.id,kind:'close',summary:`Closed: ${t.title??t.id}`,at});
    }
    return items;
  }
  async flush(coordinatorId:string,maxDeliveries=Infinity){
    const t=await this.a.getThread(coordinatorId);
    if(this.disposed||!t||!this.brain.isEnabled(t.projectId)||(await this.brain.read(t.projectId,false)).coordinatorThreadId!==coordinatorId)return;
    if(await this.a.kvGet(transitionKey(t.projectId))){
      if((await this.outcomes.open(t.projectId)).some(o=>!o.receipt))this.armOutcome(t.projectId);
      return;
    }
    await this.outcomeDelivery.flush(t.projectId,coordinatorId,()=>this.parentAwaitingChoice(coordinatorId),id=>this.helperWork(id,t.projectId),maxDeliveries,()=>this.deliveryCurrent(t.projectId,coordinatorId));
  }
  private async helperWork(directionId:string,projectId:string){
    const read=async()=>{
    const children=await (this.a.listChildFacts??this.a.listChildren).call(this.a,directionId,projectId),byId=new Map(children.map(t=>[t.id,t]));
    // The hold only needs native status/queue/background facts. Share one
    // project listing instead of re-listing the project for every idle helper.
    const ids=children.map(t=>t.id),signals=this.a.statusSignalsMany?await this.a.statusSignalsMany(ids):this.a.idleSignalsMany?await this.a.idleSignalsMany(ids):undefined;
    for(const child of children){
      let parent=child.parentThreadId;
      for(let depth=0;parent&&parent!==directionId&&depth<12;depth++)parent=byId.get(parent)?.parentThreadId??null;
      if(parent!==directionId||child.archivedAt!=null||(await this.a.getMetadata(child.id)).resolved)continue;
      const signal=signals?.[child.id]??await this.a.idleSignals(child.id),retry=await this.a.kvGet<Retry>(K.routeRetryPrefix+child.id);
      if(RUNNING_CHILD_STATUSES.some(status=>status===child.status)||signal.queuedWork==='waiting'||signal.backgroundRunning||retry?.state==='scheduled'&&this.now()<retry.dueAt+RETRY_GRACE_MS)return true;
    }
    return false;
    };
    return this.a.listingPass?this.a.listingPass(read):read();
  }
  /** Why an ended work turn is a tracked wait, if it is (P1): its reminder waits for the turn or notice that ends the wait. Host reads only. */
  private async trackedWait(threadId:string,projectId:string):Promise<string|undefined>{
    // A wake input clears dueAt; a wake that never arrived stops holding after a grace period.
    const wake=await this.a.kvGet<Wake>(K.routeWakePrefix+threadId);
    if(wake?.dueAt!==undefined&&wake.dueAt+WAKE_HOLD_GRACE_MS>this.now())return 'wake';
    const signals=await this.a.idleSignals(threadId);
    if(signals.pending)return 'owner-question';
    if(signals.backgroundRunning)return 'background';
    if(await this.helperWork(threadId,projectId))return 'child';
    if(this.a.readThreadPlans&&singleStepInProgress((await readNativePlans(this.a,[threadId])).plans[threadId]))return 'plan';
    return undefined;
  }
  async flushHelpers(coordinatorId:string){await this.flush(coordinatorId);}
  /** Preparation (no key): membership, implication targets and the active
   * turn are host reads, after a fence snapshot. */
  async prepareOutcome(ctx:ToolContext,raw:unknown):Promise<PreparedOutcome>{
    const snapshot=authorityFence(this.a).snapshot(ctx.projectId);
    const m=await this.managed(ctx.threadId);
    if(!m||m.t.projectId!==ctx.projectId||m.t.archivedAt!=null||(await this.a.getMetadata(ctx.threadId)).resolved||!m.t.parentThreadId)throw new RpcRefusal('forbidden','Current unresolved managed caller required');
    const tasks=((raw as {implications?:{taskId?:string}[]}).implications??[]).flatMap(item=>item.taskId?[item.taskId]:[]);
    for(const id of tasks){const target=await threadRow(this.a,id);if(!target||target.projectId!==ctx.projectId||!await this.a.isDescendant(id,m.coordinatorId))throw Error('Foreign implication task');}
    const submission=await this.outcomes.prepareSubmit(ctx,{projectId:ctx.projectId,threadId:ctx.threadId,parentId:m.t.parentThreadId},raw);
    await this.outcomes.confirmSubmit(submission);
    return {submission,coordinatorId:m.coordinatorId,current:snapshot([m.coordinatorId,ctx.threadId,m.t.parentThreadId,...tasks])};
  }
  /** Commit (caller holds `thread:<caller>`): KV and brain only. */
  async commitOutcome(ctx:ToolContext,prepared:PreparedOutcome){
    const result=await this.outcomes.commitSubmit(prepared.submission,async()=>{
      if(!prepared.current()||!this.brain.isEnabled(ctx.projectId)||(await this.brain.read(ctx.projectId,false)).coordinatorThreadId!==prepared.coordinatorId||await this.a.kvGet(transitionKey(ctx.projectId)))
        throw Error('Caller membership changed during submission. Try again.');
    });
    // The committed submission already says kind and next: no read-back that could turn a committed report into an error.
    const sent=prepared.submission.data;
    if(result.outcomeId)this.armOutcome(ctx.projectId,sent.action==='report'?[{kind:sent.kind,...(sent.next?{next:sent.next}:{}),createdAt:this.now()}]:[]);
    return {ok:true as const,...result};
  }
  async submitOutcome(ctx:ToolContext,raw:unknown){return this.commitOutcome(ctx,await this.prepareOutcome(ctx,raw));}
  private async outcomeRiders(projectId:string,target:string,records:OutcomeRecord[],trace:DeliveryTrace){
    const config=await deliveryStep('riders-config',trace,()=>this.brain.read(projectId,false)),children=await deliveryStep('riders-children',trace,()=>this.a.listChildren(target,projectId));
    const {model}=await deliveryStep('riders-state',trace,()=>this.readState(config,children,undefined,undefined,{helperProgress:false}));
    const previous=(await this.a.kvGet<{snapshot?:Record<string,string>}>(outcomeKey(OP.pointer,'riders',target)))?.snapshot??{};
    const snapshot:Record<string,string>={},changed:string[]=[];
    const represented=new Set(records.map(r=>r.threadId));
    for(const row of [...model.needsYou,...model.failed,...model.waiting,...model.working,...model.ready,...model.quiet]){
      const state=`${row.state}:${this.reason(row)}`;snapshot[row.id]=state;
      if(!represented.has(row.id)&&previous[row.id]!==state&&['needsYou','failed'].includes(row.state))changed.push(`${row.title} → ${row.state==='failed'?'Failed':'Needs you'} (${this.reason(row)}).`);
    }
    const memory=await deliveryStep('riders-memory',trace,()=>countInbox(this.brain.path(projectId)));
    return {lines:[...(changed.length?[`Coordination changes since last digest (not Tasks groups): ${changed.join(' ')}`]:[]),...(memory?[`Memory inbox: ${memory} pending`]:[])],snapshot};
  }
  /** The question's parent, or the coordinator that replaced it (its record was routed there). */
  private async asks(record:OutcomeRecord,parentId:string){
    if(record.parentId===parentId)return true;
    const route=await this.outcomeDelivery.route(record);
    if('held' in route)throw new UnknownQuestionRoute(route.held);
    return 'target' in route&&route.target===parentId;
  }
  private async association(parentId:string,childId:string,outcomeId:string,question:boolean){
    const record=await this.outcomes.record(outcomeId),child=await threadRow(this.a,childId);
    if(!record||(record.kind==='question')!==question||!await this.outcomes.routedTo!(record,parentId)||record.threadId!==childId||child?.parentThreadId!==parentId||child.archivedAt!=null||(await this.a.getMetadata(childId)).resolved)throw Error(question?'Invalid or stale consultation association':'Invalid or stale outcome association');
    return record;
  }
  async prepareRework(parentId:string,childId:string,outcomeId:string){
    return this.association(parentId,childId,outcomeId,false);
  }
  async prepareReply(parentId:string,childId:string,outcomeId:string){
    await this.replyAssociation(parentId,childId,outcomeId);
    return this.reserveReply(parentId,childId,outcomeId);
  }
  /** Host half of `prepareReply`: preparation, never under a key. */
  async replyAssociation(parentId:string,childId:string,outcomeId:string){await this.association(parentId,childId,outcomeId,true);}
  /** KV half of `prepareReply`: the commit after `replyAssociation`. */
  async reserveReply(parentId:string,childId:string,outcomeId:string){
    const key=outcomeKey(OP.reply,outcomeId),old=await this.a.kvGet<{state:string;token:string}>(key);
    if(old&&old.state!=='pending')throw Error('Consultation is already answered');
    const token=old?.token??randomUUID();await this.a.kvSet(key,{state:'pending',token,outcomeId,parentId,askingChildId:childId});return {outcomeId,token};
  }
  async validReply(parentId:string,childId:string,reply:{outcomeId:string;token:string}){
    const child=await threadRow(this.a,childId);
    if(!child||child.parentThreadId!==parentId||child.archivedAt!=null||(await this.a.getMetadata(childId)).resolved)return false;
    const r=await this.outcomes.record(reply.outcomeId),state=await this.a.kvGet<{token:string;parentId:string;askingChildId:string}>(outcomeKey(OP.reply,reply.outcomeId));
    return !!r&&r.kind==='question'&&await this.asks(r,parentId)&&r.threadId===childId&&state?.token===reply.token&&state.parentId===parentId&&state.askingChildId===childId;
  }
  async finishReply(reply:{outcomeId:string;token:string},disposition:'answered'|'owner-required'='answered'){
    const key=outcomeKey(OP.reply,reply.outcomeId),state=await this.a.kvGet<{token:string}>(key);if(state?.token!==reply.token)throw Error('Reply provenance changed');
    // The reply is durable before the open question goes; a crash between them only leaves an answered question the read filters out.
    await this.a.kvSet(key,{...state,state:disposition,answeredAt:this.now()});
    const record=await this.outcomes.record(reply.outcomeId);if(record)await this.outcomes.closeQuestion(record);
  }
  async checkDispatch(projectId:string,sender:string,target:string,reply?:{outcomeId:string;token:string}):Promise<string|null>{
    if(await this.a.kvGet(transitionKey(projectId)))return 'Coordinator transition is active';
    const t=await threadRow(this.a,target),meta=t&&await this.a.getMetadata(target);
    if(reply){
      if(t?.projectId===projectId&&meta?.projectChild&&t.parentThreadId===sender&&await this.validReply(sender,target,reply))return null;
      return 'Invalid or stale consultation association';
    }
    // A live owner turn in the target never refuses a coordinator message: the send queues behind it (see ownerTurnOpen).
    return null;
  }
  /** The target is inside an owner episode (the rule is `ownerEpisodeOpen`). A coordinator message is never steered into it nor refused: it queues behind it. */
  async ownerTurnOpen(threadId:string):Promise<boolean>{
    const t=await threadRow(this.a,threadId);if(!t)return false;
    const meta=await this.a.getMetadata(threadId);if(meta.resolved||t.archivedAt!=null)return false;
    return ownerEpisodeOpen(this.outcomes,t.projectId,threadId,await this.a.outcomeHost(threadId));
  }
  reason(row: PanelRow): string {
    // Notes (delivery failed, not delivered: stopped) never name why a row needs you.
    const c = row.chips.find(c => !isNoteChip(c));
    if (!c) return "needs you";
    switch (c.kind) {
      case "asks": return `${c.role} asks`;
      case "helperFailed": return `${c.role} failed`;
      case "failedTwice": return "failed twice";
      case "looping": return "looping";
      case "failed": return "failed";
      default: return "a question";
    }
  }

  /** Native send owns busy-parent queueing; only an actual interaction defers outcomes. */
  private async parentAwaitingChoice(id:string){return (await this.a.idleSignals(id)).pending;}

  /** Legacy visible/stale notices still wait for native execution and interactions. */
  private async coordinatorMayBeWriting(id:string){
    const thread=await threadRow(this.a,id).catch(()=>null);
    return !!thread&&(RUNNING_CHILD_STATUSES.includes(thread.status)||(await this.a.idleSignals(id)).pending);
  }
  private async rhythmOn(coordinatorId: string) {
    try { const projectId = (await this.a.getThread(coordinatorId))?.projectId; return !!projectId && !!await this.rhythm.read(projectId); } catch { return false; }
  }
  /** Sends with the first live direction as sender; an invalid sender moves on to the next. `sender` is the one used, or null; `transport` marks a failure that may have delivered. */
  private async deliver(coordinatorId: string, text: string, directionIds: string[], reason: "helper-result" | "direction-result" | "coordinator-background" = "direction-result",fence?:()=>boolean): Promise<{ sender: string | null; transport: boolean; queuedId?: string;fenced?:boolean }> {
    for (const id of directionIds) {
      const sender = await threadRow(this.a, id);
      if (!sender || sender.archivedAt != null) continue;
      try { const result = await this.a.sendUserMessage(coordinatorId, text, id, reason,fence); return { sender: id, transport: false, ...(result?.queuedId ? { queuedId: result.queuedId } : {}) }; }
      catch (error) {
        if((error as {notSent?:boolean;code?:string}|null)?.notSent===true&&(error as {code?:string}).code==='fenced')return {sender:null,transport:false,fenced:true};
        if ((error as { code?: string }).code !== INVALID_SENDER) { this.log(error); return { sender: null, transport: true }; }
      }
    }
    return { sender: null, transport: false };
  }

  // ----- wake ----------------------------------------------------------------------------------------------------

  /** `wprojects_wake`: a managed thread schedules its own next turn. */
  async wake(ctx: ToolContext, raw: unknown): Promise<ToolResult<Record<string, unknown>> & Record<string, unknown>> {
    if (!this.brain.isEnabled(ctx.projectId)) return { ok: false, refusal: "not-enabled", message: "Project is disabled" };
    const config = await this.brain.read(ctx.projectId, false);
    const parsed = wakeSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, refusal: "invalid-args", message: "inMinutes must be a whole number from 1 to 1440; note is optional text." };
    try { await this.member({ projectId: ctx.projectId, threadId: config.coordinatorThreadId ?? "" }, ctx.threadId); }
    catch (error) { if (error instanceof RpcRefusal) return { ok: false, refusal: "not-descendant", message: error.message }; throw error; }
    const wake = await this.a.kvGet<Wake>(K.routeWakePrefix + ctx.threadId) ?? { count: 0 };
    if (wake.count >= WAKE_CAP) return { ok: false, refusal: "cap-reached", message: WAKE_REFUSAL };
    const dueAt = this.now() + parsed.data.inMinutes * 60_000;
    const text = parsed.data.note ?? "";
    try {await this.a.scheduleSend(ctx.threadId,text,dueAt,ctx.threadId);}
    catch(error){return {ok:false,refusal:"failed",message:`Wake was not scheduled: ${error instanceof Error ? error.message : String(error)}`};}
    await this.a.kvSet(K.routeWakePrefix + ctx.threadId, { count: wake.count + 1, dueAt } satisfies Wake);
    this.a.publishStateChanged(ctx.projectId);
    return { ok: true, wakeAt: dueAt, inMinutes: parsed.data.inMinutes };
  }

  // ----- failure retry -------------------------------------------------------------------------------------------

  /** `turn.failed`: its payload is the failure fact; the journal pass decides and issues the retry. */
  async failed(event: ChildFailedEvent): Promise<void> {
    if (this.disposed) return;
    const t = await threadRow(this.a, event.threadId);
    if (t) await this.maintain(t.projectId, false, [event.threadId], [event]);
  }

  /** Commit (KV only): native leaves report failure once; other managed threads retain the one-retry policy.
   * Returns a new scheduled intent for the caller to issue after the commit. */
  private async failureDecision(t: ThreadRow, event: ChildFailedEvent, native: boolean, resolved: boolean, guard: () => void): Promise<Retry | undefined> {
    if (native) return;
    const record = await this.a.kvGet<Retry>(K.routeRetryPrefix + t.id);
    if (record?.state === "failedTwice" && record.requestId === event.requestId) { await this.finalFailure(t, event.requestId, resolved, guard); return; }
    if (record?.state === "scheduled" && record.requestId === event.requestId && event.attemptNumber < 2) return; // duplicate event of the original failure, issued or not yet
    if (event.attemptNumber >= 2 || record?.state === "scheduled") {
      await this.writeRetry(t.id, { requestId: event.requestId, state: "failedTwice", issued: true, dueAt: this.now(),...(event.turnId?{turnId:event.turnId}:{}),...(event.reason?{reason:event.reason}:{}) }, guard);
      await this.finalFailure(t, event.requestId, resolved);
      this.a.publishStateChanged(t.projectId);
      return;
    }
    const scheduled: Retry = { requestId: event.requestId, state: "scheduled", issued: false, dueAt: this.now() + RETRY_DELAY_MS };
    await this.writeRetry(t.id, scheduled, guard); // The scheduled intent owns dispatch and its factual settlement.
    this.a.publishStateChanged(t.projectId);
    return scheduled;
  }

  // ----- stalled turn --------------------------------------------------------------------------------------------

  /** `thread.active` (and startup recovery of an active thread): one timer per thread, no polling of the host. A thread that
   * is not a managed helper ends the chain at its first evaluation. */
  watchStalled(threadId:string){this.arm(threadId,STALLED_AFTER_MS,`stalled:${threadId}`,()=>this.stalledCheck(threadId));}

  /** A turn the provider stopped serving after a retryable error never ends in the host, so the parent hears of it here:
   * one `failure` outcome per request (idempotent by key), delivered like any helper failure. The thread is not touched. */
  private async stalledCheck(threadId:string):Promise<void>{
    if(this.disposed)return;
    const first=await threadRow(this.a,threadId);if(!first)return;
    const snapshot=authorityFence(this.a).snapshot(first.projectId);
    const m=await this.managed(threadId);
    if(!m||m.t.status!=='active'||m.t.archivedAt!=null||!m.t.parentThreadId||!this.a.stalledTurn)return;
    const stall=await this.a.stalledTurn(threadId);
    const quiet=stall?this.now()-stall.since:0;
    // Still running and not yet quiet long enough (or never stalled): look again when it could be.
    if(!stall||quiet<STALLED_AFTER_MS){this.arm(threadId,stall?STALLED_AFTER_MS-quiet:STALLED_AFTER_MS,`stalled:${threadId}`,()=>this.stalledCheck(threadId));return;}
    const requestId=stall.requestId??`turn:${stall.turnId??stall.since}`;
    const fence=snapshot([m.coordinatorId,threadId,m.t.parentThreadId]);
    const guard=()=>{if(this.disposed||!fence())throw new Error('Stalled-turn signal revoked');};
    try{
      await this.journalUnit([`thread:${threadId}`],async()=>{
        guard();
        if((await this.a.getMetadata(threadId)).resolved)return;
        const key=outcomeKey(OP.record,m.t.projectId,threadId,'stalled-turn',requestId);
        if(await this.a.kvGet(key))return;
        const record:OutcomeRecord={version:1,outcomeId:key,projectId:m.t.projectId,threadId,parentId:m.t.parentThreadId!,turnId:stall.turnId??`request:${requestId}`,requestId,createdAt:this.now(),kind:'failure',summary:stalledSummary(stall,quiet),evidence:[],implications:[]};
        await this.outcomes.insert(record,guard);this.armOutcome(m.t.projectId,[record]);
      });
      this.a.publishStateChanged(m.t.projectId);
    }catch(error){if(!(error instanceof Error&&error.message==='Stalled-turn signal revoked'))throw error;}
  }

  /** Startup recovery of a `turn.failed` missed while unloaded: the prepared candidate read, decided in the commit. */
  private async candidateDecision(t: ThreadRow, failure: Awaited<ReturnType<ServerAdapter['candidateFailure']>>, seeded: number, native: boolean, resolved: boolean, guard: () => void): Promise<Retry | undefined> {
    const retry = await this.a.kvGet<Retry>(K.routeRetryPrefix + t.id);
    if ((t.updatedAt ?? 0) <= seeded || retry && (retry.at ?? 0) >= (t.updatedAt ?? 0)) return;
    if (!failure) { await this.writeRetry(t.id, retry ?? { requestId: '', state: 'seen', issued: false, dueAt: this.now() }, guard); return; }
    const event = { threadId: t.id, requestId: failure.requestId, ...(failure.turnId ? { turnId: failure.turnId } : {}), ...(failure.reason ? { reason: failure.reason } : {}) };
    if (failure.createdAt > seeded && retry?.state === 'scheduled' && retry.issued && failure.createdAt > retry.dueAt) return this.failureDecision(t, { ...event, attemptNumber: 2 }, native, resolved, guard);
    if (failure.createdAt > seeded && (!retry || retry.requestId !== failure.requestId && retry.state !== 'scheduled')) return this.failureDecision(t, { ...event, attemptNumber: 1 }, native, resolved, guard);
    await this.writeRetry(t.id, retry?.requestId === failure.requestId || retry?.state === 'scheduled' ? retry : { requestId: failure.requestId, state: 'seen', issued: false, dueAt: this.now() }, guard);
  }

  private async writeRetry(threadId: string, record: Retry, guard:()=>void=()=>{}) {
    guard();
    await this.a.kvSet(K.routeRetryPrefix + threadId, { ...record, at: this.now() } satisfies Retry);
  }

  /** Effect: one `threads.retry` behind the fence, compared right before the SDK call. Each settlement replaces
   * only this intent. A fenced intent stays scheduled and unissued; the next current activation reconsiders it. */
  private async issueRetry(t: ThreadRow, record: Retry, native: boolean, fence: () => boolean, settle: ThreadCommit, resolved: boolean) {
    const key = K.routeRetryPrefix + t.id;
    const own = (write: (current: Retry) => Promise<void>) => settle(async () => {
      const current = await this.a.kvGet<Retry>(key);
      if (current?.state === 'scheduled' && !current.issued && current.requestId === record.requestId) await write(current);
    });
    try {
      if (native) { await own(async () => { await this.a.kvSet(key, null); }); return; }
      if (!fence()) return;
      try {
        await this.a.retryTurn(t.id, record.requestId, record.dueAt);
        await own(current => this.writeRetry(t.id, { ...current, issued: true }));
      } catch (error) {
        this.log(error);
        await own(async current => { await this.writeRetry(t.id, { ...current, state: "failedTwice", issued: true, refused: true }); await this.finalFailure(t, record.requestId, resolved); });
        this.a.publishStateChanged(t.projectId);
      }
    } finally { this.retryInflight.delete(t.id); }
  }

  /** KV only: `t` and `resolved` come from preparation. */
  private async finalFailure(t:ThreadRow,requestId:string,resolved:boolean,guard:()=>void=()=>{}){
    if(t.archivedAt!=null||resolved||!t.parentThreadId)return;
    const key=outcomeKey(OP.record,t.projectId,t.id,'native-failure',requestId);
    if(await this.a.kvGet(key))return;
    const failure=await this.a.kvGet<Retry>(K.routeRetryPrefix+t.id);
    // The agent already reported this failed request itself.
    if(failure?.turnId&&(await this.outcomes.turnRecords(t.projectId,t.id,failure.turnId)).some(r=>r.kind==='failure'&&r.requestId===requestId))return;
    const record:OutcomeRecord={version:1,outcomeId:key,projectId:t.projectId,threadId:t.id,parentId:t.parentThreadId,turnId:failure?.turnId??`request:${requestId}`,requestId,createdAt:this.now(),kind:'failure',summary:failure?.reason?.slice(0,2000)??(failure?.refused?'Native retry refused':'Native task failed twice'),evidence:[],implications:[]};
    await this.outcomes.insert(record,guard);this.armOutcome(t.projectId,[record]);
  }
  /** Maintenance only, once per project; caller holds the protocol serial job. Presentation must never invoke it. */
  async adoptLegacy(projectId:string,coordinatorId:string){await adoptLegacyOutcomes(this.outcomes,this.a,projectId,coordinatorId);}
  /** Level-triggered typed-record discovery without the delivery flush; host completions never admit reports. */
  async reconcile(projectId:string,changedIds?:readonly string[]){await this.pass(projectId,false,changedIds,[],false);}

  /** Journal-driven recovery: reconcile, then flush what is due; the flush keeps the batching window and retry backoff. */
  async onJournalEvent(projectId: string, threadIds?:readonly string[]): Promise<void> {
    await this.pass(projectId,false,threadIds,[],true);
  }

  /** Recovery for terminal thread events (`threadIds`, with their `turn.failed` facts) or, without ids, the one
   * bounded startup pass. Discovery grants no authority: each unit validates the current coordinator and thread. */
  async maintain(projectId:string,activation=false,threadIds?:readonly string[],failures:readonly ChildFailedEvent[]=[]):Promise<void>{
    await this.pass(projectId,activation,threadIds,failures,true);
  }

  private async pass(projectId:string,activation:boolean,threadIds:readonly string[]|undefined,failures:readonly ChildFailedEvent[],flush:boolean):Promise<void>{
    const revoked=new Error('Journal recovery preparation revoked');
    const snapshot=authorityFence(this.a).snapshot(projectId);
    const projectFence=snapshot([]);
    const check=(current:()=>boolean)=>{if(this.disposed||!this.brain.isEnabled(projectId)||!current())throw revoked;};
    try {
      check(projectFence);
      const coordinator=(await this.brain.read(projectId,false)).coordinatorThreadId;if(!coordinator||await this.a.kvGet(transitionKey(projectId)))return;
      const projectGuard=()=>check(snapshot([coordinator]));
      const checkpoint=recoveryCheckpoint(projectGuard);
      await checkpoint();
      const skipChild=(error:unknown)=>{if(error!==revoked)throw error;projectGuard();};
      // No admission hidden in adoptLegacy: rotation supplies its own caller-owned commit.
      let legacyIncomplete=false;
      if(!threadIds)await adoptLegacyOutcomes(this.outcomes,this.a,projectId,coordinator,async(job,source,dependencies=[])=>{
        // A refused entry must be reconsidered, but does not invalidate other entries.
        if(!source&&legacyIncomplete){projectGuard();return;}
        const legacyGuard=()=>check(snapshot([coordinator,...dependencies,...(source?[source]:[])]));
        try { await this.journalUnit(source?[`thread:${source}`]:[`project:${projectId}`],async()=>{legacyGuard();await job();}); }
        catch(error){skipChild(error);legacyIncomplete=true;}
      },()=>projectGuard());
      const full=!threadIds;
      await checkpoint();
      const listed=threadIds?undefined:new Map((await (this.a.listChildFacts??this.a.listChildren).call(this.a,coordinator,projectId)).map(t=>[t.id,t] as const));
      await checkpoint();
      const ids=threadIds?[...new Set(threadIds)]:[...listed!.keys()];
      const seeded=full?(await this.a.kvGet<{at:number}>(outcomeKey(OP.migration,'failures',projectId))??await this.a.kvGet<{at:number}>(K.routeReconcileCutoverPrefix+projectId))?.at:undefined;
      for(const id of ids){
        await checkpoint();
        try { await this.journalThread(projectId,coordinator,id,{activation,full,seeded,failures:failures.filter(e=>e.threadId===id),known:listed?.get(id)},projectGuard,check,revoked); }
        catch(error){skipChild(error);}
      }
      await checkpoint();
      if(full)await this.journalUnit([`project:${projectId}`],async()=>{
        projectGuard();const key=outcomeKey(OP.migration,'failures',projectId);
        if(await this.a.kvGet(key))return;
        projectGuard();await this.a.kvSet(key,{at:this.now()});
      });
      projectGuard();
      if(flush){await this.flush(coordinator,1);await this.slots.rearm(projectId).catch(this.log);}else await this.rearmDelivery(projectId);
      if(activation)await this.stale.maintain(projectId);
    } catch(error){if(error!==revoked)throw error;}
  }

  /** One thread: prepare (index-served membership and the host reads, after a fence capture) → short KV-only
   * `journal-record` commits → effects (retry, reminder) behind the captured fence → unfenced own-intent settlement. */
  private async journalThread(projectId:string,coordinator:string,id:string,o:{activation:boolean;full:boolean;seeded?:number;failures:readonly ChildFailedEvent[];known?:ThreadRow},projectGuard:()=>void,check:(current:()=>boolean)=>void,revoked:Error){
    // Per-unit capture precedes its first fresh host read. Discovery is not authority.
    const captured=authorityFence(this.a).snapshot(projectId);
    const current=async()=>{projectGuard();const config=await this.brain.read(projectId,false);projectGuard();if(config.coordinatorThreadId!==coordinator||await this.a.kvGet(transitionKey(projectId)))throw revoked;projectGuard();};
    await current();
    const t=o.known??await threadRow(this.a,id);
    projectGuard();
    // An archived child has nothing to recover unless activation or a failure fact concerns it.
    if(!t||t.projectId!==projectId||t.archivedAt!=null&&!o.activation&&!o.failures.length||!await this.a.isDescendant(id,coordinator))return;
    projectGuard();
    const meta=await this.a.getMetadata(id);projectGuard();if(!meta.projectChild||meta.coordinatorThreadId!==coordinator)return;
    const fence=captured([coordinator,id,...(t.parentThreadId?[t.parentThreadId]:[]),...(meta.directionThreadId?[meta.directionThreadId]:[])]);
    const guard=()=>{projectGuard();check(fence);};guard();
    const commit:ThreadCommit=job=>{guard();return this.journalUnit([`thread:${id}`],async()=>{await current();guard();return job();});};
    const settle:ThreadCommit=job=>this.journalUnit([`thread:${id}`],job);
    const resolved=!!meta.resolved,live=t.archivedAt==null&&!resolved;
    if(o.activation&&live&&t.status==='active')this.watchStalled(id);
    if(o.activation){
      guard();
      await this.outcomeDelivery.seed(id,guard,commit);
    }
    guard();
    const native=!!await this.a.usesNativeChildNotice?.(id);
    guard();
    // A missed `turn.failed` is recovered only by the startup pass; terminal events carry their own facts.
    let candidate:Awaited<ReturnType<ServerAdapter['candidateFailure']>>|undefined;
    if(o.full&&live&&t.status==='error'&&o.seeded!==undefined&&(t.updatedAt??0)>o.seeded&&((await this.a.kvGet<Retry>(K.routeRetryPrefix+id))?.at??-1)<(t.updatedAt??0))candidate=await this.a.candidateFailure(id).catch(()=>undefined);
    const stampKey=outcomeKey(OP.observed,'activity',id),stamp={updatedAt:t.updatedAt,status:t.status};
    const decided=await commit(async()=>{
      let issue:Retry|undefined;
      for(const event of o.failures)issue=await this.failureDecision(t,event,native,resolved,guard)??issue;
      const retry=await this.a.kvGet<Retry>(K.routeRetryPrefix+id);
      if(o.activation&&retry?.state==='scheduled'&&!retry.issued&&t.status==='error'&&!this.retryInflight.has(id))issue=retry;
      // Marked inside the commit: no later pass in this process re-issues an intent whose effect is running.
      const mark=(next:Retry|undefined)=>{if(next)this.retryInflight.add(id);return next;};
      if(!live)return {issue:mark(issue),observe:false};
      await this.retryEnded(t,guard);
      if(t.status==='error'&&retry?.state==='failedTwice')await this.finalFailure(t,retry.requestId,resolved,guard);
      if(candidate!==undefined)issue=await this.candidateDecision(t,candidate,o.seeded!,native,resolved,guard)??issue;
      // Native activity is a cost hint only; actual turn identity always comes from outcomeHost.
      const previous=await this.a.kvGet<typeof stamp>(stampKey);
      return {issue:mark(issue),observe:!previous||previous.updatedAt!==stamp.updatedAt||previous.status!==stamp.status};
    });
    if(decided?.issue)await this.issueRetry(t,decided.issue,native,fence,settle,resolved);
    if(!decided?.observe)return;
    await this.outcomeDelivery.observe(projectId,id,undefined,guard,commit,fence,settle,native);
    await commit(async()=>{await this.a.kvSet(stampKey,stamp);});
  }

  /** TODO(S2c): remove this logging copy when Protocol exposes its narrow thread-write port.
   * Keep Protocol.write's evidence while protocol.ts is reserved by parallel slices. */
  private journalUnit<T>(keys:readonly string[],job:()=>Promise<T>):Promise<T>{
    const queuedAt=this.now(),ownersAtWait=this.groups.owners(keys);
    return withoutToolBudget(()=>this.groups.run(keys,async()=>{
      const started=this.now(),waitMs=started-queuedAt;
      const fresh=()=>this.a.commitScope?this.a.commitScope(job):this.a.outsideListingPass?this.a.outsideListingPass(job):job();
      try{return await fresh();}finally{
        const holdMs=this.now()-started;
        if(waitMs>=500||holdMs>=500)try{this.a.deliveryLog?.(`wprojects-hold ${JSON.stringify({label:'journal-record',keys,priority:'maintenance',waitMs,holdMs,ownersAtWait})}`);}catch{/* Diagnostics cannot affect settlement. */}
        if(holdMs>=10000)this.log(new Error(`journal-record held the queue ${holdMs} ms resource=${keys.join(',')}`));
      }
    },{label:'journal-record',priority:'maintenance'}));
  }

  // ----- activation ----------------------------------------------------------------------------------------------

  /** Issues a retry lost between failure and send, and rearms the digest window of an undelivered outbox. Call outside write ownership; digest pages acquire their own groups. */
  async scan(onlyProjectId?: string): Promise<void> {
    try { await this.a.resumeRestartSeeds?.(onlyProjectId); } catch (error) { this.log(error); }

    for (const projectId of onlyProjectId ? [onlyProjectId] : this.brain.enabledIds()) try {
      if (!this.brain.isEnabled(projectId)) continue;
      const config = await this.brain.read(projectId, false);
      if (!config.coordinatorThreadId) continue;
      for (const t of await this.a.listChildren(config.coordinatorThreadId, projectId)) {
        await this.outcomeDelivery.seed(t.id);
        const record = await this.a.kvGet<Retry>(K.routeRetryPrefix + t.id);
        if (record?.state === "scheduled" && !record.issued && t.status === "error") await this.issueRetry(t, record, !!await this.a.usesNativeChildNotice?.(t.id), () => true, job => job(), false);
      }
      await this.stale.tick(projectId);
      await this.reconcile(projectId);
    } catch (error) { this.log(error); }
  }
}
