// Kept display state (README § Kept display state): what display reads get, when a kept build is rebuilt, and what views are told.
import { describe, expect, it, vi } from 'vitest';
import type { ProjectState } from '../types';
import { createKeptState, keptAge, KEPT_CALLERS } from './kept-state';
import { archivedFixture } from './archived-state-fixture';

const enabled = (projectId: string, version: string, extra: Record<string, unknown> = {}) => ({ enabled: true, projectId, version, ...extra }) as unknown as ProjectState;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function harness(o: { slots?: number } = {}) {
  let clock = 1_000, version = 'v1';
  const generations = new Map<string, number>();
  const announced: string[] = [], builds: Array<{ projectId: string; refresh: boolean; release: () => void }> = [];
  let gated = false;
  const kept = createKeptState({
    generation: id => generations.get(id) ?? 0,
    announce: id => announced.push(id),
    build: (id, refresh) => kept.track(id, refresh, () => new Promise<ProjectState>(resolve => {
      const done = () => resolve(enabled(id, version));
      builds.push({ projectId: id, refresh, release: done });
      if (!gated) done();
    })),
    version: state => (state as unknown as { version: string }).version,
    logError: () => {},
    now: () => clock,
    slots: o.slots ?? 2, maxAgeMs: 30_000, refreshMs: 600_000,
  });
  const fresh = (id: string) => () => kept.track(id, false, async () => enabled(id, version));
  return {
    kept, announced, builds, fresh,
    signal: (id: string) => generations.set(id, (generations.get(id) ?? 0) + 1),
    tick: (ms: number) => { clock += ms; },
    setVersion: (v: string) => { version = v; },
    gate: (on: boolean) => { gated = on; },
  };
}

describe('kept display state', () => {
  it('answers display callers from the kept build and the rest with a fresh build', async () => {
    const h = harness();
    const first = await h.kept.read('p', 'explicit', h.fresh('p'));
    for (const caller of KEPT_CALLERS) expect(await h.kept.read('p', caller, () => { throw new Error('built'); })).toBe(first);
    for (const caller of ['mutation', 'cli', 'other'] as const) expect(await h.kept.read('p', caller, h.fresh('p'))).not.toBe(first);
    expect(h.builds).toEqual([]);
  });

  it('rebuilds behind a signal and announces only a changed version', async () => {
    const h = harness();
    const first = await h.kept.read('p', 'event', h.fresh('p'));
    h.signal('p');
    expect(await h.kept.read('p', 'event', h.fresh('p'))).toBe(first);
    await flush();
    expect(h.builds.map(b => b.projectId)).toEqual(['p']);
    expect(h.announced).toEqual([]);
    expect(h.kept.kept('p')).not.toBe(first);
    h.signal('p'); h.setVersion('v2');
    await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.announced).toEqual(['p']);
    // Fresh again: no build.
    await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds).toHaveLength(2);
  });

  it('rebuilds a kept build older than the age limit, and refreshes archived facts at the refresh interval', async () => {
    const h = harness();
    await h.kept.read('p', 'event', h.fresh('p'));
    h.tick(29_000); await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds).toEqual([]);
    h.tick(1_000); await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds.map(b => b.refresh)).toEqual([false]);
    h.tick(600_000); await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds.map(b => b.refresh).sort()).toEqual([false, false, true]);
    // Refreshed: the next read inside the interval starts no refresh.
    h.tick(30_000); await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds.filter(b => b.refresh)).toHaveLength(1);
  });

  it('runs the archived refresh beside the project builds: a signal is rebuilt while a refresh is running', async () => {
    const h = harness({ slots: 1 });
    await h.kept.read('p', 'event', h.fresh('p'));
    h.gate(true); h.tick(600_000);
    await h.kept.read('p', 'event', h.fresh('p')); await flush();
    const refresh = h.builds.find(b => b.refresh)!;
    // The age rebuild and the refresh both started; the refresh holds its own slot.
    expect(h.builds.map(b => b.refresh).sort()).toEqual([false, true]);
    h.builds.find(b => !b.refresh)!.release(); await flush();
    h.signal('p'); h.setVersion('v2');
    await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds.filter(b => !b.refresh)).toHaveLength(2);
    h.builds.at(-1)!.release(); await flush();
    expect(h.announced).toEqual(['p']);
    refresh.release(); await flush();
  });

  it('tells views served a replaced state even when another build kept the new version first', async () => {
    const h = harness({ slots: 1 });
    await h.kept.read('busy', 'event', h.fresh('busy'));
    const s0 = await h.kept.read('p', 'event', h.fresh('p'));
    // Another project's background build holds the only slot.
    h.gate(true); h.signal('busy'); await h.kept.read('busy', 'event', h.fresh('busy')); await flush();
    h.signal('p'); h.setVersion('v2');
    expect(await h.kept.read('p', 'event', h.fresh('p'))).toBe(s0);
    // The mutating window's readback keeps v2 before p's background build runs.
    await h.kept.read('p', 'mutation', h.fresh('p'));
    expect(h.announced).toEqual(['p']);
    h.builds[0]!.release(); await flush();
    h.builds.at(-1)?.release(); await flush();
    expect((h.kept.kept('p') as unknown as { version: string }).version).toBe('v2');
  });

  it('answers a deadline read with a fresh build and announces a change of the next deadline alone', async () => {
    const h = harness();
    const s0 = await h.kept.read('p', 'explicit', () => h.kept.track('p', false, async () => enabled('p', 'v1', { nextChangeInMs: 400, nextChangeKey: 'k1' })));
    h.tick(450);
    // The view's timer fired under the one-second floor: it gets the crossed state, not the kept one.
    const next = await h.kept.read('p', 'explicit', () => h.kept.track('p', false, async () => enabled('p', 'v1', { nextChangeInMs: 5_000, nextChangeKey: 'k2' })), 'deadline');
    expect(next).not.toBe(s0);
    expect(h.kept.kept('p')).toBe(next);
    // Same sections, new deadline: other views must re-arm.
    expect(h.announced).toEqual(['p']);
  });

  it('rebuilds once a kept deadline has passed and counts the deadline down from settlement', async () => {
    const h = harness();
    const first = await h.kept.read('p', 'event', () => h.kept.track('p', false, async () => enabled('p', 'v1', { nextChangeInMs: 5_000 })));
    h.tick(4_000);
    expect(keptAge(first, 5_000)).toBe(4_000);
    await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds).toEqual([]);
    h.tick(1_000); await h.kept.read('p', 'event', h.fresh('p')); await flush();
    expect(h.builds).toHaveLength(1);
  });

  it('runs at most the slot count of background builds across projects', async () => {
    const h = harness({ slots: 2 });
    for (const id of ['a', 'b', 'c']) await h.kept.read(id, 'event', h.fresh(id));
    h.gate(true);
    for (const id of ['a', 'b', 'c']) { h.signal(id); await h.kept.read(id, 'event', h.fresh(id)); }
    await flush();
    expect(h.builds.map(b => b.projectId)).toEqual(['a', 'b']);
    h.builds[0]!.release(); await flush(); await flush();
    expect(h.builds.map(b => b.projectId)).toEqual(['a', 'b', 'c']);
    // Repeated reads of a project already rebuilding start no second build.
    await h.kept.read('c', 'event', h.fresh('c')); await flush();
    expect(h.builds).toHaveLength(3);
    h.builds[1]!.release(); h.builds[2]!.release(); await flush();
  });

  it('never lets an older build replace a newer one, and rebuilds after a signal that arrived mid-build', async () => {
    const h = harness();
    let releaseOld!: (s: ProjectState) => void;
    const old = h.kept.track('p', false, () => new Promise<ProjectState>(resolve => { releaseOld = resolve; }));
    h.tick(10);
    const newer = await h.kept.track('p', false, async () => enabled('p', 'new'));
    h.signal('p');
    releaseOld(enabled('p', 'old')); await old; await flush();
    expect(h.kept.kept('p')).not.toBe(newer);
    expect((h.kept.kept('p') as unknown as { version: string }).version).toBe('v1');
    expect(h.builds).toHaveLength(1);
  });

  it('builds listed projects in the background after the prewarm delay and stops on close', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.kept.prewarm(() => ['a', 'b']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.builds.map(b => b.projectId)).toEqual(['a', 'b']);
      h.kept.prewarm(() => ['c']); h.kept.close();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.builds).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
});

