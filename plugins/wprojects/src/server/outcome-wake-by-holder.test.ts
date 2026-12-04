// P1 "Wake by next holder" (openspec/changes/outcome-wake-by-holder): progress, tracked waits, the bounded helper hold and the compact envelope.
import { describe, expect, it, vi } from 'vitest';
import { cadence, envelopeRecord, HELPER_STILL_RUNNING, OutcomeDelivery, type OutcomeDeliveryOptions } from './outcome-delivery';
import { COORDINATOR_CADENCE as C, coordinatorCadence } from './outcome-cadence';
import { outcomeFixture } from './outcome-test-utils';
import type { OutcomeRecord } from './outcomes';

const withOptions = (f: ReturnType<typeof outcomeFixture>, now: () => number, options: OutcomeDeliveryOptions) =>
    new OutcomeDelivery(f.o, f.a as never, f.service, now, f.schedule, f.riders, undefined, options);

describe('progress is stored, superseded and non-waking', () => {
    it('cadence never wakes for progress alone and does not count it toward the batch size', () => {
        const r = (next?: OutcomeRecord['next']) => ({ kind: 'result', createdAt: 0, ...(next ? { next } : {}) } as Pick<OutcomeRecord, 'kind' | 'createdAt' | 'next'>);
        expect(cadence([r('self'), r('helper')], C.starvation * 10)).toEqual({ send: false, wakeAt: Infinity });
        expect(cadence([r(), r(), r(), r(), r('helper')], 1)).toEqual({ send: false, wakeAt: C.routineAge });
        expect(cadence([r(), r(), r(), r(), r('parent')], 1).send).toBe(true);
        expect(cadence([r('owner')], C.routineAge).send).toBe(true);
    });
    it('progress waits on the board without waking; the next result supersedes it and sends once', async () => {
        const f = outcomeFixture();
        const progress = await f.submit('d', { summary: 'tests running', next: 'helper' });
        f.at(C.starvation + 1);await f.flush();
        expect(f.sent).toEqual([]);expect(f.receipt(progress)).toBeUndefined();expect(f.pending()).toContain(progress);
        expect(f.schedule).not.toHaveBeenCalledWith('p', Infinity);
        const done = await f.submit('d', { summary: 'done' });
        f.at(C.starvation + 1 + C.routineAge);await f.flush();
        expect(f.receipt(progress)).toMatchObject({ state: 'terminal-obsolete', reason: 'superseded' });
        expect(f.receipt(done)?.state).toBe('accepted');
        expect(f.sent).toHaveLength(1);expect(f.sent[0]!.envelope.records.map(r => r.outcomeId)).toEqual([done]);
    });
    it('the current progress of another direction rides along on a waking send', async () => {
        const f = outcomeFixture();f.threads.d2 = { ...f.threads.d!, id: 'd2' };f.meta.d2 = { ...f.meta.d };
        const progress = await f.submit('d2', { summary: 'still building', next: 'self' });
        const result = await f.submit('d');
        f.at(C.routineAge);await f.flush();
        expect(f.sent).toHaveLength(1);
        expect(f.sent[0]!.envelope.records.map(r => [r.outcomeId, r.next])).toEqual([[progress, 'self'], [result, undefined]]);
        expect(f.receipt(progress)?.state).toBe('accepted');
    });
});

describe('injectable cadence', () => {
    it('defaults are the frozen daily values; an override changes only the named fields', async () => {
        expect(coordinatorCadence()).toBe(C);
        expect(C).toEqual({ fast: 10_000, routineAge: 180_000, routineCount: 5, ownerQuiet: 180_000, starvation: 1_800_000, helperHold: 1_800_000 });
        expect(Object.isFrozen(C)).toBe(true);
        const fast = coordinatorCadence({ fast: 1_000 });
        expect(fast).toEqual({ ...C, fast: 1_000 });expect(C.fast).toBe(10_000);
        const f = outcomeFixture();let now = 0;const d = withOptions(f, () => now, { cadence: fast });
        const id = await f.submit('d', { kind: 'question', question: 'Which?' });
        now = 999;await d.flush('p', 'c', async () => false, async () => false);expect(f.sent).toEqual([]);
        now = 1_000;f.at(1_000);await d.flush('p', 'c', async () => false, async () => false);expect(f.receipt(id)?.state).toBe('accepted');
    });
});

