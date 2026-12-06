import {stateBoundaries,withoutStateBoundaries} from './state-boundary';
import { readRhythm } from './rhythm';
import type {StateReadCaller,StateRecoveryCause} from '../state-read-caller';
import {threadGraph} from '../app/thread-plans';
import {readTasksBoard} from './tasks-board-read';
import { readStatus } from './read-status';
import type { BoardDelivery } from "./board-attach";
import { agentCounts } from "./direction-model";
import {toolStage} from "./tool-deadline";
import {projectStateSpans} from "./project-state-stages";
import {outsideStageObservation} from "./stage-observation";
import {readNativePlans} from "./native-plan-read";
import { readBatches } from "./read-batches";
import { createKeptState, KEPT_CALLERS } from "./kept-state";
import { versioned } from "./state-versions";
import { stateWire } from "../bb-adapter-server";
// One project flight for display RPCs, mutation readbacks and the CLI.
import { createCoalescer, type ReadJoiners } from "../coalesce";
import type { createServerAdapter, serverRuntime } from "../bb-adapter-server";
import { KV_KEYS, type ProjectState, type ToolContext } from "../types";
import type { BrainStore } from "./brain";
import { coordinatorState, reachedCaps, rateWindows, projectLimits } from "./project-state";
import type { Protocol } from "./protocol";
import { RpcRefusal } from "./rpc-refusal";
import type { ProjectReads } from "./server-context";

interface ReadDeps {
  board?:BoardDelivery;
  adapter: ReturnType<typeof createServerAdapter>;
  runtime: ReturnType<typeof serverRuntime>;
  brain: BrainStore;
  protocol: Protocol;
  reconcile(id: string, configured: string | null, force?: boolean): void;
  labelNotice(id: string): string | undefined;
  /** A coordinator's startup recovery: joins the start pass that saw it, else recovers this project only (README § Startup recovery). */
  recoverCoordinator(projectId: string, coordinatorId: string): Promise<unknown>;
  /** Kept display state (default on). Off: every read builds, as build-semantics tests need. */
  keep?: boolean;
}

