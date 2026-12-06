// Archived threads cost (near) nothing in steady-state project-state builds, and the state stays the same.
import { expect, it, vi } from 'vitest';
import type { ProjectState } from '../types';
import type { StateReadCaller, StateRecoveryCause } from '../state-read-caller';
import { archivedFixture } from './archived-state-fixture';
import { OUTCOME_PREFIXES, outcomeKey } from './outcomes';

const SIZE = { archivedDirections: 300, helpersPerArchived: 4, liveDirections: 10, helpersPerLive: 3 };
const SMALL = { archivedDirections: 12, helpersPerArchived: 3, liveDirections: 3, helpersPerLive: 2 };

it('reads no per-thread facts of 1500 archived threads after the first build', async () => {
  const f = await archivedFixture(SIZE), reference = await archivedFixture({ ...SIZE, settled: false });
  try {
    const cold = await f.measure(), warm = await f.measure(), steady = await f.measure();
    const before = [await reference.measure(), await reference.measure(), await reference.measure()];
    if (process.env.ARCHIVED_COST_OUT) (await import('node:fs')).writeFileSync(process.env.ARCHIVED_COST_OUT, JSON.stringify({ uncached: before.map(m => m.calls), cached: [cold, warm, steady].map(m => m.calls), totals: { uncached: before.map(m => m.total), cached: [cold.total, warm.total, steady.total] } }, null, 1));
    expect(steady.state).toEqual(before[2]!.state);
    // 40 live threads and the coordinator read their facts; archived ones read none.
    expect(steady.calls['kv.get']).toBeLessThan(before[2]!.calls['kv.get']! / 40);
    expect(steady.calls['kv.list']).toBeLessThanOrEqual(25);
    expect(steady.calls['plans.ids']).toBe(41);
    expect(warm.calls).toEqual(steady.calls);
    expect(steady.keys.filter(k => k.includes('thr_a'))).toEqual([]);
    // One live listing page per build, and no row read by name (README § Settled reads).
    expect(steady.calls['threads.list']).toBe(1);
  } finally { await f.close(); await reference.close(); }
}, 120_000);

it('refreshes execution options of live threads only when their TTL lapses', async () => {
  const f = await archivedFixture(SMALL);
  const start = Date.now();
  try {
    await f.measure(); await f.measure();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 61_000);
    const lapsed = await f.measure();
    clock.mockRestore();
    // Coordinator and live members re-read their options; archived members keep the settled ones.
    const live = f.rows.filter(r => r.archivedAt == null && r.id !== 'coord').length;
    expect(lapsed.calls['threads.defaultExecutionOptions']).toBeLessThanOrEqual(live + 1);
    expect(lapsed.calls['threads.defaultExecutionOptions']).toBeGreaterThan(0);
  } finally { await f.close(); }
}, 60_000);

type Fixture = Awaited<ReturnType<typeof archivedFixture>>;
const both = async (step: (f: Fixture) => Promise<unknown>, cached: Fixture, reference: Fixture) => { await step(cached); await step(reference); };
const states = async (cached: Fixture, reference: Fixture) => {
  const [a, b] = [(await cached.measure()).state, (await reference.measure()).state];
  expect(a).toEqual(b);
  return a;
};

