// Plan read cache (README § Plan reads): what is kept, what a signal drops, and what a read during a signal may keep.
import { describe, expect, it, vi } from 'vitest';
import { createPlanCache, type PlanBatch } from './plan-cache';

function host() {
  let n = 0;
  const gates: Array<() => void> = [];
  const readMany = vi.fn(async (ids: readonly string[]): Promise<PlanBatch<string>> => {
    const value = ++n;
    if (gates.length) await new Promise<void>(resolve => gates.push(resolve));
    return { plans: Object.fromEntries(ids.filter(id => id !== 'bad').map(id => [id, `${id}@${value}`])), errors: ids.includes('bad') ? { bad: 'plan-unavailable' } : {} as Record<string, string> };
  });
  return { readMany, hold: () => gates.push(() => {}), release: () => { const pending = gates.splice(1); gates.length = 0; pending.forEach(go => go()); } };
}

describe('plan cache', () => {
  it('reads every time until a signal source is attached', async () => {
    const h = host(), cache = createPlanCache(h.readMany);
    await cache.read(['a']); await cache.read(['a']);
    expect(h.readMany).toHaveBeenCalledTimes(2);
  });

  it('answers a kept plan without a host read and reads only what is missing', async () => {
    const h = host(), cache = createPlanCache(h.readMany); cache.enable();
    expect(await cache.read(['a', 'b'])).toEqual({ plans: { a: 'a@1', b: 'b@1' }, errors: {} });
    expect(await cache.read(['a', 'b', 'c'])).toEqual({ plans: { a: 'a@1', b: 'b@1', c: 'c@2' }, errors: {} });
    expect(h.readMany).toHaveBeenLastCalledWith(['c']);
  });

  it('drops a thread on its signal and never keeps an error', async () => {
    const h = host(), cache = createPlanCache(h.readMany); cache.enable();
    await cache.read(['a', 'bad']);
    cache.invalidate('a');
    expect(await cache.read(['a', 'bad'])).toEqual({ plans: { a: 'a@2' }, errors: { bad: 'plan-unavailable' } });
    expect(h.readMany).toHaveBeenLastCalledWith(['a', 'bad']);
  });

  it('does not keep an answer whose read overlapped a signal for that thread', async () => {
    const h = host(), cache = createPlanCache(h.readMany); cache.enable();
    h.hold();
    const first = cache.read(['a']);
    await Promise.resolve();
    cache.invalidate('a');
    h.release();
    expect((await first).plans.a).toBe('a@1');
    expect((await cache.read(['a'])).plans.a).toBe('a@2');
  });

  it('joins a running read of the same version instead of reading twice', async () => {
    const h = host(), cache = createPlanCache(h.readMany); cache.enable();
    h.hold();
    const one = cache.read(['a']), two = cache.read(['a']);
    h.release();
    expect([(await one).plans.a, (await two).plans.a]).toEqual(['a@1', 'a@1']);
    expect(h.readMany).toHaveBeenCalledTimes(1);
  });

  it('reads a kept plan again after its maximum age', async () => {
    let now = 0;
    const h = host(), cache = createPlanCache(h.readMany, { now: () => now, maxAgeMs: 1000 }); cache.enable();
    await cache.read(['a']); now = 999; await cache.read(['a']);
    expect(h.readMany).toHaveBeenCalledTimes(1);
    now = 1000; expect((await cache.read(['a'])).plans.a).toBe('a@2');
  });

  it('turns a failed batch into per-thread errors', async () => {
    const cache = createPlanCache<string>(async () => { throw Error('down'); }); cache.enable();
    expect(await cache.read(['a'])).toEqual({ plans: {}, errors: { a: 'plan-unavailable' } });
  });
});
