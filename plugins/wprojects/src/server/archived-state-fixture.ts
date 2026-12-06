// Synthetic project with many archived and some live threads for project-state cost and equivalence tests.
import { vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter, serverRuntime } from '../bb-adapter-server';
import { createProjectReads } from './project-reads';
import { Outcomes, OUTCOME_PREFIXES, outcomeKey } from './outcomes';
import { Router } from './router';
import { taskRpc } from './rpc-tasks';
import type { ServerCtx } from './server-context';
import type { StateReadCaller, StateRecoveryCause } from '../state-read-caller';
import type { BrainStore } from './brain';
import type { Protocol } from './protocol';
import type { ProjectConfig, ProjectState } from '../types';

export interface ArchivedFixtureOptions {
  archivedDirections: number; helpersPerArchived: number; liveDirections: number; helpersPerLive: number;
  /** Threads whose accepted outcome is a failure rather than a result. */
  failed?: readonly string[];
  /** Simulated host round trip per SDK thread call (benchmarks): models daily's IPC and contention. */
  hostLatencyMs?: number;
  /** Kept display state on (default off: these tests pin what one build reads). */
  kept?: boolean;
}
type Row = ReturnType<typeof makeThreadResponse> & { activity: { activeBackgroundCommandCount: number; activeBackgroundAgentCount: number }; queuedWork: 'none'; hasPendingInteraction: boolean };

