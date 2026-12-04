import { withToolDeadline } from "./tool-deadline";
import { CompletionEvents } from "./completion-events";
// Platform routing: digest outbox, holds, loop and wake caps, failure retry, upward guard, runtime switch (openspec platform-routing 1.x/2.x/3.1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainStore } from "./brain";
import { OUTCOME_PREFIXES as OP, outcomeKey, type OutcomeHostState, type OutcomeRecord } from "./outcomes";
import { transitionKey } from "./coordinator";
import { Protocol } from "./protocol";
import { LEGACY_KV_PREFIXES } from "./routing-gc";
import { DELIVERY_RETRY_MS, DELIVERY_TRIES, DELIVERY_RETRY_CAP_MS, RETRY_DELAY_MS, WAKE_REFUSAL, singleStepInProgress } from "./router";
import { INVALID_SENDER, KV_KEYS as K, TOOL_NAMES, type ServerAdapter, type ThreadInfo } from "../types";
import type { ContinuityDeps } from "./rotation-continuity";
import {COORDINATOR_CADENCE} from './outcome-delivery';
import { ONCE_PREFIX, onceKey, type OnceState } from "./once-delivery";
import { observeStages } from "./stage-observation";
import { STALLED_AFTER_MS } from "./stalled-turn";

const DIGEST_WINDOW_MS = COORDINATOR_CADENCE.routineAge;

/** Every stored record, oldest first: a test-only full read the plugin never does. */
const allRecords = (kv: Map<string, unknown>) => [...kv.entries()].filter(([k]) => k.startsWith(OP.record)).map(([, v]) => v as OutcomeRecord).sort((x, y) => x.createdAt - y.createdAt || x.outcomeId.localeCompare(y.outcomeId));

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(1_000_000); });
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); vi.useRealTimers(); });

const bodies=(message:{text:string})=>JSON.parse(message.text).records as OutcomeRecord[];
// The stored bodies of a sent envelope: machine fields (request, provenance, turn) stay in KV, not in the digest.
const stored=(f:{kv:Map<string,unknown>},message:{text:string})=>bodies(message).map(r=>f.kv.get(r.outcomeId) as OutcomeRecord);
const row = (id: string, parentThreadId: string | null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_test", title: id, providerId: "codex", model: null, permissionMode: null,
  status: "idle", environmentId: null, turn: 1, updatedAt: Date.now() });

/** coord > d1 > h1, coord > d2. Every thread is idle; `touch` starts a new turn. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "router-"));
  const kv = new Map<string, unknown>(), meta = new Map<string, Record<string, unknown>>();
  const rows = new Map([["coord", row("coord", null)], ["d1", row("d1", "coord")], ["d2", row("d2", "coord")], ["h1", row("h1", "d1")], ["out", row("out", null)]]);
  const hosts = new Map<string,OutcomeHostState>();
  const sent: { to: string; text: string; sender?: string }[] = [];
  const invalidSenders = new Set<string>();
  const port = {
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
    candidateFailure: vi.fn(async () => ({ requestId: "lost", createdAt: Date.now() })),
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { if (v === null) kv.delete(k); else kv.set(k, structuredClone(v)); }),
    kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
    getThread: vi.fn(async (id: string) => rows.get(id) ? { ...rows.get(id)! } : null),
    getMetadata: vi.fn(async (id: string) => ({ projectChild: id !== "coord" && id !== "out", coordinatorThreadId: "coord", ...meta.get(id) })),
    isDescendant: vi.fn(async (id: string, ancestor: string) => { for (let c = rows.get(id)?.parentThreadId; c; c = rows.get(c)?.parentThreadId) if (c === ancestor) return true; return false; }),
    listChildren: vi.fn(async () => [...rows.values()].filter(t => t.parentThreadId !== null).map(t => ({ ...t }))), threadGraph: vi.fn(async () => [...rows.values()]),
    idleSignals: vi.fn(async () => ({ pending: false, busy: false })), pendingRequests: vi.fn(async () => []),
    sendUserMessage: vi.fn(async (to: string, text: string, sender?: string) => {
      if (sender && invalidSenders.has(sender)) throw Object.assign(new Error("Sender thread is invalid"), { code: INVALID_SENDER });
      sent.push({ to, text, ...(sender ? { sender } : {}) });
      return { delivery: "sent" as const };
    }),
    outcomeHost: vi.fn(async (id:string)=>structuredClone(hosts.get(id)??{seq:0})), outcomeHead: vi.fn(async (id:string)=>hosts.get(id)?.seq??0),
    ensureOutcomePolicy: vi.fn(async()=>true),
    onceDelivery: {
      sequence: vi.fn(async () => 0), probe: vi.fn(async () => ({ state: 'absent' as const })),
      send: vi.fn(async (s: OnceState, beforeSend: () => Promise<void>) => { await beforeSend(); const sent = await a.sendUserMessage(s.target, s.payload!, s.sender); return sent?.queuedId ? { queuedId: sent.queuedId } : {}; }),
    },
    sendOutcomeReminder: vi.fn(async()=>({delivery:'sent' as const})),
    scheduleSend: vi.fn(async () => {}), retryTurn: vi.fn(async () => {}),
    markResolved: vi.fn(async () => {}), archiveThread: vi.fn(async () => {}), publishStateChanged: vi.fn(), providerCatalog: vi.fn(async () => []),
  };
  // The rest of the port is unused here, but every member the continuity capture declares is required.
  const a = port satisfies ContinuityDeps['adapter'] as unknown as ServerAdapter;
  const brain = new BrainStore(dir, a); await brain.init(); await brain.enable("proj_test", { providerId: "codex", model: "m", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config);
  const protocols: Protocol[] = [];
  const start = () => { const p = new Protocol(a, brain, async () => null); a.workOutcomes=p.router.outcomes; protocols.push(p); return p; };
  let p = start();
  cleanups.push(async () => {
    for (const call of vi.mocked(a.sendUserMessage).mock.calls) expect(call[2], "I6 every routed send has a sender").toBeTruthy();
    for (const call of vi.mocked(a.scheduleSend).mock.calls) expect(call[3], "I6 scheduled send has a sender").toBeTruthy();
    for (const [key, value] of vi.mocked(a.kvSet).mock.calls) if (key.startsWith(K.routeRetryPrefix) && value !== null) expect(value, "m2 every retry write stamps at").toHaveProperty("at", expect.any(Number));
    for (const x of protocols) await x.dispose(); brain.dispose(); await rm(dir, { recursive: true, force: true }); });
  const set = (id: string, patch: Partial<ThreadInfo>) => Object.assign(rows.get(id)!, patch);
  /** The thread ends a turn: a new turn number, then the idle event. */
  const admit = async (id: string, text = "Built it") => {
    const seq=(hosts.get(id)?.seq??0)+1,turnId=`native-${id}-${seq}`;
    const work={id:turnId,kind:'work' as const,seq,running:true};hosts.set(id,{seq,active:work,latestWork:work});
    if(id!=='coord'&&id!=='out')expect(await p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:text},{projectId:'proj_test',threadId:id,turnId})).toMatchObject({ok:true});
    hosts.set(id,{seq,latestWork:{...work,running:false,endedAt:Date.now()}});
    set(id,{turn:rows.get(id)!.turn!+1,updatedAt:Date.now(),status:'idle'});
  };
  const finish=async(id:string,text="Built it")=>{await admit(id,text);await p.idle({thread:{...rows.get(id)!},lastAssistantText:text});};
  const reports=async(id?:string)=>allRecords(kv).filter(r=>!id||r.threadId===id);
  const receipts=async(id?:string)=>Promise.all((await reports(id)).map(r=>a.kvGet<any>(OP.delivery+r.outcomeId)));
  /** Frozen batches with their once-delivery state. */
  const intents=()=>[...kv.entries()].filter(([key])=>key.startsWith(OP.intent)).map(([,value])=>({...value as any,...kv.get(onceKey((value as any).projectId,(value as any).id)) as any}));
  const onces=()=>[...kv.entries()].filter(([key])=>key.startsWith(ONCE_PREFIX)).map(([,value])=>value as OnceState);
  const mature=()=>vi.setSystemTime(Date.now()+DIGEST_WINDOW_MS);
  const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await p.maintenance.drain();await p.mutate('proj_test',async () => {}); };
  const model = async () => (await p.router.readState(await brain.read("proj_test", false), [...rows.values()].filter(t => t.parentThreadId !== null))).model;
  const ctx = (threadId: string) => ({ projectId: "proj_test", threadId });
  return { a, p, brain, kv, meta, rows, hosts, sent, invalidSenders, set, finish, admit, reports, receipts, intents, onces, mature, advance, model, ctx, restart: () => { p = start(); return p; }, get protocol() { return p; } };
}

describe("digest", () => {
  it('delivers a digest timer armed by a finished foreground tool after its active deadline',async()=>{
    vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout','performance']});
    // Vitest timers invoke callbacks in the advancing test's scope. Bind the
    // scheduling scope explicitly to reproduce Node's real timer propagation.
    const {AsyncResource}=await import('node:async_hooks'),timer=setTimeout;
    const scoped=vi.spyOn(globalThis,'setTimeout').mockImplementation(((callback:(...args:unknown[])=>void,delay?:number,...args:unknown[])=>timer(AsyncResource.bind(callback),delay,...args)) as typeof setTimeout);
    try{
      const f=await fixture();
      await withToolDeadline(TOOL_NAMES.outcome,f.ctx('d1'),()=>f.admit('d1','Timer result'));
      await f.advance(DIGEST_WINDOW_MS);
      expect(f.sent).toHaveLength(1);
      expect(bodies(f.sent[0]!)).toMatchObject([{threadId:'d1',summary:'Timer result'}]);
    }finally{scoped.mockRestore();}
  });

  it('reconciles a changed thread without listing or reading unrelated project children', async () => {
    const f = await fixture();
    const legacy = vi.spyOn(f.p.router, 'adoptLegacy');
    await f.p.router.onJournalEvent('proj_test', ['d1']);
    expect(f.a.listChildren).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
    expect(vi.mocked(f.a.outcomeHost).mock.calls.map(([id]) => id)).not.toContain('d2');
    expect(vi.mocked(f.a.outcomeHost).mock.calls.map(([id]) => id)).not.toContain('h1');
  });
  it('recovers the changed thread now and retains full activation recovery for others', async () => {
    const f = await fixture();
    for (const id of ['d1', 'd2']) f.hosts.set(id, { seq: 5, latestWork: { id: `ended-${id}`, kind: 'work', seq: 4, running: false, endedAt: Date.now() } });
    await f.p.router.onJournalEvent('proj_test', ['d1']);
    expect(f.a.sendOutcomeReminder).toHaveBeenCalledExactlyOnceWith('d1', 'ended-d1', expect.any(Function));
    await f.p.router.reconcile('proj_test');
    expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(2);
    expect(f.a.sendOutcomeReminder).toHaveBeenLastCalledWith('d2', 'ended-d2', expect.any(Function));
  });
  it('D98 exposes retry positions and ignores obsolete loop records', async () => {
    const f=await fixture();
    f.kv.set(K.routeRetryPrefix+'d1',{requestId:'failure',state:'failedTwice',issued:true,dueAt:19,at:20});
    f.kv.set(K.routeLoopPrefix+'d1',{count:3,looping:true,countedFor:15});
    expect(await f.p.router.view(f.rows.get('d1')!,await f.a.getMetadata('d1'))).toMatchObject({failureId:'failure',failureAt:20,loop:false});
    f.set('d1',{updatedAt:999});
    expect(await f.p.router.view(f.rows.get('d1')!,await f.a.getMetadata('d1'))).toMatchObject({failureAt:20,loop:false});
  });
  it('LOW1 keeps 2a record internals out of turnOutcomes before RPC serialization',async()=>{
    const f=await fixture();await f.finish('d1','Typed summary');await f.advance(DIGEST_WINDOW_MS);
    const record=(await f.reports('d1'))[0]!;
    const state=await f.p.router.readState(await f.brain.read('proj_test',false),[...f.rows.values()].filter(t=>t.parentThreadId!==null));
    expect(state.turnOutcomes.d1?.outcome).toEqual({outcomeId:record.outcomeId,threadId:'d1',kind:'result',summary:'Typed summary',createdAt:record.createdAt});
  });
  it('5.1 ignores obsolete typed loop timestamps',async()=>{
    const f=await fixture();await f.finish('d1');
    const record=(await f.reports('d1'))[0]!;
    f.kv.set(K.routeLoopPrefix+'d1',{count:3,looping:true,countedFor:record.outcomeId});
    expect(await f.p.router.view(f.rows.get('d1')!,await f.a.getMetadata('d1'))).toMatchObject({loop:false});
  });
  it("queues Ready, delivers one message after the 60 s window, sent by the direction", async () => {
    const f = await fixture();
    await f.finish("d1", "Built the thing");
    await f.advance(DIGEST_WINDOW_MS - 1);
    expect(f.sent).toEqual([]);
    await f.advance(1);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ to: "coord", sender: "d1" });
    expect(bodies(f.sent[0]!)).toMatchObject([{threadId:"d1",kind:"result",summary:"Built the thing"}]);
  });
  it("coalesces two directions in one window into one message", async () => {
    const f = await fixture();
    await f.finish("d1"); await f.advance(20_000); await f.finish("d2");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect(bodies(f.sent[0]!).map(r=>r.threadId)).toEqual(["d1","d2"]);
  });
  it("does not repeat a delivered Ready for the same turn; an outbox entry is not execution", async () => {
    const f = await fixture();
    await f.finish("d1");
    expect((await f.model()).ready.map(r => r.id)).toEqual(["d1", "d2"]);
    await f.advance(DIGEST_WINDOW_MS);
    expect((await f.model()).ready.map(r => r.id).sort()).toEqual(["d1", "d2"]);
    await f.p.idle({ thread: { ...f.rows.get("d1")! }, lastAssistantText: "Built it" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
  });
  it("idle twice in one window for the same turn queues one entry", async () => {
    const f = await fixture();
    await f.finish("d1"); await f.p.idle({ thread: { ...f.rows.get("d1")! }, lastAssistantText: "Built it" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
  });
  it("delivers an entry left undelivered by a restart", async () => {
    const f = await fixture();
    await f.finish("d1");
    await f.protocol.dispose();
    const p2 = f.restart();
    await p2.router.scan(); // Activation enters outside ownership; pages own their groups.
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.sender).toBe("d1");
  });
  it("drops an entry whose direction became active again before the window ended", async () => {
    const f = await fixture();
    await f.finish("d1");
    f.set("d1", { status: "active" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect(bodies(f.sent[0]!)).toMatchObject([{threadId:"d1",summary:"Built it"}]);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);
    expect(f.kv.get(K.routeOutboxPrefix + "coord")).toBeUndefined();
  });
  it("a direction with a running helper is Working, and becomes Ready only after the helper ends (plan review M3)", async () => {
    const f = await fixture();
    f.set("h1", { status: "active" });
    await f.finish("d1");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    expect((await f.model()).working.map(r => r.id)).toContain("d1");
    await f.finish("h1", "Reviewed");
    await f.advance(DIGEST_WINDOW_MS);
    await f.advance(1); // The next recipient is a separately admitted maintenance unit.
    expect(f.sent.map(m=>m.to)).toEqual(["d1","coord"]);
    expect(bodies(f.sent[0]!)).toMatchObject([{threadId:"h1",summary:"Reviewed"}]);
    expect(bodies(f.sent[1]!)).toMatchObject([{threadId:"d1",summary:"Built it"}]);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);
    await f.finish("d1", "Merged");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(3);
    expect(f.sent[2]).toMatchObject({ to: "coord", sender: "d1" });
    expect(bodies(f.sent[2]!)).toMatchObject([{threadId:"d1",summary:"Merged"}]);
  });
  it("uses the next live direction as sender when the first one is deleted", async () => {
    const f = await fixture();
    f.invalidSenders.add("d1");
    await f.finish("d1"); await f.finish("d2");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.sender).toBe("d2");
  });
  it("never falls back to a sender-less send: with no valid sender the digest stays, marked delivery failed, and is retried", async () => {
    const f = await fixture();
    f.invalidSenders.add("d1");
    await f.finish("d1");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    for (const call of vi.mocked(f.a.sendUserMessage).mock.calls) expect(call[2]).toBe("d1");
    const state = await f.model();
    expect(state.ready[0]).toMatchObject({ id: "d1", chips: [{ kind: "deliveryFailed" }] });
    f.invalidSenders.clear();
    await f.advance(DELIVERY_RETRY_MS);
    expect(f.sent).toHaveLength(1);
  });
  it("transport failures keep retrying to the terminal cap, including after activation", async () => {
    const f = await fixture();
    vi.mocked(f.a.sendUserMessage).mockRejectedValue(new Error("socket hang up"));
    await f.finish("d1"); await f.advance(DIGEST_WINDOW_MS);
    for (let i = 1; i < DELIVERY_TRIES; i++) await f.advance(Math.min(DELIVERY_RETRY_MS * 2 ** (i-1), DELIVERY_RETRY_CAP_MS));
    expect(f.a.sendUserMessage).toHaveBeenCalledTimes(DELIVERY_TRIES);
    await f.protocol.dispose(); await f.restart().router.scan(); await f.advance(DELIVERY_RETRY_CAP_MS);
    expect(f.a.sendUserMessage).toHaveBeenCalledTimes(DELIVERY_TRIES);
    expect((await f.model()).ready.find(r => r.id === "d1")).toMatchObject({ chips: [{ kind: "deliveryFailed" }] });
  });
  it("adds a Needs you line for a direction that newly needs the owner", async () => {
    const f = await fixture();
    f.set("d2", { status: "error" });
    await f.finish("d1");
    f.set("d2", { status: "error" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent[0]!.text).toContain("Coordination changes since last digest (not Tasks groups): d2 → Failed (failed).");
  });
});

describe("memory inbox line", () => {
  it("rides on the next digest with the count and wakes nobody by itself", async () => {
    const f = await fixture();
    expect(await f.p.invoke(TOOL_NAMES.remember, { text: "Release via script only." }, f.ctx("d2"))).toMatchObject({ ok: true });
    await f.advance(DIGEST_WINDOW_MS * 5);
    expect(f.sent).toEqual([]);
    await f.finish("d1");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent[0]!.text).toContain("Memory inbox: 1 pending");
  });
  it("is absent when the inbox is empty", async () => {
    const f = await fixture();
    await f.finish("d1"); await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent[0]!.text).not.toContain("Memory inbox");
  });
});

