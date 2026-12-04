import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import { BrainStore } from './brain';
import { modelsProtocol } from './catalog-contract-fixture';
import { OUTCOME_PREFIXES as P, type OutcomeRecord } from './outcomes';
import { withToolDeadline } from './tool-deadline';
import { transitionKey } from './coordinator';
import type { SchedulingEvent } from './operation-scheduler';
import { KV_KEYS, TOOL_NAMES, type ServerAdapter, type ThreadInfo } from '../types';

const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] }); vi.setSystemTime(1_000_000); });
afterEach(async () => { for (const job of cleanup.splice(0)) await job(); vi.useRealTimers(); });
const latch = () => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
};

/** Real Protocol/Router/OperationScheduler; all host effects remain in memory. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-admission-'));
  const kv = new Map<string, unknown>(), metadata = new Map<string, Record<string, unknown>>();
  const row = (id: string, parentThreadId: string | null): ThreadInfo => ({ id, parentThreadId, projectId: 'proj_queue', title: id,
    providerId: 'codex', model: 'gpt-6.1-sol', permissionMode: 'full', status: 'idle', environmentId: null, turn: 1 });
  const rows = new Map([['c', row('c', null)], ['d', row('d', 'c')], ['h', row('h', 'd')], ['d2', row('d2', 'c')]]);
  const sent: string[] = [], holds: string[] = [];
  let created = 0;
  const a = {
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(key => key.startsWith(prefix))),
    kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))),
    kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
    kvDelete: vi.fn(async (key: string) => { kv.delete(key); }),
    getThread: vi.fn(async (id: string) => rows.has(id) ? { ...rows.get(id)! } : null),
    getMetadata: vi.fn(async (id: string) => ({ projectChild: id !== 'c', coordinatorThreadId: 'c',
      ...(id === 'h' ? { directionThreadId: 'd', parentRole: 'direction' } : {}), ...metadata.get(id) })),
    isDescendant: vi.fn(async (id: string, parent: string) => { for (let p = rows.get(id)?.parentThreadId; p; p = rows.get(p)?.parentThreadId) if (p === parent) return true; return false; }),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await a.getMetadata(id)])))),
    listChildren: vi.fn(async () => []), threadGraph: vi.fn(async () => [...rows.values()]),
    idleSignals: vi.fn(async () => ({ pending: false, busy: false })), pendingRequests: vi.fn(async () => []), recentInputs: vi.fn(async () => []),
    outcomeHost: vi.fn(async () => ({ seq: 1, active: { id: 't', kind: 'work', seq: 1, running: true }, latestWork: { id: 't', kind: 'work', seq: 1, running: true } })),
    ensureOutcomePolicy: vi.fn(async () => true), usesNativeChildNotice: vi.fn(async () => false),
    providerCatalog: vi.fn(async () => [{ id: 'codex', available: true, state: "ready", permissionModes: ['full'], serviceTiers: [{id:'fast',label:'Fast'}], models: [{ model: 'gpt-6.1-sol', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }]),
    spawnChild: vi.fn(async () => { const child = row(`spawn-${++created}`, 'c'); rows.set(child.id, child); return child; }),
    patchMetadata: vi.fn(async () => {}), publishStateChanged: vi.fn(), applyChatPolicy: vi.fn(async () => true),
    sendOutcomeReminder: vi.fn(async () => ({ delivery: 'sent' as const })),
    sendUserMessage: vi.fn(async (_to: string, text: string) => { sent.push(text); return { delivery: 'sent' as const }; }),
    onceDelivery: { sequence: vi.fn(async () => 0), probe: vi.fn(async () => ({ state: 'absent' as const })),
      send: vi.fn(async (state: {payload?: string}, before: () => Promise<void>) => { await before(); sent.push(state.payload!); return {}; }) },
    deliveryLog: vi.fn(),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, a); await brain.init(); await brain.enable('proj_queue', { providerId: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
  const config = await brain.read('proj_queue'); config.coordinatorThreadId = 'c'; config.caps = { maxSpawns: 10 }; await brain.save(config);
  const p = modelsProtocol(a, brain, async () => null, () => Date.now(), error => holds.push(String(error)));
  a.workOutcomes = p.router.outcomes;
  await writeFile(p.profiles.file('proj_queue'), JSON.stringify({ version: 1, default: 'general', presets: [], minted: {}, profiles: [{ id: 'general', name: 'General', recommendedUse: 'Tests', providerId: 'codex', model: 'gpt-6.1-sol', serviceTier:'fast', permissionMode: 'full', effort: {min:'high',default:'high',max:'high'}, enabled:true,fallback:[],autoFallback:false,explicitOnly:false }] }));
  const events: (SchedulingEvent & {at:number})[] = [];
  const scheduler = (p as unknown as {scheduler:{observe:(event:SchedulingEvent)=>void}}).scheduler, observe = scheduler.observe;
  // Tests wait on scheduler facts, never on wall-clock time: each observed event re-checks the pending waits.
  const waits = new Set<() => void>();
  scheduler.observe = event => { events.push({...event,at:Date.now()}); observe(event); for (const check of [...waits]) check(); };
  const until = (done: () => boolean) => new Promise<void>(resolve => {
    const check = () => { if (done()) { waits.delete(check); resolve(); } };
    waits.add(check); check();
  });
  const ctx = (threadId: string) => ({ projectId: 'proj_queue', threadId, turnId: 't' });
  cleanup.push(async () => { await p.dispose(); brain.dispose(); await rm(dir, { recursive: true, force: true }); });
  return { a, p, brain, kv, rows, metadata, sent, holds, events, ctx, until };
}

it.each([499,500,10_000])('logs admitted holds at the 500ms boundary (%s ms)',async ms=>{
 const f=await fixture();
 await f.p.write(['project:proj_queue'],async()=>{await vi.advanceTimersByTimeAsync(ms);},'stale-page','maintenance');
 const lines=vi.mocked(f.a.deliveryLog!).mock.calls.map(([line])=>line).filter(line=>line.startsWith('wprojects-hold '));
 expect(lines).toHaveLength(ms>=500?1:0);
 if(ms>=500)expect(JSON.parse(lines[0]!.slice('wprojects-hold '.length))).toEqual({label:'stale-page',keys:['project:proj_queue'],priority:'maintenance',waitMs:0,holdMs:ms,ownersAtWait:[]});
 expect(f.holds.filter(line=>line.includes('held the queue'))).toHaveLength(ms>=10_000?1:0);
});
it.each([499,500])('logs queue wait independently of hold and retains former owner labels (%s ms)',async ms=>{
 const f=await fixture(),g=latch(),began=latch();
 const first=f.p.write(['project:proj_queue'],async()=>{began.release();await g.promise;},'delivery-unit','maintenance');
 await began.promise;
 const next=f.p.write(['project:proj_queue'],async()=>{},'resolve');
 await vi.advanceTimersByTimeAsync(ms);g.release();await Promise.all([first,next]);
 const lines=vi.mocked(f.a.deliveryLog!).mock.calls.map(([line])=>line).filter(line=>line.startsWith('wprojects-hold ')).map(line=>JSON.parse(line.slice('wprojects-hold '.length)));
 const waiter=lines.find(line=>line.label==='resolve');
 if(ms<500)expect(lines).toEqual([]);
 else expect(waiter).toEqual({label:'resolve',keys:['project:proj_queue'],priority:'foreground',waitMs:ms,holdMs:0,ownersAtWait:[{jobId:1,label:'delivery-unit'}]});
});

it.each(['timer', 'maintain'].flatMap(entry => ['pending','body','receipt','batches','route','riders'].map(stage => [entry,stage] as const)))('admits BOTH managed spawn and outcome during slow %s/%s discovery', async (entry,stage) => {
  const f = await fixture();
  expect(await f.p.invoke(TOOL_NAMES.outcome, { kind: 'result', summary: 'helper done' }, f.ctx(stage==='riders'?'d':'h'))).toMatchObject({ ok: true });
  const began = latch(), unblock = latch(), read = vi.mocked(f.a.kvList).getMockImplementation()!;
  let delayed = false;
  vi.mocked(f.a.kvList).mockImplementation(async prefix => {
    if (!delayed && (stage==='pending'&&prefix.startsWith(P.pending)||stage==='batches'&&prefix.startsWith(P.intent))) { delayed = true; began.release(); await unblock.promise; }
    return read(prefix);
  });
  const get=vi.mocked(f.a.kvGet).getMockImplementation()!;
  vi.mocked(f.a.kvGet).mockImplementation(async key=>{
    if(!delayed&&(stage==='body'&&key.startsWith(P.record)||stage==='receipt'&&key.startsWith(P.delivery))){delayed=true;began.release();await unblock.promise;}
    return get(key);
  });
  // route() reads the source thread first; delay there (a resolved source is no longer read, DP5).
  const thread=vi.mocked(f.a.getThread).getMockImplementation()!;
  vi.mocked(f.a.getThread).mockImplementation(async id=>{
    if(stage==='route'&&id==='h'&&!delayed){delayed=true;began.release();await unblock.promise;}
    return thread(id);
  });
  const children=vi.mocked(f.a.listChildren).getMockImplementation()!;let listings=0;
  vi.mocked(f.a.listChildren).mockImplementation(async(...args)=>{
    if(stage==='riders'&&++listings===2&&!delayed){delayed=true;began.release();await unblock.promise;}
    return children(...args);
  });
  if (entry === 'timer') await vi.advanceTimersByTimeAsync(600_000);
  else vi.setSystemTime(Date.now()+600_000);
  const running = entry === 'maintain' ? f.p.router.maintain('proj_queue', false, []) : Promise.resolve();
  try {
    await began.promise;
    const spawn = withToolDeadline(TOOL_NAMES.spawn, f.ctx('c'), ctx => f.p.invoke(TOOL_NAMES.spawn, { role: 'builder', prompt: 'fixture' }, ctx));
    const outcome = withToolDeadline(TOOL_NAMES.outcome, f.ctx('d2'), ctx => f.p.invoke(TOOL_NAMES.outcome, { kind: 'result', summary: 'foreground report' }, ctx));
    const results = Promise.allSettled([spawn, outcome]);
    // Real FS profile reads settle before advancing the separate admission clock.
    await realDelay(100);
    await vi.advanceTimersByTimeAsync(2_100);
    const settled = await results;
    console.info('delivery admission', entry, stage, settled.map(r => r.status === 'rejected' ? String(r.reason) : r.value));
    expect(settled.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(settled.map(r => r.status === 'fulfilled' ? r.value : String(r.reason))).toEqual([
      expect.objectContaining({ ok: true, threadId: 'spawn-1' }), expect.objectContaining({ ok: true }),
    ]);
    expect(f.a.spawnChild).toHaveBeenCalledTimes(1);
    expect([...f.kv.entries()].filter(([key, value]) => key.startsWith(P.record) && (value as OutcomeRecord).summary === 'foreground report')).toHaveLength(1);
    expect(f.holds.filter(line => line.includes('held the queue'))).toEqual([]);
  } finally { unblock.release(); await running; await f.p.maintenance.drain(); await f.p.mutate('proj_queue', async () => {}); }
});

// A resolved source's result is delivered, not rejected (DP5), so 'resolved' is not a stale-authority change here.
it.each(['coordinator','disabled','transition','foreign','archived','reparented','owner','native-notice','owner-question','receipt'] as const)('rejects stale prepared authority after %s changes',async change=>{
  const f=await fixture();
  const submitted=await f.p.invoke(TOOL_NAMES.outcome,change==='owner-question'?{kind:'question',summary:'helper',question:'Owner choice?'}:{kind:'result',summary:'helper'},f.ctx('h')) as unknown as {outcomeId:string};
  vi.setSystemTime(Date.now()+600_000);
  const began=latch(),unblock=latch(),read=vi.mocked(f.a.getThread).getMockImplementation()!;let delayed=false;
  vi.mocked(f.a.getThread).mockImplementation(async id=>{
    const snapshot=await read(id);
    if(id==='h'&&!delayed){delayed=true;began.release();await unblock.promise;}
    return snapshot;
  });
  const flushing=f.p.router.flush('c');
  try{
    await began.promise;
    await f.p.mutate('proj_queue',async()=>{
      if(change==='coordinator'){const config=await f.brain.read('proj_queue',false);config.coordinatorThreadId='replacement';await f.brain.save(config);}
      if(change==='disabled')await f.brain.disable('proj_queue');
      if(change==='transition')await f.a.kvSet(transitionKey('proj_queue'),{state:'pending'});
      if(change==='foreign')f.rows.get('h')!.projectId='foreign';
      if(change==='archived')f.rows.get('h')!.archivedAt=Date.now();
      if(change==='reparented')f.rows.get('h')!.parentThreadId='d2';
      if(change==='owner')vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:id==='d',busy:false}));
      if(change==='native-notice')vi.mocked(f.a.usesNativeChildNotice!).mockResolvedValue(true);
      if(change==='owner-question')f.a.pendingOwnerPrompts=async()=>({coverage:'complete',cards:[],prompts:['Owner choice?']});
      if(change==='receipt')await f.p.router.outcomes.settle((await f.p.router.outcomes.record(submitted.outcomeId))!,{state:'accepted',at:Date.now()});
    });
  }finally{unblock.release();await flushing;}
  expect(f.sent).toEqual([]);
  expect(f.a.onceDelivery!.send).not.toHaveBeenCalled();
});

it('coalesces concurrent preparations and identical outcomes without duplicate sends',async()=>{
  const f=await fixture();
  const input={kind:'result',summary:'same result'};
  const result=await Promise.all([f.p.invoke(TOOL_NAMES.outcome,input,f.ctx('h')),f.p.invoke(TOOL_NAMES.outcome,input,f.ctx('h'))]);
  expect(result[0]).toEqual(result[1]);
  vi.setSystemTime(Date.now()+600_000);
  await Promise.all([f.p.router.flush('c'),f.p.router.flush('c')]);
  expect(f.a.onceDelivery!.send).toHaveBeenCalledTimes(1);
  expect([...f.kv.keys()].filter(key=>key.startsWith(P.record))).toHaveLength(1);
});

it('a new helper outcome invalidates preparation and cannot be overtaken by its direction',async()=>{
  const f=await fixture();
  await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'direction'},f.ctx('d'));
  vi.setSystemTime(Date.now()+600_000);
  const began=latch(),unblock=latch(),read=vi.mocked(f.a.getThread).getMockImplementation()!;let delayed=false;
  vi.mocked(f.a.getThread).mockImplementation(async id=>{const value=await read(id);if(id==='d'&&!delayed){delayed=true;began.release();await unblock.promise;}return value;});
  const flush=f.p.router.flush('c');
  try{await began.promise;expect(await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'new helper'},f.ctx('h'))).toMatchObject({ok:true});}
  finally{unblock.release();await flush;}
  expect(f.sent).toEqual([]);
  await f.p.router.flush('c');expect(f.sent).toEqual([]);
  vi.setSystemTime(Date.now()+600_000);await f.p.router.flush('c');
  expect(f.sent.map(payload=>(JSON.parse(payload) as {records:OutcomeRecord[]}).records.map(r=>r.threadId))).toEqual([['h'],['d']]);
});

it.each(['h','d'])('unrelated inserts cannot starve mature delivery from %s',async source=>{
  const f=await fixture();
  await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'old result'},f.ctx(source));
  vi.setSystemTime(Date.now()+600_000);
  const read=vi.mocked(f.a.kvList).getMockImplementation()!;let insert=false,round=0;
  vi.mocked(f.a.kvList).mockImplementation(async prefix=>{
    const keys=await read(prefix);
    if(insert&&prefix.startsWith(P.pending)){
      insert=false;
      await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:`unrelated-${++round}`},f.ctx('d2'));
    }
    return keys;
  });
  for(let i=0;i<5;i++){insert=true;await f.p.router.flush('c');vi.setSystemTime(Date.now()+600_000);}
  expect(round).toBe(5);
  const old=f.sent.flatMap(payload=>(JSON.parse(payload) as {records:OutcomeRecord[]}).records).filter(r=>r.summary==='old result');
  expect(old).toHaveLength(1);
});

it('a changed direction cannot starve an independent direction sharing its prepared chunk',async()=>{
  const f=await fixture();
  f.rows.set('h2',{...f.rows.get('h')!,id:'h2',parentThreadId:'d2'});
  f.metadata.set('h2',{directionThreadId:'d2',parentRole:'direction'});
  await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'independent'},f.ctx('d'));
  await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'changing'},f.ctx('d2'));
  vi.setSystemTime(Date.now()+600_000);
  const children=vi.mocked(f.a.listChildren).getMockImplementation()!;let insert=false,round=0;
  vi.mocked(f.a.listChildren).mockImplementation(async(...args)=>{
    if(args[0]==='c'&&insert){insert=false;await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:`late-helper-${++round}`},f.ctx('h2'));}
    return children(...args);
  });
  for(let i=0;i<5;i++){insert=true;await f.p.router.flush('c');vi.setSystemTime(Date.now()+600_000);}
  expect(round).toBe(5);
  const delivered=f.sent.flatMap(payload=>(JSON.parse(payload) as {records:OutcomeRecord[]}).records);
  expect(delivered.filter(r=>r.summary==='independent')).toHaveLength(1);
});

it('recovers a crash after native acceptance before receipt without a second send',async()=>{
  const f=await fixture();await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'helper'},f.ctx('h'));
  vi.setSystemTime(Date.now()+600_000);
  const set=vi.mocked(f.a.kvSet).getMockImplementation()!;let crash=true;
  vi.mocked(f.a.kvSet).mockImplementation(async(key,value)=>{if(crash&&key.startsWith(P.delivery)){crash=false;throw Error('crash before receipt');}return set(key,value);});
  await expect(f.p.router.flush('c')).rejects.toThrow('crash before receipt');
  expect(f.a.onceDelivery!.send).toHaveBeenCalledTimes(1);
  await f.p.router.flush('c');
  expect(f.a.onceDelivery!.send).toHaveBeenCalledTimes(1);
  expect([...f.kv.entries()].filter(([key,value])=>key.startsWith(P.delivery)&&(value as {state:string}).state==='accepted')).toHaveLength(1);
});

it('keeps a running commit owned while cancelled foreground waiters never run later',async()=>{
  const f=await fixture();
  await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'helper'},f.ctx('h'));
  vi.setSystemTime(Date.now()+600_000);
  const began=latch(),unblock=latch(),set=vi.mocked(f.a.kvSet).getMockImplementation()!;
  vi.mocked(f.a.kvSet).mockImplementation(async(key,value)=>{if(key.startsWith(P.intent)){began.release();await unblock.promise;}return set(key,value);});
  const flush=f.p.router.flush('c'),cancel=new AbortController();
  try{
    await began.promise;
    const ctx={...f.ctx('c'),signal:cancel.signal};
    const spawn=withToolDeadline(TOOL_NAMES.spawn,ctx,scoped=>f.p.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'cancel'},scoped));
    const outcome=withToolDeadline(TOOL_NAMES.spawn,ctx,scoped=>f.p.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'cancel too'},scoped));
    const results=Promise.allSettled([spawn,outcome]);
    // Both foreground waiters are queued behind the running commit once the scheduler reports their waits.
    const waiting=()=>f.events.filter(e=>e.phase==='wait'&&e.owners.length).length;
    await f.until(()=>waiting()>=2);
    expect(waiting()).toBe(2);
    cancel.abort(Error('native Stop'));
    expect((await results).map(r=>r.status)).toEqual(['rejected','rejected']);
    expect(f.a.spawnChild).not.toHaveBeenCalled();
  }finally{unblock.release();await flush;await f.p.mutate('proj_queue',async()=>{});}
  expect(f.a.spawnChild).not.toHaveBeenCalled();
  expect([...f.kv.values()].some(value=>(value as {summary?:string})?.summary==='cancelled')).toBe(false);
});

it('does no maintenance write after disposal while read preparation is suspended',async()=>{
  const f=await fixture();await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'helper'},f.ctx('h'));
  vi.setSystemTime(Date.now()+600_000);
  const began=latch(),unblock=latch(),read=vi.mocked(f.a.kvList).getMockImplementation()!;let delayed=false;
  vi.mocked(f.a.kvList).mockImplementation(async prefix=>{if(!delayed&&prefix.startsWith(P.pending)){delayed=true;began.release();await unblock.promise;}return read(prefix);});
  const flush=f.p.router.flush('c');await began.promise;
  await f.p.dispose();const writes=vi.mocked(f.a.kvSet).mock.calls.length;
  unblock.release();await expect(flush).resolves.toBeUndefined();
  expect(vi.mocked(f.a.kvSet).mock.calls).toHaveLength(writes);
  expect(f.sent).toEqual([]);
});

it.each(['owner','helper-work'].flatMap(change=>[false,true].map(frozen=>[change,frozen] as const)))('withdraws before send after late %s hold (frozen=%s), then delivers once',async(change,frozen)=>{
  const f=await fixture();
  const submitted=await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'direction ready'},f.ctx('d')) as unknown as {outcomeId:string};
  vi.setSystemTime(Date.now()+600_000);
  if(frozen){
    const set=vi.mocked(f.a.kvSet).getMockImplementation()!;let crash=true;
    vi.mocked(f.a.kvSet).mockImplementation(async(key,value)=>{
      await set(key,value);
      if(crash&&key.startsWith(P.intent)){crash=false;throw Error('crash after freeze');}
    });
    await expect(f.p.router.flush('c')).rejects.toThrow('crash after freeze');
    vi.mocked(f.a.kvSet).mockImplementation(set);
  }
  let held=false;
  vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:held&&change==='owner'&&id==='c',busy:held&&change==='helper-work'&&id==='h'}));
  vi.mocked(f.a.listChildren).mockImplementation(async()=>held&&change==='helper-work'?[f.rows.get('h')!]:[]);
  vi.mocked(f.a.onceDelivery!.send).mockImplementationOnce(async(state,before)=>{
    held=true;if(change==='helper-work')f.rows.get('h')!.status='active';
    await before();f.sent.push(state.payload!);return {};
  });
  await f.p.router.flush('c');
  expect(f.sent).toEqual([]);
  expect(await f.p.router.outcomes.receipt(submitted.outcomeId)).toBeUndefined();
  expect(await f.p.router.outcomes.record(submitted.outcomeId)).toBeDefined();
  held=false;f.rows.get('h')!.status='idle';
  await f.p.router.flush('c');await f.p.router.flush('c');
  expect(f.sent).toHaveLength(1);
  expect(await f.p.router.outcomes.receipt(submitted.outcomeId)).toMatchObject({state:'accepted'});
});

it('bounds backlog mutation holds and fresh batch size while measuring real scheduler units',async()=>{
  const f=await fixture();
  for(let i=0;i<25;i++)expect(await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:`record-${i}`},f.ctx('h'))).toMatchObject({ok:true});
  vi.setSystemTime(Date.now()+600_000);f.events.length=0;
  const get=vi.mocked(f.a.kvGet).getMockImplementation()!,meta=vi.mocked(f.a.getMetadata).getMockImplementation()!;
  // Controlled per-read cost: total preparation grows with backlog, individual commits must not.
  vi.mocked(f.a.kvGet).mockImplementation(async key=>{vi.setSystemTime(Date.now()+5);return get(key);});
  vi.mocked(f.a.getMetadata).mockImplementation(async id=>{vi.setSystemTime(Date.now()+5);return meta(id);});
  await f.p.router.flush('c');
  const units=f.events.filter(e=>e.phase==='settle'&&e.label==='delivery-unit').map(e=>e.at-f.events.find(start=>start.jobId===e.jobId&&start.phase==='admit')!.at);
  const counts=f.sent.map(payload=>(JSON.parse(payload) as {records:unknown[]}).records.length);
  expect(counts).toEqual([8,8,8,1]);
  expect(units).toHaveLength(29);
  expect(Math.max(...units)).toBeLessThan(2_000);
  console.info('delivery residual hold profile',JSON.stringify({records:25,units:units.length,maxHeldMs:Math.max(...units),batchRecords:counts}));
});

// S1: effects that conflict only with their own thread own `thread:<id>`; unrelated project work cannot delay them.
const holdProject = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const began = latch(), unblock = latch();
  const held = f.p.mutate('proj_queue', async () => { began.release(); await unblock.promise; }, 'router-timer', 'maintenance');
  await began.promise;
  return { release: async () => { unblock.release(); await held; } };
};

it.each([TOOL_NAMES.outcome, TOOL_NAMES.wake] as const)('%s is admitted while another operation holds the project key', async tool => {
  const f = await fixture();
  (f.a as unknown as { scheduleSend: () => Promise<void> }).scheduleSend = vi.fn(async () => {});
  const hold = await holdProject(f);
  try {
    const input = tool === TOOL_NAMES.outcome ? { kind: 'result', summary: 'while project busy' } : { inMinutes: 5 };
    const call = withToolDeadline(tool, f.ctx('h'), ctx => f.p.invoke(tool, input, ctx));
    const result = Promise.allSettled([call]);
    await realDelay(50);
    await vi.advanceTimersByTimeAsync(2_100);
    const [settled] = await result;
    expect(settled).toMatchObject({ status: 'fulfilled', value: expect.objectContaining({ ok: true }) });
    const admitted = f.events.filter(e => e.phase === 'admit' && e.label === tool);
    expect(admitted.map(e => e.keys)).toEqual([['thread:h']]);
  } finally { await hold.release(); }
  if (tool === TOOL_NAMES.outcome) expect([...f.kv.entries()].filter(([k, v]) => k.startsWith(P.record) && (v as OutcomeRecord).summary === 'while project busy')).toHaveLength(1);
});

it('a managed child going idle does not wait for the project key, the coordinator admits a tracked rotation claim', async () => {
  const f = await fixture();
  const hold = await holdProject(f);
  try {
    await f.p.idle({ thread: f.rows.get('h')!, lastAssistantText: 'done' } as never);
    expect(f.events.filter(e => e.phase === 'admit' && e.label === 'thread-idle').map(e => e.keys)).toEqual([['thread:h']]);
    let coordinatorDone = false;
    const coordinator = f.p.idle({ thread: f.rows.get('c')!, lastAssistantText: 'turn' } as never).then(() => { coordinatorDone = true; });
    await realDelay(50);
    expect(coordinatorDone).toBe(false);
    await hold.release();
    await coordinator;
    expect(f.events.filter(e => e.phase === 'admit' && e.label === 'thread-idle').map(e => e.keys)).toEqual([['thread:h']]);
    expect(f.events.filter(e => e.phase === 'admit' && e.label === 'rotation').map(e => e.keys)).toEqual([['project:proj_queue']]);
  } finally { await hold.release().catch(() => {}); }
});

it('same-thread effects stay serialized and thread-scoped project operations exclude both kinds', async () => {
  const f = await fixture();
  const began = latch(), unblock = latch(), order: string[] = [];
  const first = f.p.threadWrite('h', async () => { order.push('first:start'); began.release(); await unblock.promise; order.push('first:end'); });
  await began.promise;
  const second = f.p.threadWrite('h', async () => { order.push('second'); });
  const scoped = f.p.mutateThread('h', async () => { order.push('scoped'); });
  const other = f.p.threadWrite('d2', async () => { order.push('other'); });
  await other;
  expect(order).toEqual(['first:start', 'other']);
  unblock.release();
  await Promise.all([first, second, scoped]);
  expect(order.slice(0, 2)).toEqual(['first:start', 'other']);
  expect(order.slice(2)).toEqual(['first:end', 'second', 'scoped']);
  expect(f.events.filter(e => e.phase === 'admit' && e.label === 'thread-mutation').map(e => e.keys)).toEqual([['project:proj_queue', 'thread:h']]);
});

it('journal recovery units reconcile with only their source thread key', async () => {
  const f = await fixture();
  await f.p.router.maintain('proj_queue', false, ['h']);
  await f.p.maintenance.drain();
  const units = f.events.filter(e => e.phase === 'admit' && e.label === 'journal-record').map(e => e.keys);
  expect(units).toContainEqual(['thread:h']);
  expect(units.every(keys => !keys.includes('project:proj_queue'))).toBe(true);
});

it('keeps the newest terminal pointer when a stale settle overlaps a newer submit for the same thread', async () => {
  const f = await fixture();
  const outcomes = f.p.router.outcomes as unknown as { notePointer: (r: unknown) => Promise<void> };
  const rec = (id: string, createdAt: number) => ({ projectId: 'proj_queue', threadId: 'h', turnId: 't', outcomeId: id, kind: 'result', createdAt });
  const began = latch(), unblock = latch(), get = vi.mocked(f.a.kvGet).getMockImplementation()!;
  let held = false;
  vi.mocked(f.a.kvGet).mockImplementation(async key => {
    const value = await get(key);
    if (!held && key.includes('terminal')) { held = true; began.release(); await unblock.promise; }
    return value;
  });
  const stale = outcomes.notePointer(rec('old', 1));
  await began.promise;
  const fresh = outcomes.notePointer(rec('new', 2));
  await realDelay(30);
  unblock.release();
  await Promise.all([stale, fresh]);
  const pointers = [...f.kv.entries()].filter(([key]) => key.includes('terminal')).map(([, value]) => value as { outcomeId: string });
  expect(pointers).toHaveLength(1);
  expect(pointers[0]!.outcomeId).toBe('new');
});

it('does not revive a stale episode that idle reset while a tick rewrite was in flight', async () => {
  const f = await fixture();
  const stale = f.p.router.stale as unknown as { update: (id: string, ep: unknown, mustExist: boolean) => Promise<void> };
  const key = KV_KEYS.routeStalePrefix + 'h', episode = { projectId: 'proj_queue', turn: 1, since: 1, tasks: 1, sent: 0, lastAt: 0 };
  f.kv.set(key, episode);
  const began = latch(), unblock = latch(), get = vi.mocked(f.a.kvGet).getMockImplementation()!;
  let held = false;
  vi.mocked(f.a.kvGet).mockImplementation(async k => {
    const value = await get(k);
    if (!held && k === key) { held = true; began.release(); await unblock.promise; }
    return value;
  });
  const tick = stale.update('h', { ...episode, tasks: 2 }, true);
  await began.promise;
  const reset = f.p.router.stale.reset('h');
  await realDelay(30);
  unblock.release();
  await Promise.all([tick, reset]);
  expect(f.kv.get(key) ?? null).toBeNull();
});

it('keeps the pending marker of a submit that stalled before its body when a repair runs meanwhile', async () => {
  const f = await fixture();
  const outcomes = f.p.router.outcomes;
  const record = { version: 1, projectId: 'proj_queue', threadId: 'h', parentId: 'd', turnId: 't', outcomeId: P.record + 'proj_queue/h/t/stalled', kind: 'result', summary: 'late body', createdAt: Date.now() } as unknown as OutcomeRecord;
  const began = latch(), unblock = latch(), set = vi.mocked(f.a.kvSet).getMockImplementation()!;
  vi.mocked(f.a.kvSet).mockImplementation(async (key, value) => {
    if (key === record.outcomeId) { began.release(); await unblock.promise; }
    return set(key, value);
  });
  const insert = outcomes.insert(record);
  await began.promise;
  vi.setSystemTime(Date.now() + 61_000);
  const repair = outcomes.open('proj_queue', true);
  await realDelay(30);
  unblock.release();
  await Promise.all([insert, repair]);
  expect(f.kv.has(outcomes.pendingKey('proj_queue', record.outcomeId))).toBe(true);
  expect(f.kv.has(record.outcomeId)).toBe(true);
});

// F1: a question written under the old coordinator (the replacement landed between the last check and the insert,
// or the question simply was open when the coordinator was replaced) is listed for the coordinator it now routes to.
it('lists a question written under a replaced coordinator for its new coordinator and not for unrelated parents', async () => {
  const f = await fixture();
  const question = (id: string, threadId: string, parentId: string) => ({ version: 1, projectId: 'proj_queue', threadId, parentId, turnId: 't', outcomeId: P.record + `proj_queue/${threadId}/t/${id}`,
    kind: 'question', summary: `q ${id}`, question: `question ${id}?`, createdAt: Date.now() }) as unknown as OutcomeRecord;
  const outcomes = f.p.router.outcomes;
  await outcomes.insert(question('ask', 'd', 'c'));   // written under c ...
  await outcomes.insert(question('other', 'h', 'd')); // an unrelated parent's question
  // ... then the coordinator is replaced: c2 is the new coordinator and d moves under it.
  f.rows.set('c2', { ...f.rows.get('c')!, id: 'c2' });
  f.metadata.set('c2', { coordinator: true, projectChild: false });
  f.rows.set('d', { ...f.rows.get('d')!, parentThreadId: 'c2' });
  const listed = await outcomes.consultations('proj_queue', 'c2');
  expect(listed.items.map(i => i.outcomeId)).toEqual([P.record + 'proj_queue/d/t/ask']);
  expect(listed.total).toBe(1);
  expect((await outcomes.consultations('proj_queue', 'd')).items.map(i => i.outcomeId)).toEqual([P.record + 'proj_queue/h/t/other']);
  expect((await outcomes.consultations('proj_queue', 'd2')).total).toBe(0);
});
