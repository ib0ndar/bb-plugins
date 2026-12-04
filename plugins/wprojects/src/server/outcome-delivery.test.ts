import { describe, expect, it, vi } from 'vitest';
import { INVALID_SENDER } from '../types';
import { OUTCOME_PREFIXES as P, outcomeKey, type ReaderDiagnostic } from './outcomes';
import { WITHDRAWN } from './once-delivery';
import { outcomeFixture } from './outcome-test-utils';
import { COORDINATOR_CADENCE } from './outcome-cadence';
import { OWNER_VISIBILITY } from './outcome-delivery';

const lost = () => Error('response lost');
const notSent = () => Object.assign(Error('host down'), { notSent: true });

// Coordinator follow-up: stable pre-freeze dedup ships separately. This case is
// proven not sent, so retirement need not wait for the frozen batch's backoff.
it.fails('follow-up: a late owner card retires a known-unsent frozen question before its retry deadline',async()=>{
    const f=outcomeFixture(),prompt='Approve the frozen question?';let published=false;
    Object.assign(f.a,{pendingOwnerPrompts:async()=>({coverage:'complete',cards:[],prompts:published?[prompt]:[]})});
    const id=await f.submit('d',{kind:'question',question:prompt});
    f.at(600000);f.once.send.mockRejectedValueOnce(notSent());await f.flush();
    expect(f.batches()).toHaveLength(1);
    expect(f.onces()).toMatchObject([{state:'prepared',tries:1,nextAt: 900000}]);
    expect(f.receipt(id)).toBeUndefined();expect(f.sent).toEqual([]);
    published=true;f.at(601000);f.schedule.mockClear();await f.flush();
    expect(f.once.send).toHaveBeenCalledTimes(1);expect(f.sent).toEqual([]);
    expect(f.schedule).toHaveBeenCalledWith('p',299_000);
    expect(f.receipt(id)).toMatchObject({state:'terminal-obsolete',reason:'native-owner-question'});
});

it('holds an uncertain frozen question intact while independent records flow',async()=>{
    const f=outcomeFixture();let coverage:'complete'|'unavailable'='complete';
    Object.assign(f.a,{pendingOwnerPrompts:async()=>({coverage,cards:[],prompts:[]})});
    const question=await f.submit('d',{kind:'question',question:'Which module?'});
    f.at(600000);f.once.send.mockRejectedValueOnce(lost());await f.flush();
    const frozen=structuredClone(f.batches());expect(frozen).toHaveLength(1);
    coverage='unavailable';f.schedule.mockClear();await f.flush();
    expect(f.schedule.mock.calls).toEqual([['p',300_000]]);
    expect(f.batches()).toEqual(frozen);expect(f.once.probe).not.toHaveBeenCalled();
    f.threads.d2={...f.threads.d!,id:'d2'};f.meta.d2={...f.meta.d};
    const independent=await f.submit('d2');f.at(1200000);await f.flush();
    expect(f.receipt(independent)).toMatchObject({state:'accepted'});
    expect(f.receipt(question)).toBeUndefined();expect(f.batches()).toEqual(frozen);
    coverage='complete';f.once.probe.mockResolvedValueOnce({state:'accepted'});
    f.at(1500000);await f.flush();
    expect(f.receipt(question)).toMatchObject({state:'accepted'});
    expect(f.batches()).toEqual([]);expect(f.sent).toHaveLength(1);
});

it('separates rider, freeze and dispatch stages with the same persisted batch identity', async () => {
    const f = outcomeFixture(), log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
        const id = await f.submit();
        await f.flush();
        expect(log).not.toHaveBeenCalled(); // Immature notifications add no log traffic.
        f.at(600000);
        await f.flush();
        const rows = log.mock.calls.filter(([line]) => line.startsWith('wprojects-delivery-stage ')).map(([line]) => JSON.parse(line.slice('wprojects-delivery-stage '.length)));
        const batchId = (f.receipt(id) as any).batchId;
        for (const stage of ['riders', 'freeze', 'dispatch']) {
            expect(rows).toContainEqual(expect.objectContaining({ stage, phase: 'start', batchId, target: 'c' }));
            expect(rows).toContainEqual(expect.objectContaining({ stage, phase: 'end', batchId, status: 'ok', ms: expect.any(Number) }));
        }
        expect(rows.find(r => r.stage === 'riders' && r.phase === 'end').at).toBeLessThanOrEqual(rows.find(r => r.stage === 'dispatch' && r.phase === 'start').at);
        expect(JSON.stringify(rows)).not.toMatch(/Memory inbox|summary|payload|records/);
    } finally { log.mockRestore(); }
});

it('does not scan coordinator or helper activity before any target record is due', async () => {
    const f = outcomeFixture();
    await f.submit('d');
    const blocked = vi.fn(async () => false), helpers = vi.fn(async () => false);
    for (const now of [0, 10_000, 59_999]) {
        f.at(now);
        await f.d.flush('p', 'c', blocked, helpers);
        expect(f.schedule).toHaveBeenLastCalledWith('p', COORDINATOR_CADENCE.routineAge - now);
    }
    expect(blocked).not.toHaveBeenCalled();
    expect(helpers).not.toHaveBeenCalled();
    expect(f.a.idleSignals).not.toHaveBeenCalled();
    f.at(600000);
    await f.d.flush('p', 'c', blocked, helpers);
    // Preparation, once-ready inside the owner and native beforeSend renew activity separately.
    expect(blocked).toHaveBeenCalledTimes(3);
    expect(helpers).toHaveBeenCalledTimes(3);
    expect(f.sent).toHaveLength(1);
});

