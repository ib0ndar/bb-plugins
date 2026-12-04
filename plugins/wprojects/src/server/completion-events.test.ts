import { describe, expect, it, vi } from 'vitest';
import { CompletionEvents, EVENT_TYPES, type CompletionEvent, type CompletionHost } from './completion-events';
import { parseCompletionEnvelope, providerFacts, type ProviderFacts } from '../types';
import type { OnceDelivery, OnceDeliveryResult } from './once-delivery-port';

const facts: ProviderFacts = { signalsBackgroundSettle: true, resumesOnBackgroundSettle: false, signalsCompaction: true };
function fixture(store = new Map<string, unknown>()) {
  const journal: CompletionEvent[] = [];
  let active = false;
  const deliver = vi.fn<OnceDelivery['deliver']>().mockResolvedValue('accepted');
  const host: CompletionHost = {
    get: async key => store.get(key), set: vi.fn(async (key, value) => { store.set(key, structuredClone(value)); }),
    latest: async () => journal.at(-1)?.seq ?? 0,
    events: async (_id, after, types, limit) => journal.filter(e => e.seq > after && types.includes(e.type)).slice(0, limit),
    running: async () => active, consumed: async (_id, e) => journal.some(x => x.seq > e.seq && x.turnId === e.turnId && x.consumesItemId === e.item?.id),
    diagnostic: vi.fn(),
  };
  const thread = { id: 't', projectId: 'p', providerId: 'fake' };
  const create = (rows: Readonly<Record<string, ProviderFacts>> = { fake: facts }) => new CompletionEvents(host, { deliver }, rows, () => 100);
  return { store, journal, deliver, host, thread, create, active: (value: boolean) => { active = value; } };
}
const settle = (seq: number, item = {}, type = 'item/backgroundTask/completed'): CompletionEvent => ({ seq, type, at: 50, turnId: 'turn1', item: { id: 'i' + seq, taskStatus: 'completed', taskType: 'local_bash', ...item } });
async function started() { const f = fixture(); const service = f.create(); await service.activate([f.thread]); return { ...f, service }; }

