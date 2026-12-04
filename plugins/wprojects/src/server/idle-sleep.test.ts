import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdleSleeper, IDLE_SLEEP_MS, SLEEP_PROVIDERS } from './idle-sleep';
import type { RootThread, ServerAdapter } from '../types';

const MIN = 60_000;
function fixture() {
  const rows = new Map<string, RootThread>();
  const add = (id: string, patch: Partial<RootThread> = {}) => rows.set(id, { id, projectId: 'p', providerId: 'codex', parentThreadId: null, status: 'idle', updatedAt: 0, pinned: false, archivedAt: null, ...patch });
  const adapter = {
    rootThread: vi.fn(async (id: string) => rows.get(id) ?? null),
    pendingRequests: vi.fn(async () => []),
    stopThread: vi.fn(async () => {}),
    listLiveThreads: vi.fn(async () => [...rows.values()]),
  } as unknown as ServerAdapter;
  const errors: unknown[] = [];
  const sleeper = new IdleSleeper(adapter, id => id === 'p', e => errors.push(e));
  return { rows, add, adapter, errors, sleeper };
}

describe('idle sleep', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('stops an idle thread after 15 quiet minutes and not before', async () => {
    const f = fixture(); f.add('a');
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS - 1);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.adapter.stopThread).toHaveBeenCalledWith('a');
  });
  it('restarts the countdown on a new idle event', async () => {
    const f = fixture(); f.add('a');
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(f.adapter.stopThread).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['busy again', { status: 'active' as const }],
    ['archived', { archivedAt: 5 }],
    ['running background agents', { backgroundAgents: 2 }],
  ])('leaves a thread alone when it is %s', async (_name, patch) => {
    const f = fixture(); f.add('a', patch);
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
  });
  it('leaves a thread with an open question or approval alone', async () => {
    const f = fixture(); f.add('a');
    vi.mocked(f.adapter.pendingRequests).mockResolvedValue([{ id: 'r', kind: 'input' }]);
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
  });
  it('ignores projects where WProjects is off', async () => {
    const f = fixture(); f.add('a', { projectId: 'off' });
    f.sleeper.arm({ id: 'a', projectId: 'off' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(f.adapter.rootThread).not.toHaveBeenCalled();
  });
  it('scan gives already idle threads the rest of their idle time, and skips busy ones', async () => {
    const f = fixture(); const now = 100 * MIN;
    f.add('old', { updatedAt: now - 20 * MIN }); f.add('fresh', { updatedAt: now - 5 * MIN }); f.add('busy', { status: 'active', updatedAt: 0 });
    vi.setSystemTime(now);
    await f.sleeper.scan(now);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(f.adapter.stopThread).mock.calls.map(c => c[0])).toEqual(['old']);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(vi.mocked(f.adapter.stopThread).mock.calls.map(c => c[0])).toEqual(['old', 'fresh']);
  });
  it('reports a failed stop and keeps going; dispose cancels everything', async () => {
    const f = fixture(); f.add('a'); f.add('b');
    vi.mocked(f.adapter.stopThread).mockRejectedValueOnce(new Error('boom'));
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' }); f.sleeper.arm({ id: 'b', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(f.errors).toHaveLength(1);
    expect(vi.mocked(f.adapter.stopThread).mock.calls.map(c => c[0])).toEqual(['a', 'b']);
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    f.sleeper.dispose();
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(f.adapter.stopThread).toHaveBeenCalledTimes(2);
  });
  it('does not stop after dispose even when the thread read was in flight', async () => {
    const f = fixture(); f.add('a');
    let release!: () => void;
    vi.mocked(f.adapter.rootThread).mockImplementation(async id => { await new Promise<void>(r => { release = r; }); return f.rows.get(id) ?? null; });
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    f.sleeper.dispose(); release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
  });
  it('drops a queued stop when the thread went idle again in the meantime', async () => {
    const f = fixture(); f.add('a'); f.add('b');
    let release!: () => void;
    vi.mocked(f.adapter.stopThread).mockImplementationOnce(async () => { await new Promise<void>(r => { release = r; }); });
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' }); f.sleeper.arm({ id: 'b', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS); // a is stopping, b's callback is queued behind it
    f.sleeper.arm({ id: 'b', projectId: 'p', providerId: 'codex' });       // b worked and went idle again
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(f.adapter.stopThread).mock.calls.map(c => c[0])).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(vi.mocked(f.adapter.stopThread).mock.calls.map(c => c[0])).toEqual(['a', 'b']);
  });
  it.each(['claude-code', 'pi', 'acp-cursor', undefined])('never stops a thread of provider %s (resume not proven)', async providerId => {
    const f = fixture(); f.add('a', { providerId, updatedAt: -IDLE_SLEEP_MS });
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId });
    await f.sleeper.scan(0);
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS * 2);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
    f.rows.get('a')!.providerId = 'claude-code'; // even when the event named an allowed provider, the fresh read decides
    f.sleeper.arm({ id: 'a', projectId: 'p', providerId: 'codex' });
    await vi.advanceTimersByTimeAsync(IDLE_SLEEP_MS);
    expect(f.adapter.stopThread).not.toHaveBeenCalled();
  });
  it('allowlist contains exactly the verified providers', () => { expect(SLEEP_PROVIDERS).toEqual(['codex']); });
});