it('two reports from one child go in one batch, sent once, and close the pending set', async () => {
    const f = outcomeFixture();
    const a = await f.submit('d'), b = await f.submit('d', { summary: 'second' });
    await f.flush();
    expect(f.sent).toEqual([]);
    expect(f.schedule).toHaveBeenLastCalledWith('p', COORDINATOR_CADENCE.routineAge);
    f.at(600000);
    await f.flush();
    await f.flush();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ target: 'c', sender: 'd', reason: 'direction-result' });
    expect(f.sent[0]!.envelope.records.map(r => r.summary).sort()).toEqual(['ok', 'second']);
    expect(f.receipt(a)).toMatchObject({ state: 'accepted', queuedId: 'q' });
    expect(f.receipt(b)).toMatchObject({ state: 'accepted' });
    expect(f.pending()).toEqual([]);
    expect(f.batches()).toEqual([]);
});
it('T1 is accepted before T2; an undelivered helper result holds its direction', async () => {
    const f = outcomeFixture();
    await f.submit('h');
    await f.submit('d');
    f.at(600000);
    f.once.send.mockRejectedValueOnce(lost());
    await f.flush();
    expect(f.once.send.mock.calls.map(([s]) => s.target)).toEqual(['d']);
    f.once.probe.mockResolvedValueOnce({ state: 'accepted' });
    f.at(940000);
    await f.flush();
    expect(f.sent.map(s => s.target)).toEqual(['c']);
    expect(f.once.send).toHaveBeenCalledTimes(2);
    expect(f.pending()).toEqual([]);
});
it('a blocked coordinator, helper work or a busy target holds the upward send', async () => {
    const f = outcomeFixture();
    await f.submit('d');
    f.at(600000);
    await f.flush({ blocked: true });
    await f.flush({ helperWork: true });
    f.a.idleSignals.mockResolvedValueOnce({ pending: true });
    await f.flush();
    expect(f.sent).toEqual([]);
    await f.flush();
    expect(f.sent).toHaveLength(1);
});
it('closes each target activity pass before riders or sends and refreshes after T1 changes native activity', async () => {
    const f=outcomeFixture(),passes:string[]=[];
    let pass:number|undefined,next=0;
    Object.assign(f.a,{listingPass:async<T>(job:()=>Promise<T>)=>{
        expect(pass).toBeUndefined();pass=++next;
        try{return await job();}finally{pass=undefined;}
    }});
    f.a.idleSignals.mockImplementation(async(id?:string)=>{
        passes.push(`${id}:${pass}`);
        return {pending:id==='c'&&f.sent.length>0};
    });
    const send=f.once.send.getMockImplementation()!;
    f.once.send.mockImplementation(async(...args)=>{expect(pass).toBeUndefined();return send(...args);});
    const riders=f.riders.getMockImplementation()!;
    f.riders.mockImplementation(async()=>{expect(pass).toBeUndefined();return riders();});
    const helper=await f.submit('h'),direction=await f.submit('d');f.at(600000);
    await f.flush();
    expect(passes).toEqual(['d:1','d:2','d:3','c:4']);
    expect(f.receipt(helper)).toMatchObject({state:'accepted'});
    expect(f.receipt(direction)).toBeUndefined();
    expect(f.sent.map(s=>s.target)).toEqual(['d']);
    // A later flush cannot inherit the closed pass, and its rider/send stays outside it.
    f.a.idleSignals.mockImplementation(async()=>({pending:false}));
    await f.flush();
    expect(f.receipt(direction)).toMatchObject({state:'accepted'});
    expect(f.riders).toHaveBeenCalledOnce();
});
it('DP5: a report whose source resolved before delivery still reaches the coordinator (fresh record)', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.meta.d!.resolved = true;
    f.at(600000);
    await f.flush();
    expect(f.sent.map(s => [s.target, s.envelope.records.map(r => r.outcomeId)])).toEqual([['c', [id]]]);
    expect(f.receipt(id)).toMatchObject({ state: 'accepted' });
    expect(f.pending()).toEqual([]);
    // The resolve already closed this thread's results: a late one is closed on delivery, never listed as undecided.
    expect(await f.o.decision(id)).toMatchObject({ decision: 'closed' });
    expect([...f.kv.keys()].filter(k => k.startsWith(P.undecided))).toEqual([]);
});
it('DP5: a question from a resolved source stays terminal-obsolete (its asker cannot be answered)', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d', { kind: 'question', question: 'Which branch?' });
    f.meta.d!.resolved = true;
    f.at(600000);
    await f.flush();
    expect(f.sent).toEqual([]);
    expect(f.receipt(id)).toMatchObject({ state: 'terminal-obsolete', reason: 'source-resolved' });
});
it('DP5: a prepared batch whose source resolved is still sent', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    f.once.sequence.mockRejectedValueOnce(Error('crash before send'));
    await f.flush();
    expect(f.onces()).toMatchObject([{ state: 'prepared' }]);
    f.meta.d!.resolved = true;
    await f.flush();
    expect(f.receipt(id)).toMatchObject({ state: 'accepted' });
    expect(f.sent.map(s => s.target)).toEqual(['c']);
    expect(f.pending()).toEqual([]);
});
it('DP5: a crash between the accepted receipt and the close-on-delivery heals without a resend', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.meta.d!.resolved = true;
    f.at(600000);
    vi.spyOn(f.o, 'decide').mockRejectedValueOnce(Error('crash'));
    await expect(f.flush()).rejects.toThrow('crash');
    expect(f.receipt(id)).toMatchObject({ state: 'accepted' });
    await f.flush();
    expect(await f.o.decision(id)).toMatchObject({ decision: 'closed' });
    expect([...f.kv.keys()].filter(k => k.startsWith(P.undecided))).toEqual([]);
    expect(f.sent).toHaveLength(1);
    expect(f.pending()).toEqual([]);
});
it('DP5: a prepared batch with a result and a question from a source that resolves delivers only the result', async () => {
    const f = outcomeFixture();
    const result = await f.submit('d');
    const question = await f.submit('d', { kind: 'question', question: 'Which branch?' });
    f.at(600000);
    f.once.sequence.mockRejectedValueOnce(Error('crash before send'));
    await f.flush();
    expect(f.batches().flatMap(b => b.records).sort()).toEqual([result, question].sort());
    f.meta.d!.resolved = true;
    for (let i = 0; i < 3 && f.pending().length; i++) await f.flush();
    expect(f.sent.flatMap(s => s.envelope.records.map(r => r.outcomeId))).toEqual([result]);
    expect(f.receipt(result)).toMatchObject({ state: 'accepted' });
    expect(f.receipt(question)).toMatchObject({ state: 'terminal-obsolete', reason: 'source-resolved' });
    expect(f.pending()).toEqual([]);
});
it('a prepared batch whose source was archived is withdrawn unsent and its record closes terminal-obsolete', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    f.once.sequence.mockRejectedValueOnce(Error('crash before send'));
    await f.flush();
    expect(f.onces()).toMatchObject([{ state: 'prepared' }]);
    expect(f.batches()).toHaveLength(1);
    f.threads.d!.archivedAt = 1;
    await f.flush();
    expect(f.batches()).toEqual([]);
    expect(f.onces()).toMatchObject([{ state: 'failed', diagnostic: WITHDRAWN }]);
    expect(f.receipt(id)).toBeUndefined();
    expect(f.schedule).toHaveBeenLastCalledWith('p', 0);
    await f.flush();
    expect(f.receipt(id)).toMatchObject({ state: 'terminal-obsolete', reason: 'source-archived' });
    expect(f.pending()).toEqual([]);
    expect(f.once.send).not.toHaveBeenCalled();
});
it('a crash after a withdrawal never turns the batch into a delivery failure', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    f.once.sequence.mockRejectedValueOnce(Error('crash before send'));
    await f.flush();
    f.threads.d!.archivedAt = 1;
    f.a.kvDelete.mockRejectedValueOnce(Error('crash'));
    await expect(f.flush()).rejects.toThrow('crash');
    expect(f.batches()).toHaveLength(1);
    await f.flush();
    expect(f.receipt(id)).toBeUndefined();
    expect(f.batches()).toEqual([]);
    await f.flush();
    expect(f.receipt(id)).toMatchObject({ state: 'terminal-obsolete' });
});
it('a crash after acceptance and before receipts repairs them without a resend', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    const set = f.a.kvSet.getMockImplementation()!;
    f.a.kvSet.mockImplementation(async (k, v) => { if (k.startsWith(P.delivery)) throw Error('crash'); return set(k, v); });
    await expect(f.flush()).rejects.toThrow('crash');
    f.a.kvSet.mockImplementation(set);
    expect(f.onces()).toMatchObject([{ state: 'accepted', queuedId: 'q' }]);
    await f.flush();
    expect(f.receipt(id)).toMatchObject({ state: 'accepted', queuedId: 'q' });
    expect(f.once.send).toHaveBeenCalledTimes(1);
    expect(f.batches()).toEqual([]);
});
it('lost acceptance is probed before any resend; uncertainty never sends', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    f.once.send.mockRejectedValueOnce(lost());
    await f.flush();
    expect(f.onces()).toMatchObject([{ state: 'uncertain', tries: 0, nextAt: 900000, probeStartSeq: 10 }]);
    await f.flush();
    expect(f.once.probe).not.toHaveBeenCalled();
    f.at(900000);
    await f.flush();
    expect(f.once.probe).toHaveBeenCalledTimes(1);
    expect(f.once.send).toHaveBeenCalledTimes(1);
    await expect(f.d.view('d', 'p')).resolves.toMatchObject({ queued: true, deliveryFailed: true });
    f.once.probe.mockResolvedValueOnce({ state: 'accepted', queuedId: 'late-q' });
    f.at(1240000);
    await f.flush();
    expect(f.once.send).toHaveBeenCalledTimes(1);
    expect(f.receipt(id)).toMatchObject({ state: 'accepted', queuedId: 'late-q' });
});
it('a proven absence after an ambiguous send allows exactly one resend', async () => {
    const f = outcomeFixture();
    await f.submit('d');
    f.at(600000);
    f.once.send.mockRejectedValueOnce(lost());
    await f.flush();
    f.once.probe.mockResolvedValueOnce({ state: 'absent' });
    f.at(900000);
    await f.flush();
    expect(f.once.send).toHaveBeenCalledTimes(2);
    expect(f.sent).toHaveLength(1);
});
it('the probe of a reparented source reads the frozen old parent; a proven absence then withdraws', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    f.once.send.mockRejectedValueOnce(lost());
    await f.flush();
    f.threads['new-c'] = { id: 'new-c', projectId: 'p', parentThreadId: null, archivedAt: null };
    f.threads.d!.parentThreadId = 'new-c';
    f.at(900000);
    await f.flush({ coordinator: 'new-c' });
    expect(f.once.probe).toHaveBeenLastCalledWith(expect.objectContaining({ target: 'c' }));
    expect(f.receipt(id)).toBeUndefined();
    f.once.probe.mockResolvedValueOnce({ state: 'absent' });
    f.at(1240000);
    await f.flush({ coordinator: 'new-c' });
    await f.flush({ coordinator: 'new-c' });
    expect(f.receipt(id)).toMatchObject({ state: 'terminal-obsolete', reason: 'reparented' });
    expect(f.once.send).toHaveBeenCalledTimes(1);
});
it('a coordinator replacement moves open, held and frozen records to the new coordinator, each sent once', async () => {
    const f = outcomeFixture();
    f.threads.d2 = { id: 'd2', projectId: 'p', parentThreadId: 'c', archivedAt: null };
    f.meta.d2 = { projectChild: true, coordinatorThreadId: 'c' };
    const frozen = [await f.submit('d'), await f.submit('d2')];
    f.at(600000);
    f.once.send.mockRejectedValueOnce(notSent());
    await f.flush(); // Frozen to the old coordinator, backed off, never sent.
    expect(f.batches()).toEqual([expect.objectContaining({ target: 'c' })]);
    const windowed = await f.submit('d', { summary: 'later' });
    // Replacement (coordinator.ts): directions reparented to the new chat, old chat demoted.
    f.threads.c2 = { id: 'c2', projectId: 'p', parentThreadId: null, archivedAt: null };
    f.meta.c2 = { coordinator: true }; f.meta.c = { coordinator: false };
    f.threads.d!.parentThreadId = 'c2'; f.threads.d2!.parentThreadId = 'c2';
    f.at(940000);
    await f.flush({ coordinator: 'c2', blocked: true }); // Held by the new coordinator: the old batch withdraws, nothing is sent.
    expect(f.sent).toEqual([]);
    await f.flush({ coordinator: 'c2' });
    const ids = [...frozen, windowed];
    expect(f.sent.map(s => s.target)).toEqual(['c2']);
    expect(f.sent[0]!.envelope.records.map(r => r.outcomeId).sort()).toEqual([...ids].sort());
    for (const id of ids) expect(f.receipt(id)).toMatchObject({ state: 'accepted' });
    await f.flush({ coordinator: 'c2' });
    expect(f.sent).toHaveLength(1);
    expect(f.pending()).toEqual([]);
});
it('a helper send that stays unproven ends undeliverable, visible, and releases the direction hold', async () => {
    const f = outcomeFixture();
    const helper = await f.submit('h');
    f.at(600000);
    f.once.send.mockRejectedValueOnce(lost());
    await f.flush();
    const direction = await f.submit('d', { summary: 'direction result' });
    f.at(740000);
    await f.flush();
    expect(f.sent).toEqual([]); // T2: the helper record is still undelivered.
    for (let n = 0; n < 8; n++) { f.at(f.onces()[0]!.nextAt); await f.flush(); }
    expect(f.receipt(helper)).toMatchObject({ state: 'delivery-failed', reason: 'acceptance-unproven' });
    expect(f.pending()).toContain(helper);
    expect(f.sent.map(s => [s.target, s.envelope.records.map(r => r.outcomeId)])).toEqual([['c', [direction]]]);
    expect(f.once.send).toHaveBeenCalledTimes(2);
});
it('proven non-sends back off exponentially and end delivery-failed, visible and skipped', async () => {
    const f = outcomeFixture();
    const id = await f.submit('h');
    f.at(600000);
    f.once.send.mockRejectedValue(notSent());
    await f.flush();
    expect(f.onces()).toMatchObject([{ state: 'prepared', tries: 1, nextAt: 900000 }]);
    f.at(900000);
    await f.flush();
    expect(f.onces()).toMatchObject([{ state: 'prepared', tries: 2, nextAt: 1500000 }]);
    for (let t = 2; t < 8; t++) { f.at(10_000_000 * t); await f.flush(); }
    expect(f.once.send).toHaveBeenCalledTimes(8);
    expect(f.receipt(id)).toMatchObject({ state: 'delivery-failed', reason: 'transport-exhausted' });
    expect(f.batches()).toEqual([]);
    f.at(200540000);
    await f.flush();
    expect(f.once.send).toHaveBeenCalledTimes(8);
    expect(await f.d.view('h', 'p')).toMatchObject({ queued: false, deliveryFailed: true });
    expect(await f.d.view('d', 'p')).toMatchObject({ deliveryFailed: true });
    expect(await f.o.open('p', true)).toHaveLength(1);
});
it('a delivery-failed record is delivered again once a coordinator replacement gives it a different target', async () => {
    const f = outcomeFixture();
    const id = await f.submit('d');
    f.at(600000);
    for (let n = 0; n < 8; n++) f.once.send.mockRejectedValueOnce(notSent());
    await f.flush();
    for (let t = 2; t < 9; t++) { f.at(10_000_000 * t); await f.flush(); }
    expect(f.receipt(id)).toMatchObject({ state: 'delivery-failed', target: 'c' });
    // Same target: still skipped (the failure stays visible, nothing loops).
    const sends = f.once.send.mock.calls.length;
    f.at(200_000_000); await f.flush();
    expect(f.once.send).toHaveBeenCalledTimes(sends);
    // Replacement: the old chat is demoted and the direction chain is reparented to the new coordinator.
    f.threads.c2 = { id: 'c2', projectId: 'p', parentThreadId: null, archivedAt: null };
    f.meta.c2 = { coordinator: true }; f.meta.c = { coordinator: false };
    f.threads.d!.parentThreadId = 'c2';
    f.at(300_000_000); await f.flush({ coordinator: 'c2' });
    f.at(310_000_000); await f.flush({ coordinator: 'c2' });
    expect(f.sent.map(s => [s.target, s.envelope.records.map(r => r.outcomeId)])).toEqual([['c2', [id]]]);
    expect(f.receipt(id)).toMatchObject({ state: 'accepted' });
    expect(f.pending()).toEqual([]);
    await f.flush({ coordinator: 'c2' });
    expect(f.sent).toHaveLength(1);
});
it('a delivery-failed record with a pre-existing receipt (no target) follows a replacement; an archived source keeps its visible failure', async () => {
    const f = outcomeFixture();
    f.threads.d2 = { id: 'd2', projectId: 'p', parentThreadId: 'c', archivedAt: null };
    f.meta.d2 = { projectChild: true, coordinatorThreadId: 'c' };
    const live = await f.submit('d'), closed = await f.submit('d2');
    for (const id of [live, closed]) await f.o.a.kvSet(P.delivery + id, { state: 'delivery-failed', reason: 'acceptance-unproven', at: 1 });
    f.threads.c2 = { id: 'c2', projectId: 'p', parentThreadId: null, archivedAt: null };
    f.meta.c2 = { coordinator: true }; f.meta.c = { coordinator: false };
    f.threads.d!.parentThreadId = 'c2'; f.threads.d2!.parentThreadId = 'c2'; f.threads.d2!.archivedAt = 1;
    f.at(600000); await f.flush({ coordinator: 'c2' });
    f.at(700000); await f.flush({ coordinator: 'c2' });
    expect(f.sent.map(s => [s.target, s.envelope.records.map(r => r.outcomeId)])).toEqual([['c2', [live]]]);
    expect(f.receipt(live)).toMatchObject({ state: 'accepted' });
    expect(f.receipt(closed)).toMatchObject({ state: 'delivery-failed', reason: 'acceptance-unproven' });
    expect(f.pending()).toEqual([closed]);
});
it('an invalid sender falls through to the next live source of the batch', async () => {
    const f = outcomeFixture();
    f.threads.h2 = { id: 'h2', projectId: 'p', parentThreadId: 'd', archivedAt: null };
    await f.submit('h');
    f.at(1);
    await f.submit('h2');
    f.at(600001);
    f.once.send.mockRejectedValueOnce(Object.assign(Error('invalid'), { code: INVALID_SENDER }));
    await f.flush();
    expect(f.once.send.mock.calls.map(([s]) => s.sender)).toEqual(['h', 'h2']);
    expect(f.sent).toMatchObject([{ target: 'd', sender: 'h2', reason: 'helper-result' }]);
    expect(f.pending()).toEqual([]);
});
it('riders are frozen with the coordinator batch and recorded only on acceptance', async () => {
    const f = outcomeFixture();
    await f.flush();
    expect(f.riders).not.toHaveBeenCalled();
    await f.submit('d');
    f.at(600000);
    f.once.send.mockRejectedValueOnce(lost());
    await f.flush();
    expect(JSON.parse(f.onces()[0]!.payload!).riders).toEqual(['Memory inbox: 1 pending']);
    expect(f.kv.get(outcomeKey(P.pointer, 'riders', 'c'))).toBeUndefined();
    f.once.probe.mockResolvedValueOnce({ state: 'accepted' });
    f.at(900000);
    await f.flush();
    expect(f.riders).toHaveBeenCalledTimes(1);
    expect(f.kv.get(outcomeKey(P.pointer, 'riders', 'c'))).toEqual({ at: 600_000, snapshot: { memory: '1' } });
});
it('a warm flush lists only the project pending set and its batches', async () => {
    const f = outcomeFixture();
    for (let i = 0; i < 5; i++) { await f.submit('d', { summary: 'old ' + i }); }
    f.at(600000);
    await f.flush();
    f.a.kvList.mockClear();
    await f.submit('d', { summary: 'new' });
    f.at(660000);
    await f.flush();
    expect(new Set(f.a.kvList.mock.calls.map(([p]) => p))).toEqual(new Set([outcomeKey(P.pending, 'p') + '/', outcomeKey(P.intent, 'p') + '/']));
});
it('rearm follows the earliest due record and a batch backoff; an empty set arms nothing', async () => {
    const f = outcomeFixture();
    await f.d.rearm('p','c',async()=>false,async()=>false);
    expect(f.schedule).not.toHaveBeenCalled();
    f.at(5000);
    await f.submit('d');
    f.at(10000);
    await f.d.rearm('p','c',async()=>false,async()=>false);
    expect(f.schedule).toHaveBeenLastCalledWith('p', COORDINATOR_CADENCE.routineAge - 5000);
    f.at(605000);
    f.once.send.mockRejectedValueOnce(notSent());
    await f.flush();
    await f.d.rearm('p','c',async()=>false,async()=>false);
    expect(f.schedule).toHaveBeenLastCalledWith('p', 300_000);
});
it('ended work without a report gets one hidden reminder; an ignored reminder stays pull-only; wakes get none', async () => {
    const f = outcomeFixture();
    f.host.active = undefined;
    f.host.latestWork = { id: 't', kind: 'work', seq: 1, running: false, endedAt: 10 };
    await f.d.observe('p', 'd');
    await f.d.observe('p', 'd');
    expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(1);
    f.host.latest = { id: 'r', kind: 'reminder', seq: 3, running: false, logicalTurn: 't' };
    await f.d.observe('p', 'd');
    expect((await f.o.latestWorkOutcome('p', 'd')).reminder?.state).toBe('ignored');
    f.host.latestWork = undefined;
    f.host.latest = { id: 'wake', kind: 'wake', seq: 4, running: false };
    await f.d.observe('p', 'd');
    expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(1);
    expect(f.sent).toEqual([]);
});
it('pause, a native error and turns before adoption get no reminder; policy failure sends nothing', async () => {
    const f = outcomeFixture();
    await f.o.submit({ projectId: 'p', threadId: 'd', turnId: 't' }, { projectId: 'p', threadId: 'd', parentId: 'c' }, { action: 'pause', summary: 'waiting' }, async () => {});
    f.host.active = undefined;
    f.host.latestWork = { id: 't', kind: 'work', seq: 1, running: false };
    await f.d.observe('p', 'd');
    f.threads.h!.status = 'error';
    await f.d.observe('p', 'h');
    expect((await f.o.latestWorkOutcome('p', 'h')).reminder?.state).toBe('failed');
    f.host.latestWork = { id: 'old', kind: 'work', seq: 1, running: false };
    f.host.seq = 2;
    await f.d.seed('h2');
    await f.d.observe('p', 'h2');
    expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();
});
it('seed adopts an existing child once and only after native notifications are off', async () => {
    const f = outcomeFixture();
    f.a.ensureOutcomePolicy.mockResolvedValueOnce(false);
    await f.d.seed('d');
    expect(f.kv.get(outcomeKey(P.migration, 'cutover', 'd'))).toBeUndefined();
    await f.d.seed('d');
    await f.d.seed('d');
    expect(f.a.ensureOutcomePolicy).toHaveBeenCalledTimes(2);
    expect(f.kv.get(outcomeKey(P.migration, 'cutover', 'd'))).toEqual({ seq: 1, runningTurn: 't' });
});
it('F2 native leaf outcomes remain readable without waking the direction', async () => {
 const f=outcomeFixture(); Object.assign(f.a,{usesNativeChildNotice:async(id:string)=>id==='h'});
 const id=await f.submit('h');f.at(600000);await f.flush();await f.flush();
 expect(await f.o.readOutcome('p',id)).toMatchObject({summary:'ok'});expect(f.sent).toEqual([]);
});
it('F2 native leaves never receive an outcome self-reminder',async()=>{
 const f=outcomeFixture();Object.assign(f.a,{usesNativeChildNotice:async()=>true});
 f.host.latestWork!.running=false;await f.d.observe('p','h');expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();
});