describe('a tracked wait gets no reminder', () => {
    const ended = () => {
        const f = outcomeFixture();f.host.active = undefined;
        f.host.latestWork = { id: 't', kind: 'work', seq: 1, running: false, endedAt: 10 };
        let reason: string | undefined = 'child';
        const trackedWait = vi.fn(async () => reason);
        const log = vi.fn();(f.a as { deliveryLog?: unknown }).deliveryLog = log;
        return { f, trackedWait, log, d: withOptions(f, () => 0, { trackedWait }), end: () => { reason = undefined; } };
    };
    it('handed and waiting: no reminder while a wait is tracked', async () => {
        const { f, d, trackedWait, log } = ended();
        await d.observe('p', 'd');await d.observe('p', 'd');
        expect(trackedWait).toHaveBeenCalledWith('p', 'd');
        expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('reminder-held thread=d wait=child');
        expect((await f.o.latestWorkOutcome('p', 'd')).reminder).toBeUndefined();
    });
    it('wait ended without a report: that turn gets the one hidden reminder', async () => {
        const { f, d, end } = ended();
        await d.observe('p', 'd');end();
        await d.observe('p', 'd');await d.observe('p', 'd');
        expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(1);
        expect((await f.o.latestWorkOutcome('p', 'd')).reminder?.state).toBe('accepted');
    });
    it('a later turn of the episode that reported or paused clears the held reminder', async () => {
        for (const action of ['report', 'pause'] as const) {
            const { f, d, end } = ended();
            await d.observe('p', 'd');
            // The wait ended in a helper-result turn that reported.
            f.host.active = { id: 'x', kind: 'internal', seq: 2, running: true };
            await f.o.submit({ projectId: 'p', threadId: 'd', turnId: 'x' }, { projectId: 'p', threadId: 'd', parentId: 'c' },
                action === 'report' ? { kind: 'result', summary: 'done' } : { action: 'pause', summary: 'waiting' }, async () => {});
            f.host.active = undefined;
            f.host.turns = [{ id: 't', kind: 'work', seq: 1, running: false }, { id: 'x', kind: 'internal', seq: 2, running: false }];
            end();await d.observe('p', 'd');
            expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();
        }
    });
});

describe('urgent kinds bypass the helper hold', () => {
    it('question while a helper runs follows the fast cadence', async () => {
        const f = outcomeFixture();const id = await f.submit('d', { kind: 'question', question: 'Which?' });
        f.at(C.fast);await f.flush({ helperWork: true });
        expect(f.receipt(id)?.state).toBe('accepted');expect(f.sent[0]!.envelope.records[0]!.note).toBeUndefined();
    });
    it('a routine result held behind a running helper becomes eligible at 30 minutes with a note', async () => {
        const f = outcomeFixture();const id = await f.submit('d');
        f.at(C.routineAge);await f.flush({ helperWork: true });
        f.at(C.helperHold - 1);await f.flush({ helperWork: true });expect(f.sent).toEqual([]);
        f.at(C.helperHold);await f.flush({ helperWork: true });
        expect(f.receipt(id)?.state).toBe('accepted');
        expect(f.sent[0]!.envelope.records).toEqual([expect.objectContaining({ outcomeId: id, note: HELPER_STILL_RUNNING })]);
    });
});

describe('compact digest envelope', () => {
    it('drops the machine-only fields the coordinator does not read', async () => {
        const f = outcomeFixture();
        const id = await f.submit('d', { summary: 'Built the change; checks green.', evidence: ['/repo/accept.log', { label: 'run', href: 'https://example.org/run/1' }] });
        f.at(C.routineAge);await f.flush();
        const stored = f.kv.get([...f.kv.keys()].find(k => k.startsWith('route-outcome:') && k.endsWith(id))!) as OutcomeRecord;
        const record = f.sent[0]!.envelope.records[0]!;
        expect(record).toEqual(envelopeRecord(stored));
        expect(Object.keys(record).sort()).toEqual(['createdAt', 'evidence', 'kind', 'outcomeId', 'summary', 'threadId']);
        const before = JSON.stringify(stored).length, after = JSON.stringify(record).length;
        // Snapshot of the reduction for this record: version, projectId, parentId, turnId, requestId, provenance and empty arrays are gone.
        expect({ before, after, saved: before - after }).toMatchInlineSnapshot(`
          {
            "after": 302,
            "before": 376,
            "saved": 74,
          }
        `);
    });
});
