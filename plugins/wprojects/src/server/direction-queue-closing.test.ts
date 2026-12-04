// close-and-sweep 5.1: a finished queue closes (a cache of "has items, all terminal, every executor resolved/archived"), frees its quota slot,
// is revived by `add`, and the record changes in no other field.
import { describe, expect, it, vi } from 'vitest';
import { DirectionQueueService } from './direction-queue';
import { queueClosed } from './direction-queue-view';
import { collectLegacyRouting } from './routing-gc';
import type { DirectionQueue, ServerAdapter } from '../types';
import { assertHostIo } from './commit-context';
import { OperationScheduler } from './operation-scheduler';
import type { LatestWorkOutcome, WorkOutcomePort } from './work-outcome-port';

function fixture() {
  const kv = new Map<string, unknown>(), outcomes = new Map<string, LatestWorkOutcome>(), nodes = new Map<string, { resolved?: boolean; archived?: boolean }>();
  let n = 0, tail = Promise.resolve();
  const adapter = {
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
    kvList: vi.fn(async (p: string) => [...kv.keys()].filter(k => k.startsWith(p))), publishStateChanged: vi.fn(),
    probeQueueClaims: vi.fn(async () => ({ matches: {}, complete: true })),
  } as unknown as ServerAdapter;
  const port: WorkOutcomePort = {
    readOutcome: async () => undefined, hasAnyOutcome: async (_p, id) => outcomes.has(id),
    latestTerminal: async (_p, id) => { const o = outcomes.get(id)?.outcome; return o && (o.kind === 'result' || o.kind === 'failure') ? { ...o, kind: o.kind } : undefined; },
    latestWorkOutcome: vi.fn(async (_p, id) => outcomes.get(id) ?? { running: false, state: 'none' as const }),
  };
  const spawn = vi.fn(async () => { const id = `thread${++n}`; nodes.set(id, {}); return { kind: 'started' as const, child: { id }, response: { ok: true as const } }; });
  const deps = { adapter, outcomes: port, now: () => 100, ready: vi.fn(async () => {}), nodes: async () => nodes, spawn, serial: <T>(_projectId: string, job: () => Promise<T>) => { const next = tail.then(job); tail = next.then(() => {}, () => {}); return next; }, logError: vi.fn() };
  const service = new DirectionQueueService(deps);
  const add = async (count: number, queueId?: string) => {
    const id = queueId ?? (await service.create('p', 'Queue')).id;
    await service.add('p', id, Array.from({ length: count }, (_, i) => ({ title: `Task ${i}`, role: 'builder', profile: 'builder', prompt: 'Work' })));
    return id;
  };
  const finish = (id: string) => { outcomes.set(id, { latestWorkTurn: 't', running: false, state: 'outcome', outcome: { outcomeId: `o-${id}`, kind: 'result', createdAt: 50 } }); };
  return { kv, adapter, service, add, spawn, nodes, outcomes, finish, deps, port };
}

