// RPC handlers for task threads: reports, resolution, identity and coordinator controls.
import { cardTarget } from "./card-target";
import { transitionKey } from "./coordinator";
import { ResolutionRefusal } from "./resolution";
import { RpcRefusal } from "./rpc-refusal";
import type { RpcHandlers, ServerCtx } from "./server-context";
import { agentActivityReader, verifyResolutionProject, threadExecutionDetails, readBoardArchive, stateWire } from "../bb-adapter-server";
import { TOOL_NAMES, type KnownSections, type ProjectState, type ProjectStateAnswer } from "../types";
import { stateAnswer } from "./state-versions";
import { keptAge } from "./kept-state";
import { readBatches } from "./read-batches";
import { displayObservedEnding } from "./attention/display";
import { listRecords } from "./attention/store";
import type { DisplayObservation } from "./attention/host";
import { readNativePlans } from "./native-plan-read";

/** judgedEndings observes this many threads at once (README § Kept display state). */
const JUDGED_CONCURRENCY = 8;

type TaskKeys = "judgedEndings" | "boardArchive" | "threadPlans" | "agentActivity" | "createDirection" | "reportAt" | "threadDetails" | "chatMarks" | "taskGates" | "taskGate" |
  "setResolved" | "acceptResult" | "returnResult" | "coordinatorIdentity" | "childAccess" | "cardTarget" | "state" | "projectState" | "setPaused" | "restart";

