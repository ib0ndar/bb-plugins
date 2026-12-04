import { expect, it, vi } from 'vitest';
import { prepareOutcomeRollback, ROLLBACK_LIMITATIONS, type RollbackPorts } from './outcome-rollback';
import { OUTCOME_PREFIXES as P, outcomeKey } from './outcomes';
import { registerCli } from './cli';
import { KV_KEYS as K } from '../types';
function fixture() {
    const kv = new Map<string, unknown>([[K.routeHoldPrefix + 'd', true], [K.routeReturnedPrefix + 'd', { at: 1 }], [K.routeHoldPrefix + 'e', false], [K.routeHoldPrefix + 'other', true], [P.record + 'evidence', { summary: 'preserve' }]]);
    const a = {
        kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))),
        kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
        kvDelete: vi.fn(async (key: string) => { kv.delete(key); }),
        directions: vi.fn(async () => ['d', 'e', 'd']),
    };
    return { kv, a, ports: a as unknown as RollbackPorts, receiptKey: outcomeKey(P.migration, 'rollback', 'p', 'op') };
}
it('backs up set flags of the project directions before neutralising them, with readback and both limits stated', async () => {
    const f = fixture();
    f.a.kvSet.mockImplementation(async (key: string, value: unknown) => {
        if (key.startsWith(K.routeHoldPrefix) && value === false) expect(f.kv.get(f.receiptKey)).toMatchObject({ state: 'backed-up' });
        f.kv.set(key, structuredClone(value));
    });
    const receipt = await prepareOutcomeRollback(f.ports, 'p', 'op', 7);
    expect(receipt).toEqual({ version: 1, operationId: 'op', state: 'neutralised', at: 7, limitations: ROLLBACK_LIMITATIONS,
        backup: [{ key: K.routeHoldPrefix + 'd', value: true }, { key: K.routeReturnedPrefix + 'd', value: { at: 1 } }] });
    expect(f.kv.get(f.receiptKey)).toEqual(receipt);
    expect(f.kv.get(K.routeHoldPrefix + 'd')).toBe(false);
    expect(f.kv.get(K.routeReturnedPrefix + 'd')).toBe(false);
    expect(f.kv.get(K.routeHoldPrefix + 'other')).toBe(true);
    expect(f.kv.get(P.record + 'evidence')).toEqual({ summary: 'preserve' });
    expect(ROLLBACK_LIMITATIONS.join(' ')).toMatch(/digest again/);
    expect(ROLLBACK_LIMITATIONS.join(' ')).toMatch(/Hand back/);
});
it('a retry reuses the first backup instead of backing up neutralised flags', async () => {
    const f = fixture();
    f.a.kvSet.mockImplementationOnce(async (key: string, value: unknown) => { f.kv.set(key, structuredClone(value)); })
        .mockImplementationOnce(async () => { throw Error('crash'); });
    await expect(prepareOutcomeRollback(f.ports, 'p', 'op', 7)).rejects.toThrow('crash');
    f.a.kvSet.mockImplementation(async (key: string, value: unknown) => { f.kv.set(key, structuredClone(value)); });
    f.kv.set(K.routeHoldPrefix + 'd', false);
    const receipt = await prepareOutcomeRollback(f.ports, 'p', 'op', 9);
    expect(receipt.backup.map(b => b.value)).toEqual([true, { at: 1 }]);
    expect(receipt.at).toBe(7);
    expect(f.a.directions).toHaveBeenCalledTimes(1);
});
it.each(['backup', 'flag'])('a failed %s readback stops before the receipt says neutralised', async stage => {
    const f = fixture();
    f.a.kvGet.mockImplementation(async (key: string) => stage === 'backup' && key === f.receiptKey ? undefined
        : stage === 'flag' && key === K.routeHoldPrefix + 'd' ? true : structuredClone(f.kv.get(key)));
    await expect(prepareOutcomeRollback(f.ports, 'p', 'op')).rejects.toThrow(/readback/);
    expect((f.kv.get(f.receiptKey) as { state?: string } | undefined)?.state).not.toBe('neutralised');
    if (stage === 'backup') expect(f.kv.get(K.routeHoldPrefix + 'd')).toBe(true);
});
it('the CLI runs it from a terminal only and covers archived directions', async () => {
    const f = fixture();
    f.kv.set(K.routeHoldPrefix + 'gone', true);
    let run: ((argv: string[], ctx: { threadId?: string; projectId?: string }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>) | undefined;
    const adapter = { registerCli: (c: { run: typeof run }) => { run = c.run; }, kvGet: f.a.kvGet, kvSet: f.a.kvSet, kvDelete: f.a.kvDelete, listChildren: vi.fn(async () => [{ id: 'd' }, { id: 'gone', archivedAt: 5 }]) };
    registerCli({ adapter, runtime: { projectExists: async () => true }, brain: { isEnabled: () => true, read: async () => ({ coordinatorThreadId: 'c' }) }, protocol: { mutate: (_projectId:string,fn: () => unknown) => fn() } } as never);
    expect(await run!(['rollback-prepare', 'p', 'op'], { threadId: 't', projectId: 'p' })).toMatchObject({ exitCode: 1 });
    expect(f.kv.get(K.routeHoldPrefix + 'd')).toBe(true);
    const done = await run!(['rollback-prepare', 'p', 'op'], {});
    expect(done).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(done.stdout!)).toMatchObject({ state: 'neutralised', backup: [{ key: K.routeHoldPrefix + 'd' }, { key: K.routeReturnedPrefix + 'd' }, { key: K.routeHoldPrefix + 'gone' }] });
    expect(f.kv.get(K.routeHoldPrefix + 'gone')).toBe(false);
    expect(adapter.listChildren).toHaveBeenCalledWith('c', 'p');
});