describe('queue closing', () => {
  it('closes only when every item is terminal and every executor is resolved or archived; list omits it', async () => {
    const f = fixture();
    const id = await f.add(1);
    await f.service.fillUnlocked('p');
    expect((await f.service.queues('p'))[0]!.closedAt).toBeUndefined();
    f.finish('thread1');
    await f.service.syncClosed('p');
    expect((await f.service.queues('p'))[0]!.closedAt, 'terminal but the executor is still open').toBeUndefined();
    f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    expect((await f.service.queues('p'))[0]!.closedAt).toBe(100);
    expect((await f.service.view('p', false, f.nodes)).queues).toHaveLength(0);
    expect((await f.service.view('p', false, f.nodes, id)).queues.map(q => q.id), 'an explicit queueId still reads a closed queue').toEqual([id]);
  });

  it('an archived executor also closes it, and an empty queue never closes', async () => {
    const f = fixture();
    await f.service.create('p', 'Empty');
    await f.add(1);
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.nodes.set('thread1', { archived: true });
    await f.service.syncClosed('p');
    const byName = Object.fromEntries((await f.service.queues('p')).map(q => [q.name, q.closedAt]));
    expect(byName.Empty).toBeUndefined();
    expect(byName.Queue).toBe(100);
  });

  it('50 open queues with one closed allows a new queue; closed queues stop counting', async () => {
    const f = fixture();
    const first = await f.add(1);
    for (let i = 1; i < 50; i++) await f.service.create('p', `Queue ${i}`);
    await expect(f.service.create('p', 'Overflow')).rejects.toThrow('50');
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    expect((await f.service.queues('p')).find(q => q.id === first)!.closedAt).toBe(100);
    await expect(f.service.create('p', 'Fits now')).resolves.toBeTruthy();
    await expect(f.service.create('p', 'Overflow again')).rejects.toThrow('50');
  });

  it('50 open + 1 closed: add to the closed queue is refused, a reopened executor does not exceed the limit, and queues still read', async () => {
    const f = fixture();
    const first = await f.add(1);
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    for (let i = 0; i < 50; i++) await f.service.create('p', `Open ${i}`);
    expect((await f.service.queues('p')).filter(q => q.closedAt === undefined)).toHaveLength(50);
    const before = structuredClone([...f.kv]);
    await expect(f.service.add('p', first, [{ title: 'x', role: 'builder', profile: 'builder', prompt: 'W' }])).rejects.toThrow('50');
    expect([...f.kv], 'a refused add writes nothing').toEqual(before);
    f.nodes.set('thread1', { resolved: false }); // the owner reopened the executor
    await f.service.syncClosed('p');
    const queues = await f.service.queues('p');
    expect(queues.filter(q => q.closedAt === undefined), 'still 50 open: the closed queue stays closed').toHaveLength(50);
    expect(queues.find(q => q.id === first)!.closedAt).toBe(100);
    await expect(f.service.view('p', false, f.nodes)).resolves.toBeTruthy();
    await expect(f.service.view('p', false, f.nodes, first)).resolves.toBeTruthy();
  });

  it('add revives a closed queue; a reopened executor re-opens it in the next sync', async () => {
    const f = fixture();
    const id = await f.add(1);
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    await f.service.add('p', id, [{ title: 'More', role: 'builder', profile: 'builder', prompt: 'W' }]);
    expect((await f.service.queues('p'))[0]!.closedAt).toBeUndefined();
    await f.service.fillUnlocked('p');
    f.finish('thread2'); f.nodes.set('thread2', { resolved: true });
    await f.service.syncClosed('p');
    expect((await f.service.queues('p'))[0]!.closedAt).toBe(100);
    f.nodes.set('thread1', { resolved: false }); // the owner reopened the first executor
    await f.service.syncClosed('p');
    expect((await f.service.queues('p'))[0]!.closedAt).toBeUndefined();
  });

  it('an old record without closedAt counts as open and the record gains no field except closedAt', async () => {
    const f = fixture();
    const id = await f.add(1);
    await f.service.fillUnlocked('p');
    const key = [...f.kv.keys()].find(k => k.startsWith('dq:'))!;
    const before = structuredClone(f.kv.get(key)) as DirectionQueue;
    expect('closedAt' in before).toBe(false);
    f.finish('thread1'); f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    const after = structuredClone(f.kv.get(key)) as DirectionQueue;
    const { closedAt, ...rest } = after;
    expect(closedAt).toBe(100);
    expect(rest).toEqual(before);
    expect(after.id).toBe(id);
  });

  it('syncClosed is idempotent: a second run writes nothing', async () => {
    const f = fixture();
    await f.add(1);
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    const writes = vi.mocked(f.adapter.kvSet).mock.calls.length;
    await f.service.syncClosed('p');
    expect(vi.mocked(f.adapter.kvSet).mock.calls.length).toBe(writes);
  });

  it('queueClosed needs an executor that is resolved or archived', () => {
    const q = { id: 'q', projectId: 'p', name: 'Q', createdAt: 1, items: [{ id: 'i', title: 'T', role: 'b', profile: 'b', start: { claimId: 'c', claimedAt: 1, executorThreadId: 'e' } }] } as unknown as DirectionQueue;
    const work = { latestWorkTurn: 't', running: true, state: 'none' as const };
    expect(queueClosed(q, new Map([['e', {}]]), new Map([['e', { work, terminal: undefined }]])), 'open executor, no report').toBe(false);
    expect(queueClosed(q, new Map([['e', { resolved: true }]]), new Map([['e', { work, terminal: undefined }]])), 'resolved without a report counts as closed').toBe(true);
  });

  it('survives the legacy collection rerun byte for byte', async () => {
    const f = fixture();
    await f.add(1);
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.nodes.set('thread1', { resolved: true });
    await f.service.syncClosed('p');
    const before = structuredClone([...f.kv]);
    await collectLegacyRouting({ ...f.adapter, kvDelete: async k => { f.kv.delete(k); }, removeShadowLogs: async () => false, log: () => {} });
    for (const [k, v] of before) expect(f.kv.get(k)).toEqual(v);
  });
  it('R2 gate: queue-close reads nodes and outcome facts before its KV-only commit, and skips a queue changed meanwhile', async () => {
    const f = fixture();
    const first = await f.add(1), second = await f.add(1);
    await f.service.fillUnlocked('p');
    f.finish('thread1'); f.finish('thread2'); f.nodes.set('thread1', { resolved: true }); f.nodes.set('thread2', { resolved: true });
    // Host reads pass the strict gate: inside a keyed commit they throw HostIoInCommit.
    const nodes = f.deps.nodes, latest = f.port.latestWorkOutcome, terminal = f.port.latestTerminal;
    f.deps.nodes = async () => { assertHostIo('sdk.nodes'); return nodes(); };
    f.port.latestWorkOutcome = async (p, id) => { assertHostIo('sdk.outcome'); return latest(p, id); };
    f.port.latestTerminal = async (p, id) => { assertHostIo('sdk.terminal'); return terminal(p, id); };
    const scheduler = new OperationScheduler(); let commits = 0;
    await f.service.maintainClosed('p', job => scheduler.run(['project:p'], async () => {
      // A queue edit between preparation and the second commit: its stale facts are not applied.
      if (++commits === 2) { const q = (await f.service.queues('p')).find(x => x.id === second)!; f.kv.set([...f.kv.keys()].find(k => k.endsWith(`:${second}`))!, { ...q, name: "Renamed" }); }
      return job();
    }, { label: 'queue-close', priority: 'maintenance' }));
    const byId = Object.fromEntries((await f.service.queues('p')).map(q => [q.id, q.closedAt]));
    expect(commits).toBe(2); expect(byId[first]).toBe(100); expect(byId[second]).toBeUndefined();
  });
});
