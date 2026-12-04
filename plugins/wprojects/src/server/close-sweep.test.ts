import { describe, expect, it, vi } from 'vitest';
import { CloseSweep, wakeWorthy, DAY_MS, closeTimings, isQuietSoon, quietAdvisoryBlockers, sweepCounts, type CloseSweepPorts, type SweepFacts, type TaskSnapshot } from './close-sweep';
import { parseSweepEnvelope, serializeSweepEnvelope } from '../types';
import { activeCommit, assertHostIo } from './commit-context';
import { OperationScheduler } from './operation-scheduler';

const HOUR = 3_600_000;
const T0 = 1_000 * DAY_MS;
const task = (id: string, over: Partial<TaskSnapshot> = {}): TaskSnapshot => ({
  id, title: id, direction: true, resolved: false, archived: false, state: 'ready', pending: false, unansweredQuestion: false, queued: 'none',
  backgroundWork: false, helperRunning: false, retrying: false, pinned: false, executorStarting: false, undelivered: false, pendingVerification: false,
  lastActivityAt: T0 - 8 * DAY_MS, ...over,
});
const emptyFacts = (tasks: TaskSnapshot[] = []): SweepFacts => ({ tasks, closed: [], failed: [], endedWithoutReport: [], openQuestions: [], omitted: [] });

describe('quietAdvisoryBlockers', () => {
  it('reaches the advisory threshold at seven days and not a minute before', () => {
    const quietFrom = (ms: number) => task('t', { lastActivityAt: T0 - ms });
    expect(quietAdvisoryBlockers(quietFrom(7 * DAY_MS - 60_000), T0)).toEqual(['recent']);
    expect(quietAdvisoryBlockers(quietFrom(7 * DAY_MS), T0)).toEqual([]);
  });
  it.each<[string, Partial<TaskSnapshot>, string]>([
    ['pending request', { pending: true }, 'pending'],
    ['unanswered question', { unansweredQuestion: true }, 'question'],
    ['queued work', { queued: 'waiting' }, 'queued'],
    ['counted background work', { backgroundWork: true }, 'background'],
    ['running helper', { helperRunning: true }, 'running'],
    ['scheduled retry', { retrying: true }, 'retrying'],
    ['pin', { pinned: true }, 'pinned'],
    ['executor starting', { executorStarting: true }, 'starting'],
    ['undelivered or deferred 2a outcome of the task or a helper', { undelivered: true }, 'undelivered'],
    ['terminal result or failure awaiting coordinator verification', { pendingVerification: true, verificationSince: T0 - 8 * DAY_MS }, 'pending-verification'],
    ['working row', { state: 'working' }, 'busy'],
  ])('keeps a long-quiet task open: %s', (_name, over, blocker) => {
    expect(quietAdvisoryBlockers(task('t', { lastActivityAt: T0 - 30 * DAY_MS, ...over }), T0)).toContain(blocker);
  });
  it('quiet no-report and failed tasks qualify for advisory inspection', () => {
    expect(quietAdvisoryBlockers(task('ended'), T0)).toEqual([]);
    expect(quietAdvisoryBlockers(task('failed', { state: 'failed' }), T0)).toEqual([]);
  });
  it('ignores coordinator, Chat, helper and archived threads', () => {
    expect(quietAdvisoryBlockers(task('helper', { direction: false }), T0)).toContain('not-task');
    expect(quietAdvisoryBlockers(task('gone', { archived: true }), T0)).toContain('archived');
    expect(quietAdvisoryBlockers(task('done', { resolved: true }), T0)).toContain('resolved');
  });
  it('a reopen restarts the advisory activity clock', () => {
    const t = task('t', { lastActivityAt: T0 - 8 * DAY_MS });
    expect(quietAdvisoryBlockers(t, T0)).toEqual([]);
    expect(quietAdvisoryBlockers({ ...t, lastActivityAt: T0 }, T0)).toEqual(['recent']);
  });
  it('quietSoon is the 48 hours before the threshold and only for otherwise eligible advisory tasks', () => {
    const at = (days: number, over: Partial<TaskSnapshot> = {}) => task('t', { lastActivityAt: T0 - days * DAY_MS, ...over });
    expect(isQuietSoon(at(5.5), T0)).toBe(true);
    expect(isQuietSoon(at(4), T0)).toBe(false);
    expect(isQuietSoon(at(6, { pinned: true }), T0)).toBe(false);
  });
});

