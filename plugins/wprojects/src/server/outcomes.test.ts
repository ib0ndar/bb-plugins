import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Outcomes, UnknownQuestionRoute, OUTCOME_PREFIXES as P, canonical, outcomeKey, outcomeSchema, type ReaderDiagnostic, type OutcomeHostState, type OutcomeRecord, type OutcomeStore } from './outcomes';
import { ONCE_PREFIX } from './once-delivery';
import { collectLegacyRouting, GC_DONE_KEY } from './routing-gc';
function fixture() {
    const kv = new Map<string, unknown>();
    let host: OutcomeHostState = { seq: 1, active: { id: 'work-1', kind: 'work', seq: 1, running: true }, latestWork: { id: 'work-1', kind: 'work', seq: 1, running: true } };
    let time = 100;
    const a = {
        publishStateChanged:vi.fn(),
        kvGet: vi.fn(async <T>(key: string) => structuredClone(kv.get(key)) as T | undefined),
        kvSet: vi.fn(async (key: string, v: unknown) => { kv.set(key, structuredClone(v)); }),
        kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
        kvDelete: vi.fn(async (key: string) => { kv.delete(key); }),
        outcomeHost: vi.fn(async () => structuredClone(host)),
    };
    const o = new Outcomes(a as unknown as OutcomeStore, () => time);
    const ctx = { threadId: 'child', projectId: 'project', turnId: 'work-1' };
    const identity = { projectId: 'project', threadId: 'child', parentId: 'parent' };
    const records = () => [...kv.entries()].filter(([k]) => k.startsWith(P.record)).map(([, v]) => v as OutcomeRecord);
    const record = (over: Partial<OutcomeRecord> = {}): OutcomeRecord => {
        const r = { version: 1 as const, projectId: 'project', threadId: 'child', parentId: 'parent', turnId: 't', createdAt: 0, kind: 'result' as const, summary: 's', evidence: [], implications: [], ...over };
        return { ...r, outcomeId: over.outcomeId ?? outcomeKey(P.record, r.projectId, r.threadId, r.turnId, r.summary) };
    };
    return { o, a, kv, ctx, identity, records, record, setHost: (h: OutcomeHostState) => { host = h; }, at: (t: number) => { time = t; } };
}
describe('typed outcomes', () => {
    it('refuses missing or stale trusted turn without writes', async () => {
        const f = fixture();
        await expect(f.o.submit({ ...f.ctx, turnId: undefined }, f.identity, { kind: 'result', summary: 'ok' }, async () => {})).rejects.toThrow(/turn/i);
        await expect(f.o.submit({ ...f.ctx, turnId: 'old' }, f.identity, { kind: 'result', summary: 'ok' }, async () => {})).rejects.toThrow(/turn/i);
        expect(f.kv.size).toBe(0);
    });
    it('persists immutable canonical retry once; two reports in one turn remain distinct', async () => {
        const f = fixture();
        const a = await f.o.submit(f.ctx, f.identity, { summary: 'ok', kind: 'result' }, async () => {});
        const b = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'ok' }, async () => {});
        expect(b.outcomeId).toBe(a.outcomeId);
        const c = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'different' }, async () => {});
        expect(c.outcomeId).not.toBe(a.outcomeId);
        expect(await f.o.readOutcome('project', a.outcomeId!)).toMatchObject({ summary: 'ok', turnId: 'work-1', parentId: 'parent' });
    });
    it('rejects spoofing, invalid links, missing question, extra identity, bounds', () => {
        for (const input of [{ kind: 'question', summary: 'q' }, { kind: 'pause', summary: 'x' }, { kind: 'result', summary: 'x', threadId: 'forged' }, { kind: 'result', summary: 'x', evidence: [{ label: 'x', href: 'javascript:run()' }] }, { kind: 'result', summary: 'x'.repeat(2001) }])
            expect(outcomeSchema.safeParse(input).success).toBe(false);
    });
    it('pause stays local and never becomes a record', async () => {
        const f = fixture();
        expect(await f.o.submit(f.ctx, f.identity, { action: 'pause', summary: 'waiting' }, async () => {})).toEqual({ paused: true });
        expect(f.records()).toEqual([]);
    });
    it('revalidates the trusted turn after asynchronous reads', async () => {
        const f = fixture();
        f.a.outcomeHost.mockResolvedValueOnce({ seq: 1, active: { id: 'work-1', kind: 'work', seq: 1, running: true } }).mockResolvedValueOnce({ seq: 2, active: { id: 'work-2', kind: 'owner', seq: 2, running: true } });
        await expect(f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'old' }, async () => {})).rejects.toThrow(/turn/i);
        expect(f.kv.size).toBe(0);
    });
    it.each(['report', 'pause'])('an abort during asynchronous %s validation refuses without a record or disposition', async action => {
        const f = fixture(), controller = new AbortController();
        await expect(f.o.submit({ ...f.ctx, signal: controller.signal }, f.identity, action === 'report' ? { kind: 'result', summary: 'late' } : { action: 'pause', summary: 'waiting' }, async () => { controller.abort(); })).rejects.toThrow(/turn/i);
        expect(f.kv.size).toBe(0);
    });
    it('read port follows latest work turn rather than a newer wake or old report', async () => {
        const f = fixture();
        await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'old' }, async () => {});
        f.setHost({ seq: 4, active: { id: 'wake', kind: 'wake', seq: 4, running: true }, latestWork: { id: 'work-2', kind: 'owner', seq: 3, running: false, endedAt: 99 } });
        expect(await f.o.latestWorkOutcome('project', 'child')).toMatchObject({ latestWorkTurn: 'work-2', running: false, state: 'ended-without-report' });
        f.setHost({ seq: 5, active: { id: 'work-3', kind: 'work', seq: 5, running: true }, latestWork: { id: 'work-3', kind: 'work', seq: 5, running: true } });
        expect(await f.o.latestWorkOutcome('project', 'child')).toMatchObject({ latestWorkTurn: 'work-3', running: true, state: 'none' });
    });
    it('latest work read lists only its exact thread and turn prefixes', async () => {
        const f = fixture();
        const reported = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'current' }, async () => {});
        for (let i = 0; i < 100; i++) f.kv.set(outcomeKey(P.record, 'project', `other-${i}`, 'work-1', 'hash'), { unrelated: true });
        f.kv.set(outcomeKey(P.record, 'project', 'child', 'old-turn', 'hash'), { unrelated: true });
        f.a.kvGet.mockClear();
        f.a.kvList.mockClear();
        expect(await f.o.latestWorkOutcome('project', 'child')).toMatchObject({ latestWorkTurn: 'work-1', running: true, outcome: { outcomeId: reported.outcomeId, summary: 'current' } });
        expect(f.a.kvGet.mock.calls.filter(([key]) => key.startsWith(P.record)).map(([key]) => key)).toEqual([reported.outcomeId]);
        // A native failure of the turn is one pointer read, never a listing of the thread's failures.
        expect(f.a.kvList.mock.calls.map(([p]) => p)).toEqual([outcomeKey(P.record, 'project', 'child', 'work-1') + '/']);
    });
    it('a native failure of the latest work turn is found through its pointer, newest first, whatever closes last', async () => {
        const f = fixture();
        const failure = (request: string, turnId: string, createdAt: number) => f.record({ kind: 'failure', turnId, createdAt, summary: request, outcomeId: outcomeKey(P.record, 'project', 'child', 'native-failure', request) });
        const older = failure('r1', 'work-1', 10), newer = failure('r2', 'work-1', 20), other = failure('r3', 'old-turn', 30);
        for (const r of [older, newer, other]) await f.o.insert(r);
        await f.o.settle(older, { state: 'accepted', at: 40 });
        f.a.kvList.mockClear();
        expect(await f.o.latestWorkOutcome('project', 'child')).toMatchObject({ latestWorkTurn: 'work-1', state: 'outcome', outcome: { outcomeId: newer.outcomeId } });
        expect(f.a.kvList.mock.calls.map(([p]) => p)).toEqual([outcomeKey(P.record, 'project', 'child', 'work-1') + '/']);
    });
    it('readOutcome is one by-id read and returns undefined when absent or foreign (D77)', async () => {
        const f = fixture();
        const { outcomeId } = await f.o.submit(f.ctx, f.identity, { kind: 'question', summary: 'ask', question: 'Which?' }, async () => {});
        f.a.kvGet.mockClear();
        f.a.kvList.mockClear();
        expect(await f.o.readOutcome('project', outcomeId!)).toMatchObject({ outcomeId, kind: 'question', threadId: 'child', summary: 'ask', question: 'Which?', createdAt: 100 });
        expect(f.a.kvGet.mock.calls.map(([k]) => k)).toEqual([outcomeId]);
        expect(await f.o.readOutcome('project', outcomeKey(P.record, 'project', 'child', 'work-1', 'missing'))).toBeUndefined();
        expect(await f.o.readOutcome('other', outcomeId!)).toBeUndefined();
        expect(await f.o.readOutcome('project', 'route-hold:child')).toBeUndefined();
        expect(f.a.kvGet).toHaveBeenCalledTimes(2);
        expect(f.a.kvList).not.toHaveBeenCalled();
    });
    it('hasAnyOutcome and latestTerminal read by prefix and pointer; questions never count as terminal', async () => {
        const f = fixture();
        expect(await f.o.hasAnyOutcome('project', 'child')).toBe(false);
        expect(await f.o.latestTerminal('project', 'child')).toBeUndefined();
        await f.o.insert(f.record({ summary: 'first', createdAt: 5 }));
        await f.o.insert(f.record({ summary: 'older failure', kind: 'failure', createdAt: 1 }));
        await f.o.insert(f.record({ summary: 'q', kind: 'question', question: 'Why?', createdAt: 9 }));
        f.a.kvList.mockClear();
        expect(await f.o.hasAnyOutcome('project', 'child')).toBe(true);
        expect(await f.o.hasAnyOutcome('project', 'other')).toBe(false);
        expect(f.a.kvList).not.toHaveBeenCalled();
        expect(await f.o.latestTerminal('project', 'child')).toMatchObject({ kind: 'result', createdAt: 5 });
    });
    it('storage failure never acknowledges a report', async () => {
        const f = fixture();
        f.a.kvSet.mockRejectedValueOnce(Error('disk'));
        await expect(f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'ok' }, async () => {})).rejects.toThrow('disk');
    });
    it('all new namespaces survive absent/lost/interrupted legacy GC byte-identically', async () => {
        const f = fixture();
        for (const prefix of [...Object.values(P), ONCE_PREFIX]) f.kv.set(prefix + 'fixture', { opaque: 'keep' });
        const before = structuredClone(f.kv);
        const gc = { ...f.a, removeShadowLogs: async () => false, log: () => { } };
        for (let i = 0; i < 2; i++) {
            f.kv.delete(GC_DONE_KEY);
            f.kv.set('outcome:old', {});
            await collectLegacyRouting(gc as unknown as import('./routing-gc').GcHost);
            for (const [k, v] of before) expect(f.kv.get(k)).toEqual(v);
            expect(f.kv.has('outcome:old')).toBe(false);
        }
    });
});
describe('pending set', () => {
    it('writes the marker before the body and lists only its own project', async () => {
        const f = fixture(), r = f.record();
        await f.o.insert(r);
        const order = f.a.kvSet.mock.calls.map(([k]) => k);
        expect(order.indexOf(f.o.pendingKey('project', r.outcomeId))).toBeLessThan(order.indexOf(r.outcomeId));
        expect((await f.o.open('project')).map(o => o.record.outcomeId)).toEqual([r.outcomeId]);
        expect(await f.o.open('other')).toEqual([]);
    });
    it('crash after the marker and before the body: invisible, removed only once dangling', async () => {
        const f = fixture(), r = f.record();
        f.a.kvSet.mockImplementation(async (key: string, v: unknown) => { if (key === r.outcomeId) throw Error('crash'); f.kv.set(key, structuredClone(v)); });
        await expect(f.o.insert(r)).rejects.toThrow('crash');
        const marker = f.o.pendingKey('project', r.outcomeId);
        expect(f.kv.has(marker)).toBe(true);
        expect(await f.o.open('project', true)).toEqual([]);
        expect(f.kv.has(marker)).toBe(true);
        f.at(100 + 60_001);
        expect(await f.o.open('project')).toEqual([]);
        expect(f.kv.has(marker)).toBe(true);
        await f.o.open('project', true);
        expect(f.kv.has(marker)).toBe(false);
    });
    it('a dangling question marker takes its open-question marker with it', async () => {
        const f = fixture(), r = f.record({ kind: 'question', question: 'Which?' });
        f.a.kvSet.mockImplementation(async (key: string, v: unknown) => { if (key === r.outcomeId) throw Error('crash'); f.kv.set(key, structuredClone(v)); });
        await expect(f.o.insert(r)).rejects.toThrow('crash');
        const question = outcomeKey(P.question, 'project', r.parentId, r.outcomeId);
        expect(f.kv.has(question)).toBe(true);
        f.at(100 + 60_001);
        await f.o.open('project', true);
        expect(f.kv.has(f.o.pendingKey('project', r.outcomeId))).toBe(false);
        expect(f.kv.has(question)).toBe(false);
    });
    it('crash after the body and before any receipt keeps the record open', async () => {
        const f = fixture(), r = f.record();
        await f.o.insert(r);
        expect((await f.o.open('project', true)).map(o => o.record.outcomeId)).toEqual([r.outcomeId]);
    });
    it('crash after a closing receipt and before marker removal is repaired', async () => {
        const f = fixture(), r = f.record();
        await f.o.insert(r);
        f.a.kvDelete.mockRejectedValueOnce(Error('crash'));
        await expect(f.o.settle(r, { state: 'accepted', at: 1 })).rejects.toThrow('crash');
        expect(await f.o.open('project')).toEqual([]);
        expect(f.kv.has(f.o.pendingKey('project', r.outcomeId))).toBe(true);
        await f.o.open('project', true);
        expect(f.kv.has(f.o.pendingKey('project', r.outcomeId))).toBe(false);
        expect(f.kv.get(P.delivery + r.outcomeId)).toMatchObject({ state: 'accepted' });
    });
    it('delivery-failed stays open and visible; terminal-obsolete closes an open question', async () => {
        const f = fixture(), failed = f.record({ summary: 'f' }), q = f.record({ summary: 'q', kind: 'question', question: 'Why?' });
        await f.o.insert(failed);
        await f.o.insert(q);
        await f.o.settle(failed, { state: 'delivery-failed', reason: 'transport-exhausted', at: 1 });
        expect((await f.o.consultations('project', 'parent')).total).toBe(1);
        await f.o.settle(q, { state: 'terminal-obsolete', reason: 'source-resolved', at: 1 });
        expect(await f.o.open('project', true)).toEqual([{ record: failed, receipt: expect.objectContaining({ state: 'delivery-failed' }) }]);
        expect((await f.o.consultations('project', 'parent')).total).toBe(0);
    });
});
describe('consultations', () => {
    it.each(['incomplete','unavailable'] as const)('keeps %s reply-parent evidence local to its question',async coverage=>{
        const f=fixture(),diagnostics:ReaderDiagnostic[]=[];
        const unknown=f.record({kind:'question',summary:'unknown',question:'Unknown?'}),known=f.record({kind:'question',summary:'known',question:'Known?'});
        await f.o.insert(unknown);await f.o.insert(known);
        f.kv.set(outcomeKey(P.reply,unknown.outcomeId),{state:'pending',token:'fixture',parentId:'replacement',askingChildId:'child',outcomeId:unknown.outcomeId});
        const reader=f.o.withDiagnostics(diagnostics,async()=>{throw new UnknownQuestionRoute(coverage);});
        const result=await reader.consultations('project','parent');
        expect(result.total).toBe(2);
        expect(result.items.find(item=>item.outcomeId===unknown.outcomeId)).toMatchObject({routingCoverage:coverage,answerState:'pending'});
        expect(result.items.find(item=>item.outcomeId===known.outcomeId)).not.toHaveProperty('routingCoverage');
        expect(diagnostics).toContainEqual(expect.objectContaining({code:'unreadable',reference:unknown.outcomeId}));
    });
    it('are paginated oldest-first with an opaque cursor and an exact total', async () => {
        const f = fixture();
        for (let i = 0; i < 23; i++) await f.o.insert(f.record({ summary: 'question ' + i, kind: 'question', question: 'Which ' + i + '?', createdAt: 100 - i }));
        const first = await f.o.consultations('project', 'parent');
        expect(first.total).toBe(23);
        expect(first.items).toHaveLength(20);
        expect(first.items[0]).toMatchObject({ summary: 'question 22', consultationId: first.items[0]!.outcomeId, askingChildId: 'child', answerState: 'unanswered' });
        const second = await f.o.consultations('project', 'parent', first.nextCursor!);
        expect(second.items.map(i => i.summary)).toEqual(['question 2', 'question 1', 'question 0']);
        expect(second).toMatchObject({ total: 23, nextCursor: null });
        await expect(f.o.consultations('project', 'parent', 'garbage')).rejects.toThrow(/cursor/);
    });
    it('a closed question leaves the open set; an answered reply hides it', async () => {
        const f = fixture(), a = f.record({ summary: 'a', kind: 'question', question: 'A?' }), b = f.record({ summary: 'b', kind: 'question', question: 'B?' });
        await f.o.insert(a);
        await f.o.insert(b);
        await f.o.closeQuestion(a);
        f.kv.set(outcomeKey(P.reply, b.outcomeId), { state: 'answered' });
        expect((await f.o.consultations('project', 'parent')).total).toBe(0);
        f.kv.set(outcomeKey(P.reply, b.outcomeId), { state: 'pending' });
        expect((await f.o.consultations('project', 'parent')).items).toMatchObject([{ summary: 'b', answerState: 'pending' }]);
    });
});