it('C3 captures final once, falls back after ignored reminder, survives restart and accepts later explicit report',async()=>{
 const f=outcomeFixture();f.a.idleSignals.mockResolvedValue({pending:false,queuedWork:'none',backgroundRunning:false} as never);
 f.host.active=undefined;f.host.latestWork!.running=false;
 await f.d.observe('p','d','final result');
 await f.d.observe('p','d','replacement');
 expect((await f.o.latestWorkOutcome('p','d')).reminder).toMatchObject({lastText:'final result',state:'accepted'});
 expect(f.pending()).toHaveLength(0);
 f.host.latest={id:'r',kind:'reminder',seq:2,running:false,logicalTurn:'t'};
 await f.d.observe('p','d','reminder text');await f.d.observe('p','d');
 const {OutcomeDelivery}=await import('./outcome-delivery');
 const restarted=new OutcomeDelivery(f.o,f.a as never,f.service,()=>0,f.schedule,f.riders);
 await restarted.observe('p','d');
 const state=await f.o.latestWorkOutcome('p','d');
 expect(state).toMatchObject({state:'outcome',outcome:{kind:'result',turnId:'t',summary:"Automatic report from the thread's last message (unverified, not a checked result, may not be this turn's output): final result",evidence:[],implications:[]},reminder:{state:'reported'}});
 expect(f.pending()).toHaveLength(1);expect(state.outcome?.provenance).toBeUndefined();
 f.at(600000);await f.flush();await f.flush();expect(f.sent).toHaveLength(1);
 f.host.active={id:'r',kind:'reminder',seq:2,running:true,logicalTurn:'t'};
 const explicit=await f.o.submit({projectId:'p',threadId:'d',turnId:'r'},{projectId:'p',threadId:'d',parentId:'c'},{kind:'result',summary:'checked result'},async()=>{});
 expect(explicit.outcomeId).not.toBe(state.outcome?.outcomeId);
 f.at(1200000);await f.flush();expect(f.sent).toHaveLength(2);
});