describe("owner conversation guards", () => {
  const owner=(f:Awaited<ReturnType<typeof fixture>>,id='d1',requestId='owner',closed=false)=>{
    f.hosts.set(id,{seq:4,ownerEpisode:{requestId,seq:4,turnId:'owner-turn',closed},latestWork:{id:'owner-turn',kind:'owner',seq:4,running:!closed,requestId}});
  };
  it("owner input holds a direction; Ready returns it and later Ready keeps the mark", async()=>{
    const f=await fixture();owner(f);expect(await f.p.router.ownerTurnOpen('d1')).toBe(true);
    owner(f,'d1','owner',true);expect(await f.p.router.ownerTurnOpen('d1')).toBe(false);
    await f.finish('d1');await f.advance(DIGEST_WINDOW_MS);expect(f.sent).toHaveLength(1);expect(f.kv.has(K.routeReturnedPrefix+'d1')).toBe(false);
  });
  it("owner input on a helper holds its direction", async()=>{
    const f=await fixture();owner(f,'h1');expect(await f.p.router.ownerTurnOpen('h1')).toBe(true);
    expect(await f.p.router.ownerTurnOpen('d1')).toBe(false);await f.finish('h1');await f.advance(DIGEST_WINDOW_MS);expect(f.sent[0]?.to).toBe('d1');
  });
  it("Hand back clears the hold and enqueues exactly one entry", async()=>{
    const f=await fixture();expect(f.p.router).not.toHaveProperty('handBack');await f.advance(DIGEST_WINDOW_MS);expect(f.sent).toEqual([]);
    await f.finish('d1');await f.advance(DIGEST_WINDOW_MS*2);expect(f.sent).toHaveLength(1);
  });
  it("Hand back after the owner's To review: owner input -> turn -> Ready -> Hand back sends exactly one digest", async()=>{
    const f=await fixture();owner(f);await f.finish('d1');await f.advance(DIGEST_WINDOW_MS*3);expect(f.sent).toHaveLength(1);
    expect(await f.p.router.view(f.rows.get('d1')!,await f.a.getMetadata('d1'))).not.toHaveProperty('returned');
  });
  it("any later input ends the returned mark; a direction nobody held never shows it", async()=>{
    const f=await fixture();owner(f,'d1','new');
    await f.p.router.input({projectId:'proj_test',threadId:'h1',kind:'work',sender:'d1'});
    expect(await f.p.router.ownerTurnOpen('d1')).toBe(true);
    owner(f,'d1','new',true);expect(await f.p.router.ownerTurnOpen('d1')).toBe(false);
  });
  describe("coordinator instruction into a live owner turn", () => {
    const send=(f:Awaited<ReturnType<typeof fixture>>,text='Do the pilot on the probability chapter')=>f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text},f.ctx('coord'));
    it("queues behind the owner's open turn instead of refusing, and says what happens next", async()=>{
      const f=await fixture();owner(f);
      f.a.forwardToChild=vi.fn(async()=>({delivery:'queued' as const}));
      const result=await send(f);
      expect(result).toMatchObject({ok:true,threadId:'d1',delivery:'queued'});
      expect((result as {note?:string}).note).toMatch(/queued behind it and is delivered when that turn ends/);
      expect((result as {note?:string}).note).toMatch(/do not ask the owner to retype/);
      // queue=true is the 7th argument: the host never steers the coordinator's text into the owner's live turn.
      expect(vi.mocked(f.a.forwardToChild).mock.calls[0]![6]).toBe(true);
      expect(await f.p.router.checkDispatch('proj_test','coord','d1')).toBeNull();
    });
    it("a queued owner message in the target queues the instruction too", async()=>{
      const f=await fixture();f.hosts.set('d1',{seq:4,queuedOwner:true});
      f.a.forwardToChild=vi.fn(async()=>({delivery:'queued' as const}));
      expect(await send(f)).toMatchObject({ok:true,delivery:'queued'});
      expect(vi.mocked(f.a.forwardToChild).mock.calls[0]![6]).toBe(true);
    });
    it("sends as before when the owner's turn has ended: no forced queue, no note", async()=>{
      const f=await fixture();owner(f,'d1','owner',true);
      f.a.forwardToChild=vi.fn(async()=>({delivery:'sent' as const}));
      const result=await send(f);
      expect(result).toMatchObject({ok:true,delivery:'sent'});
      expect(result).not.toHaveProperty('note');
      expect(vi.mocked(f.a.forwardToChild).mock.calls[0]).toHaveLength(6);
    });
    it("a host that starts the turn at once (idle target) reports sent without the owner note", async()=>{
      const f=await fixture();owner(f);
      f.a.forwardToChild=vi.fn(async()=>({delivery:'sent' as const}));
      expect(await send(f)).not.toHaveProperty('note');
    });
    it("the shared send budget still applies to a queued instruction", async()=>{
      const f=await fixture();owner(f);
      const config=await f.brain.read('proj_test');config.caps.sendsPerWindow=0;await f.brain.save(config);
      f.a.forwardToChild=vi.fn();
      expect(await send(f)).toMatchObject({ok:false,refusal:'cap-reached',delivery:'not-sent'});
      expect(f.a.forwardToChild).not.toHaveBeenCalled();
    });
    it("a failed owner-turn read is a retryable not-sent gate failure, never a blind steer", async()=>{
      const f=await fixture();owner(f);
      f.a.forwardToChild=vi.fn();
      f.a.outcomeHost=vi.fn(async()=>{throw new Error('native replay incomplete');});
      expect(await send(f)).toMatchObject({ok:false,delivery:'not-sent'});
      expect(f.a.forwardToChild).not.toHaveBeenCalled();
    });
  });
  it("Hand back refuses a helper", async()=>{
    const f=await fixture();expect(f.p.router).not.toHaveProperty('handBack');expect([...f.kv.keys()].filter(k=>k.startsWith(OP.record)||k.startsWith(K.routeOutboxPrefix))).toEqual([]);expect(f.sent).toEqual([]);
  });
});

describe("caps", () => {
  const cycle = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await f.finish("d1"); await f.advance(DIGEST_WINDOW_MS);
    await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "work", sender: "coord" });
  };
  it('admits fourth and later work instructions through tool and native dispatch without a new counter', async () => {
    const f = await fixture();
    f.a.forwardToChild = vi.fn(async () => ({ delivery: 'sent' as const }));
    for (let i = 0; i < 6; i++) {
      await cycle(f);
      expect(await f.p.router.checkDispatch('proj_test', 'coord', 'd1')).toBeNull();
      expect(await f.p.invoke(TOOL_NAMES.send, {threadId:'d1',text:`Continue ${i}`}, f.ctx('coord'))).toMatchObject({ok:true,delivery:'sent'});
    }
    expect(f.a.forwardToChild).toHaveBeenCalledTimes(6);
    expect(f.kv.get(K.routeLoopPrefix+'d1')).toBeUndefined();
    expect((await f.model()).ready[0]?.chips).not.toContainEqual({kind:'looping'});
  });
  it.each([15, 'missing-outcome'])('ignores legacy exhausted counters after reload without rewriting them (%s)', async countedFor => {
    const f = await fixture(), legacy = {count:3,looping:true,countedFor};
    f.kv.set(K.routeLoopPrefix+'d1', legacy);
    await f.p.dispose();
    const restarted = f.restart();
    expect(await restarted.router.ownerTurnOpen('d1')).toBe(false);
    expect(await restarted.router.checkDispatch('proj_test','coord','d1')).toBeNull();
    f.a.forwardToChild = vi.fn(async () => ({delivery:'sent' as const}));
    expect(await restarted.invoke(TOOL_NAMES.send,{threadId:'d1',text:'Owner answer via coordinator'},f.ctx('coord'))).toMatchObject({ok:true});
    expect(await restarted.router.view(f.rows.get('d1')!,await f.a.getMetadata('d1'))).toMatchObject({loop:false});
    await restarted.router.input({projectId:'proj_test',threadId:'d1',kind:'work',sender:'coord'});
    await restarted.router.input({projectId:'proj_test',threadId:'d1',kind:'owner'});
    expect(f.kv.get(K.routeLoopPrefix+'d1')).toEqual(legacy);
    f.hosts.set('d1',{seq:4,ownerEpisode:{requestId:'owner',seq:4,turnId:'owner-turn',closed:false}});
    expect(await restarted.router.checkDispatch('proj_test','coord','d1')).toBeNull();
  });
  it('still refuses coordinator work when the shared send budget is exhausted', async () => {
    const f = await fixture();
    const config = await f.brain.read('proj_test');config.caps.sendsPerWindow=0;await f.brain.save(config);
    f.a.forwardToChild=vi.fn();
    expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text:'Continue'},f.ctx('coord'))).toMatchObject({ok:false,refusal:'cap-reached',delivery:'not-sent'});
    expect(f.a.forwardToChild).not.toHaveBeenCalled();
  });
  it("allows 3 wakes per episode, refuses the 4th, and resets on owner or work input", async () => {
    const f = await fixture();
    for (let i = 0; i < 3; i++) expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 5 }, f.ctx("d1"))).toMatchObject({ ok: true });
    expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 5 }, f.ctx("d1"))).toMatchObject({ ok: false, refusal: "cap-reached", message: WAKE_REFUSAL });
    await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "wake" });
    expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 5 }, f.ctx("d1"))).toMatchObject({ ok: false, refusal: "cap-reached" });
    await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "owner" });
    expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 5 }, f.ctx("d1"))).toMatchObject({ ok: true });
  });
});

describe("readState callers that use only the model skip helper progress", () => {
  // native-helper-row-closure design item 6: derived, riders and rotation facts discard helperProgress.
  const stages = async (run: () => Promise<unknown>) => { const seen: string[] = []; await observeStages(async () => { await run(); }, t => { if (t.phase === 'start') seen.push(t.stage); }); return seen; };
  it("the default readState runs the stage (control)", async () => {
    const f = await fixture();
    const seen = await stages(async () => f.p.router.readState(await f.brain.read("proj_test", false), await f.a.listChildren("coord", "proj_test")));
    expect(seen).toContain("readState.helperProgress");
  });
  it("derived, riders state and rotation facts read state without it", async () => {
    const f = await fixture();
    const cfg = await f.brain.read("proj_test", false);
    for (const run of [
      () => f.p.router.derived(cfg, "h1"),
      () => (f.p.router as any).outcomeRiders("proj_test", "coord", [], { target: "coord" }),
      () => (f.p.rotation as any).facts(cfg, { ...f.rows.get("coord")!, model: null, permissionMode: null, turn: null }, 0, null, [], new Date()),
    ]) {
      const seen = await stages(run);
      expect(seen).toContain("readState.nodes");
      expect(seen).not.toContain("readState.helperProgress");
    }
  });
});

describe("derived state for the report tool", () => {
  it("keeps a queued Waiting thread with the agent as holder", async () => {
    const f = await fixture();
    vi.mocked(f.a.idleSignals).mockImplementation(async id => ({pending:false,busy:false,queuedWork:id==="d1"?"waiting":"none"}));
    expect(await f.p.router.derived(await f.brain.read("proj_test",false),"d1")).toMatchObject({state:"waiting",holder:"agent"});
  });

  it("returns state, holder, chips and the result line of the helper's direction", async () => {
    const f = await fixture();
    const cfg = () => f.brain.read("proj_test", false);
    f.set("d1", { status: "active" });
    expect(await f.p.router.derived(await cfg(), "h1")).toMatchObject({ direction: "d1", state: "working", holder: "agent" });
    await f.finish("d1", "Built the thing");
    await f.advance(DIGEST_WINDOW_MS);
    expect(await f.p.router.derived(await cfg(), "h1")).toMatchObject({ direction: "d1", state: "ready", holder: "coordinator", resultLine: "Built the thing" });
    await f.p.mutate('proj_test',() => f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "owner", sender: null }));
    expect(await f.p.router.derived(await cfg(), "d1")).toMatchObject({holder:"coordinator"});
  });
});

describe("helper digest to the direction (T1)", () => {
  const helperFailed = (f: Awaited<ReturnType<typeof fixture>>, id: string, attemptNumber: number, requestId = "req_1") => f.p.router.failed({ threadId: id, requestId, attemptNumber });
  it("a builder and a reviewer ending within the window reach the direction as one digest; the coordinator is not woken", async () => {
    const f = await fixture();
    f.rows.set("h2", row("h2", "d1"));
    await f.finish("h1", "Built"); await f.advance(20_000); await f.finish("h2", "Reviewed: no findings");
    expect((await f.model()).ready.map(r => r.id)).toEqual(["d1", "d2"]);
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ to: "d1", sender: "h1" });
    expect(bodies(f.sent[0]!)).toMatchObject([{threadId:"h1",summary:"Built"},{threadId:"h2",summary:"Reviewed: no findings"}]);
    expect(f.sent.some(m => m.to === "coord")).toBe(false);
  });
  it("is idempotent per helper and turn, and a delivered turn is not delivered again", async () => {
    const f = await fixture();
    await f.finish("h1"); await f.p.idle({ thread: { ...f.rows.get("h1")! }, lastAssistantText: "Built it" });
    await f.advance(DIGEST_WINDOW_MS);
    await f.p.idle({ thread: { ...f.rows.get("h1")! }, lastAssistantText: "Built it" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent.filter(m => m.to === "d1")).toHaveLength(1);
    await f.finish("h1", "Fixed");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent.filter(m => m.to === "d1")).toHaveLength(2);
  });
  it("an idle direction stays Ready while its digest awaits delivery", async () => {
    const f = await fixture();
    await f.finish("h1");
    expect((await f.model()).ready.map(r => r.id)).toEqual(["d1", "d2"]);
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect((await f.model()).ready.map(r => r.id)).toContain("d1");
    expect(f.kv.get(K.helperOutboxPrefix + "coord")).toBeUndefined();
  });
  it("delivers an entry left undelivered by a restart", async () => {
    const f = await fixture();
    await f.finish("h1");
    await f.protocol.dispose();
    const p2 = f.restart();
    await p2.router.scan(); // Activation enters outside ownership; pages own their groups.
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([expect.objectContaining({ to: "d1", sender: "h1" })]);
  });
  it("a helper that failed again after its retry is listed as failed", async () => {
    const f = await fixture();
    f.set("h1", { status: "error" });
    await helperFailed(f, "h1", 1);
    await f.advance(0);
    expect(f.kv.get(K.helperOutboxPrefix + "coord")).toBeUndefined(); // first failure: the platform retries, the direction hears nothing yet
    await helperFailed(f, "h1", 2, "req_2");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([expect.objectContaining({to:"d1",sender:"h1"})]);expect(stored(f,f.sent[0]!)).toMatchObject([{threadId:"h1",kind:"failure",requestId:"req_2",summary:"Native task failed twice"}]);
  });
  it("skips a helper that waits on a native question, drops an entry whose helper runs again, and ignores a resolved direction", async () => {
    const f = await fixture();
    vi.mocked(f.a.idleSignals).mockResolvedValueOnce({ pending: true, busy: false } as never);
    await f.finish("h1");
    expect(f.kv.get(K.helperOutboxPrefix + "coord")).toBeUndefined();
    await f.finish("h1", "Built");
    f.set("h1", { status: "active" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    f.meta.set("d1", { resolved: true });
    await f.finish("h1", "Again");
    expect(f.kv.get(K.helperOutboxPrefix + "coord")).toBeUndefined();
  });
  it("clears disabled helper boxes and keeps old coordinator boxes for adoption", async () => {
    const f = await fixture();
    await f.finish("h1");
    const cfg = await f.brain.read("proj_test", false); cfg.coordinatorThreadId = "other-coord"; await f.brain.save(cfg);
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    expect(await f.receipts("h1")).toEqual([undefined]);expect(await f.reports("h1")).toHaveLength(1);
  });
  it("drops queued helper entries when the project is switched off", async () => {
    const f = await fixture();
    await f.finish("h1");
    expect(await f.receipts("h1")).toEqual([undefined]);expect(await f.reports("h1")).toHaveLength(1);
    await f.brain.disable("proj_test");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    expect(await f.receipts("h1")).toEqual([undefined]);expect(await f.reports("h1")).toHaveLength(1);
  });
  it("keeps queued helper entries while a coordinator transition is pending", async () => {
    const f = await fixture();
    await f.finish("h1");
    f.kv.set(transitionKey("proj_test"), { pending: true });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    expect(await f.receipts("h1")).toEqual([undefined]);expect(await f.reports("h1")).toHaveLength(1);
  });
  it("a delivery that finds no valid helper sender stays queued, marked delivery failed", async () => {
    const f = await fixture();
    f.invalidSenders.add("h1");
    await f.finish("h1");
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toEqual([]);
    expect(f.intents()).toMatchObject([{tries:1,diagnostic:"No live sender"}]);expect(await f.receipts("h1")).toEqual([undefined]);
    const view = await f.p.router.view(f.rows.get("d1")!, { projectChild: true, coordinatorThreadId: "coord" });
    expect(view).toMatchObject({ deliveryFailed: true, queued: true });
  });
});