it.each(['no-turn-id','call-aborted','other-turn-active','no-running-turn','no-active','ended-other-turn'])('C2 trusted refusal names %s without writes',async reason=>{
 const f=fixture(),ctx={...f.ctx};
 if(reason==='no-turn-id')ctx.turnId='';
 if(reason==='other-turn-active')ctx.turnId='other';
 if(reason==='no-running-turn')f.setHost({seq:1,active:{id:'work-1',kind:'work',seq:1,running:false}});
 if(reason==='no-active')f.setHost({seq:1,active:undefined});
 if(reason==='ended-other-turn')f.setHost({seq:1,active:{id:'other',kind:'internal',seq:1,running:false}});
 const expected=['no-active','ended-other-turn'].includes(reason)?'no-running-turn':reason;
 const controller=new AbortController();if(reason==='call-aborted')controller.abort();
 const timings:import('./tool-deadline').ToolTiming[]=[];
 const {withToolDeadline}=await import('./tool-deadline');
 await expect(withToolDeadline('wprojects_outcome',ctx,live=>f.o.submit({...live,signal:controller.signal},f.identity,{kind:'result',summary:'ok'},async()=>{}),8000,t=>timings.push(t))).rejects.toThrow('Trusted active turn is missing, stale or ambiguous: '+expected);
 expect(timings).toContainEqual(expect.objectContaining({stage:'outcome.preflight.'+expected,phase:'end',status:'error'}));
 expect(f.kv.size).toBe(0);
});