it('an ended reminder turn still counts when a later hidden turn became the latest one, so the fallback report is not lost',async()=>{
 const f=outcomeFixture();f.a.idleSignals.mockResolvedValue({pending:false,queuedWork:'none',backgroundRunning:false} as never);
 f.host.active=undefined;f.host.latestWork!.running=false;
 await f.d.observe('p','d','final result');
 // The reminder turn ran and ended; a helper-result service turn then ran before the next observation.
 f.host.turns=[{id:'r',kind:'reminder',seq:2,running:false,logicalTurn:'t'},{id:'x',kind:'internal',seq:3,running:false}];
 f.host.latest=f.host.turns[1];
 await f.d.observe('p','d');await f.d.observe('p','d');
 expect(await f.o.latestWorkOutcome('p','d')).toMatchObject({state:'outcome',outcome:{kind:'result',turnId:'t'},reminder:{state:'reported'}});
 expect(f.pending()).toHaveLength(1);
});

async function ignoredReminder(text: string | null = 'work product') {
 const f=outcomeFixture();
 f.a.idleSignals.mockResolvedValue({pending:false,queuedWork:'none',backgroundRunning:false} as never);
 f.host.active=undefined;f.host.latestWork!.running=false;
 await f.d.observe('p','d',text);
 f.host.latest={id:'r',kind:'reminder',seq:2,running:false,logicalTurn:'t'};
 return f;
}