describe("failure retry", () => {
  const failed = (f: Awaited<ReturnType<typeof fixture>>, attemptNumber: number, requestId = "req_1") => f.p.router.failed({ threadId: "d1", requestId, attemptNumber });
  it("retries once after a minute, shows Waiting, and marks a successful retry", async () => {
    const f = await fixture();
    f.set("d1", { status: "error" });
    await failed(f, 1);
    expect(f.a.retryTurn).toHaveBeenCalledExactlyOnceWith("d1", "req_1", 1_000_000 + RETRY_DELAY_MS);
    expect((await f.model()).waiting[0]).toMatchObject({ id: "d1" });
    f.set("d1", { status: "active" });
    await f.finish("d1");
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "retried" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
    expect((await f.model()).ready.find(r => r.id === "d1")!.chips).toEqual([{ kind: "retried" }]);
  });
  it("the platform's own retry send is not owner input: no hold, no new episode", async () => {
    const f = await fixture();
    f.set("d1", { status: "error" });
    await failed(f, 1);
    await f.p.mutate('proj_test',() => f.p.router.input({ projectId: "p", threadId: "d1", kind: "owner", sender: null }));
    expect(f.kv.get(K.routeHoldPrefix + "d1")).toBeFalsy();
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "scheduled", issued: true });
  });
  it("a second failure stays Failed without a question count or further retry", async () => {
    const f = await fixture();
    f.set("d1", { status: "error" });
    await failed(f, 1);
    await failed(f, 2, "req_2");
    expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
    expect((await f.model()).failed[0]).toMatchObject({ id: "d1", chips: [{ kind: "failedTwice" }] });
  });
  it("a failed helper after its retry is an info chip, not Needs you; replaced or not, the owner is not asked", async () => {
    const f = await fixture();
    f.set("h1", { status: "error" });
    await f.p.router.failed({ threadId: "h1", requestId: "r", attemptNumber: 1 });
    expect((await f.model()).needsYou).toEqual([]);
    await f.p.router.failed({ threadId: "h1", requestId: "r2", attemptNumber: 2 });
    const m = await f.model();
    expect(m.needsYou).toEqual([]);
    expect(m.ready[0]).toMatchObject({ id: "d1", chips: [{ kind: "helperFailed", role: "helper" }] }); // the direction was told (T1) and is idle until execution starts
    f.rows.set("h2", row("h2", "d1")); f.set("h2", { status: "active" }); // replaced by a new helper
    expect((await f.model()).needsYou).toEqual([]);
    await f.advance(DIGEST_WINDOW_MS);
    f.set("h2", { status: "idle" });
    const after = await f.model();
    expect(after.needsYou).toEqual([]);
    expect(after.ready[0]).toMatchObject({ id: "d1", chips: [{ kind: "helperFailed", role: "helper" }] });
  });
  it("ignores a repeated event of the same failure", async () => {
    const f = await fixture();
    f.set("d1", { status: "error" });
    await failed(f, 1); await failed(f, 1);
    expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
  });
  it("issues a retry lost between the failure and the send exactly once after a restart", async () => {
    const f = await fixture();
    f.set("d1", { status: "error" });
    f.kv.set(K.routeRetryPrefix + "d1", { requestId: "req_1", state: "scheduled", issued: false, dueAt: 1_000_000 + RETRY_DELAY_MS });
    const p2 = f.restart();
    await p2.router.scan(); // Activation enters outside ownership; pages own their groups.
    await p2.router.scan(); // Activation enters outside ownership; pages own their groups.
    expect(f.a.retryTurn).toHaveBeenCalledExactlyOnceWith("d1", "req_1", 1_000_000 + RETRY_DELAY_MS);
  });
  it("a retry the host refuses is a second failure", async () => {
    const f = await fixture();
    vi.mocked(f.a.retryTurn).mockRejectedValueOnce(new Error("gone"));
    f.set("d1", { status: "error" });
    await failed(f, 1);
    expect((await f.model()).failed[0]).toMatchObject({ chips: [{ kind: "failedTwice" }] });
  });
});

describe("wprojects_wake", () => {
  it("schedules the thread's own next turn with itself as sender", async () => {
    const f = await fixture();
    const result = await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 30, note: "check CI" }, f.ctx("d1"));
    expect(result).toMatchObject({ ok: true, inMinutes: 30, wakeAt: 1_000_000 + 30 * 60_000 });
    expect(f.a.scheduleSend).toHaveBeenCalledExactlyOnceWith("d1", "check CI", 1_000_000 + 30 * 60_000, "d1");
    expect((await f.model()).waiting[0]).toMatchObject({ id: "d1", chips: [{ kind: "scheduled", at: 2_800_000 }] });
  });
  it.each([[0], [1441], [1.5], ["x"], [undefined]])("refuses inMinutes %s", async inMinutes => {
    const f = await fixture();
    expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes }, f.ctx("d1"))).toMatchObject({ ok: false, refusal: "invalid-args" });
    expect(f.a.scheduleSend).not.toHaveBeenCalled();
  });
  it("accepts the bounds 1 and 1440", async () => {
    const f = await fixture();
    for (const inMinutes of [1, 1440]) expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes }, f.ctx("d1"))).toMatchObject({ ok: true });
  });
  it("is self-only: the coordinator and unmanaged threads are refused, and a thread cannot name another", async () => {
    const f = await fixture();
    for (const id of ["coord", "out"]) expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 5 }, f.ctx(id))).toMatchObject({ ok: false });
    expect(await f.p.invoke(TOOL_NAMES.wake, { inMinutes: 5, threadId: "d2" }, f.ctx("d1"))).toMatchObject({ ok: false, refusal: "invalid-args" });
    expect(f.a.scheduleSend).not.toHaveBeenCalled();
  });
});

describe("upward guard", () => {
  it("is upward from any managed thread to an ancestor, never downward or to itself", async () => {
    const f = await fixture();
    const up = (from: string, to: string) => f.p.router.isUpward("proj_test", from, to);
    expect(await up("d1", "coord")).toBe(true);
    expect(await up("h1", "d1")).toBe(true);
    expect(await up("h1", "coord")).toBe(true);
    expect(await up("coord", "d1")).toBe(false);
    expect(await up("d1", "h1")).toBe(false);
    expect(await up("d1", "d2")).toBe(false);
    expect(await up("d1", "d1")).toBe(false);
    expect(await up("out", "coord")).toBe(false);
  });
});

describe("stored declarations and flags", () => {
  it("an idle stores no episode, nudge, attention record or tell and sends only digests", async () => {
    const f = await fixture();
    await f.finish("d1", "What next?");
    await f.advance(30 * 60_000 - DIGEST_WINDOW_MS);
    for (const key of f.kv.keys()) expect(LEGACY_KV_PREFIXES.some(prefix => key.startsWith(prefix)) || key.startsWith("attention")).toBe(false);
    for (const message of f.sent) { expect(message).toMatchObject({to:"coord",sender:"d1"});expect(bodies(message)).toMatchObject([{threadId:"d1",kind:"result",summary:"What next?"}]); }
    expect(f.a.markResolved).not.toHaveBeenCalled();
  });
  it("a stored owner-direct flag is ignored", async () => {
    const f = await fixture();
    f.kv.set("ownerDirect:d1", true);
    await f.finish("d1"); await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1);
  });
  it.each([
    ["needs-owner", { state: "needs-owner", question: "Which one?" }],
    ["blocked", { state: "blocked", reason: "No lab", owner: "owner", action: "prepare" }],
  ])("a stored %s declaration neither raises Needs you nor shows a row line", async (_name, value) => {
    const f = await fixture();
    f.kv.set("outcome:d1", { ...value, at: 1, boundIdleAt: 2 });
    f.kv.set("outcome:h1", { ...value, at: 1, boundIdleAt: 2 });
    const model = await f.model();
    expect(model.needsYou).toEqual([]);
    expect(model.ready.map(r => r.id).sort()).toEqual(["d1", "d2"]);
    for (const row of [...model.ready, ...model.needsYou]) expect(row.chips).toEqual([]);
    const { outcomes } = await f.p.router.readState(await f.brain.read("proj_test", false), [...f.rows.values()].filter(t => t.parentThreadId !== null));
    expect(JSON.stringify(outcomes)).not.toMatch(/Which one|No lab|declared|blocked/);
  });
  it("derives task states from host facts with coordinator owning Idle, no agent claim", async () => {
    const f = await fixture();
    const view = async (id = "d1") => (await f.p.router.taskView({ ...f.rows.get(id)! }, undefined));
    expect(await view()).toMatchObject({ taskStatus: "ready", nextActor: "coordinator", taskManaged: true });
    f.set("d1", { status: "active" });
    expect(await view()).toMatchObject({ taskStatus: "working", nextActor: "agent" });
    f.set("d1", { status: "error" });
    expect(await view()).toMatchObject({ taskStatus: "error", nextActor: "owner", taskReason: "Error" });
    f.set("d1", { status: "idle" });
    vi.mocked(f.a.idleSignals).mockResolvedValueOnce({ pending: true, busy: false } as never);
    expect(await view()).toMatchObject({ taskStatus: "needs-you", nextActor: "owner" });
    f.meta.set("d1", { resolved: true });
    expect(await view()).toMatchObject({ taskStatus: "done", nextActor: null });
    f.meta.set("d1", {});
    f.kv.set(`${K.routeHoldPrefix}d1`, true);
    const held = await view();
    expect(held).toMatchObject({taskManaged:true,taskStatus:"ready"});
    expect(f.kv.get(K.routeHoldPrefix+"d1")).toBe(true);
    expect(await f.p.router.taskView({ ...f.rows.get("coord")! })).toMatchObject({ taskManaged: false });
    expect((await f.p.router.taskView({ ...f.rows.get("coord")! })).taskStatus).toBeUndefined();
  });
  it("the outcome tool is not registered", async () => {
    expect(Object.values(TOOL_NAMES)).toContain("wprojects_outcome");
    const f=await fixture();await f.finish("d1","native report");expect(await f.reports("d1")).toMatchObject([{threadId:"d1",parentId:"coord",summary:"native report"}]);
    expect(await f.p.invoke(TOOL_NAMES.outcome,{kind:"result",summary:"spoof",threadId:"d2"},f.ctx("d1"))).toMatchObject({ok:false,refusal:"invalid-args"});
    expect(await f.reports()).toHaveLength(1);
  });
});

it('reads last results concurrently within eight and propagates storage errors',async()=>{
 const f=await fixture();let active=0,peak=0;const releases:(()=>void)[]=[];
 for(let i=0;i<20;i++)f.rows.set(`bench${i}`,row(`bench${i}`,'coord'));
 const original=f.a.kvGet;
 f.a.kvGet=async key=>{if(key.startsWith(K.lastResultPrefix)){active++;peak=Math.max(peak,active);await new Promise<void>(r=>releases.push(r));active--;return {text:key} as any;}return original(key);};
 const read=f.model();await vi.waitFor(()=>expect(active).toBe(8));
 while(releases.length || active){releases.splice(0).forEach(r=>r());await vi.advanceTimersByTimeAsync(0);}
 await read;expect(peak).toBe(8);
 f.a.kvGet=async key=>{if(key.startsWith(K.lastResultPrefix))throw Error('KV unavailable');return original(key);};
 await expect(f.model()).rejects.toThrow('KV unavailable');
});
it('reuses one metadata read per child in the aggregate model',async()=>{
 const f=await fixture();vi.mocked(f.a.getMetadata).mockClear();await f.model();
 for(const id of ['d1','d2','h1'])expect(vi.mocked(f.a.getMetadata).mock.calls.filter(([asked])=>asked===id)).toHaveLength(1);
});

describe('native digest hold',()=>{
 it('waits for a native pending interaction, ignoring legacy choice bytes',async()=>{
  const f=await fixture();let pending=true;
  vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:id==='coord'&&pending,busy:false}));
  f.set('coord',{status:'idle'});
  f.kv.set(K.routeChoicePrefix+'coord',{turn:1});
  await f.finish('d1');await f.advance(DIGEST_WINDOW_MS*2);expect(f.sent).toEqual([]);
  pending=false;f.set('coord',{status:'idle'});await f.advance(DIGEST_WINDOW_MS);
  expect(f.sent).toHaveLength(1);expect(f.kv.get(K.routeChoicePrefix+'coord')).toEqual({turn:1});
 });
 it.each(['active','starting','stopping'])('queues an outcome once behind a %s coordinator without claiming parent choice',async status=>{
  const f=await fixture();
  f.set('coord',{status:status as ThreadInfo['status']});
  vi.mocked(f.a.sendUserMessage).mockImplementation(async(to,text,sender)=>{
   f.sent.push({to,text,sender});return {delivery:'queued' as const,queuedId:'native-queued'};
  });
  await f.finish('d2');
  expect((await f.p.router.view(f.rows.get('d2')!,await f.a.getMetadata('d2'))).deliveryDeferred).toBeUndefined();
  await f.advance(DIGEST_WINDOW_MS*2);
  expect(f.sent).toHaveLength(1);
  expect(await f.receipts('d2')).toMatchObject([{state:'accepted',queuedId:'native-queued'}]);
 });
 it('counts coordinator and helper questions with details read failure and clears on next read',async()=>{
  const f=await fixture();let pending=true;
  vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:pending&&['coord','h1'].includes(id),busy:false}));
  f.a.pendingQuestion=async()=>{throw Error('unavailable');};
  const m=await f.model();expect(m.attention).toBe(2);expect(m.agents.needsYou).toBe(2);expect(m.projection.attention.find(e=>e.threadId==='h1')?.text).toBe('Waiting for your choice');
  pending=false;expect((await f.model()).attention).toBe(0);
 });
 it('reads question details only for native-pending threads; canonical card attention stays separate',async()=>{
  const f=await fixture();let pending=false;
  vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:pending&&id==='h1',busy:false}));
  f.a.pendingQuestion=vi.fn(async()=>({coverage:'complete' as const,prompts:[]}));
  await f.model();expect(f.a.pendingQuestion).not.toHaveBeenCalled();
  pending=true;await f.model();expect(f.a.pendingQuestion).toHaveBeenCalledExactlyOnceWith('h1');
 });
});

/** Each failed send, until the cap. A refused sender counts at once; a transport error is ambiguous and counts when the probe proves absence. */
async function expectCap(f: Awaited<ReturnType<typeof fixture>>, mode: string, source: string) {
  for (let sends = 1; sends <= DELIVERY_TRIES; sends++) {
    const counted = mode === "invalid" ? sends : sends - 1;
    // A terminal batch is gone; its once state keeps the count.
    if (counted === DELIVERY_TRIES) break;
    expect(f.intents()).toMatchObject([{ tries: counted, state: mode === "invalid" ? "prepared" : "uncertain" }]);
    await f.advance(Math.min(DELIVERY_RETRY_MS * 2 ** (sends - 1), DELIVERY_RETRY_CAP_MS));
  }
  expect(f.onces()).toMatchObject([{ tries: DELIVERY_TRIES, state: "failed" }]);
  expect(await f.receipts(source)).toMatchObject([{ state: "delivery-failed" }]);
}

describe("S2 delivery automaton", () => {
  it.each(["transport", "invalid"])("D5 %s failures rearm with backoff and become terminal", async mode => {
    const f = await fixture();
    if (mode === "invalid") f.invalidSenders.add("d1"); else vi.mocked(f.a.sendUserMessage).mockRejectedValue(new Error("transport"));
    await f.finish("d1"); await f.advance(DIGEST_WINDOW_MS);
    await expectCap(f, mode, "d1");
    expect((await f.model()).working.map(r => r.id)).not.toContain("d1");
    expect(await f.p.router.view(f.rows.get("d1")!, await f.a.getMetadata("d1"))).toMatchObject({ queued: false, deliveryFailed: true });
    const calls = vi.mocked(f.a.sendUserMessage).mock.calls.length;
    f.set("coord", { status: "active" }); await f.p.router.flush("coord"); await f.advance(DELIVERY_RETRY_CAP_MS);
    expect(f.a.sendUserMessage).toHaveBeenCalledTimes(calls);
  });
  it("N4 nothing live retains terminal and future entries, removes gone terminal", async () => {
    const f = await fixture();
    const terminal = { directionId: "d1", key: "old", at: 1, terminal: true, failed: true };
    const future = { directionId: "d2", key: "later", at: 1, nextAt: Date.now() + 999999 };
    f.kv.set(K.routeOutboxPrefix + "coord", { projectId: "proj_test", entries: [terminal, future] });
    vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:id==='coord',busy:false})); // a real interaction holds the live entry
    await f.p.router.reconcile("proj_test");await f.p.router.flush("coord");
    expect(f.kv.get(K.routeOutboxPrefix + "coord")).toMatchObject({ entries: [terminal, future] });
    f.set("d1", { archivedAt: Date.now() }); await f.p.router.flush("coord");
    expect(f.kv.get(K.routeOutboxPrefix+"coord")).toMatchObject({entries:[terminal,future]});
    expect((await f.p.router.outboxCounts("coord"))).toEqual({d2:1});
    expect(await f.receipts("d1")).toMatchObject([{state:"delivery-failed"}]);expect(f.sent).toEqual([]);
  });
  it("terminal Hand back restores returned and a new Hand back replaces it", async () => {
    const f=await fixture();expect(f.p.router).not.toHaveProperty("handBack");
    const box={projectId:"proj_test",entries:[{directionId:"d1",key:"handback:1",at:0,handBack:true,terminal:true,failed:true}]};
    f.kv.set(K.routeOutboxPrefix+"coord",box);f.kv.set(K.routeReturnedPrefix+"d1",true);
    await f.p.router.reconcile("proj_test");await f.advance(DELIVERY_RETRY_CAP_MS);
    expect(f.sent).toEqual([]);expect(await f.reports()).toEqual([]);
    expect((await f.p.router.outboxCounts("coord"))).toEqual({});
    expect(await f.p.router.view(f.rows.get("d1")!,await f.a.getMetadata("d1"))).toMatchObject({queued:false,deliveryFailed:false});
    expect(f.kv.get(K.routeOutboxPrefix+"coord")).toEqual(box);expect(f.kv.get(K.routeReturnedPrefix+"d1")).toBe(true);
  });
  it("queued is delivered once and records queuedId plus both turns", async () => {
    const f = await fixture(); vi.mocked(f.a.sendUserMessage).mockResolvedValue({ delivery: "queued", queuedId: "q1" });
    await f.finish("d1"); await f.finish("d1", "new");
    await f.advance(DIGEST_WINDOW_MS); await f.p.router.flush("coord");
    expect(f.a.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted",queuedId:"q1"},{state:"accepted",queuedId:"q1"}]);
    const envelope=JSON.parse(vi.mocked(f.a.sendUserMessage).mock.calls[0]![1]) as {records:OutcomeRecord[]};
    expect(envelope.records.map(r=>r.summary)).toEqual(["Built it","new"]);
  });
  it("T1 drops T2 unhandled, then a new direction turn delivers", async () => {
    const f=await fixture();await f.finish("d1","first");await f.finish("h1");
    await f.p.router.flush("coord");expect(f.sent).toEqual([]);expect(await f.receipts("d1")).toEqual([undefined]);
    f.mature();await f.p.router.flushHelpers("coord");await f.advance(1); // The next recipient is a separately admitted maintenance unit.
    expect(f.sent.map(m=>m.to)).toEqual(["d1","coord"]);
    expect(bodies(f.sent[1]!)).toMatchObject([{summary:"first"}]);
    await f.finish("d1","next");f.mature();await f.p.router.flush("coord");
    expect(f.sent.map(m=>m.to)).toEqual(["d1","coord","coord"]);expect(bodies(f.sent[2]!)).toMatchObject([{summary:"next"}]);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted"},{state:"accepted"}]);
    await f.p.router.flush("coord");expect(f.sent).toHaveLength(3);
  });
  it.each(["held", "returned", "looping"])("D3 %s Ready records the key without changing delivery at", async rule => {
    const f = await fixture();
    f.kv.set(K.routeDeliveredPrefix + "d1", { keys: [], at: 12 });
    f.kv.set((rule === "held" ? K.routeHoldPrefix : rule === "returned" ? K.routeReturnedPrefix : K.routeLoopPrefix) + "d1", rule === "looping" ? { count: 3, looping: true } : true);
    await f.finish("d1"); expect(f.kv.get(K.routeDeliveredPrefix + "d1")).toEqual({ keys: [], at: 12 });
    expect(await f.receipts("d1")).toEqual([undefined]);
    f.mature(); await f.p.router.flush("coord"); expect(f.sent).toHaveLength(1);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);
    expect(f.kv.get(K.routeDeliveredPrefix+"d1")).toEqual({keys:[],at:12});
  });
  it.each([false, true])("D6 final failure, refused=%s, is idempotent with no rider duplicate", async refused => {
    const f = await fixture(); f.set("d1", { status: "error" });
    if (refused) vi.mocked(f.a.retryTurn).mockRejectedValue(new Error("refused"));
    await f.p.router.failed({ threadId: "d1", requestId: "r", attemptNumber: refused ? 1 : 2 });
    await f.p.router.failed({ threadId: "d1", requestId: "r", attemptNumber: 2 });
    f.mature(); await f.p.router.flush("coord");
    expect(f.sent).toHaveLength(1); expect(f.sent[0]).toMatchObject({sender:"d1",to:"coord"});
    expect(stored(f,f.sent[0]!)).toMatchObject([{kind:"failure",requestId:"r",summary:refused?"Native retry refused":"Native task failed twice"}]);
    await f.p.router.flush("coord");expect(f.sent).toHaveLength(1);
  });
  it.each(["route", "helper"])("D10 %s box survives transition, disabled project clears", async kind => {
    const f = await fixture(); await f.finish(kind === "route" ? "d1" : "h1");
    const key = (kind === "route" ? K.routeOutboxPrefix : K.helperOutboxPrefix) + "coord";
    const before = f.kv.get(key); f.kv.set(transitionKey("proj_test"), { pending: true });
    await (kind === "route" ? f.p.router.flush("coord") : f.p.router.flushHelpers("coord")); expect(f.kv.get(key)).toEqual(before);
    await f.brain.disable("proj_test"); await (kind === "route" ? f.p.router.flush("coord") : f.p.router.flushHelpers("coord")); expect(f.kv.has(key)).toBe(false);
  });
});