const helpers = (state: ProjectState) => ('helperProgress' in state ? state.helperProgress : undefined) ?? {};
// Archived helpers keep their progress mark between builds; every build still answers what an uncached one does.
it('keeps archived helpers\' failures and results identical to an uncached board', async () => {
  const failed = ['thr_ah1x0', 'thr_ah2x1', 'thr_ah4x2', 'thr_ah7x0'];
  const cached = await archivedFixture({ ...SMALL, failed }), reference = await archivedFixture({ ...SMALL, failed, settled: false });
  const record = (id: string, parent: string) => ({ version: 1 as const, projectId: 'proj_test', threadId: id, parentId: parent, turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'proj_test', id, 'work', 'fixture'), createdAt: 104, kind: 'result' as const, summary: `Result of ${id}`, evidence: [], implications: [] });
  try {
    const cold = await states(cached, reference);
    const marks = Object.entries(helpers(cold)).filter(([id]) => id.startsWith('thr_ah'));
    expect(marks.filter(([, mark]) => mark === 'failure').map(([id]) => id).sort()).toEqual([...failed].sort());
    expect(marks.filter(([, mark]) => mark === 'result')).toHaveLength(36 - failed.length);
    await states(cached, reference);
    const steps: [string, (f: Fixture) => Promise<unknown>][] = [
      ['an owner refresh', f => f.appRead('explicit', 'mount')],
      ['a delivery write', f => f.outcomes.settle(record('thr_ah5x0', 'thr_ad5'), { state: 'failed', at: 107 } as never)],
      ['a busy helper', f => f.update('thr_ah6x1', { status: 'active' }, 'thread.active')],
      ['an unarchived helper', f => f.update('thr_ah8x2', { archivedAt: null }, 'thread.unarchived')],
      ['a deleted helper', f => f.remove('thr_ah9x0')],
    ];
    for (const [name, step] of steps) {
      await both(step, cached, reference);
      const [a, b] = [(await cached.measure()).state, (await reference.measure()).state];
      expect(plain(a), name).toEqual(plain(b));
    }
    const progress = helpers(await states(cached, reference));
    expect([progress['thr_ah5x0'], progress['thr_ah6x1'], progress['thr_ah9x0']]).toEqual([undefined, undefined, undefined]);
    expect(progress['thr_ah1x0']).toBe('failure');
  } finally { await cached.close(); await reference.close(); }
}, 60_000);

// `visible`: the change shows in ProjectState, or (`unread`: an archived thread's plan and parent feed no row here, and
// stock plans are never read for an archived thread, loss L7) neither build reads that thread's plan.
it.each<[string, (f: Fixture) => Promise<unknown>, 'state' | `unread:${string}`]>([
  ['unarchive', async (f: Fixture) => { await f.update('thr_ad3', { archivedAt: null }, 'thread.unarchived'); for (let h = 0; h < 3; h++) await f.update(`thr_ah3x${h}`, { archivedAt: null }, 'thread.unarchived'); }, 'state'],
  ['archive', async (f: Fixture) => { await f.update('thr_ld0', { archivedAt: 900 }, 'thread.archived'); for (let h = 0; h < 2; h++) await f.update(`thr_lh0x${h}`, { archivedAt: 900 }, 'thread.archived'); }, 'state'],
  // A live thread that leaves the live listing is read by name, even when no event reached the plugin.
  ['archive without an event', async (f: Fixture) => { await f.update('thr_ld2', { archivedAt: 900 }); for (let h = 0; h < 2; h++) await f.update(`thr_lh2x${h}`, { archivedAt: 900 }); }, 'state'],
  // Created and archived between two builds: the created event alone makes the next build look for it.
  ['create and archive between builds', async (f: Fixture) => {
    await f.add({ id: 'thr_ld9', projectId: 'proj_test', parentThreadId: 'coord', status: 'idle', updatedAt: 950, title: 'Brief' }, { projectChild: true, coordinatorThreadId: 'coord', resolved: true }, 'thread.created');
    await f.update('thr_ld9', { archivedAt: 960 });
  }, 'state'],
  ['new outcome on an archived thread', async (f: Fixture) => {
    const record = { version: 1 as const, projectId: 'proj_test', threadId: 'thr_ah2x1', parentId: 'thr_ad2', turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'proj_test', 'thr_ah2x1', 'work', 'late'), createdAt: 106, kind: 'failure' as const, summary: 'Late failure', evidence: [], implications: [] };
    await f.outcomes.insert(record);
  }, 'state'],
  ['receipt settled on an archived thread', async (f: Fixture) => {
    const record = { version: 1 as const, projectId: 'proj_test', threadId: 'thr_ah5x0', parentId: 'thr_ad5', turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'proj_test', 'thr_ah5x0', 'work', 'fixture'), createdAt: 104, kind: 'result' as const, summary: 'Result of thr_ah5x0', evidence: [], implications: [] };
    await f.outcomes.settle(record, { state: 'failed', at: 107 } as never);
  }, 'state'],
  ['metadata change', async (f: Fixture) => { await f.adapter.patchMetadata('thr_ad7', { resolved: false, role: 'review' } as never); }, 'state'],
  ['plan change', async (f: Fixture) => {
    f.planOverrides.set('thr_ad1', { threadId: 'thr_ad1', revision: 9, current: { title: 'Late plan', steps: [{ step: 'Two', status: 'completed' }] }, previousPlans: [], historyTruncated: false, unboundInteractionIds: [], attentionInteractionIds: [], ownAttention: 'none' });
    await f.update('thr_ad1', {}, 'experimental_thread.events', { sequence: 9 });
  }, 'unread:thr_ad1'],
  ['delete', async (f: Fixture) => { await f.remove('thr_ah4x2'); }, 'state'],
  ['reparent', async (f: Fixture) => { await f.update('thr_ah6x0', { parentThreadId: 'thr_ld1' }, 'experimental_thread.parentChanged'); }, 'unread:thr_ah6x0'],
])('after %s, a cached build equals an uncached one', async (_name, change, visible) => {
  const cached = await archivedFixture(SMALL), reference = await archivedFixture({ ...SMALL, settled: false });
  try {
    await states(cached, reference); await states(cached, reference);
    const quiet = cached.planIds.length;
    const before = await states(cached, reference);
    const asked = cached.planIds.length;
    // A steady build reuses every archived plan.
    expect(cached.planIds.slice(quiet).every(id => !id.startsWith('thr_a'))).toBe(true);
    await both(change, cached, reference);
    const after = await states(cached, reference);
    // The change is visible: the fixture did not compare two unchanged builds.
    if (visible === 'state') expect(after).not.toEqual(before);
    else { expect(after).toEqual(before); expect([...cached.planIds.slice(asked), ...reference.planIds]).not.toContain(visible.slice(7)); }
    await states(cached, reference);
  } finally { await cached.close(); await reference.close(); }
}, 60_000);