describe('C6 decisions and undecided custody', () => {
    const prepare = async (count = 1) => {
        const f = fixture();
        let parent = 'parent', resolved = false, archived = false;
        const facts = vi.fn(async () => ({parentId: parent, resolved, archived}));
        f.o.undecidedFacts = facts;
        f.o.routedTo = vi.fn(async (_r, viewer, cached) => cached === viewer);
        const records = [] as OutcomeRecord[];
        for(let i=0;i<count;i++) {
            const r=f.record({turnId:`turn-${i}`,summary:`result-${String(i).padStart(4,'0')}`});
            await f.o.insert(r); await f.o.settle(r,{state:'accepted',at:100+i}); records.push(r);
        }
        return {...f, records, facts, move:(id:string)=>{parent=id;}, resolve:(v:boolean)=>{resolved=v;}, archive:(v:boolean)=>{archived=v;}};
    };
    it('pages all 600 markers, loads only page bodies, caches thread facts and survives replacement beyond 500',async()=>{
        const f=await prepare(600), seen=new Set<string>(); let cursor:string|undefined;
        f.a.kvGet.mockClear();
        do {
            f.facts.mockClear();
            const page=await f.o.undecided('project','parent',cursor);
            expect(page.total).toBe(600); expect(page.items).toHaveLength(20);
            expect(f.facts).toHaveBeenCalledTimes(1);
            for(const row of page.items){expect(seen.has(row.outcomeId)).toBe(false);seen.add(row.outcomeId);}
            cursor=page.nextCursor??undefined;
        } while(cursor);
        expect(seen.size).toBe(600);
        expect(f.a.kvGet.mock.calls.filter(([k])=>k.startsWith(P.record))).toHaveLength(600);
        f.move('replacement'); f.a.kvSet.mockClear();f.a.kvDelete.mockClear();
        expect((await f.o.undecided('project','parent')).total).toBe(0);
        expect((await f.o.undecided('project','replacement')).total).toBe(600);
        expect(f.o.routedTo).toHaveBeenCalledTimes(600);
        expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.kvDelete).not.toHaveBeenCalled();
    });
    it('uses a key cursor when a previous-page row disappears',async()=>{
        const f=await prepare(42),page=await f.o.undecided('project','parent');
        await f.o.decide(page.items[0]!.outcomeId,'noted','parent','nothing remains');
        const next=await f.o.undecided('project','parent',page.nextCursor!);
        expect(next.total).toBe(41);expect(next.items[0]!.outcomeId).toBe(f.records[20]!.outcomeId);
    });
    it('first decision wins concurrently; restart cleans a stale marker after decision/delete crash',async()=>{
        const f=await prepare(),id=f.records[0]!.outcomeId;
        f.a.kvDelete.mockRejectedValueOnce(Error('crash'));
        await expect(f.o.decide(id,'noted','parent','nothing remains')).rejects.toThrow('crash');
        const restart=new Outcomes(f.a as unknown as OutcomeStore,()=>200);restart.undecidedFacts=f.facts;
        expect((await restart.undecided('project','parent')).total).toBe(0);
        const values=await Promise.all([f.o.decide(id,'reworked','parent'),f.o.decide(id,'asked-owner','parent','native question')]);
        expect(values[0]).toEqual(values[1]);expect(values[0]!.decision).toBe('noted');
        await f.o.settle(f.records[0]!,{state:'accepted',at:100});
        expect((await f.a.kvList(P.undecided)).length).toBe(0);
    });
    it('serializes two fresh decisions on one outcome',async()=>{
        const f=await prepare(),id=f.records[0]!.outcomeId;
        const values=await Promise.all([f.o.decide(id,'reworked','parent'),f.o.decide(id,'closed','parent')]);
        expect(values[0]).toEqual(values[1]);expect(values[0]!.decision).toBe('reworked');
    });
    it.each(['resolved','archived'])('filters %s sources without writes, then shows them on reopen until hook succeeds',async state=>{
        const f=await prepare(); if(state==='resolved')f.resolve(true);else f.archive(true);
        f.a.kvSet.mockClear();f.a.kvDelete.mockClear();
        expect((await f.o.undecided('project','parent')).total).toBe(0);
        expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.kvDelete).not.toHaveBeenCalled();
        f.resolve(false);f.archive(false);expect((await f.o.undecided('project','parent')).total).toBe(1);
        await f.o.closeUndecided('project','child','parent');
        expect((await f.o.undecided('project','parent')).total).toBe(0);
    });
    it('fails a host read instead of returning a short list; refuses unknown, question and invalid notes',async()=>{
        const f=await prepare();f.facts.mockRejectedValueOnce(Error('host failure'));
        await expect(f.o.undecided('project','parent')).rejects.toThrow('host failure');
        await expect(f.o.decide('unknown','closed','parent')).rejects.toThrow();
        await expect(f.o.decide(f.records[0]!.outcomeId,'noted','parent')).rejects.toThrow();
        const q=f.record({kind:'question',question:'q'});await f.o.insert(q);
        await expect(f.o.decide(q.outcomeId,'closed','parent')).rejects.toThrow();
    });
    it('recovers after every await in settle, using identical bytes under concurrent settle and repair',async()=>{
        // Count each durable/read step, then inject a process stop after that step completed.
        const probe=fixture(),r=probe.record();await probe.o.insert(r);
        let count=0;
        for(const method of ['kvGet','kvSet','kvDelete'] as const){const original=probe.a[method].getMockImplementation()!;probe.a[method].mockImplementation((async(...args:unknown[])=>{count++;return (original as Function)(...args);}) as never);}
        await probe.o.settle(r,{state:'accepted',at:123});
        for(let fail=1;fail<=count;fail++){
            const f=fixture(),r=f.record();await f.o.insert(r);let step=0;
            const restores: (()=>void)[]=[];
            for(const method of ['kvGet','kvSet','kvDelete'] as const){const original=f.a[method].getMockImplementation()!;f.a[method].mockImplementation((async(...args:unknown[])=>{const value=await (original as Function)(...args);if(++step===fail)throw Error('crash');return value;}) as never);restores.push(()=>f.a[method].mockImplementation(original as never));}
            await expect(f.o.settle(r,{state:'accepted',at:123})).rejects.toThrow('crash'); restores.forEach(fn=>fn());
            const restart=new Outcomes(f.a as unknown as OutcomeStore,()=>200);
            await restart.open('project',true);
            // A crash after the new comparison read precedes every durable receipt.
            if(!await restart.receipt(r.outcomeId)) {
                expect(await f.a.kvList(P.pending)).toHaveLength(1);
                await restart.settle(r,{state:'accepted',at:123});
            }
            expect(await f.a.kvList(P.pending)).toEqual([]);
            const keys=await f.a.kvList(P.undecided);expect(keys).toHaveLength(1);
            const bytes=JSON.stringify(f.kv.get(keys[0]!));
            await Promise.all([restart.settle(r,{state:'accepted',at:123}),restart.open('project',true)]);
            expect(JSON.stringify(f.kv.get(keys[0]!))).toBe(bytes);
        }
    });
    it.each(['question','obsolete'])('writes no marker for %s',async kind=>{
        const f=fixture(),r=f.record(kind==='question'?{kind:'question',question:'q'}:{});await f.o.insert(r);
        await f.o.settle(r,{state:kind==='obsolete'?'terminal-obsolete':'accepted',at:100});
        expect(await f.a.kvList(P.undecided)).toEqual([]);
    });
});