describe("S2 reconciliation", () => {
  async function fresh() {
    const f = await fixture(); f.kv.set(K.routeReconcileCutoverPrefix + "proj_test", { at: Date.now() - 1 });
    for (const id of ["d2"]) f.kv.set(K.routeDeliveredPrefix + id, { keys: [`${id}@1`], at: 0 });
    f.kv.set(K.helperHandledPrefix + "h1", { key: "h1@1" });
    return f;
  }
  it("D8 interrupted latest terminal is never Ready or summarized with event time", async () => {
    const f = await fresh(); f.set("d1", { turn: null });
    await f.p.idle({ thread: { ...f.rows.get("d1")!, turn: 999 }, lastAssistantText: "stale" });
    expect(f.kv.get(K.routeOutboxPrefix + "coord")).toBeUndefined();
    expect(f.kv.get(K.lastResultPrefix + "d1")).toBeUndefined();
  });
  it("D2 missed Ready and live idle share one entry and fresh candidate result", async () => {
    const f = await fresh(); f.kv.set(K.lastResultPrefix + "d1", { text: "stale" });
    await f.admit("d1", "recovered"); await f.p.router.reconcile("proj_test"); await f.p.router.idle(f.rows.get("d1")!, "same");
    expect(await f.reports("d1")).toMatchObject([{summary:"recovered"}]); f.mature();
    await f.p.router.flush("coord"); expect(bodies(f.sent[0]!)).toMatchObject([{summary:"recovered"}]);
  });
  it("D2 missed helper end and missed retry completion", async () => {
    const f = await fresh(); f.kv.delete(K.helperHandledPrefix + "h1");
    f.kv.set(K.routeRetryPrefix + "h1", { requestId: "r", state: "scheduled", issued: true, dueAt: 1 });
    await f.admit("h1", "recovered helper"); await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeRetryPrefix + "h1")).toMatchObject({ state: "retried", at: Date.now() });
    expect(f.kv.get(K.helperHandledPrefix + "h1")).toBeUndefined();
    f.mature(); await f.p.router.flushHelpers("coord"); expect(f.sent[0]).toMatchObject({ to: "d1", sender: "h1" });
  });
  it("D2 missed failure schedules before retry and m2 stamps every retry write", async () => {
    const f = await fresh(); f.set("d1", { status: "error", turn: null });
    vi.mocked(f.a.retryTurn).mockImplementation(async () => { expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "scheduled", issued: false, at: Date.now() }); });
    await f.p.router.reconcile("proj_test");
    expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
    const writes = vi.mocked(f.a.kvSet).mock.calls.filter(([k,v]) => k === K.routeRetryPrefix + "d1" && v);
    expect(writes.length).toBeGreaterThanOrEqual(2); for (const [,v] of writes) expect(v).toHaveProperty("at", Date.now());
  });
  it.each(["scheduled", "failedTwice"])("D2 original same-request failure %s is stamped without retry; next pass reads nothing", async state => {
    const f = await fresh(); f.set("d1", { status: "error", turn: null });
    const dueAt = Date.now() + RETRY_DELAY_MS;
    f.kv.set(K.routeRetryPrefix + "d1", { requestId: "lost", state, issued: true, dueAt, at: 1 });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toEqual({ requestId: "lost", state, issued: true, dueAt, at: Date.now() });
    await f.p.router.reconcile("proj_test"); expect(f.a.candidateFailure).toHaveBeenCalledTimes(1); expect(f.a.retryTurn).not.toHaveBeenCalled();
  });
  it.each(["retried", "seen", "failedTwice"])("D2 missed new input over closed %s retries the new request", async state => {
    const f = await fresh(); f.set("d1", { status: "error", turn: null });
    f.kv.set(K.routeRetryPrefix + "d1", { requestId: "previous", state, issued: true, dueAt: 1 });
    await f.p.router.reconcile("proj_test"); expect(f.a.retryTurn).toHaveBeenCalledExactlyOnceWith("d1", "lost", Date.now() + RETRY_DELAY_MS);
  });
  it("D2 old terminal moved without a turn is seen, including m2 at refresh", async () => {
    const f = await fresh(); f.set("d1", { status: "error", turn: null });
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "old", createdAt: 1 });
    await f.p.router.reconcile("proj_test"); expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "seen", at: Date.now() });
    await f.p.router.reconcile("proj_test"); expect(f.a.candidateFailure).toHaveBeenCalledTimes(1); expect(f.a.retryTurn).not.toHaveBeenCalled();
  });
  it.each(["resolved", "archived"])("m1 obsolete helper of %s direction is handled without repeat history", async rule => {
    const f = await fresh(); f.kv.delete(K.helperHandledPrefix + "h1");
    await f.admit("h1");
    if (rule === "resolved") f.meta.set("d1", { resolved: true });
    if (rule === "archived") f.set("d1", { archivedAt: Date.now() });
    await f.p.router.reconcile("proj_test");f.mature();await f.p.router.flushHelpers("coord");
    expect(await f.receipts("h1")).toMatchObject([{state:"terminal-obsolete",reason:rule==="resolved"?"parent-resolved":"parent-archived"}]);
    expect(f.kv.get(K.helperHandledPrefix+"h1")).toBeUndefined();
    await f.p.router.reconcile("proj_test"); expect(f.sent).toEqual([]);
  });
  it.each(["held", "returned", "looping"])("T1 reconciles a pending helper despite %s direction", async rule => {
    const f = await fresh(); f.kv.delete(K.helperHandledPrefix + "h1");
    const prefix = rule === "held" ? K.routeHoldPrefix : rule === "returned" ? K.routeReturnedPrefix : K.routeLoopPrefix;
    const policy = rule === "looping" ? { count: 3, looping: true } : true;
    f.kv.set(prefix + "d1", policy);
    await f.admit("h1", "recovered"); await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.helperHandledPrefix + "h1")).toBeUndefined();
    f.mature(); await f.p.router.flushHelpers("coord");
    expect(f.sent).toHaveLength(1);expect(f.sent[0]).toMatchObject({to:"d1",sender:"h1"});expect(bodies(f.sent[0]!)).toMatchObject([{threadId:"h1",summary:"recovered"}]);
    expect(f.kv.get(K.helperHandledPrefix+"h1")).toBeUndefined();expect(await f.receipts("h1")).toMatchObject([{state:"accepted"}]);
    expect(f.kv.get(prefix + "d1")).toEqual(policy);
    await f.p.router.reconcile("proj_test"); await f.p.router.flushHelpers("coord");
    expect(f.sent).toHaveLength(1);
  });
  it.each(["held", "returned", "looping"])("T1 live helper reaches a %s direction", async rule => {
    const f = await fresh();
    const prefix = rule === "held" ? K.routeHoldPrefix : rule === "returned" ? K.routeReturnedPrefix : K.routeLoopPrefix;
    f.kv.set(prefix + "d1", rule === "looping" ? { count: 3, looping: true } : true);
    await f.finish("h1");
    expect(f.kv.get(K.helperHandledPrefix + "h1")).toEqual({ key: "h1@1" });
    await f.advance(DIGEST_WINDOW_MS);
    expect(f.sent).toHaveLength(1); expect(f.sent[0]).toMatchObject({ to: "d1", sender: "h1" });
    expect(f.kv.get(K.helperHandledPrefix+"h1")).toEqual({key:"h1@1"});
    expect(await f.receipts("h1")).toMatchObject([{state:"accepted"}]);
    await f.p.router.input({projectId:"proj_test",threadId:"d1",kind:"internal",sender:"h1"});
    expect(await f.receipts("h1")).toMatchObject([{state:"accepted"}]);
  });
  it("T1 queued helper survives owner hold and failed delivery until reconciliation sends it", async () => {
    const f = await fresh(); await f.finish("h1");
    await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "owner", sender: null });
    vi.mocked(f.a.sendUserMessage).mockRejectedValueOnce(new Error("transport"));
    f.mature(); await f.p.router.flushHelpers("coord");
    expect(f.intents()).toMatchObject([{tries:0,state:"uncertain"}]);expect(await f.receipts("h1")).toEqual([undefined]);
    expect(f.kv.get(K.helperHandledPrefix + "h1")).toEqual({ key: "h1@1" });
    await f.p.router.reconcile("proj_test"); await f.advance(DELIVERY_RETRY_MS);
    expect(f.sent).toHaveLength(1); expect(f.sent[0]).toMatchObject({ to: "d1", sender: "h1" });
    expect(f.kv.has(K.helperOutboxPrefix + "coord")).toBe(false);
    expect(await f.receipts("h1")).toMatchObject([{state:"accepted"}]);expect(f.kv.get(K.helperHandledPrefix+"h1")).toEqual({key:"h1@1"});
  });
  it("T1 terminal result stays pending when another helper ends, without automatic replay", async () => {
    const f = await fresh(); await f.finish("h1");
    const original=(await f.reports("h1"))[0]!;
    f.kv.set(OP.delivery+original.outcomeId,{state:"delivery-failed",at:Date.now(),reason:"transport-exhausted"});
    f.rows.set("h2", row("h2", "d1")); await f.finish("h2");
    f.mature();await f.p.router.flushHelpers("coord");
    expect(f.sent).toHaveLength(1);expect(bodies(f.sent[0]!).map(r=>r.threadId)).toEqual(["h2"]);
    expect(f.kv.get(K.helperHandledPrefix + "h1")).toEqual({ key: "h1@1" });
    expect(await f.a.kvGet(OP.delivery+original.outcomeId)).toMatchObject({state:"delivery-failed"});
    await f.p.router.reconcile("proj_test"); await f.p.router.flushHelpers("coord");
    expect(f.sent).toHaveLength(1);
    await f.finish("h1", "new report"); f.mature(); await f.p.router.flushHelpers("coord");
    expect(f.sent).toHaveLength(2);
    expect(await f.a.kvGet(OP.delivery+original.outcomeId)).toMatchObject({state:"delivery-failed"});expect(await f.receipts("h1")).toEqual(expect.arrayContaining([expect.objectContaining({state:"accepted"})]));
    expect(f.kv.has(K.helperOutboxPrefix + "coord")).toBe(false);
  });
  it("D4 I4 K Ready, K old errors and 25 helpers seed with zero traffic over N passes", async () => {
    const f = await fixture();
    for (let i = 0; i < 25; i++) { f.rows.set(`h${i}`, row(`h${i}`, "d1")); f.rows.set(`e${i}`, { ...row(`e${i}`, "coord"), status: "error", turn: null }); f.rows.set(`d${i+3}`, row(`d${i+3}`, "coord")); }
    await f.p.router.reconcile("proj_test");
    const before = structuredClone([...f.kv]);
    for (let i = 0; i < 4; i++) await f.p.router.reconcile("proj_test");
    expect([...f.kv]).toEqual(before); expect(f.sent).toEqual([]); expect(f.a.retryTurn).not.toHaveBeenCalled();
    expect([...f.kv.keys()].filter(k => k.startsWith(K.routeOutboxPrefix) || k.startsWith(K.helperOutboxPrefix))).toEqual([]);
    expect(f.a.candidateFailure).not.toHaveBeenCalled();
    f.set("d2", { updatedAt: Date.now() + 1 }); await f.p.router.reconcile("proj_test");
  });
  it("D10 adopts both old boxes, deduplicates, drops departed directions", async () => {
    const f = await fresh(); f.kv.set(K.routeDeliveredPrefix + "d1", { keys: ["d1@1"], at: 0 });
    const e = { directionId: "d1", key: "d1@3", at: Date.now() };
    f.kv.set(K.routeOutboxPrefix + "old", { projectId: "proj_test", entries: [e, { ...e, directionId: "gone", key: "gone@1" }] });
    f.kv.set(K.helperOutboxPrefix + "old", { projectId: "proj_test", entries: [{ ...e, helperId: "h1", key: "h1@2", title: "h1" }] });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeOutboxPrefix+"old")).toMatchObject({entries:[e,expect.objectContaining({directionId:"gone"})]});
    expect(f.kv.has(K.helperOutboxPrefix+"old")).toBe(true);
    expect((await f.reports()).map(r=>r.threadId).sort()).toEqual(["d1","h1"]);
    const snapshot=structuredClone([...f.kv]);await f.p.router.reconcile("proj_test");expect([...f.kv]).toEqual(snapshot);
  });
});