it.each([1799,1800,1801,5000])('C3 captures %i characters once with a cut marker only above 1800',async length=>{
 const text='x'.repeat(length),f=await ignoredReminder(text);
 const captured=(await f.o.latestWorkOutcome('p','d')).reminder?.lastText;
 expect(captured).toBe(length>1800?text.slice(0,1793)+'… [cut]':text);
 expect(captured!.length).toBeLessThanOrEqual(1800);
 await f.d.observe('p','d');
 const state=await f.o.latestWorkOutcome('p','d');
 expect(state.outcome!.summary).toBe("Automatic report from the thread's last message (unverified, not a checked result, may not be this turn's output): "+captured);
 expect(state.outcome!.summary.length).toBeLessThanOrEqual(2000);
});
it('C3 preserves short final text exactly and stores no whitespace-only capture',async()=>{
 const f=await ignoredReminder('  useful text  ');
 expect((await f.o.latestWorkOutcome('p','d')).reminder?.lastText).toBe('  useful text  ');
 const empty=await ignoredReminder('   ');await empty.d.observe('p','d');
 expect((await empty.o.latestWorkOutcome('p','d')).reminder?.lastText).toBeUndefined();
 expect(empty.pending()).toEqual([]);
});
it.each(['pending','queued','background','unknown-queue'])('C3 %s backlog waits and a later idle observation reports once',async condition=>{
 const f=await ignoredReminder();
 f.a.idleSignals.mockResolvedValue({pending:condition==='pending',queuedWork:condition==='queued'?'waiting':condition==='unknown-queue'?undefined:'none',backgroundRunning:condition==='background'} as never);
 await f.d.observe('p','d');expect(f.pending()).toEqual([]);
 expect((await f.o.latestWorkOutcome('p','d')).reminder?.state).toBe('ignored');
 f.a.idleSignals.mockResolvedValue({pending:false,queuedWork:'none',backgroundRunning:false} as never);
 await f.d.observe('p','d');await f.d.observe('p','d');expect(f.pending()).toHaveLength(1);
 f.at(600000);await f.flush();expect(f.sent).toHaveLength(1);
});
it.each(['resolved','archived','error','native','no-parent','missing','no-text','old-reminder'])('C3 excludes %s child from fallback',async condition=>{
 const f=await ignoredReminder(condition==='no-text'?null:'work product');
 if(condition==='resolved')f.meta.d!.resolved=true;
 if(condition==='archived')f.threads.d!.archivedAt=1;
 if(condition==='error')f.threads.d!.status='error';
 if(condition==='native')Object.assign(f.a,{usesNativeChildNotice:async()=>true});
 if(condition==='no-parent')f.threads.d!.parentThreadId=null;
 if(condition==='missing')delete f.threads.d;
 if(condition==='old-reminder'){
  const key=f.o.reminderKey('d','t'),r=f.kv.get(key) as Record<string,unknown>;
  delete r.lastText;f.kv.set(key,r);
 }
 await f.d.observe('p','d');await f.d.observe('p','d');expect(f.pending()).toEqual([]);
 f.at(600000);await f.flush();expect(f.sent).toEqual([]);
});
it.each(['wake','internal'] as const)('C3 later %s turn running or ended blocks stale ignored reminder',async kind=>{
 for(const running of [true,false]){
  const f=await ignoredReminder();
  f.a.idleSignals.mockResolvedValueOnce({pending:true} as never);
  await f.d.observe('p','d');
  expect((await f.o.latestWorkOutcome('p','d')).reminder?.state).toBe('ignored');
  f.host.latest={id:'later',kind,seq:3,running};
  f.host.active=running?f.host.latest:undefined;
  await f.d.observe('p','d');expect(f.pending()).toEqual([]);
 }
});
it('C3 active host turn blocks fallback even while latest still names the ignored reminder',async()=>{
 const f=await ignoredReminder();f.host.active={id:'later',kind:'internal',seq:3,running:true};
 await f.d.observe('p','d');expect(f.pending()).toEqual([]);
});
it.each(['before','after'] as const)('C3 explicit outcome %s reminder wins without fallback',async when=>{
 const f=outcomeFixture();f.a.idleSignals.mockResolvedValue({pending:false,queuedWork:'none',backgroundRunning:false} as never);
 if(when==='before')await f.submit();
 f.host.latestWork!.running=false;await f.d.observe('p','d','work product');
 f.host.latest={id:'r',kind:'reminder',seq:2,running:false,logicalTurn:'t'};
 if(when==='after')await f.submit();
 await f.d.observe('p','d');
 expect(f.pending()).toHaveLength(1);expect(f.pending()[0]).not.toContain('final-message');
 f.at(600000);await f.flush();expect(f.sent).toHaveLength(1);
});
it.each(['before','after'] as const)('C3 pause %s reminder suppresses fallback',async when=>{
 const f=outcomeFixture();f.a.idleSignals.mockResolvedValue({pending:false,queuedWork:'none',backgroundRunning:false} as never);
 const pause=()=>f.o.submit({projectId:'p',threadId:'d',turnId:'t'},{projectId:'p',threadId:'d',parentId:'c'},{action:'pause',summary:'waiting'},async()=>{});
 if(when==='before')await pause();
 f.host.latestWork!.running=false;await f.d.observe('p','d','work product');
 f.host.latest={id:'r',kind:'reminder',seq:2,running:false,logicalTurn:'t'};
 if(when==='after')await pause();
 await f.d.observe('p','d');expect(f.pending()).toEqual([]);
 expect((await f.o.latestWorkOutcome('p','d')).reminder?.state).toBe('paused');
});