it('C6 read/reopen/hook interleaving never revives a successfully closed row; no old-code backfill',async()=>{
    const f=fixture(),r=f.record();await f.o.insert(r);await f.o.settle(r,{state:'accepted',at:100});
    let release!:()=>void,entered!:()=>void;
    const began=new Promise<void>(resolve=>{entered=resolve;});
    f.o.undecidedFacts=async()=>{entered();await new Promise<void>(resolve=>{release=resolve;});return {parentId:'parent',resolved:false,archived:false};};
    const reading=f.o.undecided('project','parent');await began;
    await f.o.closeUndecided('project','child','parent');release();
    // The reader's marker discovery preceded the resolve hook: the decided row is skipped.
    expect((await reading).total).toBe(0);
    f.o.undecidedFacts=async()=>({parentId:'parent',resolved:false,archived:false});
    expect((await f.o.undecided('project','parent')).total).toBe(0);
    const old=f.record({turnId:'old-code'});f.kv.set(old.outcomeId,old);f.kv.set(P.delivery+old.outcomeId,{state:'accepted',at:99});
    await f.o.open('project',true);
    expect((await f.o.undecided('project','parent')).total).toBe(0);
});


it.each(['missing','different-at'])('C6 resolve cleans the exact listed marker with a %s receipt',async receipt=>{
    const f=fixture(),r=f.record();await f.o.insert(r);await f.o.settle(r,{state:'accepted',at:100});
    const marker=(await f.a.kvList(P.undecided))[0]!;
    if(receipt==='missing')f.kv.delete(P.delivery+r.outcomeId);else f.kv.set(P.delivery+r.outcomeId,{state:'accepted',at:999});
    await f.o.closeUndecided('project','child','parent');
    expect(f.kv.has(marker)).toBe(false);expect((await f.o.decision(r.outcomeId))?.decision).toBe('closed');
    const calls=f.a.kvDelete.mock.calls.findIndex(([key])=>key===marker);
    expect(calls).toBeGreaterThanOrEqual(0);
});