describe("S2 invariants and recovery boundaries", () => {
  const seed = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await f.p.router.reconcile("proj_test"); vi.setSystemTime(Date.now() + 10);
    for (const t of f.rows.values()) t.updatedAt = Date.now();
  };
  it.each(["Hand back delivered", "held returned", "returned", "wake", "retry", "looping", "flush owner rule", "resolved", "archived", "25+ reported helpers"])("I1 no extra wakes: %s times N passes", async ending => {
    const f = await fixture(); await seed(f);
    if (ending === "25+ reported helpers") {
      for (let i = 2; i < 28; i++) { const id = `h${i}`; f.rows.set(id, row(id, "d1")); await f.finish(id); }
      await f.finish("h1"); await f.p.router.flushHelpers("coord");
    }
    if (["returned", "wake", "retry"].includes(ending)) f.kv.set(K.routeReturnedPrefix + "d1", true);
    if (ending === "held returned") f.kv.set(K.routeHoldPrefix + "d1", true);
    if (ending === "looping") f.kv.set(K.routeLoopPrefix + "d1", { count: 3, looping: true });


    if (ending === "wake") await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "wake", sender: "d1" });
    if (ending === "retry") {
      f.kv.set(K.routeRetryPrefix + "d1", { requestId: "r", state: "scheduled", issued: true, dueAt: Date.now() });
      await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "owner", sender: null });
    }
    await f.finish("d1");
    if (ending === "resolved") f.meta.set("d1", { resolved: true });
    if (ending === "archived") f.set("d1", { archivedAt: Date.now() });
    if (ending === "flush owner rule") f.kv.set(K.routeHoldPrefix + "d1", true);
    if (ending === "Hand back delivered") expect(f.p.router).not.toHaveProperty("handBack");
    f.mature(); await f.p.router.flush("coord");
    const n = f.sent.length;
    for (let i = 0; i < 5; i++) { await f.p.router.reconcile("proj_test"); await f.p.router.flush("coord"); await f.p.router.flushHelpers("coord"); }
    expect(f.sent).toHaveLength(n);
    expect(f.kv.has(K.routeOutboxPrefix + "coord")).toBe(false); expect(f.kv.has(K.helperOutboxPrefix + "coord")).toBe(false);
    if (ending === "looping") expect(f.kv.get(K.routeLoopPrefix + "d1")).toEqual({ count: 3, looping: true });
    if (ending === "25+ reported helpers") { expect((await f.reports()).filter(r=>r.threadId.startsWith("h"))).toHaveLength(27); expect((await f.p.router.outcomes.open("proj_test")).filter(o=>!o.receipt).map(o=>o.record)).toEqual([]); }
  });
  it("I1 lost Ready sends exactly once per window; I2 pass/live races and KV snapshots are idempotent", async () => {
    const f = await fixture(); await seed(f); await f.admit("d1");
    await f.p.router.reconcile("proj_test"); const snapshot = structuredClone([...f.kv]);
    const writes = vi.mocked(f.a.kvSet).mock.calls.length;
    await f.p.router.reconcile("proj_test"); await f.p.router.idle(f.rows.get("d1")!, "same");
    expect([...f.kv]).toEqual(snapshot); expect(f.a.kvSet).toHaveBeenCalledTimes(writes);
    await f.advance(DIGEST_WINDOW_MS); expect(f.sent).toHaveLength(1);
    for (let i = 0; i < 5; i++) await f.p.router.reconcile("proj_test");
    await f.advance(DIGEST_WINDOW_MS); expect(f.sent).toHaveLength(1);
  });
  it.each(["held", "returned", "looping"].flatMap(rule => ["Ready", "Failed"].map(state => ({ rule, state }))))("I3 owner rules $rule / $state", async ({ rule, state }) => {
    const f = await fixture(); await seed(f);
    const key = rule === "held" ? K.routeHoldPrefix : rule === "returned" ? K.routeReturnedPrefix : K.routeLoopPrefix;
    f.kv.set(key + "d1", rule === "looping" ? { count: 3, looping: true } : true);
    f.set("d1", { turn: state === "Ready" ? 2 : null, status: state === "Ready" ? "idle" : "error" });
    if(state==="Ready") await f.admit("d1");
    if (state === "Failed") f.kv.set(K.routeRetryPrefix + "d1", { requestId: "lost", state: "failedTwice", issued: true, dueAt: 1, at: 1 });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.has(K.routeOutboxPrefix + "coord")).toBe(false); expect(f.sent).toEqual([]);
    f.mature();await f.p.router.flush("coord");expect(f.sent).toHaveLength(1);
    expect(bodies(f.sent[0]!)).toMatchObject([{kind:state==="Ready"?"result":"failure"}]);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);
  });
  it("I4 cutover is per project and crash before marker reruns the seed idempotently", async () => {
    const f = await fixture(), realSet = vi.mocked(f.a.kvSet).getMockImplementation()!;
    const write = vi.spyOn(f.a, "kvSet").mockImplementation(async (k, v) => { if (k === outcomeKey(OP.migration,"failures","proj_test")) throw new Error("crash before marker"); await realSet(k, v); });
    await expect(f.p.router.reconcile("proj_test")).rejects.toThrow("crash before marker");
    const before = structuredClone([...f.kv]); write.mockImplementation(realSet);
    await f.p.router.reconcile("proj_test");
    for (const [key,value] of before) expect(f.kv.get(key)).toEqual(value);
    await f.brain.enable("proj_second", { providerId: "codex", model: "m", effort: "low" });
    const c = await f.brain.read("proj_second"); c.coordinatorThreadId = "coord2"; await f.brain.save(c);
    f.rows.set("coord2", { ...row("coord2", null), projectId: "proj_second" });
    f.rows.set("d3", { ...row("d3", "coord2"), projectId: "proj_second" });
    f.meta.set("d3", { coordinatorThreadId: "coord2" });
    await f.p.router.reconcile("proj_second");
    expect(f.kv.has(outcomeKey(OP.migration,"failures","proj_second"))).toBe(true);
    expect(f.kv.get(outcomeKey(OP.observed,"activity","d3"))).toMatchObject({status:"idle"}); expect(f.kv.has(K.routeDeliveredPrefix+"d3")).toBe(false);
    expect(f.sent).toEqual([]); expect(f.a.retryTurn).not.toHaveBeenCalled();
  });
  it("I5 zero history on a quiet project after warmup, at most two per candidate", async () => {
    const f = await fixture(); f.rows.set("err", { ...row("err", "coord"), turn: null, status: "error" });
    await seed(f);
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "old", createdAt: 1 });
    // A row-only update examines the old failure once, then stamps it seen.
    await f.p.router.reconcile("proj_test"); vi.mocked(f.a.candidateFailure).mockClear();
    for (let i = 0; i < 5; i++) await f.p.router.reconcile("proj_test");
    expect(f.a.candidateFailure).not.toHaveBeenCalled();
    f.set("d1", { turn: 2 }); await f.p.router.reconcile("proj_test");
    expect(vi.mocked(f.a.candidateFailure).mock.calls.length).toBeLessThanOrEqual(2);
   
  });
  it("I6 only native retry is sender-less; all route/helper/wake sends name their sender", async () => {
    const f = await fixture(); await seed(f); await f.finish("h1"); await f.p.router.flushHelpers("coord");
    await f.finish("d1"); await f.p.router.flush("coord");
    f.set("d2", { status: "error", turn: null }); await f.p.router.failed({ threadId: "d2", requestId: "r", attemptNumber: 1 });
    await f.p.router.wake(f.ctx("h1"), { inMinutes: 1 });
    expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
    for (const call of vi.mocked(f.a.sendUserMessage).mock.calls) expect(call[2]).toBeTruthy();
    expect(vi.mocked(f.a.scheduleSend).mock.calls[0]![3]).toBe("h1");
  });
  it("D7 terminal helper releases the dropped turn for exactly one digest", async () => {
    const f=await fixture();await seed(f);await f.finish("d1");await f.finish("h1");
    const helper=(await f.reports("h1"))[0]!;f.kv.set(OP.delivery+helper.outcomeId,{state:"delivery-failed",at:Date.now(),reason:"transport-exhausted"});
    await f.p.router.reconcile("proj_test");await f.p.router.reconcile("proj_test");f.mature();await f.p.router.flush("coord");
    expect(f.sent).toHaveLength(1);expect(bodies(f.sent[0]!)).toMatchObject([{threadId:"d1"}]);
    expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);expect(await f.receipts("h1")).toMatchObject([{state:"delivery-failed"}]);
    await f.p.router.flush("coord");expect(f.sent).toHaveLength(1);
  });
  it.each(["transport", "invalid"])("D5 helper %s delivery rearms twice and terminates at cap", async mode => {
    const f = await fixture();
    if (mode === "invalid") f.invalidSenders.add("h1"); else vi.mocked(f.a.sendUserMessage).mockRejectedValue(new Error("transport"));
    await f.finish("h1"); await f.advance(DIGEST_WINDOW_MS);
    await expectCap(f, mode, "h1");
    expect((f.p.router as any).timers.size).toBe(0);
    await f.p.router.flushHelpers("coord"); expect((f.p.router as any).timers.size).toBe(0);
    expect((await f.p.router.outboxCounts("coord"))).toEqual({});
  });
  // R4: no periodic backstop. After activation nothing re-reads the project on a clock; only terminal
  // events and per-thread timers start work.
  it("R4 activation starts no periodic project reconciliation or stale sweep", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const f = await fixture(), maintain = vi.spyOn(f.p.router, "maintain"), reconcile = vi.spyOn(f.p.router, "reconcile"), stale = vi.spyOn(f.p.router.stale, "maintain");
    const interval = vi.spyOn(globalThis, "setInterval");
    await f.p.router.scan(); reconcile.mockClear(); stale.mockClear();
    for (let i = 0; i < 4; i++) await f.advance(5 * 60_000);
    expect(maintain).not.toHaveBeenCalled(); expect(reconcile).not.toHaveBeenCalled(); expect(stale).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
  });
  it("D1 legacy adoption runs once per project and carries no legacy backoff", async () => {
    const f = await fixture();
    f.kv.set(K.routeOutboxPrefix + "coord", { projectId: "proj_test", entries: [{ directionId: "d1", key: "d1@2", at: 0, nextAt: Date.now() + 1234 }] });
    await f.p.router.reconcile("proj_test"); await f.advance(1); expect(f.sent).toHaveLength(1);
    vi.mocked(f.a.kvList).mockClear();
    f.kv.set(K.helperOutboxPrefix + "d1", { projectId: "proj_test", entries: [{ directionId: "d1", helperId: "h1", key: "h1@1", at: 0 }] });
    await f.p.router.reconcile("proj_test"); await f.advance(DIGEST_WINDOW_MS);
    expect(await f.reports()).toHaveLength(1); expect(f.sent).toHaveLength(1);
    expect(vi.mocked(f.a.kvList).mock.calls.filter(([prefix]) => prefix === K.routeOutboxPrefix || prefix === K.helperOutboxPrefix)).toEqual([]);
  });
  it.each(["scheduled", "issued", "refused", "failedTwice", "retried", "scan reissue"])("m2 Retry.at write path %s", async path => {
    const f = await fixture();
    if (path === "refused") vi.mocked(f.a.retryTurn).mockRejectedValue(new Error("refused"));
    f.set("d1", { status: "error", turn: null });
    if (path === "scan reissue") {
      f.kv.set(K.routeRetryPrefix + "d1", { requestId: "r", state: "scheduled", issued: false, dueAt: 1 }); await f.p.router.scan();
    } else {
      await f.p.router.failed({ threadId: "d1", requestId: "r", attemptNumber: path === "failedTwice" ? 2 : 1 });
      if (path === "retried") await f.finish("d1");
    }
    const writes = vi.mocked(f.a.kvSet).mock.calls.filter(([k,v]) => k === K.routeRetryPrefix + "d1" && v);
    expect(writes.length).toBeGreaterThan(0); for (const [,v] of writes) expect(v).toHaveProperty("at", Date.now());
    if (path === "scheduled") expect(writes[0]![1]).toMatchObject({ state: "scheduled", issued: false });
  });
  it("legacy route-outbox, helper-outbox and retry records remain readable", async () => {
    const f = await fixture();
    f.kv.set(K.routeOutboxPrefix + "coord", JSON.parse('{"projectId":"proj_test","entries":[{"directionId":"d2","key":"d2@1","at":0}]}'));
    f.kv.set(K.helperOutboxPrefix + "coord", JSON.parse('{"projectId":"proj_test","entries":[{"directionId":"d1","helperId":"h1","key":"h1@1","title":"h1","at":0}]}'));
    f.kv.set(K.routeRetryPrefix + "d2", JSON.parse('{"requestId":"old","state":"retried","issued":true,"dueAt":1}'));
    await f.p.router.reconcile("proj_test");await f.p.router.flushHelpers("coord"); await f.p.router.flush("coord");
    expect(f.sent.map(s => s.to)).toEqual(["d1", "coord"]); expect(stored(f,f.sent[1]!)).toMatchObject([{threadId:"d2",provenance:{kind:"legacy",key:"d2@1"}}]);
    expect(f.kv.get(K.routeRetryPrefix+"d2")).toMatchObject({state:"retried",requestId:"old"});
    expect(f.kv.has(K.routeOutboxPrefix+"coord")).toBe(true);expect(f.kv.has(K.helperOutboxPrefix+"coord")).toBe(true);
  });
});

it("D3 delivery handles every entry key of its direction in one batch, a legacy backoff included", async () => {
 const f=await fixture(),box={projectId:"proj_test",entries:[{directionId:"d1",key:"d1@old",at:0},{directionId:"d1",key:"d1@future",at:0,nextAt:Date.now()+999999}]};
 f.kv.set(K.routeOutboxPrefix+"coord",box);await f.p.router.reconcile("proj_test");await f.p.router.flush("coord");
 expect(f.sent).toHaveLength(1);expect(stored(f,f.sent[0]!).map(r=>r.provenance?.key).sort()).toEqual(["d1@future","d1@old"]);
 expect(await f.receipts("d1")).toMatchObject([{state:"accepted"},{state:"accepted"}]);
 expect((await f.p.router.outcomes.open("proj_test"))).toEqual([]);
 expect(f.kv.get(K.routeOutboxPrefix+"coord")).toEqual(box);expect(f.kv.has(K.routeDeliveredPrefix+"d1")).toBe(false);
});

it("reconcile skips an archived child before reading its metadata", async () => {
  const f = await fixture(); f.set("d1", { archivedAt: Date.now() });
  vi.mocked(f.a.getMetadata).mockClear();
  await f.p.router.reconcile("proj_test");
  expect(vi.mocked(f.a.getMetadata).mock.calls.filter(([id]) => id === "d1")).toEqual([]);
});
it.each(["archived", "resolved", "gone"])("D5 terminal entries of %s directions are removed by the pass", async reason => {
  const f = await fixture();
  const e = { directionId: "d1", key: "old", terminal: true, at: 1 };
  f.kv.set(K.routeOutboxPrefix + "coord", { projectId: "proj_test", entries: [e] });
  f.kv.set(K.helperOutboxPrefix + "coord", { projectId: "proj_test", entries: [{ ...e, helperId: "h1", title: "h1" }] });
  if (reason === "archived") f.set("d1", { archivedAt: Date.now() });
  if (reason === "resolved") f.meta.set("d1", { resolved: true });
  if (reason === "gone") f.rows.delete("d1");
  await f.p.router.reconcile("proj_test");
  expect(f.kv.get(K.routeOutboxPrefix+"coord")).toMatchObject({entries:[e]});
  expect(f.kv.has(K.helperOutboxPrefix+"coord")).toBe(true);expect((await f.p.router.outboxCounts("coord"))).toEqual({});expect(f.sent).toEqual([]);
});
it("retired summarizer never writes legacy result bytes", async () => {
  const f = await fixture();
  await f.p.idle({ thread: { ...f.rows.get("d1")!, turn: 99999 }, lastAssistantText: "current" });
  expect(f.kv.get(K.lastResultPrefix + "d1")).toBeUndefined();
});
it("D2 candidate result read failure queues no stale result", async () => {
  const f=await fixture();await f.admit("d1", "durable report");f.mature();
  const read=f.p.router.outcomes.readOutcome.bind(f.p.router.outcomes);
  const spy=vi.spyOn(f.p.router.outcomes,"readOutcome").mockRejectedValue(Error("unavailable"));
  await expect(f.p.router.flush("coord")).rejects.toThrow("unavailable");
  expect(f.sent).toEqual([]);
  spy.mockImplementation(read);await f.p.router.flush("coord");
  expect(f.sent).toHaveLength(1);expect(bodies(f.sent[0]!)).toMatchObject([{summary:"durable report"}]);
  expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);
});

it("D10 adoption sends queued entries once through the current coordinator, never the old one", async () => {
  const f = await fixture(); f.kv.set(K.routeOutboxPrefix+"coord",{projectId:"proj_test",entries:[{directionId:"d2",key:"d2@pending",at:0,result:"retained"}]});
  const cfg = await f.brain.read("proj_test"); cfg.coordinatorThreadId = "newcoord"; await f.brain.save(cfg);
  f.rows.set("newcoord", row("newcoord", null));
  for (const id of ["d1", "d2"]) f.set(id, { parentThreadId: "newcoord" });
  for (const id of ["d1", "d2", "h1"]) f.meta.set(id, { coordinatorThreadId: "newcoord" });
  await f.p.router.flush("coord"); expect(f.sent).toEqual([]);
  await f.p.router.reconcile("proj_test"); await f.p.router.flush("newcoord");
  await f.p.router.reconcile("proj_test"); await f.p.router.flush("newcoord"); await f.p.router.flush("coord");
  expect(f.sent).toHaveLength(1); expect(f.sent[0]).toMatchObject({ to: "newcoord", sender: "d2" });
});
it.each(["held", "returned", "looping"])("D6 live final failure respects %s", async rule => {
  const f = await fixture(); f.set("d1", { status: "error", turn: null });
  f.kv.set((rule === "held" ? K.routeHoldPrefix : rule === "returned" ? K.routeReturnedPrefix : K.routeLoopPrefix) + "d1", rule === "looping" ? { count: 3, looping: true } : true);
  await f.p.router.failed({ threadId: "d1", requestId: "r", attemptNumber: 2 });
  await f.p.router.flush("coord"); expect(f.sent).toEqual([]); expect(f.kv.has(K.routeOutboxPrefix + "coord")).toBe(false);
});
it("I5 refused helper retry reuses the candidate and known root without completion rereads", async () => {
  const f = await fixture(); await f.p.router.reconcile("proj_test"); vi.setSystemTime(Date.now() + 1);
  f.set("h1", { status: "error", turn: null, updatedAt: Date.now() });
  vi.mocked(f.a.retryTurn).mockRejectedValue(new Error("refused")); vi.mocked(f.a.getThread).mockClear();
  await f.p.router.reconcile("proj_test");
  // Rearm now renews delivery routes; retry itself still reuses the candidate.
  expect(vi.mocked(f.a.getThread).mock.calls.map(([id])=>id)).toEqual(["h1","d1"]);
  expect(await f.reports("h1")).toMatchObject([{threadId:"h1",parentId:"d1",kind:"failure",requestId:"lost",summary:"Native retry refused"}]);
});

describe("review R1 cutover preserves pending delivery", () => {
  it("R1 upgrade with a native pending question keeps a queued Ready digest for one delivery", async () => {
    const f = await fixture();
    f.kv.set(K.routeChoicePrefix + "coord", { turn: 1 });
    let pending = true;
    vi.mocked(f.a.idleSignals).mockImplementation(async id => ({ pending: id === "coord" && pending, busy: false }));
    await f.finish("d1", "news before upgrade");
    const records=await f.reports("d1");
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeDeliveredPrefix + "d1")).toBeUndefined();
    expect(await f.reports("d1")).toEqual(records);expect(await f.receipts("d1")).toEqual([undefined]);
    await f.p.router.flush("coord"); expect(f.sent).toEqual([]);
    pending = false;
    await f.advance(DIGEST_WINDOW_MS);
    await f.p.router.reconcile("proj_test"); await f.p.router.flush("coord");
    expect(f.sent).toHaveLength(1);expect(f.sent[0]).toMatchObject({to:"coord",sender:"d1"});expect(stored(f,f.sent[0]!)).toEqual(records);expect(await f.receipts("d1")).toMatchObject([{state:"accepted"}]);
  });
  it("R1 cutover does not seed a helper key already in either outbox", async () => {
    const f = await fixture();
    const key = "h1@1";
    f.kv.set(K.helperOutboxPrefix + "coord", { projectId: "proj_test", entries: [{ directionId: "d1", helperId: "h1", key, title: "h1", at: Date.now() }] });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.helperHandledPrefix + "h1")).toBeUndefined();
    f.mature();await f.p.router.flushHelpers("coord");
    expect(f.sent).toHaveLength(1); expect(f.sent[0]).toMatchObject({ to: "d1", sender: "h1" });
  });
});

