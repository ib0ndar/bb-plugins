// close-and-sweep through the real Protocol: the sweep read after a result, the daily pass, the quiet-week close and the pending-verification exemption.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainStore } from "./brain";
import { Protocol } from "./protocol";
import { CLOSE_RECEIPT, cleanCustody } from "./close-custody-fixture";
import {withToolDeadline,type ToolTiming} from './tool-deadline';
import { CloseSweep, DAY_MS } from "./close-sweep";
import { nodeQuietAt, subtreeQuietAt } from "./direction-model";
import { collectLegacyRouting, LEGACY_KV_PREFIXES } from "./routing-gc";
import type { OutcomeHostState } from "./outcomes";
import { KV_KEYS as K, TOOL_NAMES, parseSweepEnvelope, type ServerAdapter, type ThreadInfo } from "../types";

const T0 = 100 * DAY_MS;
const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(T0); });
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); vi.useRealTimers(); });

const row = (id: string, parentThreadId: string | null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_test", title: id, providerId: "codex", model: null, permissionMode: null,
  status: "idle", environmentId: null, turn: 1, updatedAt: Date.now() });

/** coord > d1 (reports a result), coord > d2 (ends without a report) > h2, h2b, coord > d3 (pinned). */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "close-sweep-"));
  const kv = new Map<string, unknown>(), meta = new Map<string, Record<string, unknown>>(), hosts = new Map<string, OutcomeHostState>();
  const rows = new Map([["coord", row("coord", null)], ["d1", row("d1", "coord")], ["d2", row("d2", "coord")], ["h2", row("h2", "d2")], ["h2b", row("h2b", "d2")], ["d3", row("d3", "coord")]]);
  const sent: { to: string; text: string; sender?: string; reason?: string }[] = [];
  const writes: { id: string; patch: Record<string, unknown> }[] = [];
  const pinned = new Set<string>(), pending = new Set<string>();
  const a = {
    custodyFacts: vi.fn(cleanCustody),
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { if (v === null) kv.delete(k); else kv.set(k, structuredClone(v)); }),
    kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
    getThread: vi.fn(async (id: string) => rows.get(id) ? { ...rows.get(id)! } : null),
    rootThread: vi.fn(async (id: string) => rows.get(id) ? { ...rows.get(id)!, pinned: pinned.has(id) } : null),
    getMetadata: vi.fn(async (id: string) => ({ projectChild: id !== "coord", coordinatorThreadId: "coord", ...meta.get(id) })),
    metadataBatch: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map(id => [id, { projectChild: id !== "coord", coordinatorThreadId: "coord", ...meta.get(id) }]))),
    isDescendant: vi.fn(async (id: string, ancestor: string) => { for (let c = rows.get(id)?.parentThreadId; c; c = rows.get(c)?.parentThreadId) if (c === ancestor) return true; return false; }),
    listChildren: vi.fn(async () => [...rows.values()].filter(t => t.parentThreadId !== null).map(t => ({ ...t }))), threadGraph: vi.fn(async () => [...rows.values()]),
    idleSignals: vi.fn(async () => ({ pending: false, busy: false })), pendingRequests: vi.fn(async (id: string) => pending.has(id) ? [{ id: "r" }] : []),
    sendUserMessage: vi.fn(async (to: string, text: string, sender?: string, reason?: string) => { sent.push({ to, text, ...(sender ? { sender } : {}), ...(reason ? { reason } : {}) }); return { delivery: "sent" as const }; }),
    outcomeHost: vi.fn(async (id: string) => structuredClone(hosts.get(id) ?? { seq: 0 })), ensureOutcomePolicy: vi.fn(async () => true),
    onceDelivery: {
      sequence: vi.fn(async () => 0), probe: vi.fn(async () => ({ state: "absent" as const })),
      send: vi.fn(async (s: { target: string; payload?: string; sender?: string }, beforeSend: () => Promise<void>) => { await beforeSend(); await a.sendUserMessage(s.target, s.payload!, s.sender); return {}; }),
    },
    sendOutcomeReminder: vi.fn(async () => ({ delivery: "sent" as const })),
    scheduleSend: vi.fn(async () => {}), retryTurn: vi.fn(async () => {}), applyChatPolicy: vi.fn(async () => true),
    markResolved: vi.fn(async (id: string, resolved: boolean, by?: string, extra?: Record<string, unknown>) => {
      const patch = { resolved, resolvedAt: Date.now(), resolvedBy: by ?? "unknown", ...extra }; writes.push({ id, patch });
      const { closeReason: _r, closedAt: _c, ...rest } = meta.get(id) ?? {}; // the adapter removes the close keys unless this is a quiet close
      meta.set(id, { ...(extra ? meta.get(id) : rest), ...patch });
    }),
    archiveThread: vi.fn(async () => {}), publishStateChanged: vi.fn(), providerCatalog: vi.fn(async () => []),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, a); await brain.init(); await brain.enable("proj_test", { providerId: "codex", model: "m", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config);
  const p = new Protocol(a, brain, async () => null); a.workOutcomes = p.router.outcomes;
  cleanups.push(async () => { await p.dispose(); brain.dispose(); await rm(dir, { recursive: true, force: true }); });
  const ctx = { projectId: "proj_test", threadId: "coord" };
  const finish = async (id: string, text = "Built it", kind: "result" | "failure" = "result") => {
    const seq = (hosts.get(id)?.seq ?? 0) + 1, turnId = `native-${id}-${seq}`, work = { id: turnId, kind: "work" as const, seq, running: true };
    hosts.set(id, { seq, active: work, latestWork: work });
    expect(await p.invoke(TOOL_NAMES.outcome, { kind, summary: text }, { projectId: "proj_test", threadId: id, turnId })).toMatchObject({ ok: true });
    hosts.set(id, { seq, latestWork: { ...work, running: false, endedAt: Date.now() } });
    Object.assign(rows.get(id)!, { turn: rows.get(id)!.turn! + 1, updatedAt: Date.now(), status: "idle" });
    await p.idle({ thread: { ...rows.get(id)! }, lastAssistantText: text });
  };
  const sweep = async (args: unknown = {}) => p.invoke(TOOL_NAMES.sweep, args, ctx) as Promise<{ ok: boolean; refusal?: string; result?: any }>;
  const age = (id: string, days: number) => { rows.get(id)!.updatedAt = Date.now() - days * DAY_MS; };
  const passes = () => new CloseSweep(p.closeSweep.ports(() => {}), K.closeSweepPrefix, K.closeConfig);
  const daily = () => p.mutate('proj_test',() => passes().dailyAll());
  const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await p.maintenance.drain(); await p.mutate('proj_test',async () => {}); };
  return { a, p, kv, meta, rows, hosts, sent, writes, pinned, pending, ctx, finish, sweep, age, daily, advance };
}