it('C6 settle and repair both write identical markers before either deletes pending',async()=>{
    const f=fixture(),r=f.record();await f.o.insert(r);
    const set=f.a.kvSet.getMockImplementation()!,del=f.a.kvDelete.getMockImplementation()!;
    let firstWrite!:()=>void,release!:()=>void,allowDelete!:()=>void;
    const first=new Promise<void>(resolve=>{firstWrite=resolve;});
    const blocked=new Promise<void>(resolve=>{release=resolve;});
    const deletes=new Promise<void>(resolve=>{allowDelete=resolve;});
    const writes:unknown[]=[];
    f.a.kvSet.mockImplementation(async(key,value)=>{
        await set(key,value);
        if(key.startsWith(P.undecided)){writes.push(value);if(writes.length===1){firstWrite();await blocked;}}
    });
    f.a.kvDelete.mockImplementation(async key=>{if(key.startsWith(P.pending))await deletes;await del(key);});
    const settling=f.o.settle(r,{state:'accepted',at:123});await first;
    const repairing=f.o.open('project',true);
    await vi.waitFor(()=>expect(writes).toHaveLength(2));
    expect(writes[0]).toEqual(writes[1]);expect(await f.a.kvList(P.pending)).toHaveLength(1);
    release();allowDelete();await Promise.all([settling,repairing]);
    expect(await f.a.kvList(P.pending)).toEqual([]);expect(await f.a.kvList(P.undecided)).toHaveLength(1);
});

