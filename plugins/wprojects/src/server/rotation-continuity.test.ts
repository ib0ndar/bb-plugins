import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DirectionQueue, ServerAdapter, ThreadInfo } from '../types';
import { Outcomes, outcomeKey, OUTCOME_PREFIXES } from './outcomes';
import { NativeReplayIncomplete } from './outcome-host';
import { collectContinuity, writeContinuity } from './rotation-continuity';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture() {
  const brain = await mkdtemp(join(tmpdir(), 'rotation-continuity-')); dirs.push(brain);
  const kv = new Map<string, unknown>();
  const adapter = {
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
    kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))),
    kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
    kvDelete: vi.fn(async (key: string) => { kv.delete(key); }),
    pendingRequests: vi.fn(async (id: string) => id === 'child' ? [{ id: 'native-q', kind: 'user_question' }] : []),
    outcomeHost: vi.fn(async () => ({ seq: 42 })),
    outcomeHead: vi.fn(async () => 42),
  } as unknown as ServerAdapter;
  const outcomes = new Outcomes(adapter, () => 1000);
  const coordinator = { id: 'coord', projectId: 'proj', providerId: 'codex' } as ThreadInfo;
  const children = [{ id: 'child', projectId: 'proj' }] as ThreadInfo[];
  const queue: DirectionQueue = { schema: 1, id: 'queue', name: 'Queued work', projectId: 'proj', createdAt: 1, version: 7,
    items: Array.from({ length: 100 }, (_, n) => ({ id: `item-${n}`, title: 'Task ' + 'x'.repeat(200), role: 'builder', profile: 'builder', addedAt: n,
      ...(n === 0 ? { start: { claimId: 'claim', claimedAt: 10, executorThreadId: 'child' } } : {}) })) };
  const deps = { adapter, outcomes, queues: async () => [queue], brain, coordinator, children,
    directions: [{ id: 'child', title: 'Open line', state: 'working', line: 'keep this result' }], now: 1000 };
  return { brain, adapter, outcomes, queue, deps, kv };
}