describe('completion journal', () => {
  // R4: outcome recovery follows terminal thread events (JournalEvents); this journal only delivers
  // completions and context epochs, so its host port has no reconcile and turn ends are not read.
  it('reads only completion and context types, never turn ends, and has no recovery port', async () => {
    const f = await started(), events = vi.spyOn(f.host, 'events');
    f.journal.push({ seq: 1, type: 'turn/completed', at: 1 });
    await f.service.notify(f.thread);
    expect(events.mock.calls.every(([, , types]) => !types.includes('turn/completed'))).toBe(true);
    expect('reconcile' in f.host).toBe(false);
    expect(f.store.get('route-event:t')).toMatchObject({ seq: 0 });
  });
  it('persists a cursor once per bounded page and excludes unused item/turn completions', async () => {
    const f = await started(); vi.mocked(f.host.set).mockClear();
    for (let n = 1; n <= 205; n++) f.journal.push(settle(n));
    await f.service.notify(f.thread);
    expect(f.host.set).toHaveBeenCalledTimes(3);
    expect(vi.mocked(f.host.set).mock.calls.map(([, c]) => (c as { seq: number }).seq)).toEqual([100, 200, 205]);
    expect(EVENT_TYPES).not.toContain('item/completed'); expect(EVENT_TYPES).not.toContain('turn/completed');
  });
  it('a failed completion journal read rejects and keeps the cursor', async () => {
    const f = await started();
    f.host.events = async () => { throw new Error('journal failed'); };
    await expect(f.service.notify(f.thread)).rejects.toThrow('journal failed');
    expect(f.store.get('route-event:t')).toMatchObject({ seq: 0 });
  });
  it('persists the processed page prefix before holding a later settle', async () => {
    const f = await started(); vi.mocked(f.host.set).mockClear(); f.active(true);
    f.journal.push(settle(1, { taskStatus: 'stopped' }), settle(2));
    await f.service.notify(f.thread);
    expect(f.host.set).toHaveBeenCalledTimes(1);
    expect(f.store.get('route-event:t')).toMatchObject({ seq: 1, items: ['i1'] });
  });
  it('records first sight without replaying history and preserves it on restart', async () => {
    const f = fixture(); f.journal.push(settle(10)); await f.create().activate([f.thread]);
    expect(f.deliver).not.toHaveBeenCalled(); expect(f.store.get('route-event:t')).toMatchObject({ seq: 10, since: 100, epoch: 0 });
    f.journal.push(settle(11)); await f.create().activate([f.thread]); expect(f.deliver).toHaveBeenCalledTimes(1);
    await f.create().activate([f.thread]); expect(f.deliver).toHaveBeenCalledTimes(1);
  });
  it('replays a settled task on every managed thread with no open work and no timer', async () => {
    const f = await started(); f.journal.push(settle(2)); await f.create().activate([f.thread]);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.deliver.mock.calls[0]![0]).toMatchObject({ key: 'completion:t:i2', targetThreadId: 't', projectId: 'p', channel: 'service' });
    expect(parseCompletionEnvelope(JSON.parse(f.deliver.mock.calls[0]![0].payload))).toMatchObject({ schema: 'wprojects.completion/1', kind: 'command', itemId: 'i2', seq: 2 });
  });
  it('reads bounded filtered pages, handles coalescing and dedupes item identities', async () => {
    const f = await started(); for (let n = 1; n <= 205; n++) f.journal.push(settle(n));
    f.journal.push(settle(206, { id: 'i1' })); await f.service.notify(f.thread); expect(f.deliver).toHaveBeenCalledTimes(205);
    expect(EVENT_TYPES).toContain('turn/started'); expect(f.store.get('route-event:t')).toMatchObject({ seq: 206 });
  });
  it.each([{ foreground: true }, { skipTranscript: true }, { taskStatus: 'stopped' }, { taskStatus: 'killed' }])('skips %o', async item => {
    const f = await started(); f.journal.push(settle(1, item)); await f.service.notify(f.thread);
    expect(f.deliver).not.toHaveBeenCalled(); expect(f.store.get('route-event:t')).toMatchObject({ seq: 1 });
  });
  it('reconnect reconciliation of N stopped tasks does not start turns', async () => {
    const f = await started(); for (let n = 1; n < 8; n++) f.journal.push(settle(n, { taskStatus: 'stopped' }));
    await f.service.notify(f.thread); expect(f.deliver).not.toHaveBeenCalled(); expect(f.store.get('route-event:t')).toMatchObject({ seq: 7 });
  });
  it.each([true, 'unknown'] as const)('does not synthesize delivery for resume %s', async resumesOnBackgroundSettle => {
    const f = fixture(); const s = f.create({ fake: { ...facts, resumesOnBackgroundSettle } }); await s.activate([f.thread]);
    f.journal.push(settle(1)); await s.notify(f.thread); expect(f.deliver).not.toHaveBeenCalled();
  });
  it('reports unknown providers unavailable', async () => {
    const f = fixture(); const s = f.create({}); await s.activate([f.thread]); f.journal.push(settle(1)); await s.notify(f.thread);
    expect(await s.signal(f.thread)).toBe('unavailable'); expect(f.deliver).not.toHaveBeenCalled();
  });
  it('keeps every real provider delivery row disabled until its hold/retry liveness is proven', () => {
    expect(Object.keys(providerFacts).length).toBeGreaterThan(0);
    expect(Object.entries(providerFacts).filter(([, row]) => row.signalsBackgroundSettle === true && row.resumesOnBackgroundSettle === false)).toEqual([]);
  });
  it('holds without cursor advance, survives restart and sends once after idle', async () => {
    const f = await started(); f.active(true); f.journal.push(settle(1)); await f.service.notify(f.thread);
    expect(f.store.get('route-event:t')).toMatchObject({ seq: 0 }); const s = f.create(); await s.activate([f.thread]); expect(f.deliver).not.toHaveBeenCalled();
    f.active(false); f.journal.push({ seq: 2, type: 'turn/completed', at: 60 }); await s.notify(f.thread); await s.notify(f.thread);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });
  it('does not send a result consumed by the settling turn while plugin was down', async () => {
    const f = await started(); f.active(true); f.journal.push(settle(1)); await f.service.notify(f.thread);
    f.journal.push({ seq: 2, type: 'item/completed', at: 60, turnId: 'turn1', consumesItemId: 'i1' }); f.active(false);
    await f.create().activate([f.thread]); expect(f.deliver).not.toHaveBeenCalled(); expect(f.store.get('route-event:t')).toMatchObject({ seq: 1 });
  });
  it.each(['deferred', 'failed'] as OnceDeliveryResult[])('keeps %s pending and retries with the identical key', async result => {
    const f = await started(); f.deliver.mockResolvedValueOnce(result); f.journal.push(settle(1)); await f.service.notify(f.thread);
    expect(f.store.get('route-event:t')).toMatchObject({ seq: 0 }); expect(f.host.diagnostic).toHaveBeenCalled();
    await f.service.notify(f.thread); expect(f.deliver).toHaveBeenCalledTimes(2); expect(f.deliver.mock.calls[1]).toEqual(f.deliver.mock.calls[0]);
    await f.service.notify(f.thread); expect(f.deliver).toHaveBeenCalledTimes(2);
  });
  it('delivers provider-native agents and workflows through the same port', async () => {
    const f = await started(); f.journal.push(settle(1, { status: 'completed' }, 'item/delegation/completed'), settle(2, { taskType: 'local_workflow' }));
    await f.service.notify(f.thread); expect(f.deliver.mock.calls.map(([x]) => JSON.parse(x.payload).kind)).toEqual(['agent', 'workflow']);
  });
  it('does not touch legacy routing values or the garbage collector marker', async () => {
    const f = fixture(new Map([['route-outbox:x', { old: ['keep'] }]])); const before = JSON.stringify(f.store.get('route-outbox:x'));
    await f.create().activate([f.thread]); expect(JSON.stringify(f.store.get('route-outbox:x'))).toBe(before);
    expect([...f.store.keys()]).toEqual(['route-outbox:x', 'route-event:t']);
  });
});

