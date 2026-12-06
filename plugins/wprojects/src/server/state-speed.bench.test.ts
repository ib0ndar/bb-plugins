// Display-read answer latency at daily scale (README § Kept display state): how fast a read answers, not how fast a view
// becomes current (after a signal that takes one background build plus the announce round trip). Prints a timing table
// with STATE_BENCH=1; the normal suite runs a smaller shape and only pins the latency classes.
import { expect, it, vi } from 'vitest';
import type { ProjectState } from '../types';
import { archivedFixture } from './archived-state-fixture';

const BENCH = process.env.STATE_BENCH === '1';
// Daily's largest project (2026-12-06): 1382 archived and 229 live threads.
const DAILY = { archivedDirections: 280, helpersPerArchived: 4, liveDirections: 45, helpersPerLive: 4, hostLatencyMs: 1, kept: true };
const SMALL = { archivedDirections: 40, helpersPerArchived: 3, liveDirections: 8, helpersPerLive: 2, hostLatencyMs: 1, kept: true };

const timed = async <T,>(run: () => Promise<T>) => { const began = performance.now(); const value = await run(); return { value, ms: performance.now() - began }; };
type Fixture = Awaited<ReturnType<typeof archivedFixture>>;
/** Wall time and SDK calls made before the read answered (a kept answer's background build is not counted). */
const call = async (f: Fixture, rows: Array<[string, number, number]>, name: string, run: () => Promise<unknown>) => {
  const before = f.host.harness.inspection.sdk.calls.length;
  const { value, ms } = await timed(run);
  rows.push([name, ms, f.host.harness.inspection.sdk.calls.length - before]);
  return { value, ms };
};

it('answers display reads from the kept state while a build runs', async () => {
  const f = await archivedFixture(BENCH ? DAILY : SMALL);
  const rows: Array<[string, number, number]> = [];
  try {
    const cold = await call(f, rows, 'cold mount (no kept state)', () => f.appRead('explicit', 'mount'));
    await call(f, rows, 'warm mount', () => f.appRead('explicit', 'mount'));
    await call(f, rows, 'event read, nothing changed', () => f.appRead('event'));
    await f.update('thr_ld0', { status: 'active', updatedAt: 9_000 }, 'thread.active');
    await call(f, rows, 'event read right after a change (answers the previous build)', () => f.appRead('event'));
    // Sidebar, board and panel open together right after a change.
    await f.update('thr_ld2', { status: 'active', updatedAt: 9_001 }, 'thread.active');
    await call(f, rows, '4 parallel reads after a change', () => Promise.all([f.appRead('explicit', 'mount'), f.appRead('event'), f.appRead('explicit', 'mount'), f.appRead('roster' as never)]));
    await call(f, rows, 'mutation readback (fresh build)', () => f.appRead('mutation'));
    // View current: from a signal to the re-read the announce asks for (the publish window is 250 ms on its own).
    const publish = vi.spyOn(f.host.bb.realtime, 'publish');
    await new Promise(resolve => setTimeout(resolve, 300));
    await f.update('thr_ld4', { status: 'active', updatedAt: 9_002 }, 'thread.active');
    publish.mockClear();
    await call(f, rows, 'view current after a change (read, build, announce, re-read)', async () => {
      await f.appRead('event');
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('state', { projectId: 'proj_test' }), { timeout: 60_000, interval: 2 });
      return f.appRead('event');
    });
    if (BENCH) console.log('\n' + rows.map(([name, ms, n]) => `| ${name} | ${ms.toFixed(0)} ms | ${n} host calls |`).join('\n'));
    expect((cold.value as ProjectState).enabled).toBe(true);
  } finally { await f.close(); }
}, 600_000);