export function taskRpc({ bb, adapter, runtime, brain, protocol, state, projectState, context, attentionHost }: ServerCtx): Pick<RpcHandlers, TaskKeys> {
  const readActivity = agentActivityReader(bb);
  function answered<S extends ProjectState | null>(rpc: 'state' | 'projectState', built: S, known: KnownSections | undefined) {
    const { answer: whole, kind, bytes, ms } = stateAnswer(built, known, stateWire);
    // A kept build's deadline counts down from when it settled (README § Kept display state). A copy: an unversioned
    // answer is the kept build itself.
    const age = built ? keptAge(built) : 0;
    const answer = age && whole && 'nextChangeInMs' in whole && typeof whole.nextChangeInMs === 'number' ? { ...whole, nextChangeInMs: Math.max(1, whole.nextChangeInMs - age) } : whole;
    // Content-free: kind, UTF-8 JSON bytes of the answer and version time.
    if (built?.enabled) try { adapter.deliveryLog?.('wprojects-state-answer ' + JSON.stringify({ projectId: built.projectId, rpc, kind, bytes, versionMs: Math.round(ms * 10) / 10 })); } catch { /* Diagnostics cannot change the answer. */ }
    return answer as S extends null ? ProjectStateAnswer | null : ProjectStateAnswer;
  }
  return {
    judgedEndings: async ({threadIds,expectedClocks}) => {
      const facts: Record<string,import('../thread-turn').JudgedEnding> = {};
      const unavailable = new Set<string>();
      if (!attentionHost) return {facts, unavailable: threadIds};
      const observations = new Map<string,Extract<DisplayObservation,{status:'ready'}>>();
      // Threads are independent: observe them eight at a time, then judge in request order.
      const ids = [...new Set(threadIds)];
      const observed = await readBatches(ids, id => attentionHost.observeDisplay(id), JUDGED_CONCURRENCY);
      for (const [index, id] of ids.entries()) {
        const observation = observed[index]!;
        if (observation.status === 'unavailable') { unavailable.add(id); continue; }
        if (observation.status === 'excluded') continue;
        const expected = expectedClocks?.[id];
        if (expected && (expected.attentionAt !== observation.attentionAt ||
            expected.statusChangedAt !== undefined && expected.statusChangedAt !== observation.statusChangedAt)) {
          unavailable.add(id);
          continue;
        }
        if (observation.ending && observation.messageAt === undefined) { unavailable.add(id); continue; }
        observations.set(id,observation);
      }
      const records = new Map((await listRecords(attentionHost.kv,[...observations.keys()],unavailable)).map(row=>[row.threadId,row]));
      for (const [id,observation] of observations) {
        if (unavailable.has(id)) continue;
        const record = records.get(id);
        if (record?.lastEnding && (record.lastEnding.messageRevision > observation.historySeq ||
            record.lastEnding.runId === observation.runId && observation.message && record.lastEnding.messageRevision > observation.message.revision)) {
          unavailable.add(id);
          continue;
        }
        const fact = displayObservedEnding(record, observation, observation.messageAt ?? 0, observation.attentionAt);
        if (fact) facts[id] = fact;
      }
      return {facts, unavailable:[...unavailable]};
    },
    boardArchive: async ({coordinatorId,offset,limit}) => {
      const coordinator=await (adapter.getThreadIdentity?.(coordinatorId)??adapter.getThread(coordinatorId));
      if(!coordinator||!brain.isEnabled(coordinator.projectId))throw new RpcRefusal('conflict','Project unavailable');
      const config=await brain.read(coordinator.projectId,false);
      if(config.coordinatorThreadId!==coordinatorId)throw new RpcRefusal('conflict','Coordinator changed');
      return {rows:await readBoardArchive(bb,coordinator.projectId,offset,limit)};
    },
    agentActivity: async ({threadIds}) => ({activity: await readActivity(threadIds)}),
    // Owner UI only: the same managed spawn path and caps as the coordinator's tool, marked createdBy owner (soft boundary: the SDK
    // does not tell the app from the CLI). The prompt is the direction's first message, sent by the plugin.
    createDirection: async ({coordinatorId, result, task, profile}) => {
      const title = result.trim(), prompt = task.trim();
      if (!title) throw new RpcRefusal('conflict', 'Name the result');
      if (!prompt) throw new RpcRefusal('conflict', 'Describe the task');
      const spawned = await protocol.invoke(TOOL_NAMES.spawn, { role: 'direction', title, prompt, ...(profile ? { profile } : {}) }, await context(coordinatorId), 'owner');
      if (!spawned.ok) throw new RpcRefusal('conflict', spawned.message ?? `Refused: ${spawned.refusal}`);
      return { ok: true as const, threadId: String((spawned as { threadId?: unknown }).threadId) };
    },
    reportAt: async ({coordinatorId, threadId, turn}) => {
      const coordinator = await adapter.getThread(coordinatorId);
      if (!coordinator || !brain.isEnabled(coordinator.projectId) || await adapter.kvGet(transitionKey(coordinator.projectId))) return null;
      const config = await brain.read(coordinator.projectId);
      const target = await adapter.getThread(threadId);
      const meta = target && await adapter.getMetadata(threadId);
      if (config.coordinatorThreadId !== coordinatorId || !target || target.projectId !== coordinator.projectId ||
          !meta?.projectChild || meta.coordinatorThreadId !== coordinatorId || !await adapter.isDescendant(threadId,coordinatorId)) return null;
      const report = await runtime.reportAt(threadId,turn);
      const latestMeta = await adapter.getMetadata(threadId);
      if (!brain.isEnabled(coordinator.projectId) || await adapter.kvGet(transitionKey(coordinator.projectId)) ||
          (await brain.read(coordinator.projectId)).coordinatorThreadId !== coordinatorId || !latestMeta.projectChild ||
          latestMeta.coordinatorThreadId !== coordinatorId || !await adapter.isDescendant(threadId,coordinatorId)) return null;
      return report;
    },
    threadDetails: ({threadIds}) => protocol.observe(async () => {
      const gates = await protocol.resolution.batch(threadIds);
      const valid = threadIds.filter(id => gates.gates[id] && !gates.errors.includes(id));
      if (!valid.length) return {details:{}};
      const metadata = await adapter.metadataBatch(valid);
      const entries = await Promise.all(valid.map(async id => {
        const thread = await threadExecutionDetails(bb, id);
        const meta = metadata[id];
        if (!thread && !meta) return null;
        const details = {model:thread?.model ?? meta?.model, effort:thread?.effort ?? meta?.effort,
          profileId:meta?.profileId, fallbackFrom:meta?.fallbackFrom, serviceTier:thread?.serviceTier ?? meta?.serviceTier};
        return [id, Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined))] as const;
      }));
      return {details:Object.fromEntries(entries.filter(entry => entry !== null))};
    }),
    // Read-only metadata batch: it must not queue behind spawns and mutations.
    threadPlans: async ({threadIds}) => readNativePlans(adapter,threadIds) as Promise<{plans:Record<string,import('../app/thread-plans').ThreadPlanView>;errors:Record<string,string>}>,
    chatMarks: ({threadIds}) => protocol.resolution.chatMarks(threadIds),
    taskGates: ({threadIds}) => protocol.observe(()=>protocol.resolution.batch(threadIds)),
    taskGate: ({threadId, projectId, coordinatorId}) => protocol.observe(() => protocol.resolution.read(threadId, projectId, coordinatorId)),
    setResolved: ({threadId, resolved, projectId, coordinatorId}) => protocol.resolveThread(threadId,async () => {
      // An expected refusal (running descendant, pending request) reaches the owner as a conflict with its reason, not a 500.
      const guard = projectId ? {
        scope:{rootId:threadId,projectId},
        beforeWrite:(id:string)=>verifyResolutionProject(bb,threadId,id,projectId),
        written:()=>{},
      } : undefined;
      const note = await protocol.setResolved(threadId, resolved, projectId, coordinatorId, undefined, guard)
        .catch(error => { throw error instanceof ResolutionRefusal ? new RpcRefusal('conflict', error.message) : error; });
      const gate = await protocol.resolution.read(threadId, projectId, coordinatorId);
      return note ? { ...gate, notice: note } : gate;
    },resolved),
    acceptResult: async () => { throw new RpcRefusal("conflict", "unsupported-action: acceptResult is retired"); },
    returnResult: async () => { throw new RpcRefusal("conflict", "unsupported-action: returnResult is retired"); },
    coordinatorIdentity: async ({threadId}) => {
      const thread = await (adapter.getThreadIdentity?.(threadId) ?? adapter.getThread(threadId));
      if (!thread || !brain.isEnabled(thread.projectId)) return {isCoordinator:false};
      const config = await brain.read(thread.projectId, false);
      return {isCoordinator: config.coordinatorThreadId === threadId};
    },
    // Navigation reads must not scan aggregate state or wait for mutation serialization.
    childAccess: async ({threadId,targetId}) => {
      const coordinator=await (adapter.getThreadIdentity?.(threadId) ?? adapter.getThread(threadId));
      if(!coordinator || !brain.isEnabled(coordinator.projectId)) return 'foreign';
      const config=await brain.read(coordinator.projectId,false);
      if(config.coordinatorThreadId!==threadId || await adapter.kvGet(transitionKey(coordinator.projectId))) return 'foreign';
      const member=await cardTarget(adapter,threadId,targetId);
      if(!brain.isEnabled(coordinator.projectId) || (await brain.read(coordinator.projectId,false)).coordinatorThreadId!==threadId || await adapter.kvGet(transitionKey(coordinator.projectId))) return 'foreign';
      return member;
    },
    cardTarget: ({ threadId, targetId }) => cardTarget(adapter, threadId, targetId),
    // Both state reads answer per caller from the shared build: full without `known`, else delta or unchanged (README § Versioned state).
    // An unlabeled caller (another plugin, an older client) reads fresh; the app labels every read (README § Kept display state).
    state: async ({ threadId, fresh, caller, recovery, known }) => answered('state', await state(threadId, fresh === false ? 'display' : 'explicit', caller ?? (fresh === false ? 'poll' : 'other'),recovery), known),
    projectState: async ({ projectId, fresh, caller, recovery, known }) => answered('projectState', await projectState(projectId, fresh === false ? 'display' : 'explicit', caller ?? (fresh === false ? 'poll' : 'other'),recovery), known),
    async setPaused({ threadId, paused }) {
      const result = await protocol.invoke(paused ? TOOL_NAMES.pause : TOOL_NAMES.resume, {}, await context(threadId));
      if (!result.ok) throw new Error(result.message);
      return (await state(threadId,'explicit','mutation'))!;
    },
    async restart({ threadId }) {
      const result = await protocol.invoke(TOOL_NAMES.restart, {}, await context(threadId));
      if (!result.ok) throw new Error(result.message);
      return { ok: true };
    },
  };
}