describe("review R2 retry terminal recovery", () => {
  it("R2 retry killed without an event becomes Failed and sends one Failed line", async () => {
    const f = await fixture();
    f.kv.set(K.routeReconcileCutoverPrefix + "proj_test", { at: Date.now() - 1 });
    f.kv.set(K.routeDeliveredPrefix + "d2", { keys: ["d2@1"], at: 0 });
    f.kv.set(K.helperHandledPrefix + "h1", { key: "h1@1" });
    f.set("d1", { status: "error", turn: null });
    await f.p.router.failed({ threadId: "d1", requestId: "r1", attemptNumber: 1 });
    const dueAt = Date.now() + RETRY_DELAY_MS;
    vi.setSystemTime(dueAt + 20); f.set("d1", { updatedAt: Date.now() });
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "r1", createdAt: dueAt + 10 });
    for (let i = 0; i < 3; i++) { await f.p.router.reconcile("proj_test"); await f.p.router.flush("coord"); }
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "failedTwice", requestId: "r1" });
    expect((await f.model()).failed.find(r => r.id === "d1")).toBeDefined();
    expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
    f.mature();await f.p.router.flush("coord");expect(f.sent).toHaveLength(1);
    expect(stored(f,f.sent[0]!)).toMatchObject([{kind:"failure",requestId:"r1",summary:"Native task failed twice"}]);
    await f.p.router.reconcile("proj_test");await f.p.router.flush("coord");expect(f.sent).toHaveLength(1);
  });
  it.each([-1, 0])("R2 original failure with dueAt offset %s does not prove a second failure", async offset => {
    const f = await fixture(), dueAt = Date.now() - 100;
    f.kv.set(K.routeReconcileCutoverPrefix + "proj_test", { at: dueAt - 100 });
    f.set("d1", { status: "error", turn: null });
    f.kv.set(K.routeRetryPrefix + "d1", { requestId: "r1", state: "scheduled", issued: true, dueAt, at: dueAt - 1 });
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "r1", createdAt: dueAt + offset });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "scheduled", at: Date.now() });
    expect(f.a.retryTurn).not.toHaveBeenCalled();
    expect((f.kv.get(K.routeOutboxPrefix + "coord") as any)?.entries.some((e: any) => e.kind === "failed") ?? false).toBe(false);
  });
  it("R2 a refreshed at does not hide the later terminal of an issued retry", async () => {
    const f = await fixture(), dueAt = Date.now() - 200;
    f.kv.set(K.routeReconcileCutoverPrefix + "proj_test", { at: dueAt - 100 });
    f.set("d1", { status: "error", turn: null });
    f.kv.set(K.routeRetryPrefix + "d1", { requestId: "r1", state: "scheduled", issued: true, dueAt, at: dueAt + 100 });
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "r1", createdAt: dueAt + 50 });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "failedTwice" });
    expect(f.a.retryTurn).not.toHaveBeenCalled();
  });
  it.each(["held", "returned"])("R2 missed retry failure respects %s", async rule => {
    const f = await fixture(), dueAt = Date.now() - 100;
    f.kv.set(K.routeReconcileCutoverPrefix + "proj_test", { at: dueAt - 100 });
    f.set("d1", { status: "error", turn: null });
    f.kv.set(K.routeRetryPrefix + "d1", { requestId: "r1", state: "scheduled", issued: true, dueAt, at: dueAt - 1 });
    f.kv.set((rule === "held" ? K.routeHoldPrefix : K.routeReturnedPrefix) + "d1", true);
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "r1", createdAt: dueAt + 10 });
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "failedTwice" });
    expect((f.kv.get(K.routeOutboxPrefix + "coord") as any)?.entries.some((e: any) => e.directionId === "d1") ?? false).toBe(false);
    expect(f.a.retryTurn).not.toHaveBeenCalled();
  });
});

describe("review R3 failed candidate observation stamp", () => {
  it.each(["missing", "scheduled", "failedTwice"])("R3 null failure read with %s record is stamped until updatedAt moves", async state => {
    const f = await fixture(); await f.p.router.reconcile("proj_test"); vi.setSystemTime(Date.now() + 1);
    f.set("d1", { status: "error", turn: null, updatedAt: Date.now() });
    const previous = { requestId: "r1", state, issued: true, dueAt: 1, at: 1 };
    if (state !== "missing") f.kv.set(K.routeRetryPrefix + "d1", previous);
    vi.mocked(f.a.candidateFailure).mockResolvedValue(null);
    for (let i = 0; i < 5; i++) await f.p.router.reconcile("proj_test");
    expect(f.a.candidateFailure).toHaveBeenCalledTimes(1);
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toEqual(state === "missing"
      ? { requestId: "", state: "seen", issued: false, dueAt: Date.now(), at: Date.now() }
      : { ...previous, at: Date.now() });
    expect(f.a.retryTurn).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 1); f.set("d1", { updatedAt: Date.now() });
    await f.p.router.reconcile("proj_test"); expect(f.a.candidateFailure).toHaveBeenCalledTimes(2);
  });
  it("R3 null observation can recover a new failure after a row update", async () => {
    const f = await fixture(); await f.p.router.reconcile("proj_test"); vi.setSystemTime(Date.now() + 1);
    f.set("d1", { status: "error", turn: null, updatedAt: Date.now() });
    vi.mocked(f.a.candidateFailure).mockResolvedValueOnce(null);
    await f.p.router.reconcile("proj_test");
    expect(f.kv.get(K.routeRetryPrefix + "d1")).toMatchObject({ state: "seen" });
    vi.setSystemTime(Date.now() + 1); f.set("d1", { updatedAt: Date.now() });
    vi.mocked(f.a.candidateFailure).mockResolvedValue({ requestId: "new", createdAt: Date.now() });
    await f.p.router.reconcile("proj_test");
    expect(f.a.retryTurn).toHaveBeenCalledExactlyOnceWith("d1", "new", Date.now() + RETRY_DELAY_MS);
  });
  it("R3 transport read errors are retried without marking an unseen failure handled", async () => {
    const f = await fixture(); await f.p.router.reconcile("proj_test"); vi.setSystemTime(Date.now() + 1);
    f.set("d1", { status: "error", turn: null, updatedAt: Date.now() });
    vi.mocked(f.a.candidateFailure).mockRejectedValueOnce(new Error("transport"));
    await f.p.router.reconcile("proj_test"); expect(f.kv.get(K.routeRetryPrefix + "d1")).toBeUndefined();
    await f.p.router.reconcile("proj_test");
    expect(f.a.candidateFailure).toHaveBeenCalledTimes(2); expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
  });
});

describe("review R4 rider reasons with delivery failure", () => {
  it.each(["failedTwice", "looping"])("R4 terminal delivery preserves real failure and coordinator-only %s facts", async reason => {
    const f = await fixture();
    f.kv.set(K.routeOutboxPrefix + "coord", { projectId: "proj_test", entries: [{ directionId: "d2", key: "old", at: 1, terminal: true, failed: true }] });
    if (reason === "failedTwice") {
      f.set("d2", { status: "error", turn: null });
      f.kv.set(K.routeRetryPrefix + "d2", { requestId: "r", state: "failedTwice", issued: true, dueAt: 1, at: 1 });
    } else f.kv.set(K.routeLoopPrefix + "d2", { count: 3, looping: true });
    await f.finish("d1");f.mature();await f.p.mutate('proj_test',()=>f.p.router.adoptLegacy("proj_test","coord"));await f.p.router.outboxCounts("coord"); await f.p.router.flush("coord");
    expect(f.sent).toHaveLength(1);
    if(reason === "failedTwice")expect(f.sent[0]!.text).toContain("Coordination changes since last digest (not Tasks groups): d2 → Failed (failed twice).");
    else expect(f.sent[0]!.text).not.toContain("Needs you");
    expect(f.sent[0]!.text).not.toContain("(a question)");
    const model = await f.model();
    expect([...model.failed, ...model.needsYou, ...model.ready].find(r => r.id === "d2")!.chips[0]).toEqual({ kind: "deliveryFailed" });
  });
});

it.each(["d1", "h1"])("Owner stopped a turn: idle %s is never a failure candidate", async id => {
  const f = await fixture(); await f.p.router.reconcile("proj_test"); vi.setSystemTime(Date.now() + 1);
  f.set(id, { status: "idle", turn: null, updatedAt: Date.now() });
  for (let i = 0; i < 3; i++) await f.p.router.reconcile("proj_test");
  expect(f.a.candidateFailure).not.toHaveBeenCalled(); expect(f.a.retryTurn).not.toHaveBeenCalled();
  expect(f.kv.has(K.routeOutboxPrefix + "coord")).toBe(false); expect(f.kv.has(K.helperOutboxPrefix + "coord")).toBe(false);
});


it('completion activation recovers the durable helper box after restart without advancing timers or fallback wake', async () => {
  const f = await fixture();
  await f.p.router.reconcile('proj_test');
  f.set('d1', { status: 'active' });
  await f.finish('h1', 'Helper result');
  expect(f.sent).toEqual([]);
  await f.p.dispose();
  const p = f.restart();
  vi.setSystemTime(Date.now() + DIGEST_WINDOW_MS + 1); // Clock elapsed while plugin was down; no timer is fired.
  const subscriber = new CompletionEvents({
    get: key => f.a.kvGet(key), set: (key, value) => f.a.kvSet(key, value), latest: async () => 0,
    events: async () => [], running: async () => false, consumed: async () => false,
    diagnostic: vi.fn(),
  }, { deliver: async () => 'deferred' });
  await subscriber.activate([f.rows.get('h1')!]); await p.maintenance.run('activation:proj_test', () => p.router.maintain('proj_test', true));
  expect(f.sent).toEqual([expect.objectContaining({ to: 'd1', sender: 'h1', text: expect.stringContaining('Helper result') })]);
  await subscriber.activate([f.rows.get('h1')!]); expect(f.sent).toHaveLength(1);
  expect(f.a.scheduleSend).not.toHaveBeenCalled();
});

describe('typed consultation round trip',()=>{
 it('keeps an unknown reparented consultation explicit while known consultations remain readable',async()=>{
  const f=await fixture(),records:string[]=[];
  for(const id of ['d1','d2']){
   const turn={id:`question-${id}`,seq:1,kind:'work' as const,running:true};
   f.hosts.set(id,{seq:1,active:turn,latestWork:turn});
   const result=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:id,question:`Decision for ${id}?`},{...f.ctx(id),turnId:turn.id}) as any;
   expect(result.ok).toBe(true);records.push(result.outcomeId);
  }
  f.rows.set('next',row('next',null));f.meta.set('next',{coordinator:true,projectChild:false});
  f.set('d1',{parentThreadId:'next'});f.set('d2',{parentThreadId:'next'});
  f.a.pendingOwnerPrompts=async id=>({coverage:id==='d1'?'unavailable':'complete',prompts:[]});
  const list=await f.p.router.outcomes.consultations('proj_test','next');
  expect(list.total).toBe(2);
  expect(list.items).toEqual(expect.arrayContaining([
   expect.objectContaining({outcomeId:records[0],routingCoverage:'unavailable'}),
   expect.objectContaining({outcomeId:records[1],answerState:'unanswered'}),
  ]));
  const diagnostics:import('./outcomes').ReaderDiagnostic[]=[];
  expect((await f.p.router.outcomes.withDiagnostics(diagnostics).consultations('proj_test','next')).total).toBe(2);
  expect(diagnostics).toContainEqual(expect.objectContaining({code:'unreadable',reference:records[0]}));
  await expect(f.p.router.outcomes.routedTo!(await f.p.router.outcomes.record(records[0]!) as OutcomeRecord,'next')).rejects.toThrow(/question.*unavailable/i);
  f.a.pendingOwnerPrompts=async()=>({coverage:'complete',prompts:[]});
  expect((await f.p.router.outcomes.consultations('proj_test','next')).items.every(item=>!('routingCoverage' in item))).toBe(true);
 });
 it.each(['unavailable'] as const)('does not forward a question on %s observation coverage',async coverage=>{
  const f=await fixture(),question='Owner decision?';
  const turn={id:'unknown-owner-form',seq:1,kind:'work' as const,running:true};
  f.hosts.set('d1',{seq:1,active:turn,latestWork:turn});
  const result=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Owner decision',question},{...f.ctx('d1'),turnId:turn.id}) as any;
  expect(result.ok).toBe(true);
  f.a.pendingOwnerPrompts=async()=>({coverage,prompts:[]});
  await expect(f.p.router.flush('coord')).resolves.toBeUndefined();
  expect(f.sent).toEqual([]);expect(await f.p.router.outcomes.receipt(result.outcomeId)).toBeUndefined();
  f.a.pendingOwnerPrompts=async()=>({coverage:'complete',prompts:[question]});
  await f.p.router.flush('coord');
  expect(await f.p.router.outcomes.receipt(result.outcomeId)).toMatchObject({state:'terminal-obsolete',reason:'native-owner-question'});
  expect(f.sent).toEqual([]);
 });
 it('isolates unknown coverage, keeps an idle retry armed and delivers on the bounded retry',async()=>{
  const f=await fixture();let known=false;
  const turn={id:'held-owner-form',seq:1,kind:'work' as const,running:true};
  f.hosts.set('d1',{seq:1,active:turn,latestWork:turn});
  const question=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Parent decision',question:'Which module?'},{...f.ctx('d1'),turnId:turn.id}) as any;
  expect(question.ok).toBe(true);
  f.a.pendingOwnerPrompts=vi.fn(async()=>({coverage:known?'complete' as const:'unavailable' as const,prompts:[]}));
  await f.finish('d2','Independent result');
  await f.advance(DIGEST_WINDOW_MS);
  expect(f.sent).toHaveLength(1);expect(bodies(f.sent[0]!)).toMatchObject([{threadId:'d2',summary:'Independent result'}]);
  expect(await f.p.router.outcomes.receipt(question.outcomeId)).toBeUndefined();
  const reads=vi.mocked(f.a.pendingOwnerPrompts).mock.calls.length;
  await f.advance(DELIVERY_RETRY_MS-1);
  expect(f.a.pendingOwnerPrompts).toHaveBeenCalledTimes(reads);expect(f.sent).toHaveLength(1);
  known=true;await f.advance(1);
  expect(f.sent).toHaveLength(2);expect(bodies(f.sent[1]!)).toMatchObject([{outcomeId:question.outcomeId,kind:'question',threadId:'d1'}]);
  expect(await f.p.router.outcomes.receipt(question.outcomeId)).toMatchObject({state:'accepted'});
 });
 it.each(['d1','h1'])('does not deliver %s duplicate owner form as a parent consultation',async asker=>{
  const f=await fixture();
  const question='Owner decision: '+ 'full prompt '.repeat(20)+'?';
  const turn={id:'owner-duplicate',seq:1,kind:'work' as const,running:true};
  f.hosts.set(asker,{seq:1,active:turn,latestWork:turn});
  const result=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Owner decision',question},{...f.ctx(asker),turnId:turn.id}) as any;
  expect(result.ok).toBe(true);
  // Form arrives after the legacy notice, but before the digest window.
  f.a.pendingOwnerPrompts=async id=>({coverage:'complete',prompts:id===asker?['Another form question',question.replace('Owner decision: ','Owner decision: \n')]:[]});
  await f.advance(DIGEST_WINDOW_MS);
  expect(f.sent).toEqual([]);
  expect(await f.p.router.outcomes.receipt(result.outcomeId)).toMatchObject({state:'terminal-obsolete',reason:'native-owner-question'});
  expect((await f.p.router.outcomes.consultations('proj_test',asker==='d1'?'coord':'d1')).total).toBe(0);
  // Resolving the native form must not resurrect its duplicate.
  f.a.pendingOwnerPrompts=async()=>({coverage:'complete',prompts:[]});
  await f.p.router.flushHelpers('coord');
  expect(f.sent).toEqual([]);
 });

 it.each(['d1','h1'])('keeps %s native owner attention at the asker without copying its question upward',async asker=>{
  const f=await fixture();let pending=true;
  const question='Which private owner-only option?';
  vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:pending&&id===asker,busy:false}));
  f.a.pendingQuestion=async id=>({coverage:'complete',prompts:[],question:id===asker&&pending?{kind:'user_question',text:question,createdAt:Date.now()}:undefined});
  const model=await f.model();
  expect(model.projection.attention).toContainEqual(expect.objectContaining({threadId:asker,openId:asker,text:question}));
  // A sibling result can produce a status rider, but never a second answer surface.
  await f.finish('d2','Unrelated completed work');await f.advance(DIGEST_WINDOW_MS);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]!.to).toBe('coord');
  expect(f.sent[0]!.text).not.toContain(question);
  expect(bodies(f.sent[0]!).map(r=>r.kind)).toEqual(['result']);
  expect((await f.p.router.outcomes.consultations('proj_test','coord')).total).toBe(0);
  expect((await f.p.router.outcomes.consultations('proj_test','d1')).total).toBe(0);
  pending=false;
  expect((await f.model()).projection.attention).toEqual([]);
  await f.p.router.flushHelpers('coord');
  expect(f.sent).toHaveLength(1);
 });
 it('preserves an independent parent consultation even while its asker has a native owner question',async()=>{
  const f=await fixture();
  vi.mocked(f.a.idleSignals).mockImplementation(async id=>({pending:id==='d1',busy:false}));
  f.a.pendingQuestion=async id=>({coverage:'complete',prompts:[],question:id==='d1'?{kind:'user_question',text:'Owner decision'}:undefined});
  f.a.pendingOwnerPrompts=async id=>({coverage:'complete',prompts:id==='d1'?['Owner decision']:[]});
  const turn={id:'technical-consult',seq:1,kind:'work' as const,running:true};
  f.hosts.set('d1',{seq:1,active:turn,latestWork:turn});
  const result=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Technical consultation',question:'Which existing module owns this?'},{...f.ctx('d1'),turnId:turn.id}) as any;
  expect(result.ok).toBe(true);
  await f.advance(DIGEST_WINDOW_MS);
  expect(f.sent).toHaveLength(1);
  expect(bodies(f.sent[0]!)).toMatchObject([{outcomeId:result.outcomeId,kind:'question',threadId:'d1'}]);
  f.a.forwardToChild=vi.fn(async()=>({delivery:'sent' as const}));
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text:'Use the existing adapter',replyToOutcomeId:result.outcomeId},f.ctx('coord'))).toMatchObject({ok:true});
  expect(f.a.forwardToChild).toHaveBeenCalledExactlyOnceWith('d1','Use the existing adapter','coord',expect.objectContaining({outcomeId:result.outcomeId}),undefined,expect.any(Function));
 });
 it('four answers retain the exact asking child and bypass re-steer budget during owner conversation',async()=>{
  const f=await fixture(),forwarded:any[]=[];
  f.a.patchMetadata=vi.fn(async()=>{});
  f.a.forwardToChild=vi.fn(async(id,text,sender,reply)=>{
   forwarded.push({id,text,sender,reply});
   await f.p.router.input({projectId:'proj_test',threadId:id,kind:'work',sender,consultationReply:reply});
   return {delivery:'sent' as const};
  });
  f.kv.set(K.routeLoopPrefix+'d1',{count:3,looping:true});
  for(let i=0;i<4;i++){
   const turn={id:'consult-'+i,seq:i+1,kind:'work' as const,running:true,requestId:'r'+i};
   f.hosts.set('d1',{seq:i+1,active:turn,latestWork:turn,ownerEpisode:{seq:10+i,requestId:'owner'+i,turnId:'owner'+i,closed:false}});
   const submitted=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Need a decision '+i,question:'Which approach?'},{...f.ctx('d1'),turnId:turn.id}) as any;
   expect(submitted.ok).toBe(true);
   expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text:'Use approach A',replyToOutcomeId:submitted.outcomeId},f.ctx('coord'))).toMatchObject({ok:true});
  }
  expect(forwarded).toHaveLength(4);expect(forwarded.every(r=>r.id==='d1'&&r.sender==='coord'&&r.reply.outcomeId)).toBe(true);
  expect(f.kv.get(K.routeLoopPrefix+'d1')).toMatchObject({count:3,looping:true});
  expect((await f.p.router.outcomes.consultations('proj_test','coord')).total).toBe(0);
  // The owner's turn is still open: new work is not refused; it queues behind that turn (the 7th argument) and is delivered when it ends.
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text:'New work'},f.ctx('coord'))).toMatchObject({ok:true});
  expect(forwarded).toHaveLength(5);expect(vi.mocked(f.a.forwardToChild).mock.calls[4]![6]).toBe(true);
 });
 it('a forged association or resolved asker remains unanswered and never forwards',async()=>{
  const f=await fixture();f.a.forwardToChild=vi.fn();
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text:'Answer',replyToOutcomeId:'forged'},f.ctx('coord'))).toMatchObject({ok:false,refusal:'invalid-args'});
  expect(f.a.forwardToChild).not.toHaveBeenCalled();
 });
});
it('a project panel read shares one complete outcome traversal across its rows and totals',async()=>{
 const f=await fixture();await f.admit('d1','direction');await f.admit('h1','helper');
 // This traversal fixture represents executing work, not an idle outbox entry.
 f.set('d1',{status:'active'});f.set('h1',{status:'active'});
 vi.mocked(f.a.kvList).mockClear();vi.mocked(f.a.kvGet).mockClear();
 const model=await f.model();expect(model.working.map(row=>row.id)).toContain('d1');
 const listed=vi.mocked(f.a.kvList).mock.calls.map(([prefix])=>prefix);
 expect(listed.filter(prefix=>prefix===outcomeKey(OP.record,'proj_test')+'/')).toHaveLength(0);
 // Only the pending set and in-flight batches are listed, never the record history.
 expect(listed.filter(prefix=>prefix===outcomeKey(OP.pending,'proj_test')+'/')).toHaveLength(1);
 expect(listed.filter(prefix=>prefix===outcomeKey(OP.intent,'proj_test')+'/')).toHaveLength(1);
 expect(vi.mocked(f.a.kvGet).mock.calls.filter(([key])=>key.startsWith(OP.record))).toHaveLength(2);
});