it('reads live threads, and every caller other than the project display build, from the host', async () => {
  const f = await archivedFixture(SMALL);
  try {
    await f.measure(); await f.measure();
    const steady = await f.measure();
    expect(steady.keys.some(k => k.includes('thr_l'))).toBe(true);
    expect(steady.keys.filter(k => k.includes('thr_a'))).toEqual([]);
    const children = await f.adapter.listChildren('coord');
    // Delivery and sweep reads (not display), and display reads without the settled opt-in (digest, rotation).
    for (const options of [{ settled: true }, { display: true }, { display: true, helperScope: 'project' as const }]) {
      const at = f.kvGet.mock.calls.length;
      await f.router.readState(f.config, children, undefined, new Set(), options);
      expect(f.kvGet.mock.calls.slice(at).filter(c => String(c[0]).includes('thr_a')).length).toBeGreaterThan(0);
    }
  } finally { await f.close(); }
}, 60_000);

// An archived row that changes without a host event (no known core path does this) keeps its settled row until an owner
// refresh or the one-hour bound; the refresh re-reads it and every fingerprinted fact under it.
it('re-reads an archived row changed without an event on the next owner (CLI) refresh', async () => {
  const f = await archivedFixture(SMALL);
  try {
    await f.measure(); await f.measure();
    for (const [id, patch] of [['thr_ad2', { updatedAt: 999 }], ['thr_ad3', { status: 'error' as const }], ['thr_ad4', { archivedAt: 999 }]] as const) {
      await f.update(id, patch);
      const at = f.planIds.length;
      await f.measure();
      expect(f.planIds.slice(at).filter(x => x.startsWith('thr_a'))).toEqual([]);
      await f.measure(() => f.reads.projectState('proj_test', 'explicit', 'cli'));
      const after = f.planIds.length;
      await f.measure();
      expect(f.planIds.slice(after).filter(x => x.startsWith('thr_a'))).toEqual([]);
      expect(f.adapter.settled!.fact('row', id, '')?.value).toMatchObject(patch);
    }
  } finally { await f.close(); }
}, 60_000);