describe('context epochs', () => {
  it('persists a mixed context page once before publishing its epochs', async () => {
    const f = await started(); vi.mocked(f.host.set).mockClear();
    const observed: unknown[] = [];
    const handler = vi.fn(() => { observed.push(structuredClone(f.store.get('route-event:t'))); });
    f.service.onContextChanged(handler);
    f.journal.push({ seq: 1, type: 'thread/compacted', at: 1 }, { seq: 2, type: 'thread/context/cleared', at: 2 }, settle(3));
    await f.service.notify(f.thread);
    expect(f.host.set).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls).toHaveLength(2);
    expect(observed).toEqual([expect.objectContaining({ seq: 3, epoch: 2 }), expect.objectContaining({ seq: 3, epoch: 2 })]);
  });
  it('counts compaction and foreign clear once and sends no turn', async () => {
    const f = await started(); const handler = vi.fn(); f.service.onContextChanged(handler);
    f.journal.push({ seq: 1, type: 'thread/compacted', at: 1 }, { seq: 2, type: 'thread/context/cleared', at: 2 });
    await f.service.notify(f.thread); await f.service.notify(f.thread);
    expect(handler.mock.calls.map(([e]) => e.epoch)).toEqual([1, 2]); expect(f.deliver).not.toHaveBeenCalled();
  });
  it('counts plugin clear and its echo once', async () => {
    const f = await started(); const handler = vi.fn(); f.service.onContextChanged(handler);
    await f.service.clear(f.thread.id, async () => { f.journal.push({ seq: 1, type: 'thread/context/cleared', at: 1 }); });
    await f.service.notify(f.thread); expect(handler).toHaveBeenCalledTimes(1); expect(f.store.get('route-event:t')).toMatchObject({ epoch: 1 });
  });
  it('rolls back a failed SDK clear', async () => {
    const f = await started(); const handler = vi.fn(); f.service.onContextChanged(handler);
    await expect(f.service.clear('t', async () => { throw new Error('failure'); })).rejects.toThrow('failure');
    expect(f.store.get('route-event:t')).toMatchObject({ epoch: 0 }); expect(handler).not.toHaveBeenCalled();
  });
  it('expires missing echo at the next turn and counts a later foreign clear', async () => {
    const f = await started(); await f.service.clear('t', async () => {});
    f.journal.push({ seq: 1, type: 'turn/started', at: 1 }, { seq: 2, type: 'thread/context/cleared', at: 2 });
    await f.service.notify(f.thread); expect(f.store.get('route-event:t')).toMatchObject({ epoch: 2 });
  });
});

it('same-key retry after a lost cursor write does not double-send through the shared port', async () => {
  const f = await started(), accepted = new Set<string>(); let sends = 0;
  f.deliver.mockImplementation(async input => { if (!accepted.has(input.key)) { accepted.add(input.key); sends++; } return 'accepted'; });
  const set = f.host.set;
  f.host.set = async (key, value) => { if ((value as { seq?: number }).seq === 1) { f.host.set = set; throw new Error('lost cursor receipt'); } await set(key, value); };
  f.journal.push(settle(1)); await expect(f.service.notify(f.thread)).rejects.toThrow('lost cursor receipt');
  await f.create().activate([f.thread]); expect(sends).toBe(1); expect(f.deliver).toHaveBeenCalledTimes(2);
});
it('rejects malformed completion envelopes at the single parser', () => {
  const value = { schema: 'wprojects.completion/1', kind: 'command', itemId: 'i', status: 'completed', settledAt: 1, seq: 1 };
  expect(parseCompletionEnvelope(value)).toEqual(value);
  for (const patch of [{ kind: {} }, { itemId: '' }, { status: 'stopped' }, { seq: -1 }, { exitCode: 1.5 }, { label: 42 }]) expect(() => parseCompletionEnvelope({ ...value, ...patch })).toThrow();
});

it('unload drains the current journal page and prevents queued drains',async()=>{
 const f=await started();
 let entered!:()=>void, release!:()=>void;
 const ready=new Promise<void>(r=>{entered=r;}), gate=new Promise<void>(r=>{release=r;});
 const events=vi.spyOn(f.host,'events').mockImplementationOnce(async()=>{entered();await gate;return [{seq:1,type:'turn/completed',at:1}];});
 const first=f.service.notify(f.thread);await ready;
 const queued=f.service.notify(f.thread);f.service.close();let done=false;
 const stop=f.service.drainPending().then(()=>{done=true;});await Promise.resolve();expect(done).toBe(false);
 release();await Promise.all([first,queued,stop]);expect(events).toHaveBeenCalledTimes(1);
 expect(f.store.get('route-event:t')).toMatchObject({seq:1});
 await f.service.notify({...f.thread,id:'late'});expect(f.store.has('route-event:late')).toBe(false);
});