describe("wprojects_sweep after a result", () => {
  it('default sweep omits bindings and exposes only cheap successful verification candidate ids',async()=>{
    const f=await fixture();await f.finish('d1');await f.finish('d2','failure','failure');
    const binding=vi.spyOn(f.p.verifiedClose,'binding'),context=vi.spyOn(f.p.verifiedClose,'sharedContext');
    const result=await f.sweep() as any;
    expect(result).toMatchObject({ok:true,bindingCoverage:'omitted',verificationCandidates:['d1']});
    expect(binding).not.toHaveBeenCalled();expect(context).not.toHaveBeenCalled();
    expect(result.sections.pendingVerification.rows.every((r:any)=>r.revision===undefined)).toBe(true);
    await f.sweep({section:'pendingVerification'});
    expect(context).toHaveBeenCalledTimes(1);
    expect(binding).toHaveBeenCalledWith({projectId:'proj_test',threadId:'coord'},'d1',expect.anything());
  });

  it('batches all 453 descendant metadata reads and omits 452 presentation-only helper reads with identical facts',async()=>{
    const f=await fixture();f.rows.clear();f.rows.set('coord',row('coord',null));
    for(let n=0;n<453;n++){const child=row(`scale-${n}`,n===0?'coord':'scale-0');if(n>0&&n<=167)child.archivedAt=T0;f.rows.set(child.id,child);}
    const read=f.p.router.readState.bind(f.p.router),latest=vi.spyOn(f.p.router.outcomes,'latestWorkOutcome');
    vi.mocked(f.a.getMetadata).mockClear();
    const optimized=await f.p.closeSweep.facts('proj_test');
    expect(f.a.getMetadata).toHaveBeenCalledTimes(0);
    expect(f.a.metadataBatch).toHaveBeenCalledTimes(3);
    const optimizedWorkReads=latest.mock.calls.length;latest.mockClear();vi.mocked(f.a.getMetadata).mockClear();
    const legacy=vi.spyOn(f.p.router,'readState').mockImplementation((config,children)=>read(config,children));
    const full=await f.p.closeSweep.facts('proj_test');
    expect(full).toEqual(optimized);
    expect(f.a.getMetadata).toHaveBeenCalledTimes(453);
    expect(latest.mock.calls.length-optimizedWorkReads).toBe(452);
    legacy.mockRestore();
  });
  it('starts binding context only after candidate discovery, keeps four-direction concurrency and emits per-task ends',async()=>{
    const f=await fixture();f.kv.set(K.directionCutover,{at:0});
    for(const id of ['d1','d2','d3','d4','d5','d6']){if(!f.rows.has(id))f.rows.set(id,row(id,'coord'));f.rows.get(id)!.createdAt=1;await f.finish(id);}
    await f.advance(60_000*20);
    const context=vi.spyOn(f.p.verifiedClose,'sharedContext'),original=f.p.verifiedClose.binding.bind(f.p.verifiedClose);
    let active=0,highWater=0;
    const binding=vi.spyOn(f.p.verifiedClose,'binding').mockImplementation(async(...args)=>{active++;highWater=Math.max(highWater,active);try{return await original(...args);}finally{active--;}});
    const children=vi.mocked(f.a.listChildren).getMockImplementation()!;
    vi.mocked(f.a.listChildren).mockImplementation(async(...args)=>{
      expect(context).not.toHaveBeenCalled();return children(...args);
    });
    const timings:ToolTiming[]=[];
    await withToolDeadline(TOOL_NAMES.sweep,f.ctx,()=>f.p.closeSweep.facts('proj_test',undefined,true),8000,t=>timings.push(t));
    expect(binding).toHaveBeenCalledTimes(6);expect(highWater).toBe(4);
    expect(timings.filter(t=>t.phase==='end').map(t=>t.stage)).toEqual(expect.arrayContaining(['sweep.binding.d1','sweep.binding.d2','sweep.binding.d3','sweep.startingClaims','sweep.pins','sweep.queues']));
  });

  it('returns all candidate rows within a fixed binding budget and ignores late proof receipts',async()=>{
    const f=await fixture();
    for(const id of ['d1','d2','d3','d4','d5']){if(!f.rows.has(id))f.rows.set(id,row(id,'coord'));await f.finish(id);}
    vi.useRealTimers();
    let release!:()=>void;
    const held=new Promise<void>(r=>{release=r;});
    const binding=vi.spyOn(f.p.verifiedClose,'binding').mockImplementation(async()=>{await held;return {outcomeId:'late',latestWorkTurn:'late',revision:'late'};});
    vi.spyOn(f.p.verifiedClose,'sharedContext').mockResolvedValue({} as never);
    const result=f.sweep({section:'pendingVerification'});
    const view=await result as any;
    expect(view.sections.pendingVerification.rows).toHaveLength(5);
    expect(view.bindingCoverage).toBe('partial');
    expect(binding).toHaveBeenCalledTimes(4);
    release();await new Promise(r=>setTimeout(r,0));
    expect(binding).toHaveBeenCalledTimes(4);
    expect(view.sections.pendingVerification.rows.every((r:any)=>r.revision===undefined)).toBe(true);
  });
  it('bounds a stuck binding context without starting per-direction proofs',async()=>{
    const f=await fixture();await f.finish('d1');vi.useRealTimers();
    vi.spyOn(f.p.verifiedClose,'sharedContext').mockImplementation(()=>new Promise(()=>{}));
    const binding=vi.spyOn(f.p.verifiedClose,'binding');
    const result=await f.sweep({section:'pendingVerification'}) as any;
    expect(result.bindingCoverage).toBe('partial');
    expect(result.sections.pendingVerification.rows).toHaveLength(1);
    expect(binding).not.toHaveBeenCalled();
  });
  it('does not read binding context without result candidates',async()=>{
    const f=await fixture(),context=vi.spyOn(f.p.verifiedClose,'sharedContext');
    await f.sweep({section:'pendingVerification'});
    expect(context).not.toHaveBeenCalled();
  });

  it.each(['throw','null','missing'] as const)('retains metadata fallback facts when a batch is %s',async mode=>{
    const f=await fixture(),expected=await f.p.closeSweep.facts('proj_test');
    vi.mocked(f.a.getMetadata).mockClear();
    vi.mocked(f.a.metadataBatch).mockImplementation(async ids=>{if(mode==='throw')throw Error('unavailable');return Object.fromEntries(ids.map(id=>[id,mode==='null'?null:undefined])) as never;});
    expect(await f.p.closeSweep.facts('proj_test')).toEqual(expected);
    expect(f.a.getMetadata).toHaveBeenCalledTimes(5);
  });
  it('shows why filtering archived rows changes closed history, activity and live-helper ancestry',async()=>{
    const f=await fixture();f.rows.get('d1')!.archivedAt=T0;f.rows.get('h2')!.archivedAt=T0;
    f.rows.get('h2')!.updatedAt=T0+1000;
    f.meta.set('d1',{resolved:true,closeReason:'quiet',closedAt:T0});
    const nested=row('nested','h2');nested.status='active';f.rows.set('nested',nested);
    const full=await f.p.closeSweep.facts('proj_test');
    expect(full.closed).toMatchObject([{id:'d1'}]);
    expect(full.tasks.find(t=>t.id==='d1')).toMatchObject({archived:true});
    expect(full.tasks.find(t=>t.id==='d2')).toMatchObject({helperRunning:true,lastActivityAt:T0+1000});
    const children=vi.mocked(f.a.listChildren).getMockImplementation()!;
    vi.mocked(f.a.listChildren).mockImplementation(async(...args)=>(await children(...args)).filter(t=>t.archivedAt==null));
    const filtered=await f.p.closeSweep.facts('proj_test');
    expect(filtered.closed).toEqual([]);
    expect(filtered.tasks.find(t=>t.id==='d1')).toBeUndefined();
    expect(filtered.tasks.find(t=>t.id==='d2')).toMatchObject({helperRunning:false,lastActivityAt:T0});
  });

  it('times independent report fields in parallel through Protocol',async()=>{
    const f=await fixture();
    vi.useRealTimers();
    const delay=async<T,>(value:T)=>{await new Promise(r=>setTimeout(r,100));return value;};
    f.a.recentInputs=vi.fn(()=>delay([]));
    vi.spyOn(f.p.router,'taskView').mockImplementation(()=>delay({}) as never);
    vi.spyOn(f.p.router,'derived').mockImplementation(()=>delay({}) as never);
    vi.spyOn(f.p.router.outcomes,'latestWorkOutcome').mockImplementation(()=>delay({}) as never);
    vi.spyOn(f.p.router.outcomes,'consultations').mockImplementation(()=>delay({total:0}) as never);
    const timings:ToolTiming[]=[];const started=performance.now();
    const result=withToolDeadline(TOOL_NAMES.report,f.ctx,ctx=>f.p.invoke(TOOL_NAMES.report,{threadId:'d1'},ctx),8000,t=>timings.push(t));
    expect(await result).toMatchObject({ok:true});
    const ends=timings.filter(t=>t.phase==='end'&&t.stage.startsWith('report.'));
    expect(ends.map(t=>t.stage)).toEqual(expect.arrayContaining(['report.tasksBoard','report.derived','report.latestWork','report.consultations','report.output']));
    console.log('REPORT_LATENCY',JSON.stringify({ms:performance.now()-started}));
    expect(ends.filter(t=>(t.ms??0)>=95).length).toBeGreaterThanOrEqual(5);
  });
  it('keeps several verification rows when one binding refuses or shared facts fail',async()=>{
    const f=await fixture();
    f.kv.set(K.directionCutover,{at:0});
    vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:false,queuedWork:'none',backgroundRunning:false});
    for(const id of ['d1','d2','d3']){f.rows.get(id)!.createdAt=1;await f.finish(id);}
    await f.advance(60_000*20);
    // Existing pinned direction must retain its row without granting a binding.
    f.pinned.add('d3');
    const context=vi.spyOn(f.p.verifiedClose,'sharedContext');
    const binding=vi.spyOn(f.p.verifiedClose,'binding');
    const result=await f.sweep({section:'pendingVerification'}) as any;
    expect(result.sections.pendingVerification.rows).toHaveLength(3);
    for(const id of ['d1','d2'])expect(result.sections.pendingVerification.rows.find((r:any)=>r.id===id).revision).toMatch(/^[a-f0-9]{64}$/);
    expect(result.sections.pendingVerification.rows.find((r:any)=>r.id==='d3').revision).toBeUndefined();
    expect(context).toHaveBeenCalledTimes(1);expect(binding).toHaveBeenCalledTimes(3);
    binding.mockClear();context.mockRejectedValueOnce(new Error('host unavailable'));
    const failed=await f.sweep({section:'pendingVerification'}) as any;
    expect(failed.sections.pendingVerification.rows).toHaveLength(3);
    expect(failed.sections.pendingVerification.rows.every((r:any)=>r.revision===undefined)).toBe(true);
    expect(binding).not.toHaveBeenCalled();
  });
  it('never computes bindings for counts or sections without verification rows',async()=>{
    const f=await fixture();await f.finish('d1');
    const binding=vi.spyOn(f.p.verifiedClose,'binding');
    for(const section of ['quietSoon','autoClosed','failed','closedByPlugin','endedWithoutReport','openQuestions','queues'])await f.sweep({section});
    await f.p.closeSweep.facts('proj_test');
    expect(binding).not.toHaveBeenCalled();
  });
  it('reads terminal failures without Ready projection and blocks quiet close', async () => {
    const f=await fixture();
    await f.finish('d1','Failed build','failure');
    f.rows.get('d1')!.status='error';
    await f.advance(60_000*20);
    const before={sent:f.sent.length,writes:f.writes.length,kv:JSON.stringify([...f.kv])};
    const res=await f.sweep({section:'pendingVerification'});
    expect(res.ok).toBe(true);
    expect((res as any).sections.pendingVerification.rows).toMatchObject([{id:'d1'}]);
    expect((res as any).sections.pendingVerification.rows[0].revision).toBeUndefined();
    expect({sent:f.sent.length,writes:f.writes.length,kv:JSON.stringify([...f.kv])}).toEqual(before);
    const facts=await f.p.closeSweep.facts('proj_test');
    expect(facts.tasks.find(t=>t.id==='d1')).toMatchObject({pendingVerification:true});
    await f.advance(40*DAY_MS);await f.daily();await f.advance(2*DAY_MS);await f.daily();
    expect(f.meta.get('d1')?.resolved).toBeUndefined();
  });

  it('exposes only fresh successful bindings, without mutations; current work hides stale results', async()=>{
    const f=await fixture();
    f.kv.set(K.directionCutover,{at:0});
    f.rows.get('d1')!.createdAt=1;
    vi.mocked(f.a.idleSignals).mockResolvedValue({pending:false,busy:false,queuedWork:'none',backgroundRunning:false});
    await f.finish('d1');await f.advance(60_000*20);
    const before=JSON.stringify([...f.kv]);
    const res=await f.sweep({section:'pendingVerification'}) as any;
    expect(res.sections.pendingVerification.rows).toMatchObject([{id:'d1',outcomeId:expect.any(String),latestWorkTurn:expect.any(String),revision:expect.stringMatching(/^[a-f0-9]{64}$/)}]);
    expect(JSON.stringify([...f.kv])).toBe(before);
    f.hosts.set('d1',{seq:99,latestWork:{id:'new',kind:'work',seq:99,running:true}});
    expect((await f.sweep({section:'pendingVerification'}) as any).sections.pendingVerification.rows).toEqual([]);
  });
  it("lists the delivered result under pendingVerification, is read-only and sends no reminder", async () => {
    const f = await fixture();
    await f.finish("d1", "Done");
    await f.advance(60_000 * 20);
    expect(f.sent.filter(m => m.to === "coord"), "exactly one plugin message: the 2a result delivery").toHaveLength(1);
    const before = { sent: f.sent.length, writes: f.writes.length };
    const res = await f.sweep({ section: "pendingVerification" });
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res)).toContain("d1");
    expect(f.writes.length, "the read closes nothing").toBe(before.writes);
    expect(f.sent.length, "the read sends nothing").toBe(before.sent);
    await f.advance(40 * DAY_MS);
    await f.daily(); // first activation records a start point only
    await f.advance(2 * DAY_MS);
    await f.daily();
    expect(f.meta.get("d1")?.resolved, "a terminal task pending coordinator verification is never quiet-closed").toBeUndefined();
    expect(JSON.stringify(await f.sweep({ section: "pendingVerification" }))).toContain("d1");
  });

  it('reads verified close detail only with an effective matching audit and preserves history',async()=>{
    const f=await fixture(),digest='a'.repeat(40),closedAt=T0-1;
    const audit={version:1,kind:'verified',operationId:'op',projectId:'proj_test',threadId:'d1',callerId:'coord',createdAt:closedAt,closedAt,
      verification:{outcomeId:'o',latestWorkTurn:'t',revision:'b'.repeat(64),subject:{kind:'git',digest},review:{status:'PASS',threadId:'reviewer',subject:digest,href:'/review.md'},gates:{class:'logic',receipts:['unit','typecheck','build'].map(name=>({name,status:'PASS',subject:digest,command:name,href:'/checks.log'}))},release:{required:false,reason:'Internal artifact'}},
      verifier:{id:'reviewer'},members:[{id:'d1',state:'closed',closedAt}],status:'complete'};
    f.kv.set('resolution-audit:proj_test:op',audit);
    f.meta.set('d1',{resolved:true,closeReason:'quiet',closedAt,verifiedCloseId:'op'});
    const view=()=>f.sweep({section:'closedByPlugin'}) as Promise<any>;
    expect((await view()).sections.closedByPlugin.rows).toMatchObject([{id:'d1',kind:'verified',detail:'verified',auditRef:'resolution-audit:proj_test:op'}]);
    f.meta.get('d1')!.closedAt=closedAt+1;
    const rows=(await view()).sections.closedByPlugin.rows;
    expect(rows).toMatchObject([{id:'d1',kind:'quiet',detail:'quiet'}]);expect(rows[0]).not.toHaveProperty('auditRef');
    f.meta.set('d1',{resolved:false,verifiedCloseId:'op'});
    expect((await view()).sections.closedByPlugin.rows).toEqual([]);
    expect(f.kv.get('resolution-audit:proj_test:op')).toEqual(audit);
  });
  it("is coordinator-only", async () => {
    const f = await fixture();
    expect(await f.p.invoke(TOOL_NAMES.sweep, {}, { projectId: "proj_test", threadId: "d1" })).toMatchObject({ ok: false, refusal: "not-coordinator" });
  });
});