describe('consultation custody matrix',()=>{
 async function question(f:Awaited<ReturnType<typeof fixture>>,child:string,parent:string){
  if(parent!=='coord')f.meta.set(child,{directionThreadId:parent});
  const turn={id:'question-'+child,seq:1,kind:'work' as const,running:true};
  f.hosts.set(child,{seq:1,active:turn,latestWork:turn});
  const result=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Need owner decision',question:'Which scope?'},{...f.ctx(child),turnId:turn.id}) as {ok:boolean;outcomeId:string};
  expect(result.ok).toBe(true);expect((await f.p.router.outcomes.readOutcome('proj_test',result.outcomeId))?.parentId).toBe(parent);return result.outcomeId;
 }
 it.each([['d1','coord'],['h1','d1']])('returns owner-required only to original asker %s, persists after restart and creates no upward acknowledgement',async(child,parent)=>{
  const f=await fixture(),id=await question(f,child!,parent!);
  f.a.patchMetadata=vi.fn(async()=>{});f.a.forwardToChild=vi.fn(async()=>({delivery:'sent' as const}));
  const before=await f.reports();
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:child,text:'Ask the owner natively about scope.',replyToOutcomeId:id,replyDisposition:'owner-required'},f.ctx(parent!))).toMatchObject({ok:true});
  expect(f.a.forwardToChild).toHaveBeenCalledTimes(1);expect(vi.mocked(f.a.forwardToChild).mock.calls[0]).toEqual([child,'Ask the owner natively about scope.',parent,expect.objectContaining({outcomeId:id}),undefined,expect.any(Function)]);
  expect(f.kv.get(outcomeKey(OP.reply,id))).toMatchObject({state:'owner-required',askingChildId:child,parentId:parent});
  await f.p.dispose();const restarted=f.restart();
  expect((await restarted.router.outcomes.consultations('proj_test',parent!)).total).toBe(0);
  expect(await f.reports()).toEqual(before);expect(f.sent).toEqual([]);expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();
 });
 it.each(['reparent','resolved','archived','foreign-project','unmanaged','missing'])('refuses %s at the final dispatch check after reply preparation',async(change)=>{
  const f=await fixture(),id=await question(f,'d1','coord'),reply=await f.p.router.prepareReply('coord','d1',id);
  if(change==='reparent')f.set('d1',{parentThreadId:'d2'});
  if(change==='resolved')f.meta.set('d1',{resolved:true});
  if(change==='archived')f.set('d1',{archivedAt:Date.now()});
  if(change==='foreign-project')f.set('d1',{projectId:'other'});
  if(change==='unmanaged')f.meta.set('d1',{projectChild:false});
  if(change==='missing')f.rows.delete('d1');
  expect(await f.p.router.checkDispatch('proj_test','coord','d1',reply)).toBe('Invalid or stale consultation association');
  expect(f.kv.get(outcomeKey(OP.reply,id))).toMatchObject({state:'pending'});
 });
 it('a replacement coordinator may answer a question asked of the old one; the old one may not',async()=>{
  const f=await fixture(),id=await question(f,'d1','coord');
  f.rows.set('coord2',{...f.rows.get('coord')!,id:'coord2'});f.meta.set('coord2',{coordinator:true});f.meta.set('coord',{coordinator:false});
  f.set('d1',{parentThreadId:'coord2'});
  await expect(f.p.router.prepareReply('coord','d1',id)).rejects.toThrow('Invalid or stale consultation association');
  const reply=await f.p.router.prepareReply('coord2','d1',id);
  expect(await f.p.router.validReply('coord2','d1',reply)).toBe(true);
 });
 it('normal coordinator work after consultation creates no loop budget',async()=>{
  const child='d1',parent='coord',f=await fixture();await f.finish('d1');await f.advance(DIGEST_WINDOW_MS);
  const id=await question(f,child,parent);
  f.a.patchMetadata=vi.fn(async()=>{});
  f.a.forwardToChild=vi.fn(async(target,_text,sender,reply)=>{await f.p.router.input({projectId:'proj_test',threadId:target,kind:'work',sender,consultationReply:reply});return {delivery:'sent' as const};});
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:child,text:'Answer',replyToOutcomeId:id},f.ctx(parent!))).toMatchObject({ok:true});
  expect(f.kv.get(K.routeLoopPrefix+'d1')).toBeUndefined();
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:child,text:'Next work'},f.ctx(parent!))).toMatchObject({ok:true});
  expect(f.kv.get(K.routeLoopPrefix+'d1')).toBeUndefined();
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:child,text:'Stale answer',replyToOutcomeId:id},f.ctx(parent!))).toMatchObject({ok:false,refusal:'invalid-args'});
  expect(f.a.forwardToChild).toHaveBeenCalledTimes(2);
 });
 it.each(['transport','cap'])('%s refusal leaves consultation pending for explicit retry',async(failure)=>{
  const f=await fixture(),id=await question(f,'d1','coord');f.a.patchMetadata=vi.fn(async()=>{});
  f.a.forwardToChild=vi.fn(async()=>{throw Error('transport offline');});
  if(failure==='cap'){const c=await f.brain.read('proj_test');c.caps.sendsPerWindow=0;await f.brain.save(c);}
  expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d1',text:'Answer',replyToOutcomeId:id},f.ctx('coord'))).toMatchObject({ok:false});
  expect(f.kv.get(outcomeKey(OP.reply,id))).toMatchObject({state:'pending'});
  expect((await f.p.router.outcomes.consultations('proj_test','coord')).items).toMatchObject([{outcomeId:id}]);
 });
});

it('rollback maintenance fences already queued coordinator instructions and consultation replies',async()=>{
 const f=await fixture();
 f.kv.set(transitionKey('proj_test'),{rollbackOperation:'repair'});
 expect(await f.p.router.checkDispatch('proj_test','coord','d1')).toBe('Coordinator transition is active');
 expect(await f.p.router.checkDispatch('proj_test','coord','d1',{outcomeId:'q',token:'t'})).toBe('Coordinator transition is active');
 expect(f.sent).toEqual([]);
});

it('panel presentation never writes legacy adoption outside the serial reconciliation job',async()=>{
 const f=await fixture();f.kv.set(K.routeOutboxPrefix+'coord',{projectId:'proj_test',entries:[{directionId:'d1',key:'pending',at:Date.now(),result:'Keep custody'}]});
 vi.mocked(f.a.kvSet).mockClear();await f.model();
 expect(vi.mocked(f.a.kvSet).mock.calls.filter(([key])=>key.startsWith(OP.record)||key.startsWith(OP.pending)||key.startsWith(OP.intent))).toEqual([]);
 await f.p.router.reconcile('proj_test');
 expect(await f.reports('d1')).toMatchObject([{summary:'Keep custody',provenance:{kind:'legacy'}}]);
});
it('F3 native leaf failure is left to its direction without plugin retry',async()=>{
 const f=await fixture();Object.assign(f.a,{usesNativeChildNotice:async(id:string)=>id==='h1'});f.set('h1',{status:'error'});
 await f.p.router.failed({threadId:'h1',requestId:'failed-native',attemptNumber:1});await f.p.router.reconcile('proj_test');
 expect(f.a.retryTurn).not.toHaveBeenCalled();expect(f.sent).toEqual([]);
});

it('bounds legacy lastResults before returning project state without changing source', async () => {
 const f=await fixture();const text='x'.repeat(201);f.kv.set(K.lastResultPrefix+'d1',{text});
 const state=await f.p.router.readState(await f.brain.read("proj_test", false),[...f.rows.values()].filter(t=>t.id!=='coord'));
 expect(state.lastResults.d1).toBe('x'.repeat(199)+'…');
 expect(f.kv.get(K.lastResultPrefix+'d1')).toEqual({text});
});

it('publishes transient helper progress only after accepted delivery and drops it for queued work',async()=>{
 const f=await fixture();vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:false,queuedWork:'none'});
 await f.admit('h1','Partial checkpoint delivered');
 const config=await f.brain.read('proj_test',false),children=[...f.rows.values()].filter(t=>t.parentThreadId!==null);
 const record=(await f.reports('h1'))[0]!;
 await f.a.kvDelete(OP.delivery+record.outcomeId);
 expect((await f.p.router.readState(config,children)).helperProgress).toEqual({});
 await f.a.kvSet(OP.delivery+record.outcomeId,{state:'accepted',at:Date.now()});
 expect((await f.p.router.readState(config,children)).helperProgress).toEqual({h1:'result'});
 vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:true,queuedWork:'waiting'});
 expect((await f.p.router.readState(config,children)).helperProgress).toEqual({});
});

 it('C5 transition re-arms open delivery without another event and preserves once receipts',async()=>{
  const f=await fixture();await f.finish('d1');f.mature();
  f.kv.set(transitionKey('proj_test'),{pending:true});
  await f.p.router.flush('coord');
  await f.advance(DIGEST_WINDOW_MS);expect(f.sent).toHaveLength(0);
  f.kv.delete(transitionKey('proj_test'));
  await f.advance(DIGEST_WINDOW_MS);expect(f.sent).toHaveLength(1);
  await f.advance(DIGEST_WINDOW_MS);await f.p.router.flush('coord');expect(f.sent).toHaveLength(1);
 });

it('C3 idle forwards work text and activity reconcile delivers a previously backlogged fallback',async()=>{
 const f=await fixture();
 const work={id:'work',kind:'work' as const,seq:1,running:false,endedAt:Date.now()};
 f.hosts.set('d1',{seq:1,latestWork:work});
 vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:false,queuedWork:'none',backgroundRunning:false});
 await f.p.idle({thread:f.rows.get('d1')!,lastAssistantText:'Original work result'});
 expect((await f.p.router.outcomes.latestWorkOutcome('proj_test','d1')).reminder?.lastText).toBe('Original work result');
 f.hosts.set('d1',{seq:2,latestWork:work,latest:{id:'reminder',kind:'reminder',seq:2,running:false,logicalTurn:'work'}});
 vi.mocked(f.a.idleSignals).mockResolvedValue({pending:true,busy:false,queuedWork:'none'});
 await f.p.idle({thread:f.rows.get('d1')!,lastAssistantText:'Ignored reminder reply'});
 expect(await f.reports('d1')).toHaveLength(0);
 vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:false,queuedWork:'none'});
 f.set('d1',{updatedAt:Date.now()+1});
 await f.p.router.reconcile('proj_test',['d1']);
 expect(await f.reports('d1')).toMatchObject([{turnId:'work',summary:expect.stringContaining('Original work result')}]);
 await f.advance(DIGEST_WINDOW_MS);expect(f.sent).toHaveLength(1);
 expect(await f.receipts('d1')).toMatchObject([{state:'accepted'}]);
});
it('C5 transition retry follows the replacing coordinator and preserves frozen receipts',async()=>{
 const f=await fixture();await f.finish('d1');f.mature();
 f.kv.set(transitionKey('proj_test'),{pending:true});await f.p.router.flush('coord');
 f.rows.set('newcoord',row('newcoord',null));f.meta.set('newcoord',{projectChild:false,coordinator:true});
 f.meta.set('coord',{projectChild:false,coordinator:false});f.set('d1',{parentThreadId:'newcoord'});
 const config=await f.brain.read('proj_test',false);config.coordinatorThreadId='newcoord';await f.brain.save(config);
 f.kv.delete(transitionKey('proj_test'));
 await f.advance(DIGEST_WINDOW_MS);
 expect(f.sent).toMatchObject([{to:'newcoord'}]);
 expect(await f.receipts('d1')).toMatchObject([{state:'accepted'}]);
 await f.p.router.flush('newcoord');expect(f.sent).toHaveLength(1);
});
it('C5 transition with no unreceipted records does not arm a retry',async()=>{
 const f=await fixture();f.kv.set(transitionKey('proj_test'),{pending:true});
 const timers=vi.getTimerCount();await f.p.router.flush('coord');expect(vi.getTimerCount()).toBe(timers);
});

it('C3 reconcile-first reminder backfills text once from idle then reports after ignored reminder',async()=>{
 const f=await fixture();
 const work={id:'work',kind:'work' as const,seq:1,running:false,endedAt:Date.now()};
 f.hosts.set('d1',{seq:1,latestWork:work});
 vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:false,queuedWork:'none'});
 await f.p.router.reconcile('proj_test',['d1']);
 expect((await f.p.router.outcomes.latestWorkOutcome('proj_test','d1')).reminder).toMatchObject({state:'accepted'});
 expect((await f.p.router.outcomes.latestWorkOutcome('proj_test','d1')).reminder?.lastText).toBeUndefined();
 await f.p.idle({thread:f.rows.get('d1')!,lastAssistantText:'Backfilled work result'});
 await f.p.idle({thread:f.rows.get('d1')!,lastAssistantText:'Do not rewrite'});
 expect((await f.p.router.outcomes.latestWorkOutcome('proj_test','d1')).reminder?.lastText).toBe('Backfilled work result');
 expect(f.a.sendOutcomeReminder).toHaveBeenCalledOnce();
 f.hosts.set('d1',{seq:2,latestWork:work,latest:{id:'reminder',kind:'reminder',seq:2,running:false,logicalTurn:'work'}});
 await f.p.idle({thread:f.rows.get('d1')!,lastAssistantText:'Reminder text'});
 await f.p.router.reconcile('proj_test',['d1']);
 expect(await f.reports('d1')).toMatchObject([{summary:expect.stringContaining('Backfilled work result')}]);
 expect(await f.reports('d1')).toHaveLength(1);
 await f.advance(DIGEST_WINDOW_MS);expect(f.sent).toHaveLength(1);
});

