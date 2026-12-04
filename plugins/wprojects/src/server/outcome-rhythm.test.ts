// coordinator-rhythm task 3.1: the visible or quiet choice is made once at freeze and derives the service reason at send.
import { describe, expect, it } from 'vitest';
import { outcomeFixture } from './outcome-test-utils';
import { COORDINATOR_CADENCE } from './outcome-cadence';
import { OWNER_VISIBILITY, OWNER_VISIBILITY_QUIET, RHYTHM_ONE_MESSAGE } from './outcome-delivery';
import { readRhythm, RhythmStore, type Rhythm } from './rhythm';
import { KV_KEYS } from '../types';
import { WITHDRAWN } from './once-delivery';

const notSent = () => Object.assign(Error('host down'), { notSent: true });
const T0 = Date.parse('2026-11-29T11:10:00Z'); // 14:10 Europe/Moscow
const block = (raw: Record<string, unknown> = {}): Rhythm => { const r = readRhythm({ timezone: 'Europe/Moscow', ...raw }); if (r.state !== 'on') throw new Error('invalid'); return r.rhythm; };
function setup(rhythm: Rhythm | 'off' = block()) {
    let time = T0, current: Rhythm | undefined = rhythm === 'off' ? undefined : rhythm, broken = false;
    const kv = new Map<string, unknown>();
    const store = new RhythmStore({ kvGet: async <T>(k: string) => structuredClone(kv.get(k)) as T, kvSet: async (k, v) => { kv.set(k, structuredClone(v)); }, kvDelete: async k => { kv.delete(k); } }, () => time);
    const f = outcomeFixture({ rhythm: { store, read: async () => { if (broken) throw Error('EIO project.json'); return current; } } });
    const at = (t: number) => { time = t; f.at(t); };
    at(T0);
    const used = () => store.used('p', current ?? block());
    const fill = async (n: number) => { for (let i = 0; i < n; i++) await store.admit('p', current ?? block(), `fill/${i}`); };
    const line = (i = 0) => f.sent[i]?.envelope.ownerVisibility;
    return { f, at, store, kv, used, fill, line, set: (r: Rhythm | undefined) => { current = r; }, unreadable: (b: boolean) => { broken = b; } };
}

describe('rhythm off', () => {
    it('a project without the block sends exactly as before', async () => {
        const { f, at } = setup('off');
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-result', envelope: { ownerVisibility: OWNER_VISIBILITY } }]);
        expect(f.once.send.mock.calls[0]![0]).not.toHaveProperty('attention');
    });
});

describe('visible and quiet batches', () => {
    it('routine results are a quiet turn: own reason, quiet line, no unit, listed for the slot', async () => {
        const { f, at, used, store } = setup();
        for (let i = 0; i < 3; i++) await f.submit('d', { summary: `routine ${i}` });
        at(T0 + COORDINATOR_CADENCE.routineAge); await f.flush();
        expect(f.sent).toHaveLength(1);
        expect(f.sent[0]).toMatchObject({ reason: 'direction-quiet', envelope: { ownerVisibility: OWNER_VISIBILITY_QUIET } });
        expect(OWNER_VISIBILITY_QUIET).toContain('nothing in it is for the owner');
        expect(OWNER_VISIBILITY_QUIET).toContain('next slot summary');
        expect(await used()).toBe(0);
        expect((await store.items('p')).map(i => [i.summary, i.attention])).toEqual([['routine 0', 'quiet'], ['routine 1', 'quiet'], ['routine 2', 'quiet']]);
    });
    it('an urgent failure inside the ceiling is visible on its urgent due time and takes one unit', async () => {
        const { f, at, used, fill, line } = setup();
        await fill(2);
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-result' }]);
        expect(line()).toBe(`${OWNER_VISIBILITY} ${RHYTHM_ONE_MESSAGE}`);
        expect(await used()).toBe(3);
    });
    it('at the ceiling an urgent batch is quiet and its record is held for the slot', async () => {
        const { f, at, used, fill, store } = setup();
        await fill(6);
        await f.submit('d', { kind: 'failure', summary: 'build broke' }); at(T0 + COORDINATOR_CADENCE.fast); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-quiet', envelope: { ownerVisibility: OWNER_VISIBILITY_QUIET } }]);
        expect(await used()).toBe(6);
        expect(await store.items('p')).toMatchObject([{ summary: 'build broke', attention: 'held' }]);
    });
    it('in quiet hours an urgent batch is quiet and held', async () => {
        const { f, at, store } = setup();
        const night = Date.parse('2026-11-29T00:00:00Z'); // 03:00 Europe/Moscow
        at(night); await f.submit('d', { kind: 'failure', summary: 'night failure' }); at(night + COORDINATOR_CADENCE.fast); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-quiet' }]);
        expect(await store.items('p')).toMatchObject([{ summary: 'night failure', attention: 'held' }]);
    });
    it('the owner raising the ceiling admits the next urgent batch the same day', async () => {
        const { f, at, fill, set, used } = setup(block({ urgentCeiling: 6 }));
        await fill(6); set(block({ urgentCeiling: 10 }));
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-result' }]);
        expect(await used()).toBe(7);
    });
    it('timing is unchanged: an urgent record is due on the same time as with rhythm off', async () => {
        for (const rhythm of ['off' as const, block()]) {
            const { f, at } = setup(rhythm);
            await f.submit('d', { kind: 'question', question: 'Now?' });
            at(T0 + COORDINATOR_CADENCE.fast - 1); await f.flush(); expect(f.sent).toHaveLength(0);
            at(T0 + COORDINATOR_CADENCE.fast); await f.flush(); expect(f.sent).toHaveLength(1);
        }
    });
});