describe('closeTimings (lab-only close-config)', () => {
  it('falls back for 0, 10081, a string and nothing; accepts in-bound minutes', () => {
    for (const bad of [{ quietMinutes: 0 }, { quietMinutes: 10081 }, { quietMinutes: '5' }, undefined, null, 7])
      expect(closeTimings(bad)).toEqual({ quietMs: 7 * DAY_MS, dailyMs: DAY_MS });
    expect(closeTimings({ dailyMinutes: 1441 }).dailyMs).toBe(DAY_MS);
    expect(closeTimings({ quietMinutes: 2, dailyMinutes: 3 })).toEqual({ quietMs: 120_000, dailyMs: 180_000 });
  });
});

/** In-memory ports under a fake clock. */
function harness(initial: SweepFacts, over: Partial<CloseSweepPorts> = {}) {
  const kv = new Map<string, unknown>();
  let now = T0;
  const facts = { current: initial };
  const closes: string[] = [];
  const ports: CloseSweepPorts & { close: (projectId: string, task: TaskSnapshot, at: number) => Promise<boolean> } = {
    now: () => now,
    kvGet: async k => kv.get(k), kvSet: async (k, v) => { kv.set(k, JSON.parse(JSON.stringify(v))); },
    projects: async () => ['proj'],
    facts: async () => facts.current,
    close: vi.fn(async (_p, t, at) => { closes.push(t.id); facts.current = { ...facts.current, tasks: facts.current.tasks.filter(x => x.id !== t.id), closed: [...facts.current.closed, { id: t.id, title: t.title, closedAt: at }] }; return true; }),
    syncQueues: vi.fn(async () => {}),
    deliver: vi.fn(async () => {}),
    logError: vi.fn(),
    ...over,
  };
  return { ports, kv, closes, sweep: new CloseSweep(ports), setNow: (n: number) => { now = n; }, advance: (ms: number) => { now += ms; }, facts };
}