describe("daily pass and quiet-week close", () => {
  it("keeps quiet no-report tasks and helpers open through the real daily pass", async () => {
    const f = await fixture();
    await f.daily();
    await f.advance(40 * DAY_MS);
    for (const id of ["d2", "h2", "h2b"]) f.age(id, 40);
    await f.daily();
    for (const id of ["d2", "h2", "h2b"]) expect(f.meta.get(id)?.resolved).toBeUndefined();
    expect(f.writes).toEqual([]);
    expect(f.a.archiveThread).not.toHaveBeenCalled();
  });

  it("lists a closed task once with its helpers as detail; a later owner resolve clears the helpers' leftover keys", async () => {
    const f = await fixture();
    await f.daily();
    for (const id of ["d1", "d2", "h2", "h2b", "d3"])
      f.meta.set(id, {resolved:true,resolvedAt:Date.now()+1,resolvedBy:'tool',closeReason:'quiet',closedAt:Date.now()+1});
    await f.advance(DAY_MS + 1); await f.daily();
    const page = ((await f.sweep({ section: "closedByPlugin" })) as any).sections.closedByPlugin;
    expect(page.rows.map((r: any) => r.id).sort(), "the three untouched-or-aged tasks, not their helpers").toEqual(["d1", "d2", "d3"]);
    expect(page.total).toBe(3);
    expect(parseSweepEnvelope(JSON.parse(f.sent.find(m => m.reason === "coordinator-background")!.text)).counts.autoClosed).toBe(3);
    // The owner reopens the root only; the helpers stay resolved with the quiet keys.
    await f.a.markResolved("d2", false);
    expect(f.meta.get("h2")?.closeReason).toBe("quiet");
    await f.p.resolution.set("d2", true, "proj_test", "coord", "app");
    for (const id of ["d2", "h2", "h2b"]) expect(f.meta.get(id), id).toMatchObject({ resolved: true, resolvedBy: "app" });
    for (const id of ["d2", "h2", "h2b"]) expect(f.meta.get(id)?.closeReason, `${id} keeps no leftover key`).toBeUndefined();
  });

  it("does not close a pinned task or one with a pending request", async () => {
    const f = await fixture();
    await f.daily();
    f.pinned.add("d3"); f.pending.add("d2");
    await f.advance(8 * DAY_MS);
    for (const id of ["d2", "h2", "h2b", "d3"]) f.age(id, 8);
    await f.daily();
    expect(f.writes.map(w => w.id)).not.toContain("d3");
    expect(f.writes.map(w => w.id)).not.toContain("d2");
  });

  it("the daily turn is hidden, counts-only and carries no thread text", async () => {
    const f = await fixture();
    await f.daily();
    f.meta.set('d2', {resolved:true,resolvedAt:Date.now()+1,resolvedBy:'tool',closeReason:'quiet',closedAt:Date.now()+1});
    await f.advance(DAY_MS + 1); await f.daily();
    const turn = f.sent.find(m => m.to === "coord" && m.reason === "coordinator-background");
    expect(turn, "one hidden coordinator-background turn").toBeTruthy();
    const envelope = parseSweepEnvelope(JSON.parse(turn!.text));
    expect(envelope.counts.autoClosed).toBeGreaterThan(0);
    expect(turn!.text).not.toMatch(/d2|d3|Built it/);
    expect(f.sent.filter(m => m.to !== "coord")).toHaveLength(0);
  });
});