const NOW = 1_000_000;
/** `settled: false` builds without settled reads: the reference every cached build must equal. */
export async function archivedFixture(o: ArchivedFixtureOptions & { settled?: boolean }) {
  const live = { activeBackgroundCommandCount: 0, activeBackgroundAgentCount: 0 };
  const row = (base: Parameters<typeof makeThreadResponse>[0]): Row => ({ ...makeThreadResponse(base), activity: live, queuedWork: 'none', hasPendingInteraction: false });
  const rows: Row[] = [row({ id: 'coord', projectId: 'proj_test', status: 'idle', updatedAt: 100 })];
  const meta = new Map<string, Record<string, unknown>>([['coord', {}]]);
  for (let d = 0; d < o.archivedDirections; d++) {
    const id = `thr_ad${d}`;
    rows.push(row({ id, projectId: 'proj_test', parentThreadId: 'coord', status: 'idle', updatedAt: 200 + d, archivedAt: 300 + d, title: `Archived ${d}` }));
    meta.set(id, { projectChild: true, coordinatorThreadId: 'coord', resolved: true });
    for (let h = 0; h < o.helpersPerArchived; h++) {
      const hid = `thr_ah${d}x${h}`;
      rows.push(row({ id: hid, projectId: 'proj_test', parentThreadId: id, status: 'idle', updatedAt: 150 + d, archivedAt: 300 + d }));
      meta.set(hid, { projectChild: true, coordinatorThreadId: 'coord', parentRole: 'direction' });
    }
  }
  for (let d = 0; d < o.liveDirections; d++) {
    const id = `thr_ld${d}`;
    rows.push(row({ id, projectId: 'proj_test', parentThreadId: 'coord', status: d % 2 ? 'active' : 'idle', updatedAt: 500 + d, title: `Live ${d}` }));
    meta.set(id, { projectChild: true, coordinatorThreadId: 'coord', resolved: d === 4 });
    for (let h = 0; h < o.helpersPerLive; h++) {
      const hid = `thr_lh${d}x${h}`;
      rows.push(row({ id: hid, projectId: 'proj_test', parentThreadId: id, status: h % 2 ? 'active' : 'idle', updatedAt: 450 + d }));
      meta.set(hid, { projectChild: true, coordinatorThreadId: 'coord', parentRole: 'direction' });
    }
  }
  const byId = () => new Map(rows.map(r => [r.id, r]));
  const hooks: { afterList?: (input: { threadIds?: readonly string[]; archived?: boolean }) => Promise<void> } = {};
  /** The host's inherited execution defaults; a test may change them in place. */
  const execution: { model: string; permissionMode: string } = { model: 'm', permissionMode: 'full' };
  let index = byId();
  const events = (threadId: string) => [
    { seq: 1, createdAt: 100, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'request', initiator: 'user', senderThreadId: null } },
    { seq: 2, createdAt: 101, type: 'turn/started', scope: { kind: 'turn', turnId: 'work' }, data: {} },
    { seq: 3, createdAt: 102, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'work' }, data: { clientRequestId: 'request' } },
    ...(index.get(threadId)?.status === 'active' ? [] : [{ seq: 4, createdAt: 103, type: 'turn/completed', scope: { kind: 'turn', turnId: 'work' }, data: { status: 'completed' } }]),
  ].map(e => ({ ...e, threadId }));
  const lag = () => o.hostLatencyMs ? new Promise<void>(resolve => setTimeout(resolve, o.hostLatencyMs)) : undefined;
  const host = createFakePluginHost({ pluginId: 'wprojects', sdk: { threads: {
    get: async ({ threadId }) => { await lag(); return index.get(threadId)!; },
    list: async ({ offset = 0, limit = 200, threadIds, archived }) => {
      await lag();
      const all = archived === true ? rows.filter(r => r.archivedAt != null) : archived === false ? rows.filter(r => r.archivedAt == null) : rows;
      const page = (threadIds ? all.filter(r => threadIds.includes(r.id)) : all.slice(offset, offset + limit)).map(r => ({ ...r }));
      // The host has answered; what `afterList` does happens before the answer reaches the plugin.
      await hooks.afterList?.({ threadIds, archived });
      return page;
    },
    defaultExecutionOptions: async () => { await lag(); return { ...execution } as any; },
    events: { list: async ({ threadId, afterSeq = '0', types, order = 'asc', limit = 100 }) => {
      await lag();
      const list = events(threadId).filter(e => e.seq > Number(afterSeq) && (!types || types.some(t => t === e.type)));
      return (order === 'desc' ? list.reverse() : list).slice(0, Number(limit)) as any;
    } },
    queuedMessages: { list: async () => [] },
    queue: { list: async () => [] },
    experimental_listPluginMetadata: async ({ threadIds }) => (await lag(), { threads: threadIds.map(threadId => ({ threadId, metadata: meta.get(threadId) ?? {} })) }),
    getPluginMetadata: async ({ threadId }) => { await lag(); return meta.get(threadId) ?? {}; },
    updatePluginMetadata: async ({ threadId, set, remove }) => {
      const next = { ...(meta.get(threadId) ?? {}), ...set };
      for (const key of remove ?? []) delete next[key];
      meta.set(threadId, next); return next;
    },
  } } });
  const a = createServerAdapter(host.bb);
  if (o.settled === false) a.settled = undefined;
  const outcomes = new Outcomes(a, () => NOW);
  a.workOutcomes = outcomes;
  const planOverrides = new Map<string, Record<string, unknown>>();
  const plans = (id: string) => planOverrides.get(id) ?? ({ threadId: id, revision: 1, current: id.startsWith('thr_l') ? { title: 'Plan', steps: [{ step: 'One', status: 'in_progress' }] } : null, previousPlans: [], historyTruncated: false, unboundInteractionIds: [], attentionInteractionIds: [], ownAttention: 'none' });
  const planIds: string[] = [];
  a.readThreadPlans = async (ids: string[]) => { planIds.push(...ids); return { plans: Object.fromEntries(ids.map(id => [id, plans(id)])), errors: {} }; };
  // Results: every archived thread and live idle helper has an accepted result (or `failed` failure) for its completed turn.
  for (const r of rows.slice(1)) if (r.status === 'idle' && (r.archivedAt != null || r.id.startsWith('thr_lh'))) {
    const record = { version: 1 as const, projectId: 'proj_test', threadId: r.id, parentId: r.parentThreadId!, turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'proj_test', r.id, 'work', 'fixture'), createdAt: 104, kind: o.failed?.includes(r.id) ? 'failure' as const : 'result' as const, summary: `Result of ${r.id}`, evidence: [], implications: [] };
    await outcomes.insert(record); await outcomes.settle(record, { state: 'accepted', at: 105 });
  }
  const config = { projectId: 'proj_test', coordinatorThreadId: 'coord', caps: {}, limits: {}, paused: false } as ProjectConfig;
  const brain = { isEnabled: () => true, read: async () => config, path: () => '/synthetic' } as unknown as BrainStore;
  const router = new Router(a, brain, () => NOW, () => {}, (_projectId, job) => job());
  const protocol = { observe: <T,>(read: () => Promise<T>) => a.displayObservation!(read), queues: { view: vi.fn(async () => undefined) }, counters: async () => ({ spawnsUsed: 0 }), models: { read: async () => ({ implicit: false, excluded: [] }) }, router, rotation: { state: async () => undefined } } as unknown as Protocol;
  const reads = createProjectReads({ adapter: a, runtime: serverRuntime(host.bb), brain, protocol, reconcile: () => {}, labelNotice: () => undefined, recoverCoordinator: async () => {}, keep: o.kept ?? false });
  // The app's read: `project-state-owner` → `useProjectState` → RPC `state` with `fresh: true` and the tick's caller.
  const rpc = taskRpc({ bb: host.bb, adapter: a, brain, protocol, state: reads.state, projectState: reads.projectState } as unknown as ServerCtx);
  const appRead = (caller: StateReadCaller = 'event', recovery?: StateRecoveryCause) => rpc.state({ threadId: 'coord', fresh: true, caller, ...(recovery ? { recovery } : {}) }) as Promise<ProjectState>;
  const kvGet = vi.spyOn(host.bb.storage.kv, 'get');
  const kvList = vi.spyOn(host.bb.storage.kv, 'list');
  /** Calls one build made, by SDK path, plus plugin KV reads and native plan ids. Default: the app's event tick. */
  const measure = async (read: () => Promise<ProjectState> = () => appRead('event')): Promise<{ state: ProjectState; calls: Record<string, number>; total: number; keys: string[] }> => {
    const sdk = host.harness.inspection.sdk.calls.length, kv = kvGet.mock.calls.length, kl = kvList.mock.calls.length, p = planIds.length;
    const state = await read();
    const calls: Record<string, number> = {};
    for (const c of host.harness.inspection.sdk.calls.slice(sdk)) calls[c.path] = (calls[c.path] ?? 0) + 1;
    calls['kv.get'] = kvGet.mock.calls.length - kv; calls['kv.list'] = kvList.mock.calls.length - kl; calls['plans.ids'] = planIds.length - p;
    const total = Object.entries(calls).filter(([k]) => k !== 'plans.ids').reduce((s, [, n]) => s + n, 0) + Math.ceil((planIds.length - p) / 40);
    return { state, calls, total, keys: kvGet.mock.calls.slice(kv).map(c => String(c[0])) };
  };
  /** Mutates a row (as the host would) and emits the matching plugin event. */
  const update = async (id: string, patch: Partial<Row>, event?: string, extra: Record<string, unknown> = {}) => {
    const r = rows.find(x => x.id === id)!; Object.assign(r, patch); index = byId();
    if (event) await host.harness.behavior.emitThreadEvent(event as any, { thread: r, ...extra } as any);
  };
  /** Adds a row (as the host would on create) and emits `event`, if any. */
  const add = async (base: Parameters<typeof makeThreadResponse>[0], metadata: Record<string, unknown>, event?: string) => {
    const r = row(base); rows.push(r); meta.set(r.id, metadata); index = byId();
    if (event) await host.harness.behavior.emitThreadEvent(event as any, { thread: r } as any);
    return r;
  };
  const close = async () => { router.dispose(); await host.harness.lifecycle.dispose(); };
  /** Removes a row (as the host would on delete) and emits `thread.deleted`. */
  const remove = async (id: string) => {
    const at = rows.findIndex(x => x.id === id), [r] = rows.splice(at, 1); index = byId();
    await host.harness.behavior.emitThreadEvent('thread.deleted', { thread: r } as any);
  };
  return { host, adapter: a, execution, hooks, outcomes, reads, router, rows, meta, planOverrides, planIds, update, add, remove, measure, close, config, kvGet, appRead, rpc };
}
