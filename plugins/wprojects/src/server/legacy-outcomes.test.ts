import { expect, it } from 'vitest';
import { KV_KEYS as K } from '../types';
import { OUTCOME_PREFIXES as P, type OutcomeRecord } from './outcomes';
import { adoptLegacyOutcomes, legacyAdoptedKey } from './legacy-outcomes';
import { outcomeFixture } from './outcome-test-utils';
import { prepareOutcomeRollback } from './outcome-rollback';
function fixture() {
    const f = outcomeFixture();
    const records = () => [...f.kv.entries()].filter(([k]) => k.startsWith(P.record)).map(([, v]) => v as OutcomeRecord);
    return { ...f, records, adopt: () => adoptLegacyOutcomes(f.o, f.a as never, 'p', 'c') };
}
it('adopts a duplicated genuine pending entry once, keeps old bytes and never binds a native work turn', async () => {
    const f = fixture(), box = { projectId: 'p', entries: [{ directionId: 'd', key: 'd@7', at: 0, result: 'retained result' }] };
    f.kv.set(K.routeOutboxPrefix + 'old', box);
    f.kv.set(K.routeOutboxPrefix + 'c', box);
    expect(await f.adopt()).toMatchObject({ adopted: 1, skipped: false });
    expect(f.records()).toMatchObject([{ summary: 'retained result', parentId: 'c', provenance: { kind: 'legacy', key: 'd@7' } }]);
    expect(f.pending()).toEqual([f.records()[0]!.outcomeId]);
    expect(f.kv.get(K.routeOutboxPrefix + 'old')).toEqual(box);
    f.host.latestWork = { id: 'd@7', kind: 'work', seq: 7, running: false };
    expect((await f.o.latestWorkOutcome('p', 'd')).outcome).toBeUndefined();
});
it('runs once per project: a box written after adoption is never read', async () => {
    const f = fixture();
    f.kv.set(K.routeOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'd', key: 'd@1', at: 0, result: 'first' }] });
    await f.adopt();
    const snapshot = structuredClone(f.kv);
    f.kv.set(K.routeOutboxPrefix + 'late', { projectId: 'p', entries: [{ directionId: 'd', key: 'd@2', at: 0, result: 'late' }] });
    f.a.kvList.mockClear();
    expect(await f.adopt()).toEqual({ ignoredControls: 0, adopted: 0, skipped: true });
    expect(f.a.kvList).not.toHaveBeenCalled();
    expect(f.records()).toHaveLength(1);
    expect(f.kv.get(legacyAdoptedKey('p'))).toEqual(snapshot.get(legacyAdoptedKey('p')));
});