describe("tool inventory", () => {
  it("uses the existing resolve tool for background coordinator closure", async () => {
    const f = await fixture();
    const names = Object.values(TOOL_NAMES) as string[];
    expect(names).toContain("wprojects_sweep");
    expect(names.filter(n => /close/i.test(n))).toEqual([]);
    expect(await f.p.invoke(TOOL_NAMES.resolve, { threadId: "d2", resolved: true, ...CLOSE_RECEIPT }, f.ctx)).toMatchObject({ ok: true });
    expect(f.writes.map(w => w.id)).toEqual(["h2b", "h2", "d2"]);
  });

  it("adds no recurring timer: close-sweep rides the existing hourly resolved-chat timer and its 30 s start", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("./register.ts", import.meta.url), "utf8");
    expect(source.match(/setInterval\(/g)).toHaveLength(1);
    expect(source.match(/setTimeout\(/g)).toHaveLength(1);
    expect(source).toMatch(/setInterval\(\(\) => \{ void sweep\(\); void daily\(\); \}, SWEEP_INTERVAL_MS\)/);
    const own = await Promise.all(["close-sweep.ts", "close-sweep-facts.ts", "close-sweep-view.ts"].map(f => readFile(new URL(`./${f}`, import.meta.url), "utf8")));
    for (const text of own) expect(text).not.toMatch(/setInterval/);
  });
});