describe('rotation continuity manifest', () => {
  it('keeps the complete queue beyond the short handoff budget, claims, native IDs and execution handoff hash', async () => {
    const f = await fixture(); await mkdir(join(f.brain, 'handoff'));
    await writeFile(join(f.brain, 'handoff/coordinator.md'), 'open discussion');
    const manifest = await collectContinuity(f.deps);
    const ref = await writeContinuity(f.brain, manifest);
    const saved = JSON.parse(await readFile(ref.path, 'utf8'));
    expect(saved.queues[0].items).toHaveLength(100);
    expect(saved.queues[0].items.map((i: { id: string }) => i.id)).toEqual(f.queue.items.map(i => i.id));
    expect(saved.queues[0].items[0].start).toEqual(f.queue.items[0]!.start);
    expect(saved.questions).toEqual([{ threadId: 'child', id: 'native-q', kind: 'user_question' }]);
    expect(saved.executionHandoff.sha256).toHaveLength(64);
    expect(saved.watermark).toBe(42); expect(ref.bytes).toBeGreaterThan(16000);
    expect(f.adapter.kvSet).not.toHaveBeenCalled();
  });

  it('includes every open consultation across pages, even when delivery was accepted', async () => {
    const f = await fixture();
    for (let n = 0; n < 25; n++) {
      const outcomeId = outcomeKey(OUTCOME_PREFIXES.record, 'proj', 'child', `turn-${n}`, `q-${n}`);
      await f.outcomes.insert({ version: 1, outcomeId, projectId: 'proj', threadId: 'child', parentId: 'coord', turnId: `turn-${n}`, createdAt: n,
        kind: 'question', summary: 'question', question: 'decision?', evidence: [], implications: [] });
      await f.outcomes.settle((await f.outcomes.record(outcomeId))!, { state: 'accepted', at: 50 });
    }
    const saved = await collectContinuity(f.deps);
    expect(saved.consultations.map(q => q.outcomeId)).toHaveLength(25);
    expect(saved.pendingOutcomes).toEqual([]);
  });

  it('turns the event loop per parent before host reads, so a long storage-only capture cannot reuse a socket the server closed', async () => {
    // Plugin KV is synchronous SQLite in the bb server process: without a turn, a capture over ~1600 threads stays in microtasks for
    // 8-12 s, and the next host fetch reuses a keep-alive socket the server already closed (daily 2026-11-21: 13/13 `fetch failed`).
    const f = await fixture();
    const children = Array.from({ length: 30 }, (_, n) => ({ id: `child-${n}`, projectId: 'proj' })) as ThreadInfo[];
    let turns = 0, running = true;
    const tick = () => { turns++; if (running) setImmediate(tick); };
    setImmediate(tick);
    const perParent: number[] = []; let atHost = -1;
    const list = vi.mocked(f.adapter.kvList).getMockImplementation()!;
    vi.mocked(f.adapter.kvList).mockImplementation(async (prefix: string) => {
      if (prefix.startsWith(outcomeKey(OUTCOME_PREFIXES.question, 'proj') + '/')) perParent.push(turns);
      return list(prefix);
    });
    vi.mocked(f.adapter.pendingRequests).mockImplementation(async () => { if (atHost < 0) atHost = turns; return []; });
    try { await collectContinuity({ ...f.deps, children }); } finally { running = false; }
    expect(perParent).toHaveLength(children.length + 1);
    expect(new Set(perParent).size).toBe(perParent.length);
    expect(atHost).toBeGreaterThan(children.length);
  });

  it('refuses native read errors and dangling pending outcomes instead of writing an incomplete manifest', async () => {
    const f = await fixture();
    vi.mocked(f.adapter.pendingRequests).mockRejectedValueOnce(new Error('native unavailable'));
    await expect(collectContinuity(f.deps)).rejects.toThrow('native unavailable');
    f.kv.set('route-outcome-pending:proj/missing', { outcomeId: 'missing', threadId: 'child', parentId: 'coord', createdAt: 1 });
    await expect(collectContinuity(f.deps)).rejects.toThrow('Incomplete rotation continuity');
  });

  it('refuses symlinked handoff directories and execution handoffs', async () => {
    const f = await fixture(); const elsewhere = await mkdtemp(join(tmpdir(), 'rotation-outside-')); dirs.push(elsewhere);
    await symlink(elsewhere, join(f.brain, 'handoff'));
    await expect(collectContinuity(f.deps)).rejects.toThrow();
    await rm(join(f.brain, 'handoff')); await mkdir(join(f.brain, 'handoff'));
    await writeFile(join(elsewhere, 'outside.md'), 'outside');
    await symlink(join(elsewhere, 'outside.md'), join(f.brain, 'handoff/coordinator.md'));
    await expect(collectContinuity(f.deps)).rejects.toThrow();
  });

  it('continues while each bounded native replay advances, past any attempt count, so a long-idle coordinator journal cannot abort the rotation', async () => {
    const f = await fixture();
    vi.mocked(f.adapter.outcomeHead).mockResolvedValue(13_100);
    for (let n = 1; n <= 12; n++) vi.mocked(f.adapter.outcomeHost).mockRejectedValueOnce(new NativeReplayIncomplete(100 + n * 1000));
    vi.mocked(f.adapter.outcomeHost).mockResolvedValueOnce({ seq: 13_100 });
    expect((await collectContinuity(f.deps)).watermark).toBe(13_100);
    expect(f.adapter.outcomeHost).toHaveBeenCalledTimes(13);
  });

  it('fixes its target from one head read at its start, which a later answer cannot lower, so a growing journal cannot hold the capture', async () => {
    const f = await fixture();
    vi.mocked(f.adapter.outcomeHead).mockResolvedValueOnce(2500).mockResolvedValue(100);
    vi.mocked(f.adapter.outcomeHost).mockRejectedValueOnce(new NativeReplayIncomplete(1100)).mockRejectedValueOnce(new NativeReplayIncomplete(2100)).mockRejectedValueOnce(new NativeReplayIncomplete(3100));
    expect((await collectContinuity(f.deps)).watermark).toBe(3100);
    expect(f.adapter.outcomeHost).toHaveBeenCalledTimes(3);
    expect(f.adapter.outcomeHead).toHaveBeenCalledTimes(1);
  });

  it('never returns a completed replay below its target: a joined or short read continues, and one without progress refuses', async () => {
    const f = await fixture();
    vi.mocked(f.adapter.outcomeHead).mockResolvedValue(2000);
    vi.mocked(f.adapter.outcomeHost).mockResolvedValueOnce({ seq: 1100 }).mockResolvedValueOnce({ seq: 2000 });
    expect((await collectContinuity(f.deps)).watermark).toBe(2000);
    expect(f.adapter.outcomeHost).toHaveBeenCalledTimes(2);
    vi.mocked(f.adapter.outcomeHost).mockReset().mockResolvedValue({ seq: 1100 });
    await expect(collectContinuity(f.deps)).rejects.toBeInstanceOf(NativeReplayIncomplete);
    expect(f.adapter.outcomeHost).toHaveBeenCalledTimes(2);
  });

  it('refuses when a bounded replay makes no progress and never retries other native errors', async () => {
    const f = await fixture();
    vi.mocked(f.adapter.outcomeHead).mockResolvedValue(5000);
    vi.mocked(f.adapter.outcomeHost).mockRejectedValueOnce(new NativeReplayIncomplete(1100)).mockRejectedValueOnce(new NativeReplayIncomplete(1100));
    await expect(collectContinuity(f.deps)).rejects.toBeInstanceOf(NativeReplayIncomplete);
    expect(f.adapter.outcomeHost).toHaveBeenCalledTimes(2);
    vi.mocked(f.adapter.outcomeHost).mockReset().mockRejectedValue(new Error('native unavailable'));
    await expect(collectContinuity(f.deps)).rejects.toThrow('native unavailable');
    expect(f.adapter.outcomeHost).toHaveBeenCalledTimes(1);
  });
});