it('stops between adopted records without a completion marker and resumes without duplicating custody',async()=>{
 const f=fixture(),box={projectId:'p',entries:[{directionId:'d',key:'d@1',at:0,result:'first'},{directionId:'d',key:'d@2',at:1,result:'second'}]};
 f.kv.set(K.routeOutboxPrefix+'c',box);
 let live=true;const unloaded=Error('unloading'),guard=()=>{if(!live)throw unloaded;};
 const commit=async(job:()=>Promise<void>)=>{guard();await job();live=false;};
 await expect(adoptLegacyOutcomes(f.o,f.a as never,'p','c',commit,guard)).rejects.toBe(unloaded);
 expect(f.records()).toHaveLength(1);expect(f.kv.has(legacyAdoptedKey('p'))).toBe(false);
 const readsBeforeResume=f.a.getThread.mock.calls.length;
 expect(readsBeforeResume).toBe(2); // source and root for the first unit only
 await f.adopt();
 expect(f.records().map(r=>r.summary).sort()).toEqual(['first','second']);
 expect(f.kv.has(legacyAdoptedKey('p'))).toBe(true);expect(f.kv.get(K.routeOutboxPrefix+'c')).toEqual(box);
});
it('after rollback-prepare the next upgrade adopts entries the old build wrote, without reopening delivered ones', async () => {
    const f = fixture();
    f.kv.set(K.routeOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'd', key: 'd@1', at: 0, result: 'first' }] });
    await f.adopt();
    f.at(600_000); await f.flush();
    const [first] = f.records();
    expect(f.receipt(first!.outcomeId)).toMatchObject({ state: 'accepted' });
    await prepareOutcomeRollback({ kvGet: k => f.a.kvGet(k) as never, kvSet: f.a.kvSet, kvDelete: f.a.kvDelete, directions: async () => ['d'] }, 'p', 'op');
    expect(f.kv.has(legacyAdoptedKey('p'))).toBe(false);
    // The old build ran meanwhile; its box still holds the delivered entry next to a new one.
    f.kv.set(K.routeOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'd', key: 'd@1', at: 0, result: 'first' }, { directionId: 'd', key: 'd@2', at: 70_000, result: 'after rollback' }] });
    await f.adopt();
    expect(f.records().map(r => r.summary).sort()).toEqual(['after rollback', 'first']);
    expect(f.pending()).toEqual([f.records().find(r => r.summary === 'after rollback')!.outcomeId]);
    f.at(800_000); await f.flush();
    expect(f.sent.map(s => s.envelope.records.map(r => r.summary))).toEqual([['first'], ['after rollback']]);
});
it('ignores hand-back controls without records, receipts, timers or sends', async () => {
    const f = fixture(), box = { projectId: 'p', entries: [{ directionId: 'd', key: 'control', handBack: true, terminal: true, failed: true }, { directionId: 'd', key: 'hand-back:d', at: 0 }] };
    f.kv.set(K.routeOutboxPrefix + 'c', box);
    expect(await f.adopt()).toMatchObject({ ignoredControls: 2, adopted: 0 });
    f.at(100_000);
    await f.flush();
    expect(f.records()).toEqual([]);
    expect(await f.d.counts('p', 'c')).toEqual({});
    expect(await f.d.view('d', 'p')).toEqual({ queued: false, deliveryFailed: false });
    expect(f.schedule).not.toHaveBeenCalled();
    expect(f.once.send).not.toHaveBeenCalled();
    expect(f.kv.get(K.routeOutboxPrefix + 'c')).toEqual(box);
});
it('a terminal helper failure is adopted delivery-failed: visible on its direction and never sent', async () => {
    const f = fixture();
    f.kv.set(K.helperOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'd', helperId: 'h', key: 'h@failed:r', at: 0, failed: true, terminal: true }, { directionId: 'd', helperId: 'h', key: 'control', handBack: true, terminal: true }] });
    expect(await f.adopt()).toMatchObject({ ignoredControls: 1, adopted: 1 });
    const [r] = f.records();
    expect(r).toMatchObject({ kind: 'failure', parentId: 'd', summary: 'Legacy pending native failure' });
    expect(f.receipt(r!.outcomeId)).toMatchObject({ state: 'delivery-failed', reason: 'legacy-transport-exhausted' });
    f.at(100_000);
    await f.flush();
    expect(f.once.send).not.toHaveBeenCalled();
    expect(await f.d.view('d', 'p')).toMatchObject({ deliveryFailed: true });
});
it('legacy backoff is not carried over: an adopted entry joins the next window', async () => {
    const f = fixture();
    f.kv.set(K.routeOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'd', key: 'future', at: 0, result: 'future', tries: 3, nextAt: 10_000_000 }] });
    await f.adopt();
    f.at(600_000);
    await f.flush();
    expect(f.sent.map(s => s.envelope.records.map(r => r.summary))).toEqual([['future']]);
});
it('refuses adoption through an unmanaged direction or a foreign coordinator', async () => {
    const f = fixture();
    f.kv.set(K.helperOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'd', helperId: 'h', key: 'h@1', at: 0 }] });
    f.kv.set(K.routeOutboxPrefix + 'c', { projectId: 'p', entries: [{ directionId: 'h', key: 'h@2', at: 0 }] });
    f.meta.d = { projectChild: false };
    expect(await f.adopt()).toMatchObject({ adopted: 0 });
    expect(f.records()).toEqual([]);
});