describe('unreadable block', () => {
    it('freezes nothing on a read error and never sends the batch uncounted; it is chosen once the block reads again', async () => {
        const { f, at, used, unreadable } = setup();
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast);
        unreadable(true);
        await expect(f.flush()).rejects.toThrow('EIO');
        expect(f.schedule).toHaveBeenLastCalledWith('p', expect.any(Number));
        expect(f.sent).toEqual([]); expect(f.batches()).toEqual([]);
        unreadable(false);
        at(T0 + COORDINATOR_CADENCE.fast + 60_000); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-result' }]);
        expect(await used()).toBe(1);
    });
});

describe('frozen choice', () => {
    it('a resend after the ceiling is reached carries the same payload and reason', async () => {
        const { f, at, fill, used } = setup();
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast);
        f.once.send.mockRejectedValueOnce(notSent()); await f.flush();
        const frozen = f.batches()[0]!;
        expect(frozen).toMatchObject({ attention: 'visible' });
        expect(await used()).toBe(1);
        await fill(6);
        at(T0 + COORDINATOR_CADENCE.fast + 300_000); await f.flush();
        expect(f.once.send).toHaveBeenCalledTimes(2);
        expect(f.once.send.mock.calls[1]![0].payload).toBe(frozen.payload);
        expect(f.sent).toMatchObject([{ reason: 'direction-result' }]);
        expect(await used()).toBe(6);
    });
    it('losing the last unit between preparation and freeze prepares the batch again as quiet and held', async () => {
        const { f, at, used, fill } = setup(block({ urgentCeiling: 1 }));
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast);
        f.riders.mockImplementationOnce(async () => { await fill(1); return { lines: [], snapshot: { memory: '0' } }; });
        await f.flush();
        expect(f.sent).toHaveLength(0); expect(f.batches()).toHaveLength(0);
        expect(f.schedule).toHaveBeenCalledWith('p', 0);
        await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-quiet' }]);
        expect(f.batches()).toHaveLength(0);
        expect(await used()).toBe(1);
    });
    it('a visible batch withdrawn unsent returns its unit', async () => {
        const { f, at, used } = setup(block({ urgentCeiling: 1 }));
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast);
        f.once.sequence.mockRejectedValueOnce(Error('crash before send')); await f.flush();
        expect(f.batches()).toMatchObject([{ attention: 'visible' }]);
        expect(await used()).toBe(1);
        f.threads.d!.archivedAt = 1;
        await f.flush();
        expect(f.onces()).toMatchObject([{ state: 'failed', diagnostic: WITHDRAWN }]);
        expect(f.batches()).toEqual([]);
        expect(await used()).toBe(0);
        f.threads.e = { id: 'e', projectId: 'p', parentThreadId: 'c', archivedAt: null }; f.meta.e = { projectChild: true, coordinatorThreadId: 'c' };
        await f.submit('e', { kind: 'failure' }); at(T0 + 2 * COORDINATOR_CADENCE.fast + 1); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-result' }]);
        expect(await used()).toBe(1);
    });
    it('rhythm turned off after a quiet freeze still sends the frozen quiet reason', async () => {
        const { f, at, set } = setup();
        await f.submit('d'); at(T0 + COORDINATOR_CADENCE.routineAge);
        f.once.send.mockRejectedValueOnce(notSent()); await f.flush();
        set(undefined);
        at(T0 + COORDINATOR_CADENCE.routineAge + 300_000); await f.flush();
        expect(f.sent).toMatchObject([{ reason: 'direction-quiet', envelope: { ownerVisibility: OWNER_VISIBILITY_QUIET } }]);
    });
    it('a batch frozen without `attention` (as before the upgrade) delivers unchanged once the block is on: same payload and reason, no unit, no slot item', async () => {
        const { f, at, set, used, store } = setup('off');
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast);
        f.once.send.mockRejectedValueOnce(notSent()); await f.flush();
        const frozen = f.batches()[0]!;
        expect(frozen).not.toHaveProperty('attention');
        set(block());
        at(T0 + COORDINATOR_CADENCE.fast + 300_000); await f.flush();
        expect(f.once.send.mock.calls[1]![0].payload).toBe(frozen.payload);
        expect(f.sent).toMatchObject([{ reason: 'direction-result', envelope: { ownerVisibility: OWNER_VISIBILITY } }]);
        expect(await used()).toBe(0);
        expect(await store.items('p')).toEqual([]);
    });
    it('stores nothing in the rhythm keys of a project without the block', async () => {
        const { f, at, kv } = setup('off');
        await f.submit('d', { kind: 'failure' }); at(T0 + COORDINATOR_CADENCE.fast); await f.flush();
        expect([...kv.keys()].filter(k => k.startsWith(KV_KEYS.rhythmCountPrefix) || k.startsWith(KV_KEYS.rhythmItemsPrefix))).toEqual([]);
    });
});