describe("one activity measure", () => {
  it("the task's lastActivityAt is the newest of the task and its helpers; reading it changes nothing", async () => {
    const f = await fixture();
    f.age("d2", 5); f.age("h2", 2); f.age("h2b", 4);
    const read = async () => (await f.p.closeSweep.facts("proj_test")).tasks.find(t => t.id === "d2")!.lastActivityAt;
    const first = await read();
    expect(first, "newest of d2 (5 d) and its helper h2 (2 d)").toBe(Date.now() - 2 * DAY_MS);
    await f.a.getThread("d2"); await f.sweep(); await f.a.getMetadata("d2");
    expect(await read(), "opening or reading a thread does not move it").toBe(first);
    f.meta.set("d2", { reopenedAt: Date.now() - DAY_MS });
    expect(await read(), "a reopen restarts the clock").toBe(Date.now() - DAY_MS);
  });

  it("the chip threshold and the close rule read the same function", () => {
    expect(nodeQuietAt({ activityAt: 10 })).toBe(10);
    expect(nodeQuietAt({ activityAt: 10, lastActivityAt: 30 })).toBe(30);
    expect(subtreeQuietAt({ activityAt: 5, lastActivityAt: 20 }, [{ activityAt: 40 }, { activityAt: 1, lastActivityAt: 25 }])).toBe(40);
  });
});