// A writer this process cannot see (bb-core's rollback restore, a harness writing SQLite): settled reads diverge
// until a refresh build (the CLI, or the kept state's background refresh), which reads the host and re-seeds them.
// RPC answers carry content versions (`versioned-project-state`); direct reads do not. Compare the facts.
const plain = (state: ProjectState) => { const { version: _v, sectionVersions: _s, ...facts } = state as ProjectState & { version?: string; sectionVersions?: unknown }; return facts; };
const diverged = async () => {
  const cached = await archivedFixture(SMALL), reference = await archivedFixture({ ...SMALL, settled: false });
  await states(cached, reference); await states(cached, reference);
  const unseen = vi.spyOn(cached.adapter.settled!, 'write').mockImplementation((_key, run) => run());
  const record = { version: 1 as const, projectId: 'proj_test', threadId: 'thr_ah5x0', parentId: 'thr_ad5', turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'proj_test', 'thr_ah5x0', 'work', 'fixture'), createdAt: 104, kind: 'result' as const, summary: 'Result of thr_ah5x0', evidence: [], implications: [] };
  await both(f => f.outcomes.settle(record, { state: 'failed', at: 107 } as never), cached, reference);
  unseen.mockRestore();
  const truth = plain((await reference.measure()).state);
  expect(plain((await cached.measure()).state)).not.toEqual(truth);
  return { cached, reference, truth };
};
it.each<[string, (f: Fixture) => Promise<ProjectState>]>([
  ['the CLI', f => f.reads.projectState('proj_test', 'explicit', 'cli')],
])('%s repairs a diverged board', async (_name, repair) => {
  const { cached, reference, truth } = await diverged();
  try {
    expect(plain((await cached.measure(() => repair(cached))).state)).toEqual(truth);
    const after = await cached.measure();
    expect(plain(after.state)).toEqual(truth);
    expect(after.keys.filter(k => k.includes('thr_a'))).toEqual([]);
  } finally { await cached.close(); await reference.close(); }
}, 60_000);

// Kept display state trade-off (README § Kept display state): an app mount or retry no longer refreshes; the background
// refresh repairs within KEPT_REFRESH_MS (pinned in kept-state.test.ts).
it.each<[string, StateRecoveryCause]>([['the app mount read', 'mount'], ['the app retry', 'retry']])('%s builds settled, without a refresh', async (_name, recovery) => {
  const { cached, reference } = await diverged();
  try {
    const read = await cached.measure(() => cached.appRead('explicit', recovery));
    expect(read.keys.filter(k => k.includes('thr_a'))).toEqual([]);
  } finally { await cached.close(); await reference.close(); }
}, 60_000);

it.each<[string, StateReadCaller, StateRecoveryCause | undefined]>([
  ['an event tick', 'event', undefined], ['a visibility tick', 'event', 'visibility'], ['a reconnect tick', 'event', 'reconnect'], ['a mutation readback', 'mutation', undefined],
])('%s keeps archived threads settled', async (_name, caller, recovery) => {
  const f = await archivedFixture(SMALL);
  try {
    await f.measure(); await f.measure();
    const at = f.planIds.length, read = await f.measure(() => f.appRead(caller, recovery));
    expect(read.keys.filter(k => k.includes('thr_a'))).toEqual([]);
    expect(f.planIds.slice(at).filter(id => id.startsWith('thr_a'))).toEqual([]);
  } finally { await f.close(); }
}, 60_000);

it.each<[string, (f: Fixture) => Promise<ProjectState>]>([
  ['shares a queued event follow-up', f => f.reads.projectState('proj_test', 'explicit', 'cli')],
  ['asks in display mode', f => f.reads.projectState('proj_test', 'display', 'cli')],
])('an owner refresh that %s still refreshes', async (_name, repair) => {
  const { cached, reference, truth } = await diverged();
  try {
    // Direct calls reach the coalescer in this order: a running event build, its queued follow-up, then the refresh.
    const tick = () => cached.reads.projectState('proj_test', 'explicit', 'event');
    const running = tick(), queued = tick(), mine = repair(cached);
    await running; await queued;
    expect(plain(await mine)).toEqual(truth);
  } finally { await cached.close(); await reference.close(); }
}, 60_000);

it('forgets a deleted thread\'s kept row', async () => {
  const f = await archivedFixture(SMALL);
  try {
    await f.measure(); await f.measure();
    expect(f.adapter.settled!.fact('row', 'thr_ah4x2', '')).toBeDefined();
    await f.remove('thr_ah4x2');
    expect(f.adapter.settled!.fact('row', 'thr_ah4x2', '')).toBeUndefined();
  } finally { await f.close(); }
}, 60_000);