it('notifies committed outcomes/receipts/decisions, including partial errors, but not failed or duplicate inserts',async()=>{
 const f=fixture(),r=f.record();
 f.a.kvSet.mockRejectedValueOnce(Error('before commit'));
 await expect(f.o.insert(r)).rejects.toThrow('before commit');expect(f.a.publishStateChanged).not.toHaveBeenCalled();
 const set=f.a.kvSet.getMockImplementation()!;
 f.a.kvSet.mockImplementationOnce(set).mockRejectedValueOnce(Error('after marker'));
 await expect(f.o.insert(r)).rejects.toThrow('after marker');expect(f.a.publishStateChanged).toHaveBeenCalledTimes(1);
 await f.o.insert(r);f.a.publishStateChanged.mockClear();await f.o.insert(r);expect(f.a.publishStateChanged).not.toHaveBeenCalled();
 await f.o.settle(r,{state:'delivery-failed',at:123});expect(f.a.publishStateChanged).toHaveBeenCalledTimes(1);
 await f.o.settle(r,{state:'delivery-failed',at:123});expect(f.a.publishStateChanged).toHaveBeenCalledTimes(1);
 f.a.kvDelete.mockRejectedValueOnce(Error('after receipt'));
 await expect(f.o.settle(r,{state:'accepted',at:124})).rejects.toThrow('after receipt');expect(f.a.publishStateChanged).toHaveBeenCalledTimes(2);
});