describe("namespace", () => {
  it("close-sweep and close-config rows survive the legacy collection rerun byte for byte and match no legacy prefix", async () => {
    const f = await fixture();
    f.kv.set(K.closeSweepPrefix + "proj_test", { startedAt: 1, lastAt: 2, lastDeliveredAt: 3, cycle: { at: 4, tries: 1 }, lastError: "x" });
    f.kv.set(K.closeConfig, { quietMinutes: 5, dailyMinutes: 2 });
    for (const key of [K.closeSweepPrefix + "proj_test", K.closeConfig]) expect(LEGACY_KV_PREFIXES.some(prefix => key.startsWith(prefix))).toBe(false);
    const before = structuredClone([...f.kv]);
    await collectLegacyRouting({ ...f.a, kvDelete: async (k: string) => { f.kv.delete(k); }, removeShadowLogs: async () => false, log: () => {} } as never);
    for (const [k, v] of before) expect(f.kv.get(k)).toEqual(v);
  });
});

it('C6 undecided is pull-only: the periodic pass does not list markers or wake for them',async()=>{
  const f=await fixture();
  const id='route-outcome:proj_test/d1/c6/hash';
  const record={version:1 as const,outcomeId:id,projectId:'proj_test',threadId:'d1',parentId:'coord',turnId:'c6',createdAt:Date.now(),kind:'result' as const,summary:'done',evidence:[],implications:[]};
  await f.p.router.outcomes.insert(record);await f.p.router.outcomes.settle(record,{state:'accepted',at:Date.now()});
  const reader=vi.spyOn(f.p.router.outcomes,'undecided');
  await f.daily();vi.mocked(f.a.kvList).mockClear();
  await f.advance(DAY_MS);await f.daily();
  expect(reader).not.toHaveBeenCalled();
  expect(vi.mocked(f.a.kvList).mock.calls.some(([key])=>key.startsWith('route-outcome-undecided:'))).toBe(false);
  expect((await f.sweep({section:'undecided'}) as any).counts.undecided).toBe(1);
});