// Review P6 #1: a kept archived row is fit to display, never to stamp. Stamping needs the host's row, read in this build.
it('stamps an archived journal only from a row this build read from the host', async () => {
  const f = await archivedFixture(SMALL);
  try {
    await f.measure(); await f.measure();
    const key = outcomeKey(OUTCOME_PREFIXES.observed, 'host', 'thr_ah2x0');
    expect(((await f.host.bb.storage.kv.get(key)) as { rowAt?: number } | undefined)?.rowAt).toBe(152);
    // The stamp is gone and the host row moved on, without an event: the kept snapshot still says 152.
    await f.adapter.settled!.write(key, () => f.host.bb.storage.kv.delete(key));
    await f.update('thr_ah2x0', { updatedAt: 777 });
    const build = await f.measure();
    expect(((await f.host.bb.storage.kv.get(key)) as { rowAt?: number } | undefined)?.rowAt).toBe(777);
    expect(build.calls['threads.list']).toBe(2);
    // The next build shows the journal stamped at the row it now keeps, with no named read.
    const next = await f.measure();
    expect(next.calls['threads.list']).toBe(1);
  } finally { await f.close(); }
}, 60_000);

// Review P6 #2: events delivered while the host answers a listing reach the membership that listing keeps.
it.each(['cold', 'refresh', 'steady'] as const)('keeps a thread created and archived during a %s listing', async when => {
  const cached = await archivedFixture(SMALL), reference = await archivedFixture({ ...SMALL, settled: false });
  try {
    if (when !== 'cold') { await states(cached, reference); await states(cached, reference); }
    if (when === 'steady') await cached.update('thr_ld2', { archivedAt: 900 });
    let armed = true;
    cached.hooks.afterList = async input => {
      if (!armed || !(when === 'steady' ? !!input.threadIds : !input.threadIds && input.archived === undefined)) return;
      armed = false;
      await cached.add({ id: 'thr_new', projectId: 'proj_test', parentThreadId: 'coord', status: 'idle', updatedAt: 970, title: 'Born archived' }, { projectChild: true, coordinatorThreadId: 'coord', resolved: true }, 'thread.created');
      await cached.update('thr_new', { archivedAt: 980 }, 'thread.archived');
    };
    if (when === 'steady') await reference.update('thr_ld2', { archivedAt: 900 });
    await cached.measure(when === 'refresh' ? () => cached.reads.projectState('proj_test', 'explicit', 'cli') : undefined);
    expect(armed).toBe(false);
    if (!reference.rows.some(r => r.id === 'thr_new')) await reference.add({ id: 'thr_new', projectId: 'proj_test', parentThreadId: 'coord', status: 'idle', updatedAt: 970, archivedAt: 980, title: 'Born archived' }, { projectChild: true, coordinatorThreadId: 'coord', resolved: true });
    const after = await states(cached, reference);
    expect(JSON.stringify(after)).toContain('thr_new');
  } finally { await cached.close(); await reference.close(); }
}, 60_000);

// Review P6 #3: a settled miss on archived options (an owner refresh, a host event) reads the host, never an older read.
it('reads archived execution options from the host on a refresh or after an event', async () => {
  const f = await archivedFixture(SMALL);
  const a = f.adapter;
  const children = (refresh = false) => {
    const run = () => a.settled!.display(() => a.listingPass!(() => a.listChildren('coord')));
    return refresh ? a.settled!.refresh(run) : run();
  };
  const model = async (refresh = false) => (await children(refresh)).find(t => t.id === 'thr_ad0')?.model;
  try {
    expect(await model()).toBe('m'); expect(await model()).toBe('m');
    f.execution.model = 'm2';
    expect(await model(true)).toBe('m2');
    expect(await model()).toBe('m2');
    f.execution.model = 'm3';
    await f.update('thr_ad0', {}, 'experimental_thread.events', { sequence: 7 });
    expect(await model()).toBe('m3');
  } finally { await f.close(); }
}, 60_000);