describe('next holder and lenient evidence', () => {
    // Verbatim from the previous daily release (c2e74551, outcomes.ts:27-33, 96-102): rollback reads new records with it.
    const previousReference = z.string().max(2048).refine(v => {
        if (v.startsWith('/') && !v.includes('\0')) return true;
        try {
            const u = new URL(v);
            return u.protocol === 'https:' && !u.username && !u.password || u.protocol === 'file:' && u.hostname === '' && u.pathname.startsWith('/');
        } catch { return false; }
    }, 'Use a local absolute/file reference or HTTPS URL');
    const time = z.number().finite().nonnegative(), id = z.string().min(1);
    const previousRecordSchema = z.object({ version: z.literal(1), outcomeId: id, projectId: id, threadId: id, parentId: id,
        turnId: id, createdAt: time, kind: z.enum(['result','failure','question','scope-change']), summary: id,
        evidence: z.array(z.object({label: id, href: previousReference})), implications: z.array(z.object({text: id, taskId: id.optional()})),
        question: id.optional(), requestId: id.optional(), provenance: z.object({kind: z.literal('legacy'), key: id}).optional(),
    }).refine(r => r.kind !== 'question' || !!r.question);

    it('accepts plain reference strings and stores them as {label, href}', async () => {
        const f = fixture();
        const { outcomeId } = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'ok', evidence: ['/path/a.md', 'https://example.org/run/1', 'https://example.org', { label: 'kept', href: '/x' }] }, async () => {});
        expect((await f.o.record(outcomeId!))!.evidence).toEqual([
            { label: 'a.md', href: '/path/a.md' }, { label: '1', href: 'https://example.org/run/1' },
            { label: 'example.org', href: 'https://example.org' }, { label: 'kept', href: '/x' },
        ]);
    });
    it('rejects an invalid string reference with the same reference error as an object item', () => {
        const message = (evidence: unknown[]) => { const r = outcomeSchema.safeParse({ kind: 'result', summary: 'ok', evidence }); return r.success ? 'ok' : r.error.issues.map(i => i.message).join('; '); };
        expect(message(['relative/path'])).toBe('Use a local absolute/file reference or HTTPS URL');
        expect(message([{ label: 'x', href: 'relative/path' }])).toBe('Use a local absolute/file reference or HTTPS URL');
        expect(message(['http://plain.example/x'])).toBe('Use a local absolute/file reference or HTTPS URL');
    });
    it('the tool JSON schema names both evidence shapes', () => {
        const json = JSON.stringify(z.toJSONSchema(outcomeSchema));
        expect(json).toContain('"anyOf":[{"type":"string","maxLength":2048},{"type":"object"');
        expect(json).toContain('"next":{"type":"string","enum":["parent","self","helper","owner"]}');
    });
    it('stores next on the record; an old caller keeps its record identity and stores no next', async () => {
        const f = fixture();
        const old = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'same' }, async () => {});
        // Pre-change id digest for the same body: canonical() of the parsed input, which still has no `next` key.
        expect(old.outcomeId).toBe(outcomeKey(P.record, 'project', 'child', 'work-1', createHash('sha256').update(canonical({ action: 'report', kind: 'result', summary: 'same', evidence: [], implications: [] })).digest('hex')));
        expect((await f.o.record(old.outcomeId!))!).not.toHaveProperty('next');
        const progress = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'same', next: 'helper' }, async () => {});
        expect(progress.outcomeId).not.toBe(old.outcomeId);
        expect((await f.o.record(progress.outcomeId!))!.next).toBe('helper');
        expect(outcomeSchema.safeParse({ kind: 'result', summary: 'x', next: 'nobody' }).success).toBe(false);
    });
    it('rollback: the previous release schema reads a new record with next and normalized string evidence', async () => {
        const f = fixture();
        const { outcomeId } = await f.o.submit(f.ctx, f.identity, { kind: 'result', summary: 'ok', next: 'self', evidence: ['/path/a.md'] }, async () => {});
        const stored = f.kv.get(outcomeId!);
        expect(stored).toMatchObject({ next: 'self', evidence: [{ label: 'a.md', href: '/path/a.md' }] });
        expect(previousRecordSchema.safeParse(stored).success).toBe(true);
        // The current diagnostic reader accepts it too.
        const diagnostics: ReaderDiagnostic[] = [];
        expect(await f.o.withDiagnostics(diagnostics).record(outcomeId!)).toMatchObject({ next: 'self' });
        expect(diagnostics).toEqual([]);
    });
});