it('C3 repairs a crash after fallback insert without recreating or redelivering the record',async()=>{
 const f=await ignoredReminder(),key=f.o.reminderKey('d','t');
 const write=f.a.kvSet.getMockImplementation()!;
 f.a.kvSet.mockImplementation(async(k,v)=>{
  if(k===key&&(v as {state:string}).state==='reported')throw Error('crash after insert');
  return write(k,v);
 });
 await expect(f.d.observe('p','d')).rejects.toThrow('crash after insert');
 expect(f.pending()).toHaveLength(1);
 f.a.kvSet.mockImplementation(write);await f.d.observe('p','d');
 expect((await f.o.latestWorkOutcome('p','d')).reminder?.state).toBe('reported');
 expect(f.pending()).toHaveLength(1);f.at(600000);await f.flush();await f.flush();expect(f.sent).toHaveLength(1);
});

it('C3 backfill uses the same single capture cut and preserves the complete bounded summary',async()=>{
 const f=await ignoredReminder(null),text='z'.repeat(5000);
 await f.d.observe('p','d',text);
 const state=await f.o.latestWorkOutcome('p','d');
 expect(state.reminder?.lastText).toBe(text.slice(0,1793)+'… [cut]');
 expect(state.reminder?.lastText?.length).toBe(1800);
 expect(state.outcome?.summary).toBe("Automatic report from the thread's last message (unverified, not a checked result, may not be this turn's output): "+state.reminder!.lastText);
 expect(state.outcome!.summary.length).toBeLessThanOrEqual(2000);
 await f.d.observe('p','d','replacement');expect(f.pending()).toHaveLength(1);
});
it.each(['paused','reported'] as const)('C3 %s reminder never backfills lastText',async state=>{
 const f=await ignoredReminder(null),key=f.o.reminderKey('d','t');
 f.kv.set(key,{...f.kv.get(key) as object,state});
 await f.d.observe('p','d','late text');
 expect((await f.o.latestWorkOutcome('p','d')).reminder).toMatchObject({state});
 expect((await f.o.latestWorkOutcome('p','d')).reminder?.lastText).toBeUndefined();
 expect(f.pending()).toEqual([]);
});
it.each(['absent','wrong-logical-turn','running-reminder'])('C3 %s latest turn cannot authorize fallback',async condition=>{
 const f=await ignoredReminder();
 f.a.idleSignals.mockResolvedValueOnce({pending:true} as never);await f.d.observe('p','d');
 if(condition==='absent')f.host.latest=undefined;
 if(condition==='wrong-logical-turn')f.host.latest!.logicalTurn='other';
 if(condition==='running-reminder')f.host.latest!.running=true;
 await f.d.observe('p','d');expect(f.pending()).toEqual([]);
});