describe('daily pass', () => {
  it('the first activation records a start point and closes and sends nothing', async () => {
    const h = harness(emptyFacts([task('a')]));
    expect(await h.sweep.dailyPass('proj')).toBe('started');
    expect(h.kv.get('close-sweep:proj')).toEqual({ startedAt: T0, lastAt: T0, lastDeliveredAt: T0 });
    expect(h.closes).toEqual([]);
    expect(h.ports.deliver).not.toHaveBeenCalled();
  });
  it('30 hourly fires with a reload in between run exactly one pass, after the first 24 hours', async () => {
    const h = harness(emptyFacts([task('a')]));
    await h.sweep.dailyAll();
    let reloaded = h.sweep;
    for (let hour = 1; hour <= 30; hour++) {
      h.advance(HOUR);
      if (hour === 12) reloaded = new CloseSweep(h.ports); // plugin reload: only durable state survives
      await reloaded.dailyAll();
    }
    expect(h.closes).toEqual([]);
    expect(h.ports.syncQueues).toHaveBeenCalledTimes(1);
  });
  it('days of downtime run one catch-up pass', async () => {
    const h = harness(emptyFacts([task('a'), task('b')]));
    await h.sweep.dailyAll();
    h.advance(9 * DAY_MS);
    await h.sweep.dailyAll(); await h.sweep.dailyAll();
    expect(h.closes).toEqual([]);
    expect(h.ports.syncQueues).toHaveBeenCalledTimes(1);
  });
  it('leaves every quiet task open, regardless of age or batch size', async () => {
    const h = harness(emptyFacts(Array.from({length:25}, (_, i) => task('t'+i))));
    await h.sweep.dailyAll(); h.advance(DAY_MS); await h.sweep.dailyAll();
    expect(h.ports.close).not.toHaveBeenCalled();
    expect(h.facts.current.tasks).toHaveLength(25);
  });
  it('wakes once with a counts-only hidden envelope when a closed task is new since the last delivery', async () => {
    const h = harness(emptyFacts([task('a', { title: 'secret title' })]));
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    h.facts.current.closed = [{id:'legacy',title:'secret title',closedAt:T0+1}];
    expect(await h.sweep.dailyPass('proj')).toBe('delivered');
    const body = vi.mocked(h.ports.deliver).mock.calls[0]![1];
    expect(parseSweepEnvelope(JSON.parse(body))).toMatchObject({ schema: 'wprojects.sweep/1', projectId: 'proj', trigger: 'daily', counts: { autoClosed: 1, closedByPlugin: 1 } });
    expect(body).not.toContain('secret title');
    expect(h.kv.get('close-sweep:proj')).toEqual({ startedAt: T0, lastAt: T0 + DAY_MS, lastDeliveredAt: T0 + DAY_MS });
  });
  it('an empty digest, or one with only items not new since lastDeliveredAt, sends nothing and records the pass', async () => {
    const stillAwaiting = task('w', { pendingVerification: true, verificationSince: T0 - 2 * DAY_MS, lastActivityAt: T0 - 30 * DAY_MS });
    const h = harness(emptyFacts([stillAwaiting]));
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    expect(await h.sweep.dailyPass('proj')).toBe('empty');
    expect(h.ports.deliver).not.toHaveBeenCalled();
    expect(h.closes).toEqual([]);
    expect(h.kv.get('close-sweep:proj')).toMatchObject({ lastAt: T0 + DAY_MS, lastDeliveredAt: T0 + DAY_MS });
    expect(h.kv.get('close-sweep:proj')).not.toHaveProperty('cycle');
  });
  it('a task that became ready after the last delivery wakes the coordinator', async () => {
    const h = harness(emptyFacts([task('w', { pendingVerification: true, verificationSince: T0 + HOUR, lastActivityAt: T0 + HOUR })]));
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    expect(await h.sweep.dailyPass('proj')).toBe('delivered');
    expect(JSON.parse(vi.mocked(h.ports.deliver).mock.calls[0]![1]).counts).toMatchObject({ awaitingOwner: 1, autoClosed: 0 });
  });
  it('R2 gate: close-sweep-commit holds only KV; facts, queue sync and the wake run outside it (delivered and refused)', async () => {
    const host = (port: string) => async () => { assertHostIo(port); };
    const scheduler = new OperationScheduler(), labels: string[] = [];
    const h = harness(emptyFacts([task('w', { pendingVerification: true, verificationSince: T0 + HOUR, lastActivityAt: T0 + HOUR })]), {
      commit: (projectId, run) => scheduler.run([`project:${projectId}`], () => { labels.push(activeCommit()!.label); return run(); }, { label: 'close-sweep-commit', priority: 'maintenance' }),
      syncQueues: vi.fn(host('sdk.syncQueues')), deliver: vi.fn(host('sdk.send')),
    });
    const facts = h.ports.facts; h.ports.facts = async p => { assertHostIo('sdk.facts'); return facts(p); };
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    expect(await h.sweep.dailyPass('proj')).toBe('delivered');
    expect(h.ports.deliver).toHaveBeenCalledTimes(1);
    h.facts.current.closed = [{ id: 'c', title: 'c', closedAt: T0 + DAY_MS + HOUR }];
    h.advance(DAY_MS); vi.mocked(h.ports.deliver).mockImplementation(async () => { assertHostIo('sdk.send'); throw new Error('refused'); });
    expect(await h.sweep.dailyPass('proj')).toBe('retry');
    expect(labels.length).toBeGreaterThanOrEqual(5); expect(new Set(labels)).toEqual(new Set(['close-sweep-commit']));
  });
  it('a refused delivery retries only the delivery on the next ticks, closes nothing more, and gives up after 3 tries', async () => {
    const h = harness({...emptyFacts([task('a'), task('b')]), closed:[{id:'legacy',title:'legacy',closedAt:T0+1}]}, { deliver: vi.fn(async () => { throw new Error('hidden channel refused'); }) });
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    expect(await h.sweep.dailyPass('proj')).toBe('retry');
    expect(h.closes).toEqual([]);
    h.facts.current = { ...h.facts.current, tasks: [task('c')] }; // a new qualifying task must wait for the next cycle
    h.advance(HOUR);
    expect(await h.sweep.dailyPass('proj')).toBe('retry');
    h.advance(HOUR);
    expect(await h.sweep.dailyPass('proj')).toBe('gave-up');
    expect(h.closes).toEqual([]);
    expect(h.ports.deliver).toHaveBeenCalledTimes(3);
    const state = h.kv.get('close-sweep:proj') as Record<string, unknown>;
    expect(state).toMatchObject({ lastAt: T0 + DAY_MS, lastDeliveredAt: T0, lastError: 'hidden channel refused' });
    expect(state).not.toHaveProperty('cycle');
    h.advance(HOUR);
    expect(await h.sweep.dailyPass('proj')).toBe('idle'); // the next pass is 24 h after this one
    h.advance(DAY_MS);
    expect(await h.sweep.dailyPass('proj')).toBe('retry'); // and autoClosed still counts closes since lastDeliveredAt
    expect(h.closes).toEqual([]);
  });
  it('an unreadable project in the delivery phase counts as a try, stores lastError and gives up after 3', async () => {
    const h = harness(emptyFacts([task('a')]));
    const real = h.ports.facts; let calls = 0;
    h.ports.facts = async p => { if (++calls >= 1) throw new Error('read failed'); return real(p); }; // the close phase reads once, the delivery phase fails
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    expect(await h.sweep.dailyPass('proj')).toBe('retry');
    expect(h.kv.get('close-sweep:proj')).toMatchObject({ cycle: { tries: 1 }, lastError: 'read failed', lastDeliveredAt: T0 });
    h.advance(HOUR);
    expect(await h.sweep.dailyPass('proj')).toBe('retry');
    h.advance(HOUR);
    expect(await h.sweep.dailyPass('proj')).toBe('gave-up');
    const state = h.kv.get('close-sweep:proj') as Record<string, unknown>;
    expect(state).toMatchObject({ lastAt: T0 + DAY_MS, lastDeliveredAt: T0, lastError: 'read failed' });
    expect(state).not.toHaveProperty('cycle');
    expect(h.closes, 'no pass or retry closes threads').toEqual([]);
    expect(h.ports.deliver).not.toHaveBeenCalled();
  });
  it('a failing project does not stop the others, and a thrown pass stores its diagnostic', async () => {
    const h = harness(emptyFacts([task('a')]), { projects: async () => ['bad', 'proj'] });
    const real = h.ports.facts;
    h.ports.facts = async p => { if (p === 'bad') throw new Error('unreadable'); return real(p); };
    await h.sweep.dailyAll(); h.advance(DAY_MS);
    await h.sweep.dailyAll();
    expect(h.closes).toEqual([]);
    expect(h.kv.get('close-sweep:bad')).toMatchObject({cycle:{tries:1}});
    expect(h.kv.get('close-sweep:bad')).toMatchObject({ lastError: 'unreadable' });
  });
  it('honours the lab-only close-config knob', async () => {
    const h = harness(emptyFacts([task('fresh', { lastActivityAt: T0 - 5 * 60_000 })]));
    h.kv.set('close-config', { quietMinutes: 5, dailyMinutes: 1 });
    await h.sweep.dailyAll(); h.advance(60_000);
    await h.sweep.dailyAll();
    expect(h.closes).toEqual([]);
  });
});