it('C6 replacement routes all 520 accepted rows through current custody without copying them',async()=>{
 const f=await fixture();
 for(let i=0;i<520;i++){
  const outcomeId=outcomeKey(OP.record,'proj_test','d1',`c6-${i}`,'hash');
  const record:OutcomeRecord={version:1,outcomeId,projectId:'proj_test',threadId:'d1',parentId:'coord',turnId:`c6-${i}`,createdAt:i,kind:'result',summary:'done',evidence:[],implications:[]};
  await f.p.router.outcomes.insert(record);await f.p.router.outcomes.settle(record,{state:'accepted',at:100+i});
 }
 f.rows.set('coord2',{...f.rows.get('coord')!,id:'coord2'});f.meta.set('coord2',{coordinator:true});f.meta.set('coord',{coordinator:false});f.set('d1',{parentThreadId:'coord2'});
 vi.mocked(f.a.kvSet).mockClear();vi.mocked(f.a.kvDelete).mockClear();
 expect((await f.p.router.outcomes.undecided('proj_test','coord')).total).toBe(0);
 const route=vi.spyOn(f.p.router.outcomeDelivery,'route');
 const first=await f.p.router.outcomes.undecided('proj_test','coord2');expect(first.total).toBe(520);expect(first.items).toHaveLength(20);
 expect(route).toHaveBeenCalledTimes(520);
 const lastCursor=`${100+499}/${outcomeKey(OP.record,'proj_test','d1','c6-499','hash')}`;
 const last=await f.p.router.outcomes.undecided('proj_test','coord2',lastCursor);expect(last.items).toHaveLength(20);expect(last.nextCursor).toBeNull();
 expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.kvDelete).not.toHaveBeenCalled();
});

describe("A1r derived reads indexed rows only", () => {
  /** The adapter's index ports over the fixture rows; `reference` is the pre-A1r read: full host rows with turns, archived
   * helpers and their descendants included (the project listing had no archived filter). */
  async function indexed() {
    const f = await fixture();
    const full = (id: string) => ({ ...f.rows.get(id)! });
    const strip = ({ model: _m, permissionMode: _p, turn: _t, ...r }: ThreadInfo) => r;
    const subtree = (root: string) => { const ids = new Set([root]); for (let n = 0; n !== ids.size;) { n = ids.size; for (const t of f.rows.values()) if (t.parentThreadId && ids.has(t.parentThreadId)) ids.add(t.id); } ids.delete(root); return [...ids]; };
    Object.assign(f.a, {
      threadRow: vi.fn(async (id: string) => f.rows.get(id) ? strip(full(id)) : null),
      threadGraph: vi.fn(async () => [...f.rows.values()].map(t => ({ id: t.id, projectId: t.projectId, parentThreadId: t.parentThreadId, archivedAt: t.archivedAt }))),
      completedTurn: vi.fn(async (t: { id: string }) => f.rows.get(t.id)?.turn ?? null),
      waitingCoordinator: vi.fn(async (id: string) => ({ ...full(id), turn: null })),
    });
    const cfg = () => f.brain.read("proj_test", false);
    const derived = async (id: string) => {
      vi.mocked(f.a.listChildren).mockClear(); vi.mocked(f.a.getThread).mockClear();
      const d = await f.p.router.derived(await cfg(), id);
      expect(f.a.listChildren, "no project listing").not.toHaveBeenCalled();
      expect(f.a.getThread, "no host row read").not.toHaveBeenCalled();
      return d;
    };
    const reference = async (id: string) => {
      let t = full(id); while (t.parentThreadId !== "coord") t = full(t.parentThreadId!);
      const { model } = await f.p.router.readState(await cfg(), [t, ...subtree(t.id).map(full)]);
      const row = [...model.needsYou, ...model.failed, ...model.waiting, ...model.working, ...model.ready, ...model.quiet, ...model.resolved].find(r => r.id === t.id && !r.earlier) ?? model.resolved.find(r => r.id === t.id);
      return { direction: t.id, state: row!.state, chips: row!.chips, ...(row!.resultLine ? { resultLine: row!.resultLine } : {}) };
    };
    const same = async (id: string) => { const d = await derived(id); expect(d).toMatchObject(await reference(id)); return d!; };
    return { ...f, derived, reference, same };
  }

  it("a working helper keeps its direction working", async () => {
    const f = await indexed(); f.set("h1", { status: "active" });
    expect(await f.same("h1")).toMatchObject({ direction: "d1", state: "working", holder: "agent" });
  });

  it("ready with a result line", async () => {
    const f = await indexed(); await f.finish("d1", "Built the thing"); await f.advance(DIGEST_WINDOW_MS);
    expect(await f.same("h1")).toMatchObject({ state: "ready", holder: "coordinator", resultLine: "Built the thing" });
  });

  it("the stale chip reads the completed turn of an idle row", async () => {
    const f = await indexed(), since = Date.now() - 30 * 60_000;
    f.kv.set(K.routeStalePrefix + "d1", { projectId: "proj_test", turn: f.rows.get("d1")!.turn, since, tasks: 1, sent: 0, lastAt: 0 });
    vi.mocked(f.a.idleSignals).mockImplementation(async id => id === "d1" ? { pending: false, busy: true, background: { commands: 1, agents: 0, since } } : { pending: false, busy: false });
    const d = await f.same("d1");
    expect(d.chips).toContainEqual(expect.objectContaining({ kind: "staleBackground" }));
    expect(f.a.completedTurn).toHaveBeenCalledWith(expect.objectContaining({ id: "d1" }));
    f.set("d1", { turn: f.rows.get("d1")!.turn! + 1 });
    expect((await f.same("d1")).chips).not.toContainEqual(expect.objectContaining({ kind: "staleBackground" }));
  });

  it("a resolved direction and an archived helper", async () => {
    const f = await indexed(); f.set("h1", { status: "active", archivedAt: Date.now() });
    expect((await f.same("d1")).state).not.toBe("working");
    f.meta.set("d1", { resolved: true });
    expect(await f.same("h1")).toMatchObject({ direction: "d1", state: "resolved", holder: null });
  });

  it("a depth-2 helper and a status change after a row event", async () => {
    const f = await indexed(); f.rows.set("h2", row("h2", "h1"));
    const before = await f.same("h2");
    expect(before).toMatchObject({ direction: "d1" });
    expect(before.state).not.toBe("working");
    f.set("h2", { status: "active", updatedAt: Date.now() + 1 });
    expect(await f.same("h2")).toMatchObject({ direction: "d1", state: "working", holder: "agent" });
  });

  it("a live helper under an archived helper still counts", async () => {
    const f = await indexed(); f.set("h1", { archivedAt: Date.now() }); f.rows.set("h2", row("h2", "h1"));
    vi.mocked(f.a.idleSignals).mockImplementation(async id => ({ pending: id === "h2", busy: false }));
    expect(await f.same("d1")).toMatchObject({ state: "needsYou", holder: "owner" });
  });

  it("a pending question in the row signals needs the owner", async () => {
    const f = await indexed();
    vi.mocked(f.a.idleSignals).mockImplementation(async id => ({ pending: id === "h1", busy: false }));
    expect(await f.same("d1")).toMatchObject({ state: "needsYou", holder: "owner" });
  });
});

describe("P1 tracked wait", () => {
  it("one in-progress step is a wait; a finished, pending or multi-step plan is not", () => {
    const plan = (...status: string[]) => ({ current: { items: status.map(s => ({ status: s })) } });
    expect(singleStepInProgress(plan("completed", "in_progress"))).toBe(true);
    expect(singleStepInProgress(plan("in_progress", "pending"))).toBe(false);
    expect(singleStepInProgress(plan("completed", "completed"))).toBe(false);
    expect(singleStepInProgress(plan("pending"))).toBe(false);
    expect(singleStepInProgress({ current: null })).toBe(false);
    expect(singleStepInProgress(undefined)).toBe(false);
  });
  it("names the hold from the scheduled wake, owner question, background task, live child and plan; a lost wake lapses after the grace", async () => {
    const f = await fixture();
    const wait = (id: string) => (f.p.router as unknown as { trackedWait(t: string, p: string): Promise<string | undefined> }).trackedWait(id, "proj_test");
    expect(await wait("d2")).toBeUndefined();
    f.kv.set(K.routeWakePrefix + "d2", { count: 1, dueAt: Date.now() + 60_000 });
    expect(await wait("d2")).toBe("wake");
    f.kv.set(K.routeWakePrefix + "d2", { count: 1, dueAt: Date.now() - 600_001 });
    expect(await wait("d2")).toBeUndefined();
    f.kv.set(K.routeWakePrefix + "d2", { count: 1 });
    vi.mocked(f.a.idleSignals).mockResolvedValueOnce({ pending: true, busy: false } as never);
    expect(await wait("d2")).toBe("owner-question");
    vi.mocked(f.a.idleSignals).mockResolvedValueOnce({ pending: false, busy: false, backgroundRunning: true } as never);
    expect(await wait("d2")).toBe("background");
    vi.mocked(f.a.idleSignals).mockImplementation(async id => ({ pending: false, busy: false, queuedWork: id === "h1" ? "waiting" : "none" }) as never);
    expect(await wait("d1")).toBe("child");
    vi.mocked(f.a.idleSignals).mockImplementation(async () => ({ pending: false, busy: false }) as never);
    (f.a as { readThreadPlans?: (ids: string[]) => Promise<unknown> }).readThreadPlans = async ids =>
      ({ plans: Object.fromEntries(ids.map(id => [id, { current: { items: [{ status: "completed" }, { status: "in_progress" }] } }])), errors: {} });
    expect(await wait("d2")).toBe("plan");
  });
});

describe("stalled turn", () => {
  const stall = (since: number) => ({ requestId: "creq_1", turnId: "t1", since, reason: "HTTP 429 stream-disconnected" });
  const active = (f: Awaited<ReturnType<typeof fixture>>) => { f.set("h1", { status: "active" }); const since = Date.now(); (f.a as any).stalledTurn = vi.fn(async () => stall(since)); return (f.a as any).stalledTurn as ReturnType<typeof vi.fn>; };

  it("tells the parent once when a retrying provider error leaves an active helper silent", async () => {
    const f = await fixture(); const read = active(f);
    f.p.router.watchStalled("h1");
    await f.advance(STALLED_AFTER_MS);
    expect(await f.reports("h1")).toMatchObject([{ kind: "failure", threadId: "h1", parentId: "d1", requestId: "creq_1", summary: expect.stringContaining("Stalled") }]);
    f.p.router.watchStalled("h1");
    await f.advance(STALLED_AFTER_MS * 3);
    expect(await f.reports("h1")).toHaveLength(1);
    expect(read).toHaveBeenCalled();
  });

  it("keeps watching an active helper that has not stalled and signals once it does", async () => {
    const f = await fixture(); const read = active(f); read.mockResolvedValue(null);
    f.p.router.watchStalled("h1");
    await f.advance(STALLED_AFTER_MS);
    expect(await f.reports("h1")).toHaveLength(0);
    read.mockImplementation(async () => stall(Date.now() - STALLED_AFTER_MS));
    await f.advance(STALLED_AFTER_MS);
    expect(await f.reports("h1")).toHaveLength(1);
  });

  it("waits out the remaining quiet time when the error is younger than the bound", async () => {
    const f = await fixture(); const read = active(f); const since = Date.now() + 60_000; read.mockImplementation(async () => stall(since));
    f.p.router.watchStalled("h1");
    await f.advance(STALLED_AFTER_MS);
    expect(await f.reports("h1")).toHaveLength(0);
    await f.advance(60_000);
    expect(await f.reports("h1")).toHaveLength(1);
  });

  it.each(["idle", "error"] as const)("says nothing and stops when the helper is %s by the time the timer fires", async status => {
    const f = await fixture(); const read = active(f);
    f.p.router.watchStalled("h1"); f.set("h1", { status });
    await f.advance(STALLED_AFTER_MS * 2);
    expect(read).not.toHaveBeenCalled();
    expect(await f.reports("h1")).toHaveLength(0);
  });

  it("says nothing for a resolved helper and for a thread outside the project's tree", async () => {
    const f = await fixture(); const read = active(f);
    f.meta.set("h1", { resolved: true }); f.set("out", { status: "active" });
    f.p.router.watchStalled("h1"); f.p.router.watchStalled("out");
    await f.advance(STALLED_AFTER_MS);
    expect(await f.reports()).toHaveLength(0);
    expect(read.mock.calls.map(c => c[0])).not.toContain("out");
  });

  it("re-arms an active helper on startup recovery", async () => {
    const f = await fixture(); active(f);
    await f.p.router.maintain("proj_test", true);
    await f.advance(STALLED_AFTER_MS);
    expect(await f.reports("h1")).toHaveLength(1);
  });
});

describe("fast urgent first timer (D4)", () => {
  /** A direction files a record mid-turn, as `wprojects_outcome` does; the coordinator is idle. */
  const file = async (f: Awaited<ReturnType<typeof fixture>>, id: string, input: Record<string, unknown>) => {
    const seq = (f.hosts.get(id)?.seq ?? 0) + 1, turnId = `native-${id}-${seq}`, work = { id: turnId, kind: "work" as const, seq, running: true };
    f.hosts.set(id, { seq, active: work, latestWork: work });
    expect(await f.p.invoke(TOOL_NAMES.outcome, input, { projectId: "proj_test", threadId: id, turnId })).toMatchObject({ ok: true });
  };
  it.each([
    ["question", { kind: "question", summary: "Which?", question: "Which?" }],
    ["failure", { kind: "failure", summary: "Broke" }],
    ["scope-change", { kind: "scope-change", summary: "Wider" }],
    ["result for the owner", { kind: "result", summary: "Needs you", next: "owner" }],
  ])("arms the first timer at the fast deadline and delivers a %s to an idle coordinator at 10 s", async (_name, input) => {
    const f = await fixture();
    await file(f, "d1", input);
    await f.advance(COORDINATOR_CADENCE.fast - 1);
    expect(f.sent).toEqual([]);
    await f.advance(1);
    expect(f.sent).toEqual([expect.objectContaining({ to: "coord", sender: "d1" })]);
  });
  it("keeps the 60 s first timer for a routine result", async () => {
    const f = await fixture();
    await file(f, "d1", { kind: "result", summary: "Done" });
    await f.advance(COORDINATOR_CADENCE.fast);
    expect(f.sent).toEqual([]);
  });
  it("an overdue failure with a coordinator transition active re-arms at most once per 60 s", async () => {
    const f = await fixture();
    await file(f, "d1", { kind: "failure", summary: "Broke" });
    f.kv.set(transitionKey("proj_test"), { pending: true });
    await f.advance(COORDINATOR_CADENCE.fast + 1);
    const tk = transitionKey("proj_test");
    const reads = () => vi.mocked(f.a.kvGet).mock.calls.filter(c => c[0] === tk).length;
    await f.advance(DIGEST_WINDOW_MS);
    const before = reads();
    for (let i = 0; i < 50; i++) await f.advance(1);
    expect(reads() - before, "no hot loop within 50 ms").toBeLessThanOrEqual(1);
    const start = reads();
    await f.advance(3 * 60_000);
    expect(reads() - start, "about one flush per 60 s").toBeLessThanOrEqual(4);
    expect(f.sent).toEqual([]);
  });
  it("arms a routine result's first timer at 60 s", async () => {
    const f = await fixture();
    await file(f, "d1", { kind: "result", summary: "Done" });
    const flushes = () => vi.mocked(f.a.getThread).mock.calls.filter(c => c[0] === "coord").length;
    const start = flushes();
    await f.advance(60_000 - 1);
    expect(flushes()).toBe(start);
    await f.advance(1);
    expect(flushes()).toBeGreaterThan(start);
  });
  it("a fast record from a helper still waits the 60 s helper window", async () => {
    const f = await fixture();
    await file(f, "h1", { kind: "failure", summary: "Helper broke" });
    await f.advance(COORDINATOR_CADENCE.fast);
    expect(f.sent).toEqual([]);
    await f.advance(60_000 - COORDINATOR_CADENCE.fast);
    expect(f.sent).toEqual([expect.objectContaining({ to: "d1", sender: "h1" })]);
  });
  it("delivers a native final failure of a direction at the fast deadline", async () => {
    const f = await fixture();
    f.set("d1", { status: "error" });
    await f.p.router.failed({ threadId: "d1", requestId: "r", attemptNumber: 2 });
    await f.advance(COORDINATOR_CADENCE.fast - 1);
    expect(f.sent).toEqual([]);
    await f.advance(1);
    expect(f.sent).toEqual([expect.objectContaining({ to: "coord", sender: "d1" })]);
  });
});

describe("coordinator rhythm through the router", () => {
  it("arms a slot only with the block, and lists a quiet result in the slot turn", async () => {
    const f = await fixture();
    await f.finish("d2", "Before the block");
    expect([...f.kv.keys()].filter(k => k.startsWith("rhythm-"))).toEqual([]);
    const config = await f.brain.read("proj_test"); config.rhythm = { timezone: "UTC", slots: ["01:00"], quietHours: null }; await f.brain.save(config);
    const slotSends: OnceState[] = [], send = vi.mocked(f.a.onceDelivery!.send), base = send.getMockImplementation()!;
    send.mockImplementation(async (s, before, fence) => { if (!s.key.startsWith("slot/")) return base(s, before, fence); await before(); slotSends.push(s); return {}; });
    await f.p.router.slots.rearm("proj_test");
    expect(f.kv.get("rhythm-slot:proj_test")).toMatchObject({ at: 3_600_000 });
    await f.finish("d1", "Routine build");
    f.mature(); await f.advance(DIGEST_WINDOW_MS);
    expect(f.onces().filter(o => !o.key.startsWith("slot/")).map(o => [o.state, o.reason])).toEqual([["accepted", "direction-quiet"]]);
    // mature() moved the clock, not the timers: advance past the slot by that window too.
    await f.advance(3_600_000 - Date.now() + DIGEST_WINDOW_MS);
    expect(slotSends.map(s => [s.key, s.reason, s.sender])).toEqual([["slot/proj_test/1970-01-01T01:00:00.000Z", "coordinator-slot", "coord"]]);
    // d2's result was still undelivered when the block arrived, so it went quiet too and is listed.
    expect(JSON.parse(slotSends[0]!.payload!).items.map((i: { threadId: string }) => i.threadId).sort()).toEqual(["d1", "d2"]);
    expect(f.kv.get("rhythm-slot:proj_test")).toMatchObject({ at: 3_600_000 + 86_400_000 });
  });
});