it('C6 repeated dispatch with an accepted receipt repairs finalization without sending again',async()=>{
    const f=outcomeFixture(),id=await f.submit();await f.flush();f.at(600000);
    const set=f.a.kvSet.getMockImplementation()!;
    let crash=true;
    f.a.kvSet.mockImplementation(async(key,value)=>{
        if(crash&&key.startsWith(P.undecided)){crash=false;throw Error('crash before marker');}
        await set(key,value);
    });
    await expect(f.flush()).rejects.toThrow('crash before marker');
    expect(f.receipt(id)?.state).toBe('accepted');expect(f.pending()).toContain(id);
    const sent=f.sent.length;
    await f.flush();await f.flush();
    expect(f.sent).toHaveLength(sent);expect(f.pending()).toEqual([]);
    expect([...f.kv.keys()].filter(k=>k.startsWith(P.undecided))).toHaveLength(1);
});

it('a coordinator envelope carries the hidden-turn line; a helper envelope does not', async () => {
  const f = outcomeFixture();
  await f.submit('d', { kind: 'failure' });
  f.at(COORDINATOR_CADENCE.fast); await f.flush();
  expect(f.sent[0]).toMatchObject({ target: 'c', envelope: { version: 1, ownerVisibility: OWNER_VISIBILITY } });
  expect(OWNER_VISIBILITY).toContain('wprojects_post');
  await f.submit('h');
  f.at(COORDINATOR_CADENCE.fast + 60_000); await f.flush();
  expect(f.sent[1]).toMatchObject({ target: 'd' });
  expect(f.sent[1]!.envelope).not.toHaveProperty('ownerVisibility');
});

it('a batch frozen before the field existed, or with it, validates without a diagnostic', async () => {
  const f = outcomeFixture();
  await f.submit('d', { kind: 'failure' });
  f.at(COORDINATOR_CADENCE.fast); f.once.send.mockRejectedValueOnce(lost()); await f.flush();
  const key = [...f.kv.keys()].find(k => k.startsWith(P.intent))!, batch = f.kv.get(key) as { payload: string };
  expect(JSON.parse(batch.payload)).toHaveProperty('ownerVisibility', OWNER_VISIBILITY);
  const withField: ReaderDiagnostic[] = [];
  await f.d.snapshot('p', withField);
  expect(withField.filter(d => d.reader === 'delivery')).toEqual([]);
  const { ownerVisibility: _gone, ...old } = JSON.parse(batch.payload);
  f.kv.set(key, { ...batch, payload: JSON.stringify(old) });
  const withoutField: ReaderDiagnostic[] = [];
  await f.d.snapshot('p', withoutField);
  expect(withoutField.filter(d => d.reader === 'delivery')).toEqual([]);
  expect(f.batches()).toHaveLength(1);
});

