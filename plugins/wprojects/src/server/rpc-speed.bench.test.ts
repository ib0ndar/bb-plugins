// taskGates and judgedEndings latency with a simulated host round trip. Prints a timing table with STATE_BENCH=1.
import { expect, it } from 'vitest';
import { archivedFixture } from './archived-state-fixture';
import { ResolutionService } from './resolution';
import { taskRpc } from './rpc-tasks';
import type { ServerCtx } from './server-context';
import type { BrainStore } from './brain';

const BENCH = process.env.STATE_BENCH === '1';
const timed = async <T,>(run: () => Promise<T>) => { const began = performance.now(); const value = await run(); return { value, ms: performance.now() - began }; };

it('taskGates locates 200 board threads without a host read per thread', async () => {
  const f = await archivedFixture({ archivedDirections: BENCH ? 280 : 20, helpersPerArchived: 4, liveDirections: BENCH ? 45 : 10, helpersPerLive: 4, hostLatencyMs: 1 });
  try {
    const brain = { isEnabled: () => true, read: async () => f.config } as unknown as BrainStore;
    const service = new ResolutionService(f.adapter, brain);
    const ids = f.rows.filter(r => r.id !== 'coord').slice(-200).map(r => r.id);
    await service.batch(ids.slice(0, 1)); // index warm, as on a running server
    const calls = f.host.harness.inspection.sdk.calls.length;
    const run = await timed(() => service.batch(ids));
    const made = f.host.harness.inspection.sdk.calls.slice(calls) as Array<{ path: string }>;
    // Row reads that only locate a thread; a direction's gate content (its interactions) is read either way.
    const locating = made.filter(c => c.path === 'threads.get' || c.path === 'threads.list').length;
    if (BENCH) console.log(`| taskGates, ${ids.length} threads | ${run.ms.toFixed(0)} ms | ${made.length} host calls, ${locating} row reads |`);
    if (!process.env.STATE_BENCH_BASELINE) expect(locating).toBe(0);
    expect(Object.keys(run.value.gates).length + run.value.errors.length).toBe(ids.length);
  } finally { await f.close(); }
}, 600_000);

it('judgedEndings observes 100 roots with a 20 ms host round trip each', async () => {
  const n = BENCH ? 100 : 16;
  const ids = Array.from({ length: n }, (_, i) => `thr_${i}`);
  const observeDisplay = async () => { await new Promise(resolve => setTimeout(resolve, 20)); return { status: 'excluded' as const, reason: 'hidden' }; };
  const ctx = { bb: {}, attentionHost: { observeDisplay, kv: { list: async () => [] } } } as unknown as ServerCtx;
  const run = await timed(() => taskRpc(ctx).judgedEndings({ threadIds: ids }));
  if (BENCH) console.log(`| judgedEndings, ${n} roots | ${run.ms.toFixed(0)} ms |`);
  expect(run.value).toEqual({ facts: {}, unavailable: [] });
}, 600_000);