export function createProjectReads({ adapter, runtime, brain, protocol, reconcile, labelNotice, recoverCoordinator, board, keep = true }: ReadDeps): ProjectReads {
  const recoveredCoordinators = new Map<string,string>();
  // Display demand joins the build; explicit demand shares one fresh follow-up.
  const projectReads = createCoalescer<ProjectState>();
  // A fresh build: an owner refresh (README § Settled reads) never joins a running build; a follow-up refreshes when any
  // caller sharing it asked. Every settled build becomes the project's kept state.
  const build = (projectId: string, mode: 'explicit' | 'display', caller: StateReadCaller, refresh = false): Promise<ProjectState> =>
    projectReads(projectId, joiners => {
      const own = refresh || Object.entries(joiners).some(([c,n])=>n&&refreshes(c as StateReadCaller));
      const job = () => own ? refreshed(()=>readPass(projectId, caller,joiners)) : readPass(projectId, caller,joiners);
      return keep ? kept.track(projectId, own, job) : job();
    }, refresh?'explicit':mode, caller);
  // The background archived refresh has its own flight, beside the project's: it is slow (daily p90 24 s), and a mutation
  // readback or a signal's rebuild must not queue behind it. Concurrent builds of one project are safe: each has its own
  // listing pass, and SettledReads keeps no read that overlaps a write or a thread event.
  const refreshReads = createCoalescer<ProjectState>();
  // Kept display state (README § Kept display state): display callers get the last settled build at once.
  const kept = createKeptState({
    generation: id => adapter.stateGeneration?.(id) ?? 0,
    announce: id => adapter.announceState?.(id),
    build: (id, refresh) => refresh
      ? refreshReads(id, joiners => kept.track(id, true, () => refreshed(() => readPass(id, 'event', joiners))))
      : build(id, 'explicit', 'event'),
    version: state => state.enabled ? versioned(state, stateWire)?.version : undefined,
    logError: runtime.logError,
  });
  const projectState = (projectId: string, mode: 'explicit' | 'display' = 'explicit', caller: StateReadCaller = 'other',recovery?:StateRecoveryCause): Promise<ProjectState> => {
    try{if(recovery)adapter.deliveryLog?.('wprojects-state-recovery '+JSON.stringify({projectId:/^proj_[a-zA-Z0-9]+$/.test(projectId)?projectId:'',recovery}));}catch{/* Diagnostics cannot change read admission. */}
    if (!keep) return build(projectId, mode, caller, refreshes(caller));
    // Without a kept build (startup) a display caller joins the running build, typically the prewarm: a signal during it
    // rebuilds behind it and announces (kept-state `track`). Other callers keep post-call freshness.
    return kept.read(projectId, caller, () => build(projectId, KEPT_CALLERS.has(caller) && recovery !== 'deadline' ? 'display' : mode, caller, refreshes(caller)), recovery);
  };
  // Only the CLI refreshes on demand; display builds refresh in the background at most every KEPT_REFRESH_MS.
  const refreshes=(caller:StateReadCaller)=>caller==='cli';
  const refreshed=<T,>(job:()=>T):T=>adapter.settled?adapter.settled.refresh(job):job();
  // One build lists the project's live threads once (the coordinator, status and idle reads all share it); archived rows
  // stay settled between builds (README § Settled reads). The next build lists again.
  const displayed=<T,>(job:()=>Promise<T>):Promise<T>=>adapter.settled?adapter.settled.display(job):job();
  const readPass = (projectId: string, caller: StateReadCaller,joiners:ReadJoiners) => projectStateSpans(
    () => stateBoundaries(() => displayed(() => adapter.listingPass ? adapter.listingPass(() => readProjectState(projectId)) : readProjectState(projectId))),
    line => adapter.deliveryLog?.(line), {projectId,caller,joiners});
  const outside = <T,>(job: () => T): T => withoutStateBoundaries(()=>outsideStageObservation(()=>adapter.outsideListingPass ? adapter.outsideListingPass(job) : job()));
  async function readProjectState(projectId: string): Promise<ProjectState> {
    if (!brain.isEnabled(projectId)) return { enabled: false, projectId, next: `bb wprojects enable ${projectId}` };
    const config = await toolStage("projectState.config",async()=>brain.read(projectId, false));
    outside(() => reconcile(projectId, config.coordinatorThreadId));
    if (config.coordinatorThreadId && recoveredCoordinators.get(projectId)!==config.coordinatorThreadId) {
      const coordinatorId=config.coordinatorThreadId;
      recoveredCoordinators.set(projectId,coordinatorId); void outside(()=>recoverCoordinator(projectId,coordinatorId)).catch(runtime.logError);
    }
    const counters = await toolStage("projectState.counters",()=>protocol.counters(projectId));
    let coordinator = null;
    let lookupUnavailable = false;
    try { coordinator = await toolStage("projectState.coordinator",async()=>config.coordinatorThreadId ? adapter.getThread(config.coordinatorThreadId) : null); }
    catch (error) { runtime.logError(error); lookupUnavailable = true; }
    if (coordinator?.projectId !== projectId) coordinator = null;
    let children = await toolStage("projectState.children",async()=>coordinator ? adapter.listChildren(coordinator.id, undefined, coordinator) : []);
    const readDetails=async():Promise<ProjectState>=>{
      // Named rows heal status and ancestry before display stamps or helper proofs. Keep execution options from the full display read.
      if(coordinator&&adapter.threadRow){
        const fresh=await readBatches(children,async previous=>{
          const row=await adapter.threadRow!(previous.id);
          return row&&row.projectId===projectId?{...previous,...row}:null;
        });
        children=threadGraph(coordinator.id,fresh.flatMap(t=>t?[{...t,parentId:t.parentThreadId}]:[]));
      }
      const threads = coordinator ? [coordinator, ...children] : [];
      const profiles = await toolStage("projectState.profiles",()=>protocol.models.read(config));
      const metadata = new Map<string, import("../types").ThreadMetadata>();
      await toolStage("projectState.metadata",async()=>{
        for(let offset=0;offset<children.length;offset+=200){
          const ids=children.slice(offset,offset+200).map(child=>child.id);
          let batch:Record<string,import("../types").ThreadMetadata|null>;
          try {batch=await adapter.metadataBatch(ids);}
          catch {batch=Object.fromEntries(ids.map(id=>[id,null]));}
          // Batch support is an optimization; individual failures still fail closed.
          await readBatches(ids.filter(id=>batch[id]===null),async id=>{batch[id]=await adapter.getMetadata(id);});
          for(const id of ids)metadata.set(id,batch[id] ?? {});
        }
      });
      const metadataOf = async (id: string) => metadata.get(id) ?? adapter.getMetadata(id);
      const countedChildren = await Promise.all(children.map(async child => ({
        ...child, providerId: (await metadataOf(child.id)).providerId ?? child.providerId,
      })));
      const memoryRedirectUnavailable = await adapter.kvGet<string[]>(KV_KEYS.memoryRedirectPrefix + projectId).catch(() => undefined);
      // Router can recover coordinator attention even when this read's full-thread lookup failed.
      const planIds=[...(config.coordinatorThreadId?[config.coordinatorThreadId]:[]),...children.map(t=>t.id)];
      // Archived threads have no live todos or questions: they are not read.
      const settledPlans=new Map(children.flatMap(t=>t.archivedAt!=null?[[t.id,JSON.stringify([t.archivedAt,t.updatedAt,t.status])] as const]:[]));
      // Independent fresh reads overlap; no result survives this build.
      const [routing,planRead]=await Promise.allSettled([
        toolStage("projectState.router",()=>protocol.router.readState(config, children, metadataOf, undefined, {display:true,helperScope:'project',settled:true})),
        toolStage("projectState.plans",()=>readNativePlans(adapter,planIds,settledPlans)),
      ]);
      if(routing.status==='rejected')throw routing.reason;
      if(planRead.status==='rejected')throw planRead.reason;
      const {outcomes,lastResults,model,cutover,questions,turnOutcomes,helperProgress}=routing.value;
      const plans=planRead.value;
      const rotation = await toolStage("projectState.rotation",async()=>coordinator ? protocol.rotation.state(projectId).catch(() => undefined) : undefined);
      const display=model;
      const tasks=await toolStage("projectState.tasksBoard",()=>readTasksBoard(adapter,config,{}, {threads:children,metadata,helperProgress,plans}));
      const agents=tasks.counts?{...tasks.counts,ready:tasks.counts.idle}:undefined;
      const attentionCount = agents?.needsYou ?? agentCounts(display).needsYou;
      const running = projectLimits(config, counters, countedChildren,Object.fromEntries(children.map(t=>[t.id,metadata.get(t.id)?.resolved===true]))).children;
      const queueNodes=new Map(children.map(t=>[t.id,{resolved:metadata.get(t.id)?.resolved,archived:t.archivedAt!=null}]));
      let queues: Awaited<ReturnType<Protocol["queues"]["view"]>> | undefined;
      try { queues=await toolStage("projectState.queues",()=>protocol.queues.view(projectId,config.paused,queueNodes)); }
      catch (error) { runtime.logError(error); }
      const brainBoard=await toolStage("projectState.board",async()=>board?.read(projectId,threads.map(t=>t.id)));
      return { ...readStatus('state'), ...(queues ? { queues } : {}), board:brainBoard, outcomes, waiting:display.projection, questions,turnOutcomes,helperProgress, agents, running, attentionCount, rows: { needsYou: attentionCount, failed: display.failed.length, working: display.working.length, ready: display.ready.length + display.quiet.length, waiting: display.waiting.length, resolved: display.resolved.length }, ...(cutover !== undefined ? { directionCutover: cutover } : {}), enabled: true, ...coordinatorState(config, coordinator, lookupUnavailable), projectId, lastResults, coordinatorThreadId: config.coordinatorThreadId,
        paused: config.paused, rateWindows: rateWindows(config, counters), spawnsUsed: counters.spawnsUsed,
        limits: projectLimits(config, counters, countedChildren,Object.fromEntries(children.map(t=>[t.id,metadata.get(t.id)?.resolved===true]))),
        reachedCaps: reachedCaps(config, counters, countedChildren,Object.fromEntries(children.map(t=>[t.id,metadata.get(t.id)?.resolved===true]))), implicitProfile: profiles.implicit,
        ...(memoryRedirectUnavailable?.length ? { memoryRedirectUnavailable } : {}), ...(rotation ? { rotation } : {}),
        brainPath: brain.path(projectId), profilesExcluded: profiles.excluded.length, configurationErrors: [...profiles.schemaErrors ?? []],
        // An invalid rhythm block is a notice: it names its field and says rhythm is off; the catalog repair hint is not for it.
        configurationNotices: [...labelNotice(projectId) ? [labelNotice(projectId)!] : [], ...rhythmErrors(config)],
        claudeAcceptEditsInPlay: threads.some(t => t.providerId === "claude-code" && t.permissionMode === "accept-edits") };
    };
    // Maintenance was started above, outside observation. Only display stamps can persist below.
    return protocol.observe(()=>adapter.rowPass
      ? toolStage("projectState.rows",()=>adapter.rowPass!(projectId,coordinator?[coordinator.id,...children.map(t=>t.id)]:[],readDetails))
      : readDetails());
  }
  async function state(threadId: string, mode: 'explicit' | 'display' = 'explicit', caller: StateReadCaller = 'other',recovery?:StateRecoveryCause): Promise<ProjectState | null> {
    const thread = await (adapter.getThreadIdentity?.(threadId) ?? adapter.getThread(threadId));
    return thread ? projectState(thread.projectId, mode, caller,recovery) : null;
  }
  async function context(threadId: string): Promise<ToolContext> {
    const thread = await adapter.getThread(threadId);
    if (!thread) throw new RpcRefusal("not_found", "Thread not found");
    return { projectId: thread.projectId, threadId };
  }
  return { projectState, state, context, prewarm: kept.prewarm, close: kept.close };
}

/** An invalid `rhythm` block turns rhythm off and names its field here (coordinator-rhythm). */
function rhythmErrors(config: { rhythm?: unknown }): string[] { const read = readRhythm(config.rhythm); return read.state === 'invalid' ? [read.error] : []; }