describe('kept display state over a real build', () => {
  it('serves the kept build after a change, then announces and serves the rebuilt one, equal to an uncached build', async () => {
    const f = await archivedFixture({ archivedDirections: 12, helpersPerArchived: 3, liveDirections: 3, helpersPerLive: 2, kept: true });
    const reference = await archivedFixture({ archivedDirections: 12, helpersPerArchived: 3, liveDirections: 3, helpersPerLive: 2, settled: false });
    const publish = vi.spyOn(f.host.bb.realtime, 'publish');
    const plain = (state: ProjectState) => { const { version: _v, sectionVersions: _s, ...facts } = state as ProjectState & { version?: string; sectionVersions?: unknown }; return facts; };
    try {
      const before = await f.appRead('explicit', 'mount');
      await f.update('thr_ld0', { status: 'active', updatedAt: 9_000 }, 'thread.active');
      await reference.update('thr_ld0', { status: 'active', updatedAt: 9_000 }, 'thread.active');
      publish.mockClear();
      expect(plain(await f.appRead('event'))).toEqual(plain(before));
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('state', { projectId: 'proj_test' }));
      const after = await f.appRead('event');
      expect(plain(after)).not.toEqual(plain(before));
      expect(plain(after)).toEqual(plain(await reference.appRead('event')));
      // A mutation readback is always a fresh build.
      await f.update('thr_ld2', { status: 'active', updatedAt: 9_001 });
      await reference.update('thr_ld2', { status: 'active', updatedAt: 9_001 });
      expect(plain(await f.appRead('mutation'))).toEqual(plain(await reference.appRead('mutation')));
    } finally { await f.close(); await reference.close(); }
  }, 60_000);

  it('answers a deadline read from a fresh build, so an unsignalled change is not hidden behind the kept state', async () => {
    const f = await archivedFixture({ archivedDirections: 6, helpersPerArchived: 2, liveDirections: 2, helpersPerLive: 2, kept: true });
    const plain = (state: ProjectState) => { const { version: _v, sectionVersions: _s, nextChangeInMs: _n, ...facts } = state as ProjectState & { version?: string; sectionVersions?: unknown }; return facts; };
    try {
      const before = await f.appRead('explicit', 'mount');
      await f.update('thr_ld0', { status: 'active', updatedAt: 9_000 }); // no host event, no signal
      expect(plain(await f.appRead('event'))).toEqual(plain(before));
      expect(plain(await f.appRead('explicit', 'deadline'))).not.toEqual(plain(before));
    } finally { await f.close(); }
  }, 60_000);
});