describe('sweepCounts', () => {
  it('counts items new since the last delivery and totals the reference sections', () => {
    const facts: SweepFacts = { ...emptyFacts([task('w', { pendingVerification: true, verificationSince: T0 })]), closed: [{ id: 'c', title: 'c', closedAt: T0 - 5 }, { id: 'd', title: 'd', closedAt: T0 + 1 }], failed: [{ id: 'f', title: 'f', at: T0 + 2 }], queueItems: [{ id: 'q', title: 'q', at: T0 - 1 }] };
    expect(sweepCounts(facts, T0 - 1, T0, 7 * DAY_MS)).toMatchObject({ pendingVerification: 1, autoClosed: 1, failed: 1, queuesBlocked: 0, closedByPlugin: 2 });
  });
});

it('preserves old queued /1 wire identity and hides the legacy count behind the boundary',()=>{
 const old={schema:'wprojects.sweep/1',projectId:'p',trigger:'daily',counts:{awaitingOwner:2,autoClosed:1,failed:1,endedWithoutReport:0,openQuestions:0,queuesBlocked:0,quietSoon:0,closedByPlugin:1}};
 const original=JSON.stringify(old),parsed=parseSweepEnvelope(old);
 expect(parsed.counts.pendingVerification).toBe(2);
 expect(parsed.counts).not.toHaveProperty('awaitingOwner');
 expect(serializeSweepEnvelope(parsed)).toBe(original);
 expect(JSON.stringify(old)).toBe(original);
 expect(()=>parseSweepEnvelope({...old,schema:'wprojects.sweep/2'})).toThrow();
});

it('keeps quiet tasks open across daily passes and reloads without a coordinator decision', async () => {
  const h = harness(emptyFacts([task('quiet'), task('failed', { state: 'failed' })]));
  await h.sweep.dailyAll();
  for (let day = 0; day < 10; day++) {
    h.advance(DAY_MS);
    await new CloseSweep(h.ports).dailyAll();
  }
  expect(h.closes).toEqual([]);
  expect(h.facts.current.tasks.map(t => t.id)).toEqual(['quiet', 'failed']);
});

 it('C6 undecided pull counts never enter WAKE',()=>{
   const counts={...sweepCounts(emptyFacts(),0,T0,7*DAY_MS),undecided:600};
   expect(wakeWorthy(counts)).toBe(false);
 });
