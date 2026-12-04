// close-and-sweep 4.1: the pull-only sweep read, its paging and its omitted sections. Pure over SweepFacts.
import { describe, expect, it } from 'vitest';
import { DAY_MS, PAGE_ROWS, type SweepFacts, type TaskSnapshot } from './close-sweep';
import { SWEEP_SECTIONS, sweepArgs, sweepView } from './close-sweep-view';

const NOW = 100 * DAY_MS;
const task = (id: string, over: Partial<TaskSnapshot> = {}): TaskSnapshot => ({
  id, title: id, direction: true, resolved: false, archived: false, state: 'ready', pending: false, unansweredQuestion: false, queued: 'none', backgroundWork: false,
  helperRunning: false, retrying: false, pinned: false, executorStarting: false, undelivered: false, pendingVerification: false, lastActivityAt: NOW - DAY_MS, ...over });
const facts = (over: Partial<SweepFacts> = {}): SweepFacts => ({ tasks: [], closed: [], failed: [], endedWithoutReport: [], openQuestions: [], omitted: ['archiveBlocked'], ...over });
const ctx = { now: NOW, lastDeliveredAt: 0 };

describe('wprojects_sweep view', () => {
  it('labels failure discovery as coordination, without claiming a zero Tasks count',()=>{
    const res=sweepView(facts(),sweepArgs.parse({section:'failed'}),ctx);
    expect(res.sections.failed?.total).toBe(0);
    expect(res).toMatchObject({readSemantics:{scope:'coordination',fields:expect.arrayContaining(['sections.failed'])},tasksBoard:{status:'unavailable',counts:null}});
  });

  it('45 closes page 20, 20, 5 oldest first, with a cursor that neither skips nor repeats', () => {
    const closed = Array.from({ length: 45 }, (_, i) => ({ id: `t${String(i).padStart(2, '0')}`, title: `t${i}`, closedAt: 1000 + i }));
    const f = facts({ closed });
    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    do {
      const res = sweepView(f, sweepArgs.parse({ section: 'closedByPlugin', ...(cursor ? { cursor } : {}) }), ctx);
      const pageOf = res.sections.closedByPlugin!;
      expect(pageOf.total).toBe(45);
      sizes.push(pageOf.rows.length); seen.push(...pageOf.rows.map(r => r.id)); cursor = pageOf.cursor;
    } while (cursor);
    expect(sizes).toEqual([PAGE_ROWS, PAGE_ROWS, 5]);
    expect(seen).toEqual(closed.map(c => c.id));
  });

  it('lists pendingVerification apart from the closable and from the closed, and never as a close candidate', () => {
    const f = facts({ tasks: [task('waits', { pendingVerification: true, verificationSince: NOW - 3 * DAY_MS, lastActivityAt: NOW - 30 * DAY_MS }), task('soon', { lastActivityAt: NOW - 6 * DAY_MS - 1000 })] });
    const res = sweepView(f, sweepArgs.parse({}), ctx);
    expect(res.sections.pendingVerification!.rows.map(r => r.id)).toEqual(['waits']);
    expect(res.sections.quietSoon!.rows.map(r => r.id)).toEqual(['soon']);
    expect(res.sections.closedByPlugin!.rows).toEqual([]);
  });

  it('autoClosed is bounded by the last delivery while closedByPlugin lists every close for rollback', () => {
    const f = facts({ closed: [{ id: 'old', title: 'old', closedAt: 10 }, { id: 'new', title: 'new', closedAt: 90 }] });
    const res = sweepView(f, sweepArgs.parse({}), { ...ctx, lastDeliveredAt: 50 });
    expect(res.sections.autoClosed!.rows.map(r => r.id)).toEqual(['new']);
    expect(res.sections.closedByPlugin!.rows.map(r => r.id)).toEqual(['old', 'new']);
  });

  it('names the sections the build lacks instead of returning them empty', () => {
    const res = sweepView(facts(), sweepArgs.parse({}), ctx);
    expect(res.omitted).toEqual(expect.arrayContaining(['archiveBlocked', 'archiveCandidates', 'queues']));
    expect(res.sections).not.toHaveProperty('archiveBlocked');
    const withQueues = sweepView(facts({ queueItems: [{ id: 'q', title: 'q', at: 1 }] }), sweepArgs.parse({}), ctx);
    expect(withQueues.omitted).toEqual(['undecided', 'archiveBlocked', 'archiveCandidates']);
  });

  it('accepts only known sections and numeric cursors, and nothing else', () => {
    expect(() => sweepArgs.parse({ section: 'nope' })).toThrow();
    expect(() => sweepArgs.parse({ cursor: 'abc' })).toThrow();
    expect(() => sweepArgs.parse({ close: true })).toThrow();
    for (const section of SWEEP_SECTIONS) expect(sweepArgs.parse({ section }).section).toBe(section);
  });

  it('does not mutate its facts: reading is pull-only', () => {
    const f = facts({ tasks: [task('a', { pendingVerification: true })], closed: [{ id: 'c', title: 'c', closedAt: 5 }] });
    const before = structuredClone(f);
    sweepView(f, sweepArgs.parse({}), ctx);
    expect(f).toEqual(before);
  });
});

it('only accepts compact mode for a Tasks board read',()=>{
 expect(sweepArgs.parse({section:'tasksBoard',compact:true})).toMatchObject({compact:true});
 expect(()=>sweepArgs.parse({compact:true})).toThrow();
 expect(()=>sweepArgs.parse({section:'failed',compact:true})).toThrow();
});
