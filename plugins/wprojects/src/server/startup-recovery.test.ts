import { describe, expect, it, vi } from 'vitest';
import { createStartupRecovery, type StartupRecoveryDeps } from './startup-recovery';

function deps(over: Partial<StartupRecoveryDeps> = {}) {
  const passes: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const coordinators = new Map([['p1', 'c1'], ['p2', 'c2']]);
  const d: StartupRecoveryDeps = {
    enabledIds: () => [...coordinators.keys()],
    coordinator: id => coordinators.get(id) ?? null,
    eachProject: async (_key, ids, job) => { const pass: string[] = []; passes.push(pass); for (const id of ids) { pass.push(id); await job(id); } return true; },
    seeds: vi.fn(async () => { await gate; }),
    maintain: vi.fn(async () => {}),
    phase: (_name, job) => job(),
    checkpoint: async () => {},
    ...over,
  };
  return { d, passes, release };
}

describe('startup recovery', () => {
  it('Read during the startup pass: it joins that pass and no second pass starts', async () => {
    const { d, passes, release } = deps();
    const r = createStartupRecovery(d);
    const start = r.start();
    const read = r.forCoordinator('p1', 'c1');
    expect(read).toBe(start);
    release(); await Promise.all([start, read]);
    expect(r.forCoordinator('p2', 'c2')).toBe(start);
    expect(passes).toEqual([['p1', 'p2']]);
    expect(d.seeds).toHaveBeenCalledTimes(2);
    expect(d.maintain).toHaveBeenCalledTimes(2);
  });
  it('a coordinator the start pass did not see recovers only its own project', async () => {
    const { d, passes, release } = deps();
    const r = createStartupRecovery(d);
    release(); await r.start();
    await r.forCoordinator('p1', 'c-new');
    await r.forCoordinator('p3', 'c3');
    expect(passes.slice(1)).toEqual([['p1'], ['p3']]);
  });
});
