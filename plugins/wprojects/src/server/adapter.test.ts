import { fileURLToPath } from "node:url";
import {AsyncLocalStorage} from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateExecution } from './execution';
import { installFakeModels, type FakeModels } from "./catalog-contract-fixture";
// Every server adapter by host, so the fake Models plugin reads through the adapter the server built.
const createdAdapters = vi.hoisted(() => new Map<unknown, any>());
vi.mock("../bb-adapter-server", async importOriginal => {
  const actual = await importOriginal<typeof import("../bb-adapter-server")>();
  return { ...actual, createServerAdapter: (bb: any, ...rest: any[]) => { const a = (actual.createServerAdapter as any)(bb, ...rest); createdAdapters.set(bb, a); return a; } };
});
import { createFakePluginHost, makeThreadResponse, makePluginAgentConfigurationContext, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { mkdtemp, mkdir, readdir, rm, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { bindBoardDelivery, buildChildSpawn, createServerAdapter, forgetThreadMetadata, isArchiveCloseTask, rpcContract, serverRuntime, completionBridge } from "../bb-adapter-server";
import { sweepResolvedChats } from "./resolved-sweep";
import { Protocol } from "./protocol";
import { CloseSweepHost } from "./close-sweep-facts";
import { UPWARD_REFUSAL } from "./router";
import { registerServer as registerWithOutcomes } from "./register";
import registerServer from './index';
import {Outcomes,OUTCOME_PREFIXES,outcomeKey} from './outcomes';
import {NativeReplayIncomplete} from './outcome-host';
import {deliveryDescriptor,descriptorPart} from './delivery-descriptor';
import {collectContinuity} from './rotation-continuity';
import {createTaskSnapshots} from '../app/task-snapshot';
import { onceKey } from "./once-delivery";
import { CompletionEvents, EVENT_TYPES } from './completion-events';
import { TOOL_TIMEOUT_MS, withToolDeadline } from './tool-deadline';
import { BrainStore } from "./brain";
import { providerFacts, INVALID_SENDER, TOOL_NAMES, type ProviderFacts, type ProjectConfig } from "../types";

const restartSeed=()=>JSON.stringify({schema:'wprojects.restart/1',handoff:{path:'/brain/handoff/test.md',sha256:'a'.repeat(64),bytes:1}});
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function host() {
  const dir = await mkdtemp(join(tmpdir(), "wprojects-sdk-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const records = new Map([
    ["coord", makeThreadResponse({ id: "coord", projectId: "proj_test", environmentId: "env" })],
    ["child", makeThreadResponse({ id: "child", projectId: "proj_test", parentThreadId: "coord", environmentId: "env", updatedAt: 100 })],
    ["grandchild", makeThreadResponse({ id: "grandchild", projectId: "proj_test", parentThreadId: "child", environmentId: "env" })],
    ["outside", makeThreadResponse({ id: "outside", projectId: "proj_other" })],
  ]);
  const metadata = new Map<string, Record<string, unknown>>();
  // List-only row fields, as the host has them: `threads.list` carries them, `threads.get` does not.
  const listOnly = new Map<string, {hasPendingInteraction?: boolean; queuedWork?: "none" | "waiting" | "failed"; activity?: {activeBackgroundCommandCount: number; activeBackgroundAgentCount: number}}>();
  const listRow = (t: ReturnType<typeof makeThreadResponse>) => ({ hasPendingInteraction: false, queuedWork: "none" as const, activity: { activeBackgroundCommandCount: 0, activeBackgroundAgentCount: 0 }, ...t, ...listOnly.get(t.id) });
  let seq = 42;
  const events: any[] = [];
  function appendTurn(text = "STATE: done\ndone") {
    const scope = { kind: "turn", turnId: "turn-" + seq };
    events.push(
      { id: "start-" + seq, threadId: "child", seq: seq - 2, type: "turn/started", data: {}, scope, createdAt: 1 },
      { id: "text-" + seq, threadId: "child", seq: seq - 1, type: "item/completed", data: { item: { id: "message-" + seq, type: "agentMessage", text } }, scope, createdAt: 1 },
      { id: "end-" + seq, threadId: "child", seq, type: "turn/completed", data: { status: "completed", providerThreadId: "native" }, scope, createdAt: 1 },
    );
  }
  appendTurn();
  const fake = createFakePluginHost({ pluginId: "wprojects", dataDir: dir, agentSkillIds: ["wprojects-coordinator", "wprojects-direction", "wprojects-thread", "plane-coordination"], sdk: {
    providers: { list: async () => [{id:"codex",available:true,capabilities:{permissionModes:["full"]},serviceTiers:[{id:"default",label:"Default"},{id:"fast",label:"Fast"}]}] as any },
    projects: {
      list: async () => [{ id: "proj_test" }],
      defaultExecutionOptions: async () => ({ providerId: "codex", model: "cheap", reasoningLevel: "low", permissionMode: "full" }),
    },
    system: { config: async () => ({ generalSettings: { allowFastServiceTier: true } }) as any, executionOptions: async () => ({ permissionCeiling: "full", providers: [], models: [], selectedOnlyModels: [], modelLoadError: null }) },
    threads: {
      queuedMessages: { list: async () => [] },
      get: async ({ threadId }: { threadId: string }) => { const t = records.get(threadId); if (!t) throw new Error("HTTP 404"); return t; },
      // Honours projectId, archived (unset lists both, as the host does), threadIds (unknown and deleted ids left out) and paging.
      list: async (args: any = {}) => [...records.values()].filter(t => t.projectId === (args.projectId ?? "proj_test") && !t.deletedAt
        && (args.archived === undefined || (t.archivedAt != null) === args.archived) && (args.threadIds === undefined || args.threadIds.includes(t.id)))
        .slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? Infinity)).map(listRow) as any,
      defaultExecutionOptions: async () => ({ model: "cheap", reasoningLevel: "low", permissionMode: "full", serviceTier: "default", source: "client/thread/start" }),
      events: { list: async (args) => {
        if (Number(args.limit ?? 100) > 100) throw new Error("Thread event limit cannot exceed 100");
        const rows = events.filter(e => (!args.types || args.types.includes(e.type)) && e.seq > Number(args.afterSeq ?? 0));
        return (args.order === "desc" ? [...rows].reverse() : rows).slice(0, Number(args.limit ?? 100));
      } },
      getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? {},
      experimental_listPluginMetadata: async ({ threadIds }: { threadIds: readonly string[] }) => ({ threads: threadIds.filter(threadId => metadata.has(threadId)).map(threadId => ({ threadId, metadata: metadata.get(threadId)! })) }),
      updatePluginMetadata: async ({ threadId, set, remove }: { threadId: string; set?: Record<string, unknown>; remove?: string[] }) => { const value = { ...metadata.get(threadId), ...set }; for (const key of remove ?? []) delete value[key]; metadata.set(threadId, value); return value; },
      send: async () => ({ ok: true }),
      output: async () => ({ output: "done" }),
      stop: async () => ({ ok: true }), clearContext: async () => ({ ok: true }),
    },
  } });
  fake.harness.inspection.sdk.stub("projects.get", async () => ({ id: "proj_test", name: "Project" }));
  // Every adapter read goes through an adopted synthetic models.v1 contract.
  const fakes = new WeakMap<object, FakeModels>();
  fake.harness.inspection.sdk.stub("plugins.callRpc" as never, (async ({ pluginId, method, input }: any) => {
    const a = createdAdapters.get(fake.bb);
    if (pluginId !== "models" || !a) throw new Error(`no plugin ${pluginId}`);
    let m = fakes.get(a);
    if (!m) { m = installFakeModels(Object.create(a), new BrainStore(dir, a)); fakes.set(a, m); }
    m.imported = { fingerprint: "fp-1" };
    // Only a call that moved the mode (adopt) writes it back: a slower concurrent call must not undo a test's switch.
    return m.call(method,input??{});
  }) as never);
  fake.harness.inspection.sdk.stub("threads.update", async ({ threadId, title }: any) => {
    const thread = records.get(threadId)!;
    if (title !== undefined) thread.title = title;
    return thread;
  });
  fake.harness.inspection.sdk.stub("files.write", async ({ path, rootPath, content, expectedSha256, createParents }: any) => {
    if (!rootPath || !path.startsWith(rootPath + "/")) throw new Error("Outside test root");
    let current: string | null;
    try { current = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; current = null; }
    const hash = current === null ? null : createHash("sha256").update(current).digest("hex");
    if (hash !== expectedSha256) return { outcome: "conflict", currentSha256: hash };
    if (createParents) await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return { outcome: "written", sha256: createHash("sha256").update(content).digest("hex"), sizeBytes: Buffer.byteLength(content) };
  });
  cleanups.push(() => fake.harness.lifecycle.dispose());
  // Host-side edits behind the plugin's back: a row change arrives as the host's thread event; metadata, whose only
  // writer is the plugin, is forgotten by the index so the next read sees the fixture value.
  const setMetadata = (id: string, value: Record<string, unknown>) => { metadata.set(id, value); forgetThreadMetadata(fake.bb, id); return metadata; };
  const deleteMetadata = (id: string) => { const had = metadata.delete(id); forgetThreadMetadata(fake.bb, id); return had; };
  const reparented = (id: string, parentThreadId: string | null) => {
    const thread = records.get(id)!, previousParentThreadId = thread.parentThreadId; thread.parentThreadId = parentThreadId;
    return fake.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", { thread, previousParentThreadId });
  };
  fake.harness.inspection.sdk.stub('subscribe',((args:any)=>{return ()=>{};}) as any);
  fake.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
  return { ...fake, dir, records, metadata, listOnly, events, setMetadata, deleteMetadata, reparented, nextTurn(text = "STATE: done\ndone") { seq += 10; appendTurn(text); } };
}

describe("SDK adapter", () => {

  it('indexes one row per thread when an offset boundary moves between listing pages',async()=>{
    const f=await host(),a=createServerAdapter(f.bb);
    const rows=[makeThreadResponse({id:'coord',projectId:'proj_test'}),...Array.from({length:200},(_,n)=>makeThreadResponse({id:`boundary-${n}`,projectId:'proj_test',parentThreadId:'coord'}))];
    // A row moves across an offset boundary between reads: the last row of page
    // zero is repeated on page one. The SDK exposes no read snapshot token.
    f.harness.inspection.sdk.stub('threads.list',async({offset}:any)=>offset===0?rows.slice(0,200):[rows[199]!,rows[200]!]);
    const children=await a.listChildFacts!('coord','proj_test');
    expect(children).toHaveLength(200);
    expect(children.filter(t=>t.id==='boundary-198')).toHaveLength(1);
  });

  it('shares sweep named rows after a cold seven-page index build without enrichment', async () => {
    const f=await host();f.records.clear();
    for(let i=0;i<1223;i++) {
      const id=i===0?'coord':`scale-${i}`;
      f.records.set(id,makeThreadResponse({id,projectId:'proj_test',parentThreadId:i>0&&i<=60?'coord':null,status:'idle',updatedAt:100}));
      if(i>0&&i<=60)f.setMetadata(id,{projectChild:true,coordinatorThreadId:'coord'});
    }
    const lists=vi.fn(async({offset=0,limit=200,threadIds}:any)=>(threadIds?[...f.records.values()].filter(t=>threadIds.includes(t.id)):[...f.records.values()].slice(offset,offset+limit)).map(t=>({
      ...t,hasPendingInteraction:false,queuedWork:'none',activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},
    })));
    f.harness.inspection.sdk.stub('threads.list',lists);
    const a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a);
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);
    const p=new Protocol(a,brain,async()=>null);a.workOutcomes=p.router.outcomes;
    try {
      const start=f.harness.inspection.sdk.calls.length;
      const timings:import('./tool-deadline').ToolTiming[]=[];
      const facts=await withToolDeadline(TOOL_NAMES.sweep,{projectId:'proj_test',threadId:'coord'},()=>p.closeSweep.facts('proj_test',config),8000,t=>timings.push(t));
      expect(timings.filter(t=>t.phase==='end').map(t=>t.stage)).toEqual(expect.arrayContaining(['listChildren.index','readState.idleSignals','readState.snapshot','readState.outcomes','readState.nodes','readState.outbox','readState.workOutcomes']));
      expect(timings.some(t=>t.stage==='readState.helperProgress')).toBe(false);
      expect(facts.tasks).toHaveLength(60);
      expect(lists).toHaveBeenCalledTimes(8); // seven cold index pages plus one named row read
      const details=f.harness.inspection.sdk.calls.slice(start).filter(c=>(c.path==='threads.defaultExecutionOptions'||c.path==='threads.events.list'&&(c.args[0] as any)?.order==='desc')&&String((c.args[0] as any)?.threadId).startsWith('scale-'));
      expect(details).toEqual([]);
      lists.mockClear();
      await a.listingPass!(async()=>{
        const children=await a.listChildFacts!('coord','proj_test');
        await p.router.readState(config,children);
        expect(lists).toHaveBeenCalledTimes(7);
      });
      await p.closeSweep.facts('proj_test',config);
      expect(lists).toHaveBeenCalledTimes(8); // seven legacy listing pages plus one fresh named sweep
      const legacy=new CloseSweepHost({adapter:{...a,rowPass:undefined,listingPass:undefined,listChildFacts:undefined},brain,router:p.router,queues:p.queues,now:Date.now,logError:()=>{}});
      expect(await legacy.facts('proj_test',config)).toEqual(facts);

    } finally {await p.dispose();brain.dispose();}
  });

  it.runIf(process.env.WP_SWEEP_BENCH==='1').each(['before','after'] as const)('measures %s sweep with explicit synthetic SDK latency',async mode=>{
    const f=await host();f.records.clear();
    for(let i=0;i<1223;i++) {
      const id=i===0?'coord':`scale-${i}`;
      f.records.set(id,makeThreadResponse({id,projectId:'proj_test',parentThreadId:i>0&&i<=60?'coord':null,status:'idle',updatedAt:100}));
      if(i>0&&i<=60)f.setMetadata(id,{projectChild:true,coordinatorThreadId:'coord'});
    }
    const lists=vi.fn(async({offset=0,limit=200,threadIds}:any)=>(threadIds?[...f.records.values()].filter(t=>threadIds.includes(t.id)):[...f.records.values()].slice(offset,offset+limit)).map(t=>({
      ...t,hasPendingInteraction:false,queuedWork:'none',activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},
    })));
    f.harness.inspection.sdk.stub('threads.list',lists);
    const a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a);
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);
    const p=new Protocol(a,brain,async()=>null);a.workOutcomes=p.router.outcomes;
    const delay=async(ms:number)=>{await new Promise(r=>setTimeout(r,ms));};
    const rows=[...f.records.values()].map(t=>({...t,hasPendingInteraction:false,queuedWork:'none',activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0}}));
    f.harness.inspection.sdk.stub('threads.list',async({offset=0,limit=200}:any)=>{await delay(300);return rows.slice(offset,offset+limit) as any;});
    f.harness.inspection.sdk.stub('threads.defaultExecutionOptions',async()=>{await delay(150);return {model:'cheap',reasoningLevel:'low',permissionMode:'full'} as any;});
    f.harness.inspection.sdk.stub('threads.events.list',async(args:any)=>{if(args.order==='desc'&&args.types?.length===1)await delay(150);return [];});
    f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>{await delay(40);return [];});
    // Reproduce the previous facts entry point: no outer pass and full children,
    // while Router retains its own real listingPass. All other reads are identical.
    const before=new CloseSweepHost({adapter:{...a,rowPass:undefined,listingPass:undefined,listChildFacts:undefined},brain,router:p.router,queues:p.queues,now:Date.now,logError:()=>{}});
    const start=f.harness.inspection.sdk.calls.length,at=performance.now();
    try {
      const facts=await (mode==='before'?before:p.closeSweep).facts('proj_test',config);
      const calls=f.harness.inspection.sdk.calls.slice(start);
      const count=(path:string)=>calls.filter(c=>c.path===path).length;
      const measurement={mode,threads:1223,children:60,ms:Math.round(performance.now()-at),pages:count('threads.list'),defaults:count('threads.defaultExecutionOptions'),completedTurns:calls.filter(c=>c.path==='threads.events.list'&&(c.args[0] as any).order==='desc').length,queues:count('threads.queuedMessages.list')};
      console.log('SWEEP_BENCH',JSON.stringify(measurement));
      if(process.env.WP_SWEEP_BENCH_OUTPUT)await writeFile(join(process.env.WP_SWEEP_BENCH_OUTPUT,`sweep-bench-${mode}.json`),JSON.stringify(measurement,null,2));
      expect(facts.tasks).toHaveLength(60);
      expect(count('threads.list')).toBe(mode==='before'?14:7);
    } finally {await p.dispose();brain.dispose();}
  },15000);

  it('retains the created child and stops it when post-spawn board readback fails', async () => {
    const f=await host();
    bindBoardDelivery(f.bb,{prepareFor:async()=>({blocks:[{type:'text',text:'board'}],offer:{}})} as any);
    f.harness.inspection.sdk.stub('environments.get',async()=>({hostId:'host'}));
    f.harness.inspection.sdk.stub('threads.spawn',async()=>({id:'child'}));
    f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>{throw Error('readback unavailable');});
    await expect(createServerAdapter(f.bb).spawnChild({projectId:'proj_test',coordinatorThreadId:'coord',title:'Child',prompt:'Work',providerId:'codex',model:'cheap',effort:'low',metadata:{}})).rejects.toMatchObject({createdThreadId:'child'});
    expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(1);
    expect(f.harness.inspection.sdk.callsTo('threads.stop')).toEqual([[{threadId:'child'}]]);
  });
  it.each([0, 200, 201, 1001])('bounds metadata SDK requests for %i IDs and preserves decoding', async count => {
    const f = await host();
    const ids = Array.from({length:count}, (_,i)=>`batch-${i}`);
    const batch = vi.fn(async ({threadIds}:{threadIds:string[]}) => {
      if (!threadIds.length || threadIds.length > 200) throw Error('SDK maximum 200');
      return {threads:threadIds.filter(id=>id!=='batch-2').map(threadId=>({threadId,metadata:threadId==='batch-1'?{resolved:'bad'}:{resolved:true}}))};
    });
    f.harness.inspection.sdk.stub('threads.experimental_listPluginMetadata', batch);
    const result = await createServerAdapter(f.bb).metadataBatch(ids);
    expect(batch.mock.calls.flatMap(([a])=>a.threadIds)).toEqual(ids);
    expect(batch).toHaveBeenCalledTimes(Math.ceil(count/200));
    expect(Object.keys(result)).toHaveLength(count > 2 ? count-1 : count);
    if(count){expect(result['batch-0']).toEqual({resolved:true});expect(result['batch-1']).toBeNull();expect(result['batch-2']).toBeUndefined();}
  });
  it('rejects an incomplete metadata batch instead of returning partial success', async () => {
    const f=await host(); let calls=0;
    f.harness.inspection.sdk.stub('threads.experimental_listPluginMetadata',async({threadIds}:{threadIds:string[]})=>{
      if(++calls===2)throw Error('metadata unavailable');
      return {threads:threadIds.map(threadId=>({threadId,metadata:{}}))};
    });
    await expect(createServerAdapter(f.bb).metadataBatch(Array.from({length:401},(_,i)=>String(i)))).rejects.toThrow('metadata unavailable');
    expect(calls).toBe(2);
  });

  it('reports the same failed Tasks row through report and sweep',async()=>{
    const f=await host();
    Object.assign(f.records.get('child')!,{status:'error'});
    for(const id of ['child','grandchild'])f.setMetadata(id,{projectChild:true,coordinatorThreadId:'coord'});
    const read=vi.fn(async(_args:{threadId:string})=>({pendingTodos:null}));
    f.harness.inspection.sdk.stub('threads.experimental_headState',read as never);
    f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
    const a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a);
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);
    const p=new Protocol(a,brain,async()=>null);a.workOutcomes=p.router.outcomes;
    try{
      const ctx={projectId:'proj_test',threadId:'coord'};
      expect(await p.invoke(TOOL_NAMES.report,{threadId:'child'},ctx)).toMatchObject({ok:true,tasksBoard:{status:'available',rows:[{rowThreadId:'child',group:'failed'}]}});
      expect(await p.invoke(TOOL_NAMES.sweep,{section:'tasksBoard'},ctx)).toMatchObject({ok:true,tasksBoard:{status:'available',counts:{failed:1},rows:[{rowThreadId:'child',group:'failed'}]}});
      expect(read).toHaveBeenCalled();
    }finally{await p.dispose();brain.dispose();}
  });
  it.each([30, 1000])('keeps report detail reads within its direction in a %i-thread project', async size => {
    const f = await host();
    f.records.delete('outside');
    for (let i = 3; i < size; i++) {
      const id = `sibling-${i}`;
      f.records.set(id, makeThreadResponse({id,projectId:'proj_test',parentThreadId:'coord',status:'idle',updatedAt:100}));
      f.setMetadata(id,{projectChild:true,coordinatorThreadId:'coord'});
    }
    f.records.get('grandchild')!.status='active';
    f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
    f.setMetadata('grandchild',{projectChild:true,coordinatorThreadId:'coord',parentRole:'direction',directionThreadId:'child'});
    f.harness.inspection.sdk.stub('threads.list',async ({offset=0,limit=200}: any) => [...f.records.values()].slice(offset,offset+limit).map(t=>({
      ...t,hasPendingInteraction:t.id.startsWith('sibling-'),queuedWork:'none',activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},
    })));
    const a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a);
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);
    const p=new Protocol(a,brain,async()=>null);a.workOutcomes=p.router.outcomes;
    const start=f.harness.inspection.sdk.calls.length;
    try {
      const result=await p.invoke(TOOL_NAMES.report,{threadId:'grandchild'},{projectId:'proj_test',threadId:'child'});
      expect(result).toMatchObject({ok:true,derived:{direction:'child',state:'working',holder:'agent'}});
      expect(result).toMatchObject({readSemantics:{scope:'coordination',fields:expect.arrayContaining(['derived','outcome.taskStatus'])},tasksBoard:{status:'unavailable',counts:null}});
      const calls=f.harness.inspection.sdk.calls.slice(start);
      for(const path of ['threads.get','threads.defaultExecutionOptions','threads.events.list','threads.getPluginMetadata']) {
        const reads=calls.filter(c=>c.path===path);
        expect(reads.length,path).toBeLessThanOrEqual(24);
        expect(reads.filter(c=>String((c.args[0] as {threadId?:string})?.threadId).startsWith('sibling-')),path).toEqual([]);
      }
    } finally {await p.dispose();brain.dispose();}
  });
  it.each(['idle','queued','background'] as const)('bounds project listings for a due digest with 300 helpers in a 1000-thread project (%s)', async state => {
    const f = await host();
    f.records.clear();
    for (let i = 0; i < 1000; i++) {
      const id = i === 0 ? 'coord' : i === 1 ? 'child' : `pressure-${i}`;
      f.records.set(id, makeThreadResponse({id,projectId:'proj_test',parentThreadId:i === 1 ? 'coord' : i >= 2 && i < 302 ? 'child' : null,status:'idle',updatedAt:100}));
      if (i > 0) f.setMetadata(id,{projectChild:true,coordinatorThreadId:'coord'});
    }
    const lists = vi.fn(async ({offset = 0,limit = 200}: any) => [...f.records.values()].slice(offset,offset+limit).map(t=>({
      ...t, hasPendingInteraction:false, queuedWork:t.id==='pressure-301'&&state==='queued'?'waiting':'none',
      activity:{activeBackgroundCommandCount:t.id==='pressure-301'&&state==='background'?1:0,activeBackgroundAgentCount:0},
      updatedAt:state==='background'?Date.now():100,
    })));
    f.harness.inspection.sdk.stub('threads.list',lists);
    const a = createServerAdapter(f.bb), brain = new BrainStore(f.dir,a);
    await brain.init(); await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config = await brain.read('proj_test'); config.coordinatorThreadId='coord'; await brain.save(config);
    const p = new Protocol(a,brain,async()=>null); a.workOutcomes=p.router.outcomes;
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    try {
      const record={version:1 as const,outcomeId:'route-outcome:proj_test/child/work/pressure',projectId:'proj_test',threadId:'child',parentId:'coord',turnId:'work',kind:'result' as const,summary:'Synthetic pressure result',evidence:[],implications:[],createdAt:Date.now()-600_000};
      await p.router.outcomes.insert(record);
      await p.router.onJournalEvent('proj_test',[]);
      const count=lists.mock.calls.length;
      console.info('due-digest project-list pages',count);
      expect(count).toBeLessThanOrEqual(30);
      const receipt=await a.kvGet('route-outcome-delivery:'+record.outcomeId);
      if(state==='idle')expect(receipt).toMatchObject({state:'accepted'});
      else {
        expect(receipt).toBeUndefined();
        expect(f.harness.inspection.sdk.calls.filter(c=>c.path==='threads.send')).toHaveLength(0);
        const detailReads=f.harness.inspection.sdk.calls.filter(c=>['threads.defaultExecutionOptions','threads.events.list'].includes(c.path)&&String((c.args[0] as {threadId?:string})?.threadId).startsWith('pressure-'));
        expect(detailReads,'a helper hold needs no execution options or completed turns').toHaveLength(0);
      }
    } finally { await p.dispose(); brain.dispose(); vi.useRealTimers(); }
  });
  it.each([1,8])('shares one project listing across coordinator and %s direction holds, then refreshes the next flush', async directions => {
    const f=await host();f.records.clear();
    for(let i=0;i<1000;i++) {
      const id=i===0?'coord':i<=directions?`direction-${i}`:i<=directions*2?`helper-${i-directions}`:`unrelated-${i}`;
      const parentThreadId=i===0?null:i<=directions?'coord':i<=directions*2?`direction-${i-directions}`:null;
      f.records.set(id,makeThreadResponse({id,projectId:'proj_test',parentThreadId,status:'idle',updatedAt:100}));
      if(parentThreadId)f.setMetadata(id,{projectChild:true,coordinatorThreadId:'coord'});
    }
    let helpersHeld=true,ownerPending=false;
    const lists=vi.fn(async({offset=0,limit=200,threadIds}:any)=>(threadIds?[...f.records.values()].filter(t=>threadIds.includes(t.id)):[...f.records.values()].slice(offset,offset+limit)).map(t=>({
      ...t,hasPendingInteraction:t.id==='coord'&&ownerPending,queuedWork:helpersHeld&&t.id.startsWith('helper-')?'waiting':'none',
      activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},
    })));
    f.harness.inspection.sdk.stub('threads.list',lists);
    const a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a);
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);
    const p=new Protocol(a,brain,async()=>null);a.workOutcomes=p.router.outcomes;
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    try {
      const ids=[];
      for(let i=1;i<=directions;i++) {
        const outcomeId=`route-outcome:proj_test/direction-${i}/work/hold`;ids.push(outcomeId);
        await p.router.outcomes.insert({version:1,outcomeId,projectId:'proj_test',threadId:`direction-${i}`,parentId:'coord',turnId:'work',kind:'result',summary:'Due result',evidence:[],implications:[],createdAt:Date.now()-600_000});
      }
      await a.listingPass!(async()=>{
        await a.statusSignalsMany!(['coord']);lists.mockClear();
        await p.router.flush('coord');
      });
      expect(lists.mock.calls.length,'one 1000-row project pass, including its terminal page').toBe(6);
      expect(f.harness.inspection.sdk.calls.filter(c=>c.path==='threads.send')).toHaveLength(0);
      helpersHeld=false;ownerPending=true;
      await p.router.flush('coord');
      expect(f.harness.inspection.sdk.calls.filter(c=>c.path==='threads.send')).toHaveLength(0);
      ownerPending=false;
      await p.router.flush('coord');
      for(const id of ids)expect(await a.kvGet('route-outcome-delivery:'+id)).toMatchObject({state:'accepted'});
    } finally {await p.dispose();brain.dispose();vi.useRealTimers();}
  });
  it('5.1 production registration projects only OutcomeView fields into state and persisted snapshots', async () => {
    const f=await host(),a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a),at=1_700_000_000_000;
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);brain.dispose();
    await a.kvSet('direction-cutover',{at:0});
    f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
    f.records.get('child')!.status='active';f.events.splice(0,f.events.length,
      {seq:1,createdAt:at,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'r',initiator:'user',senderThreadId:null}},
      {seq:2,createdAt:at+1,type:'turn/started',scope:{kind:'turn',turnId:'t'},data:{}},
      {seq:3,createdAt:at+2,type:'turn/input/accepted',scope:{kind:'turn',turnId:'t'},data:{clientRequestId:'r'}});
    const record=await new Outcomes(a,()=>at+3).submit({projectId:'proj_test',threadId:'child',turnId:'t'},{projectId:'proj_test',threadId:'child',parentId:'coord'},{kind:'result',summary:'Real typed result',evidence:[{label:'Report',href:'/private/report.md'}],implications:[{text:'Additional typed payload'}]},async()=>{});
    f.events.push({seq:4,createdAt:at+4,type:'turn/completed',scope:{kind:'turn',turnId:'t'},data:{status:'completed'}});
    f.records.get('child')!.status='idle';
    await registerServer(f.bb);
    const state:any=await f.harness.behavior.callRpc('state',{threadId:'coord'});
    expect(state.waiting.ready).toEqual([]); // terminal data survives in the ordinary row read, without an owner queue
    const display={outcomeId:record.outcomeId,threadId:'child',kind:'result',summary:'Real typed result',createdAt:at+3};
    expect(state.turnOutcomes.child).toEqual({latestWorkTurn:'t',running:false,state:'outcome',hasAnyOutcome:true,outcome:display});
    const entries=new Map<string,string>(),storage=()=>({getItem:(key:string)=>entries.get(key)??null,setItem:(key:string,value:string)=>{entries.set(key,value);},removeItem:(key:string)=>{entries.delete(key);}});
    createTaskSnapshots(storage).set('coord',{outcomes:state.outcomes,marks:{},lastResults:state.lastResults,turnOutcomes:state.turnOutcomes});
    expect(createTaskSnapshots(storage).get('coord')?.turnOutcomes?.child?.outcome).toEqual(display);
    expect(JSON.parse([...entries.values()][0]!).turnOutcomes.child.outcome).toEqual(display);
  });
  it('D98 refuses router registration without the work-outcome port', async () => {
    const f=await host();
    const tools=vi.spyOn(f.bb.agents,'registerTool');
    await expect(registerWithOutcomes(f.bb)).rejects.toThrow('workOutcomes');
    expect(tools).not.toHaveBeenCalled();
  });
  it('publishes the pending interaction DTO without identity reads if its source disappears', async () => {
    const f=await host();createServerAdapter(f.bb);
    const publish=vi.spyOn(f.bb.realtime,'publish'),start=f.harness.inspection.sdk.calls.length;
    const thread=f.records.get('child')!;
    const event={thread,interaction:{threadId:'child'}} as any;
    expect((await f.harness.behavior.emitThreadEvent('interaction.pending',event)).errors).toEqual([]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.any(String),{projectId:'proj_test'});
    f.records.delete('child');
    expect((await f.harness.behavior.emitThreadEvent('interaction.pending',event)).errors).toEqual([]);
    expect(f.harness.inspection.sdk.calls).toHaveLength(start);
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it('D98 retains the interaction timestamp for stable waiting order', async () => {
    const f=await host(),adapter=createServerAdapter(f.bb);
    f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[{createdAt:17,payload:{kind:'approval',subject:'private command'}}] as any);
    expect((await adapter.pendingQuestion!('child')).question).toEqual({kind:'approval',text:'Waiting for approval',createdAt:17});
    const state={enabled:true,projectId:'proj_test',coordinatorThreadId:'coord',paused:false,spawnsUsed:0,brainPath:'/brain',claudeAcceptEditsInPlay:false,next:null,questions:{child:{kind:'approval',createdAt:17}},outcomes:{child:{since:1,route:{loop:true,retrying:false,retried:false,failedTwice:true,deliveryFailed:false,failureAt:19,loopAt:15}}}};
    expect(rpcContract.state.output.parse(state)).toEqual(state);
  });
  it('reads full prompts from the pending native interactions and marks a failed read unavailable', async () => {
    const f=await host(),adapter=createServerAdapter(f.bb);
    const prompts=['Original prompt','Second full prompt\n'+'detail '.repeat(40)];
    f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[{id:'int_1',threadId:'child',createdAt:17,payload:{kind:'user_question',questions:prompts.map(prompt=>({prompt}))}}] as any);
    expect(await adapter.pendingOwnerPrompts!('child')).toMatchObject({coverage:'complete',prompts});
    f.harness.inspection.sdk.stub('threads.interactions.list',async()=>{throw new Error('down');});
    expect(await adapter.pendingQuestion!('child')).toEqual({coverage:'unavailable',prompts:[]});
  });
  it('preserves the waiting projection and its native/typed facts at the RPC boundary', () => {
    const facts={waiting:{revision:'r',attention:[],ready:[]},questions:{child:{kind:'approval',text:'Waiting for approval'}},turnOutcomes:{child:{latestWorkTurn:'t',running:false,state:'outcome',hasAnyOutcome:true,outcome:{outcomeId:'o',kind:'failure',createdAt:1,threadId:'child',summary:'typed reason'}}}};
    const route={loop:false,retrying:false,retried:false,failedTwice:true,deliveryFailed:false,failureId:'request'};
    const state={...facts,enabled:true,projectId:'proj_test',coordinatorThreadId:'coord',paused:false,spawnsUsed:0,brainPath:'/brain',claudeAcceptEditsInPlay:false,next:null,outcomes:{child:{since:1,route}}};
    expect(rpcContract.state.output.parse(state)).toEqual(state);
  });
  it('reads one flagged thread request and exposes only safe native question copy', async () => {
    const f=await host(), adapter=createServerAdapter(f.bb);
    const list=vi.fn(async()=>[{payload:{kind:'approval',subject:'private command'}},{payload:{kind:'plugin',title:'Second interaction'}}] as any);
    f.harness.inspection.sdk.stub('threads.interactions.list',list);
    expect((await adapter.pendingQuestion!('child')).question).toEqual({kind:'approval',text:'Waiting for approval'});
    expect(list).toHaveBeenCalledExactlyOnceWith({threadId:'child'});
    list.mockResolvedValueOnce([{payload:{kind:'user_question',questions:[{prompt:'Choose the baseline\nprivate detail'}]}}] as any);
    expect((await adapter.pendingQuestion!('child')).question).toEqual({kind:'user_question',text:'Choose the baseline'});
    list.mockResolvedValueOnce([]);
    expect((await adapter.pendingQuestion!('child')).question).toBeUndefined();
    list.mockResolvedValueOnce([{payload:{kind:'user_question',questions:[{prompt:'Full legacy owner prompt'}]}}] as any);
    expect(await adapter.pendingOwnerPrompts!('child')).toMatchObject({coverage:'complete',prompts:['Full legacy owner prompt']});
  });
  it.each(['activeBackgroundCommandCount','activeBackgroundAgentCount'])('carries actual %s separately from busy', async field => {
    const f=await host();
    const activity={activeBackgroundCommandCount:0,activeBackgroundAgentCount:0,[field]:1};
    f.harness.inspection.sdk.stub('threads.list',async()=>[{...f.records.get('child')!,activity,updatedAt:Date.now(),hasPendingInteraction:false,queuedWork:'none'}] as any);
    const a=createServerAdapter(f.bb);
    expect(await a.idleSignals('child')).toMatchObject({busy:true,backgroundRunning:true});
    expect((await a.idleSignalsMany!(['child'])).child).toMatchObject({busy:true,backgroundRunning:true});
    activity[field]=0;
    expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:false});
  });
  it('expires unchanged background counts after 30 minutes; count changes and thread updates renew them', async()=>{
    const f=await host(), a=createServerAdapter(f.bb);
    const start=2_000_000, activity={activeBackgroundCommandCount:1,activeBackgroundAgentCount:0};
    let updatedAt=start;
    f.harness.inspection.sdk.stub('threads.list',async()=>[{...f.records.get('child')!,activity,updatedAt,hasPendingInteraction:false,queuedWork:'none'}] as any);
    const clock=vi.spyOn(Date,'now').mockReturnValue(start);
    try {
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:true});
      clock.mockReturnValue(start+30*60_000);
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:false,busy:true});
      activity.activeBackgroundCommandCount=2;
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:true});
      clock.mockReturnValue(start+60*60_000);
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:false});
      updatedAt=Date.now();
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:true});
      activity.activeBackgroundCommandCount=0;
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:false});
      clock.mockReturnValue(start+90*60_000);
      activity.activeBackgroundCommandCount=1;
      expect(await a.idleSignals('child')).toMatchObject({backgroundRunning:true});
    } finally {clock.mockRestore();}
  });
  it('reports the background pair and its quiet-since time for the stale signal; polling never renews it, counters of zero omit it', async()=>{
    const f=await host(), a=createServerAdapter(f.bb);
    const start=3_000_000, activity={activeBackgroundCommandCount:1,activeBackgroundAgentCount:2};
    f.harness.inspection.sdk.stub('threads.list',async()=>[{...f.records.get('child')!,activity,updatedAt:start,hasPendingInteraction:false,queuedWork:'none'}] as any);
    const clock=vi.spyOn(Date,'now').mockReturnValue(start);
    try {
      expect((await a.idleSignals('child')).queuedWork).toBeDefined(); // the stale tick reads a row without it as unread
      expect((await a.idleSignals('child')).background).toEqual({commands:1,agents:2,since:start});
      clock.mockReturnValue(start+20*60_000);
      expect((await a.idleSignals('child')).background).toEqual({commands:1,agents:2,since:start});
      activity.activeBackgroundCommandCount=0;
      expect((await a.idleSignals('child')).background).toEqual({commands:0,agents:2,since:start+20*60_000});
      activity.activeBackgroundAgentCount=0;
      expect((await a.idleSignals('child')).background).toBeUndefined();
    } finally {clock.mockRestore();}
  });
  it("lists archived children too (rollback-prepare backs up their legacy flags)", async () => {
    const f = await host();
    f.records.set("gone", makeThreadResponse({id:"gone",projectId:"proj_test",parentThreadId:"coord",status:"idle",archivedAt:5} as any));
    const lists: any[] = [];
    f.harness.inspection.sdk.stub("threads.list", async (args: any) => { lists.push(args); return [...f.records.values()].filter(t => t.projectId === args.projectId); });
    expect((await createServerAdapter(f.bb).listChildren("coord")).map(t => t.id)).toContain("gone");
    expect(lists.length).toBeGreaterThan(0); expect(lists.every(args => args.archived === undefined)).toBe(true);
  });
  it("measures one warm steady-state minute with 40 quiet children", async () => {
    const f = await host();
    f.records.delete("child"); f.records.delete("grandchild");
    f.harness.inspection.sdk.stub("threads.interactions.list", async () => []);
    for (let i=0;i<40;i++) f.records.set(`quiet-${i}`, makeThreadResponse({id:`quiet-${i}`,projectId:"proj_test",parentThreadId:"coord",status:"idle",updatedAt:100}));
    const a = createServerAdapter(f.bb);
    const round = async () => {
      const children = await a.listChildren("coord");
      expect(children).toHaveLength(40);
      await a.idleSignalsMany!(children.map(t=>t.id));
    };
    for(let i=0;i<40;i++) f.setMetadata(`quiet-${i}`,{projectChild:true,coordinatorThreadId:"coord"});
    const clock = vi.spyOn(Date,"now").mockReturnValue(1000);
    try {
      await round();
      const start = f.harness.inspection.sdk.calls.length;
      for(let tick=1;tick<=12;tick++) { clock.mockReturnValue(1000+tick*5000); await round(); }
      const counts: Record<string,number> = {};
      for(const call of f.harness.inspection.sdk.calls.slice(start)) counts[call.path]=(counts[call.path]??0)+1;
      // The coordinator row comes from the thread index (was 12 threads.get before R3).
      expect(counts).toEqual({"threads.defaultExecutionOptions":40,"threads.list":24,"threads.queuedMessages.list":480});
    } finally { clock.mockRestore(); }
  });
  it("bounds execution cache staleness when host defaults change without a row edit", async () => {
    const f = await host(); const a = createServerAdapter(f.bb);
    const clock = vi.spyOn(Date,"now").mockReturnValue(1000);
    try {
      await a.listChildren("coord");
      const events = f.harness.inspection.sdk.callsTo("threads.events.list").length;
      f.harness.inspection.sdk.stub("threads.defaultExecutionOptions",async()=>({model:"changed",permissionMode:"accept-edits"}));
      clock.mockReturnValue(61_000);
      expect((await a.listChildren("coord")).find(t=>t.id==="child")?.model).toBe("changed");
      // Identity-only parent lookup and unchanged children need no new completion page.
      expect(f.harness.inspection.sdk.callsTo("threads.events.list")).toHaveLength(events);
    } finally { clock.mockRestore(); }
  });
  it("refreshes cached list enrichment after a missed turn or execution edit", async () => {
    const f = await host(); const a = createServerAdapter(f.bb);
    expect((await a.listChildren("coord")).find(t=>t.id==="child")?.turn).toBe(42);
    f.nextTurn(); f.records.get("child")!.updatedAt++;
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async()=>({model:"new",reasoningLevel:"high",serviceTier:"fast",permissionMode:"full"}));
    expect((await a.listChildren("coord")).find(t=>t.id==="child")).toMatchObject({turn:52,model:"new",effort:"high",serviceTier:"fast"});
  });
  it("invalidates a rapid turn on native events even when timestamps are equal", async () => {
    const f = await host(); const a = createServerAdapter(f.bb);
    await a.listChildren("coord"); f.nextTurn();
    await f.harness.behavior.emitThreadEvent("thread.idle",{thread:f.records.get("child")!,lastAssistantText:"done"});
    expect((await a.listChildren("coord")).find(t=>t.id==="child")?.turn).toBe(52);
  });
  it("retries failed enrichment rather than caching a rejection", async () => {
    const f = await host(); const a = createServerAdapter(f.bb);
    const options = vi.fn(async ({threadId}:any) => {
      if(threadId === "child" && options.mock.calls.filter(([args])=>args.threadId==="child").length === 1) throw Error("temporary");
      return {model:"ok",permissionMode:"full"};
    });
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", options);
    await expect(a.listChildren("coord")).rejects.toThrow("temporary");
    expect((await a.listChildren("coord")).find(t=>t.id==="child")?.model).toBe("ok");
  });
  it("bounds cold child enrichment to eight concurrent SDK reads per endpoint", async () => {
    const f = await host(); const a = createServerAdapter(f.bb);
    for(let i=0;i<40;i++) f.records.set(`cold-${i}`,makeThreadResponse({id:`cold-${i}`,projectId:"proj_test",parentThreadId:"coord"}));
    let active=0, peak=0;
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions",async()=>{
      active++; peak=Math.max(peak,active);
      await new Promise(resolve=>setTimeout(resolve,1)); active--; return {model:"ok"};
    });
    await a.listChildren("coord"); expect(peak).toBe(8);
  });
  it("removes the shadow classifier log beside plugin storage once, never anything in the host data root", async () => {
    const f = await host();
    const dir = join(dirname(f.bb.storage.database().name), "stages");
    await mkdir(dir, { recursive: true }); await writeFile(join(dir, "shadow.jsonl"), "{}\n");
    const runtime = serverRuntime(f.bb);
    expect(await runtime.removeShadowLogs()).toBe(true);
    await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await runtime.removeShadowLogs()).toBe(false);
  });
  it("activation runs the one-time routing cleanup: legacy keys go, live keys stay, the marker is stored", async () => {
    const f = await host();
    await f.bb.storage.kv.set("outcome-nudge:child:1", { at: 1 }); await f.bb.storage.kv.set("route-hold:child", true);
    await registerServer(f.bb);
    await vi.waitFor(async () => expect(await f.bb.storage.kv.get("routing-cleanup:gc-done")).toMatchObject({ counts: { "outcome-nudge:": 1 } }));
    expect(await f.bb.storage.kv.get("outcome-nudge:child:1")).toBeUndefined();
    expect(await f.bb.storage.kv.get("route-hold:child")).toBe(true);
  });
  it("attributes queued outcome messages to the child", async () => {
    const f = await host();
    await createServerAdapter(f.bb).sendUserMessage("coord", "done: Ready", "child");
    expect(f.harness.inspection.sdk.callsTo("threads.send")).toEqual([[{threadId:"coord",input:[{type:"text",text:"done: Ready",mentions:[]}],mode:"queue-if-active",senderThreadId:"child"}]]);
  });
  it("sends a named sender as given and an unnamed one as the owner's own action", async () => {
    const f = await host();
    const a = createServerAdapter(f.bb);
    await a.sendUserMessage("coord", "plain");
    await a.sendUserMessage("child", "wake", "child");
    const [plain, named] = f.harness.inspection.sdk.callsTo("threads.send");
    expect(plain![0]).not.toHaveProperty("senderThreadId");
    expect(named![0]).toMatchObject({ threadId: "child", senderThreadId: "child" });
  });
  it("never sends sender-less when the sender is invalid: it throws INVALID_SENDER and sends once", async () => {
    const f = await host();
    const send = vi.fn().mockRejectedValue(Error("HTTP 400: Sender thread is invalid"));
    f.harness.inspection.sdk.stub("threads.send", send);
    const a = createServerAdapter(f.bb);
    for (const call of [() => a.sendUserMessage("coord", "done: Ready", "deleted"), () => a.forwardToChild("child", "go", "deleted"), () => a.scheduleSend("child", "wake", 5, "deleted")])
      await expect(call()).rejects.toMatchObject({ code: INVALID_SENDER });
    expect(send).toHaveBeenCalledTimes(3);
    for (const [args] of send.mock.calls) expect(args).toMatchObject({ senderThreadId: "deleted" });
  });
  it("every transfer to another thread is sent as an agent; a self wake carries no sender (stock drops sender == target)", async () => {
    const f = await host(); const a = createServerAdapter(f.bb);
    await a.forwardToChild("child", "Hello", "coord");
    await a.sendUserMessage("coord", "Ready: x", "child");
    await a.scheduleSend("child", "wake", 99, "child");
    const sends = f.harness.inspection.sdk.callsTo("threads.send").map(([args]) => args as { senderThreadId?: string; sendAt?: number; mode: string });
    expect(sends.map(s => s.senderThreadId)).toEqual(["coord", "child", undefined]);
    expect(sends[2]).toMatchObject({ sendAt: 99, mode: "queue-if-active" });
  });
  it("retries a failed turn by reference at the given time", async () => {
    const f = await host(); const retry = vi.fn(async () => ({ ok: true })); f.harness.inspection.sdk.stub("threads.retry", retry);
    await createServerAdapter(f.bb).retryTurn("child", "req_1", 123);
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ threadId: "child", turnRequestId: "req_1", sendAt: 123 }));
  });
  it.each(["HTTP 500: Sender thread is invalid", "HTTP 400: Target thread is invalid", "network timeout"])("does not retry an ambiguous send: %s", async message => {
    const f = await host();
    const send = vi.fn().mockRejectedValue(Error(message));
    f.harness.inspection.sdk.stub("threads.send", send);
    await expect(createServerAdapter(f.bb).sendUserMessage("coord", "done", "child")).rejects.toThrow(message);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("builds child args with notifications off and worktree defaults/overrides", () => {
    const args = { projectId: "proj_test", coordinatorThreadId: "coord", title: "Child", prompt: "Role: echo.", providerId: "codex", model: "cheap", effort: "low", metadata: { projectChild: true } };
    expect(buildChildSpawn(args, "host")).toEqual({ projectId: "proj_test", parentThreadId: "coord", parentNotifications: "off", senderThreadId: "coord", title: "Child", prompt: "Role: echo.", providerId: "codex", model: "cheap", reasoningLevel: "low", pluginMetadata: { projectChild: true }, environment: { type: "host", hostId: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } } });
    expect(buildChildSpawn({ ...args, baseBranch: "m2/base", permissionMode: "full" }, "host")).toMatchObject({ permissionMode: "full", environment: { workspace: { baseBranch: { kind: "named", name: "m2/base" } } } });
  });
  it("parents a direction helper under the direction and sends as the coordinator", () => {
    const args = { projectId: "proj_test", coordinatorThreadId: "coord", title: "Helper", prompt: "Role: echo.", providerId: "codex", model: "cheap", effort: "low", metadata: { projectChild: true, parentRole: "direction" as const } };
    expect(buildChildSpawn({ ...args, directionThreadId: "dir" }, "host")).toMatchObject({ parentThreadId: "dir", senderThreadId: "coord", pluginMetadata: { parentRole: "direction" } });
    expect(buildChildSpawn({ ...args, directionThreadId: "dir", senderThreadId: "dir" }, "host")).toMatchObject({ parentThreadId: "dir", senderThreadId: "dir" }); // a direction's own helper
    expect(buildChildSpawn(args, "host")).toMatchObject({ parentThreadId: "coord", senderThreadId: "coord", parentNotifications: "off" });
    expect(buildChildSpawn({ ...args, ownerPrompt: true }, "host")).not.toHaveProperty("senderThreadId");
  });
  it("uses catalog defaults when project has no remembered execution options", async () => {
    const f = await host();
    f.harness.inspection.sdk.stub("projects.defaultExecutionOptions", async () => null);
    f.harness.inspection.sdk.stub("providers.list", async () => [{ id: "codex" }]);
    f.harness.inspection.sdk.stub("providers.models", async () => ({ permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models: [{ model: "default-model", isDefault: true, defaultReasoningEffort: "medium" }] }));
    expect(await serverRuntime(f.bb).defaultThreads("proj_test")).toEqual({ providerId: "codex", model: "default-model", effort: "medium", permissionMode: "accept-edits" });
  });
  it("stops an already created child if readback fails; preserves its identity to prevent retry", async () => {
    const f = await host();
    f.harness.inspection.sdk.stub("environments.get", async () => ({ hostId: "host" }));
    f.harness.inspection.sdk.stub("threads.spawn", async () => ({ id: "created" }));
    const adapter = createServerAdapter(f.bb);
    await expect(adapter.spawnChild({ projectId: "proj_test", coordinatorThreadId: "coord", title: "x", prompt: "x", providerId: "codex", model: "cheap", effort: "low", metadata: {} })).rejects.toMatchObject({ createdThreadId: "created" });
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{ threadId: "created" }]]);
  });
  it("reconciles a created child when spawn throws without returning its id and stops it", async () => {
    const f = await host();
    f.harness.inspection.sdk.stub("environments.get", async () => ({ hostId: "host" }));
    f.harness.inspection.sdk.stub("threads.spawn", async (args: any) => {
      f.records.set("lost-response", makeThreadResponse({ id: "lost-response", projectId: "proj_test", parentThreadId: "coord" }));
      f.setMetadata("lost-response", args.pluginMetadata);
      throw new Error("simulated response failure after creation");
    });
    await expect(createServerAdapter(f.bb).spawnChild({ projectId: "proj_test", coordinatorThreadId: "coord", title: "x", prompt: "x", providerId: "codex", model: "cheap", effort: "low", metadata: {} })).rejects.toMatchObject({ createdThreadId: "lost-response" });
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{ threadId: "lost-response" }]]);
  });
  it("does not permit retries when a failed SDK spawn cannot be reconciled", async () => {
    const f = await host();
    f.harness.inspection.sdk.stub("environments.get", async () => ({ hostId: "host" }));
    f.harness.inspection.sdk.stub("threads.spawn", async () => { throw new Error("response failed"); });
    f.harness.inspection.sdk.stub("threads.list", async () => { throw new Error("readback failed"); });
    await expect(createServerAdapter(f.bb).spawnChild({ projectId: "proj_test", coordinatorThreadId: "coord", title: "x", prompt: "x", providerId: "codex", model: "cheap", effort: "low", metadata: {} })).rejects.toMatchObject({ spawnOutcomeUnknown: true });
  });
  it("provider catalog lists every provider with its state from one model read each (any-provider-spawn D1-D2)", async () => {
    const f = await host();
    const caps = (permissionModes: string[], modelCatalogScope = "host") => ({ permissionModes, modelCatalogScope });
    f.harness.inspection.sdk.stub("providers.list", async () => [
      { id: "codex", available: true, capabilities: caps(["full"]) },
      { id: "claude-code", available: true, capabilities: caps(["accept-edits"]) },
      { id: "acp-assistant", available: true, family: "acp", reasoningLevels: [{ id: "low", label: "Low" }, { id: "max", label: "Max" }], capabilities: caps(["accept-edits", "full"]) },
      { id: "acp-mwapi", available: true, family: "acp", capabilities: caps(["accept-edits", "full"]) },
      { id: "acp-opencode", available: true, family: "acp", capabilities: caps(["accept-edits", "full"], "workspace") },
      { id: "pi", available: false, capabilities: caps(["full"]) },
    ]);
    const model = (id: string, efforts: string[], reasoningDiscovery = "known") => ({ model: id, defaultReasoningEffort: efforts[0] ?? "", isDefault: false, reasoningDiscovery, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })) });
    const ok = (models: unknown[], selectedOnlyModels: unknown[] = []) => ({ permissionCeiling: "full", providers: [], models, selectedOnlyModels, modelLoadError: null });
    f.harness.inspection.sdk.stub("providers.models", async (args: any) => {
      if (args.providerId === "claude-code") throw new Error("catalog transport");
      if (args.providerId === "acp-mwapi") return { ...ok([]), modelLoadError: { code: "failed", detail: "line one\n" + "x".repeat(300), providerId: "acp-mwapi" } };
      if (args.providerId === "acp-assistant") return ok([model("custom:mwapi:claude-sonnet-5-5", ["low", "max"]), model("plain", [])], [model("picked", [], "unknown")]);
      return ok([model("cheap", ["tiny"])]);
    });
    const catalog = await createServerAdapter(f.bb).providerCatalog("proj_test");
    expect(catalog.map(p => [p.id, p.state])).toEqual([["codex", "ready"], ["claude-code", "models-failed"], ["acp-assistant", "ready"], ["acp-mwapi", "models-failed"], ["acp-opencode", "ready"], ["pi", "unavailable"]]);
    expect(catalog[1]).toMatchObject({ available: true, loadError: { code: "failed" } });
    const mwapi = catalog[3]!.loadError!;
    expect(mwapi.code).toBe("failed"); expect(mwapi.message.length).toBeLessThanOrEqual(200); expect(mwapi.message).not.toContain("\n");
    expect(catalog[2]).toMatchObject({ scope: "host", reasoningLevels: ["low", "max"], permissionEnforcement: "agent-enforced", permissionModes: ["accept-edits", "full"] });
    expect(catalog[2]!.models.map(m => [m.model, m.reasoningDiscovery])).toEqual([["custom:mwapi:claude-sonnet-5-5", "known"], ["plain", "known"], ["picked", "unknown"]]);
    expect(catalog[4]!.scope).toBe("workspace"); expect(catalog[0]!.permissionEnforcement).toBeUndefined();
    // One model read per available provider, none for an unavailable one; `only` narrows the list.
    expect(f.harness.inspection.sdk.callsTo("providers.models").map(([a]: any) => a.providerId)).toEqual(["codex", "claude-code", "acp-assistant", "acp-mwapi", "acp-opencode"]);
    expect(f.harness.inspection.sdk.callsTo("providers.models")[0]).toEqual([{ providerId: "codex", projectId: "proj_test" }]);
    expect((await createServerAdapter(f.bb).providerCatalog("proj_test", ["acp-assistant"])).map(p => p.id)).toEqual(["acp-assistant"]);
  });
  it("buildChildSpawn omits reasoningLevel when effort is null", () => {
    const args = { projectId: "proj_test", coordinatorThreadId: "coord", title: "x", prompt: "x", providerId: "acp-assistant", model: "plain", metadata: {} };
    expect(buildChildSpawn({ ...args, effort: null }, "host")).not.toHaveProperty("reasoningLevel");
    expect(buildChildSpawn({ ...args, effort: "high" }, "host")).toMatchObject({ reasoningLevel: "high", providerId: "acp-assistant" });
  });
  it("does not advertise permission modes above the project host ceiling", async () => {
    const f = await host();
    f.harness.inspection.sdk.stub("providers.list", async () => [{ id: "codex", available: true, capabilities: { permissionModes: ["accept-edits", "auto", "full"], modelCatalogScope: "host" } }]);
    f.harness.inspection.sdk.stub("providers.models", async () => ({ permissionCeiling: "accept-edits", providers: [], models: [], selectedOnlyModels: [], modelLoadError: null }));
    expect((await createServerAdapter(f.bb).providerCatalog("proj_test"))[0]?.permissionModes).toEqual(["accept-edits"]);
  });
  it("checks descendants at every depth and rejects self, foreign and cycles", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    expect(await adapter.isDescendant("grandchild", "coord")).toBe(true);
    expect(await adapter.isDescendant("coord", "coord")).toBe(false);
    expect(await adapter.isDescendant("outside", "coord")).toBe(false);
    // An external reparent reaches the index through the host's parentChanged event.
    const child = f.records.get("child")!; child.parentThreadId = "grandchild"; child.updatedAt += 1;
    await f.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", { thread: child, previousParentThreadId: "coord" });
    expect(await adapter.isDescendant("child", "coord")).toBe(false);
  });
  it("forwards native sender content and restarts in stop/clear/send order", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    await adapter.forwardToChild("child", "Hello", "coord"); await adapter.restartCoordinator("coord", restartSeed());
    const sends = f.harness.inspection.sdk.callsTo("threads.send");
    expect(sends[0]).toEqual([{ threadId: "child", input: [{ type: "text", text: "Hello", mentions: [] }], mode: "auto", senderThreadId: "coord" }]);
    expect(f.harness.inspection.sdk.calls.filter(c=>["threads.stop","threads.clearContext","threads.send"].includes(c.path)).slice(-3).map(c=>c.path)).toEqual(["threads.stop","threads.clearContext","threads.send"]);
    // A restart is the plugin's agent-only self-send: classed by its descriptor and origin, never an owner turn.
    const seed = f.harness.inspection.sdk.callsTo("threads.send").at(-1)![0] as any;
    expect(seed).toMatchObject({ threadId: "coord" }); expect(seed).not.toHaveProperty("senderThreadId");
    expect(seed.input.every((p: any) => p.visibility === "agent-only")).toBe(true);
    expect(deliveryDescriptor({ originPluginId: "wprojects", input: seed.input })?.reason).toBe("context-restart");
  });
  it("observes idle without SDK reads or treating mutable timestamps as a turn identity", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb),start=f.harness.inspection.sdk.calls.length;
    const observed: (number | null)[] = [];
    adapter.onChildIdle(event => { observed.push(event.thread.turn); });
    await f.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...f.records.get("child")!, updatedAt: 0 }, lastAssistantText: "STATE: done\n" + "done" });
    expect(observed).toEqual([expect.any(Number)]);
    expect(f.harness.inspection.sdk.calls).toHaveLength(start);
  });
  it("reads an authority row with one threads.get and no execution or turn reads", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    const start = f.harness.inspection.sdk.calls.length;
    expect(await adapter.threadRow!("child")).toMatchObject({ id: "child", projectId: "proj_test", parentThreadId: "coord" });
    expect(f.harness.inspection.sdk.calls.slice(start).map(c => c.path)).toEqual(["threads.get"]);
    f.harness.inspection.sdk.stub("threads.get", async () => { throw new Error("HTTP 404 not found"); });
    expect(await adapter.threadRow!("gone")).toBeNull();
  });
  it("uses stored completion sequence, not status timestamps, as turn key", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    expect((await adapter.getThread("child"))?.turn).toBe(42); f.nextTurn();
    expect((await adapter.getThread("child"))?.turn).toBe(52);
  });
  it('preserves eligibility and freshness facts through direct and aggregate thread reads', async () => {
    const f=await host(),adapter=createServerAdapter(f.bb),row=f.records.get('child')!;
    const createdAt=1_700_000_000_000,latestAttentionAt=createdAt+30;
    Object.assign(row,{createdAt,latestAttentionAt,updatedAt:latestAttentionAt+20});
    expect(await adapter.getThread('child')).toMatchObject({createdAt,latestAttentionAt});
    expect((await adapter.listChildren('coord')).find(t=>t.id==='child')).toMatchObject({createdAt,latestAttentionAt});
    row.latestAttentionAt=latestAttentionAt+10;
    expect(await adapter.getThread('child')).toMatchObject({createdAt,latestAttentionAt:latestAttentionAt+10});
  });
});

describe("installed registrations with persisted KV", () => {
  it.each(['startup','hourly'] as const)('quietly stops the %s daily timer pass after unload between projects',async timer=>{
    const readsModule=await import('./project-reads'),{CloseSweep}=await import('./close-sweep');
    const f=await host();let deps!:Parameters<typeof readsModule.createProjectReads>[0];
    const create=readsModule.createProjectReads;
    const capture=vi.spyOn(readsModule,'createProjectReads').mockImplementation(d=>{deps=d;return create(d);});
    let release!:()=>void,started!:()=>void,block=false;
    const barrier=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
    let startupFinished!:()=>void;
    const startupDone=new Promise<void>(r=>startupFinished=r);
    const pass=vi.spyOn(CloseSweep.prototype,'dailyPass').mockImplementation(async id=>{
      if(block){started();await barrier;}
      else if(id==='proj_other')startupFinished();
      return 'idle';
    });
    const warnings=vi.spyOn(f.bb.log,'warn'),unhandled=vi.fn();
    process.on('unhandledRejection',unhandled);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});
    let ids:ReturnType<typeof vi.spyOn>|undefined;
    try {
      await registerServer(f.bb);
      ids=vi.spyOn(deps.brain,'enabledIds').mockReturnValue(['proj_test','proj_other']);
      if(timer==='hourly'){
        await vi.advanceTimersByTimeAsync(30_000);
        // Fake-clock advancement does not await maintenance's real setImmediate checkpoints.
        // Observe the last startup project before clearing calls or blocking the hourly pass.
        await startupDone;
        await deps.protocol.maintenance.drain();
        expect(pass.mock.calls.map(([id])=>id)).toEqual(['proj_test','proj_other']);
      }
      pass.mockClear();block=true;
      await vi.advanceTimersByTimeAsync(timer==='startup'?30_000:3_570_000);
      await entered;deps.protocol.maintenance.close();release();
      await deps.protocol.maintenance.drain();await new Promise<void>(r=>setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
      expect(pass.mock.calls.map(([id])=>id)).toEqual(['proj_test']);
      expect(warnings.mock.calls.flat().join(' ')).not.toContain('WProjects is unloading');
    } finally {release();process.off('unhandledRejection',unhandled);ids?.mockRestore();pass.mockRestore();capture.mockRestore();warnings.mockRestore();vi.useRealTimers();}
  });

  it.each(['startup','project-state'] as const)('quietly stops a pending %s outcome scan when maintenance closes', async origin => {
    const {Maintenance}=await import('./maintenance');
    const readsModule=await import('./project-reads');
    const f=await host();
    const brain=new BrainStore(f.dir,createServerAdapter(f.bb));
    await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
    const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);await brain.dispose();
    let deps!:Parameters<typeof readsModule.createProjectReads>[0];
    let reads!:ReturnType<typeof readsModule.createProjectReads>;
    const create=readsModule.createProjectReads;
    const capture=vi.spyOn(readsModule,'createProjectReads').mockImplementation(d=>{deps=d;return reads=create({...d,reconcile:()=>{}});});
    const original=Maintenance.prototype.run;
    let release!:()=>void,started!:()=>void;
    const barrier=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
    let block=origin==='startup';
    const run=vi.spyOn(Maintenance.prototype,'run').mockImplementation(function(this:InstanceType<typeof Maintenance>,key,job){
      return original.call(this,key,key.startsWith('activation:')&&block?async()=>{started();await barrier;await job();}:job);
    });
    const warnings=vi.spyOn(f.bb.log,'warn');
    try {
      await registerServer(f.bb);
      if(origin==='project-state'){
        await deps.protocol.maintenance.drain();block=true;
        // A coordinator the start pass did not see recovers its own project (the start coordinator joins the finished pass).
        const changed=vi.spyOn(deps.brain,'read').mockResolvedValueOnce({...config,coordinatorThreadId:'coord-2'});
        try {await reads.projectState('proj_test');} finally {changed.mockRestore();}
      }
      await entered;deps.protocol.maintenance.close();release();
      await deps.protocol.maintenance.drain();
      // Also exercise the top-level checkpoint after close, outside run().
      await expect(deps.recoverCoordinator('proj_test','coord-3')).resolves.toBeUndefined();
      const readConfig=vi.spyOn(deps.brain,'read').mockResolvedValueOnce({...config,coordinatorThreadId:'outside'});
      try {await reads.projectState('proj_test');} finally {readConfig.mockRestore();}
      await new Promise<void>(resolve=>setImmediate(resolve));
      expect(warnings.mock.calls.flat().join(' ')).not.toContain('WProjects is unloading');
    } finally {release();run.mockRestore();capture.mockRestore();warnings.mockRestore();}
  });

  it.each(['storage','lookalike'] as const)('logs a genuine outcome scan failure: %s',async kind=>{
    const {RpcRefusal}=await import('./rpc-refusal');
    const readsModule=await import('./project-reads');
    const f=await host();let deps!:Parameters<typeof readsModule.createProjectReads>[0];
    const create=readsModule.createProjectReads;
    const capture=vi.spyOn(readsModule,'createProjectReads').mockImplementation(d=>{deps=d;return create(d);});
    try {
      await registerServer(f.bb);await f.harness.behavior.runCli(['enable','proj_test']);
      await deps.protocol.maintenance.drain();
      const error=kind==='storage'?new Error('scan storage unavailable'):new RpcRefusal('conflict','WProjects is unloading');
      const ids=vi.spyOn(deps.brain,'enabledIds').mockReturnValue(['proj_test','proj_other']);
      const project=vi.fn(async(_id?:string):Promise<void>=>{throw error;});
      const service=vi.spyOn(deps.adapter,'resumeRestartSeeds').mockImplementation(project);
      const log=vi.spyOn(deps.runtime,'logError');
      try {
        // Coordinators the start pass did not see: each recovers its own project, and one failure spares the next.
        await deps.recoverCoordinator('proj_test','coord-new');await deps.recoverCoordinator('proj_other','coord-other');
        expect(project.mock.calls).toEqual([['proj_test'],['proj_other']]);
        expect(log.mock.calls).toEqual([[error],[error]]);
      } finally {ids.mockRestore();service.mockRestore();log.mockRestore();}
    } finally {capture.mockRestore();}
  });

  // P4 registration: host catalog, host status flips and config signals reach the catalog loop with their kind.
  /** The protocol began unloading (read the same way on 9126c781, which had no `catalogOpen`). */
  const unloading=(p:object)=>(p as {closing?:boolean}).closing===true;
  const p4=async()=>{
    const readsModule=await import('./project-reads');
    const f=await host();let deps!:Parameters<typeof readsModule.createProjectReads>[0];
    const create=readsModule.createProjectReads;
    const capture=vi.spyOn(readsModule,'createProjectReads').mockImplementation(d=>{deps=d;return create(d);});
    cleanups.push(async()=>capture.mockRestore());
    const callbacks=new Map<string,(value:any)=>void>();
    f.harness.inspection.sdk.stub('subscribe',((args:any)=>{callbacks.set(args.event,args.callback);return ()=>{};}) as any);
    await registerServer(f.bb);await f.harness.behavior.runCli(['enable','proj_test']);await deps.protocol.maintenance.drain();
    const signal=vi.spyOn(deps.protocol.catalog,'signal');
    return {f,deps:()=>deps,callbacks,signal,passes:async()=>{await Promise.all(signal.mock.results.map(r=>r.value));await deps.protocol.maintenance.drain();}};
  };
  it('P4 registration routes host catalog, host status flips and config signals; only config re-reads inherited execution settings and publishes every project',async()=>{
    const {f,deps,callbacks,signal,passes}=await p4();
    const options=vi.fn(async()=>({model:'cheap',reasoningLevel:'low',permissionMode:'full',serviceTier:'default',source:'client/thread/start'}));
    f.harness.inspection.sdk.stub('threads.defaultExecutionOptions',options as any);
    await deps().adapter.listChildren('coord');const warm=options.mock.calls.length;expect(warm).toBeGreaterThan(0);
    callbacks.get('host:changed')!({changes:['provider-model-catalog-changed']});expect(signal).toHaveBeenLastCalledWith('catalog');await passes();
    let status='connected';const hostGet=vi.fn(async()=>({id:'host_remote',status,maxPermissionMode:'full'}));f.harness.inspection.sdk.stub('hosts.get',hostGet as any);
    const hostEvent=async(change:string)=>{const n=hostGet.mock.calls.length;callbacks.get('host:changed')!({id:'host_remote',changes:[change]});await vi.waitFor(()=>expect(hostGet.mock.calls.length).toBe(n+1));await new Promise(r=>setImmediate(r));await passes();};
    await hostEvent('host-connected');expect(signal).toHaveBeenCalledTimes(2);expect(signal).toHaveBeenLastCalledWith('catalog');
    // Provisioning progress and log lines repeat host-connected on a host already up: no pass.
    await hostEvent('host-connected');await hostEvent('host-connected');
    callbacks.get('host:changed')!({changes:['provider-commands-changed']});expect(signal).toHaveBeenCalledTimes(2);
    status='disconnected';await hostEvent('host-disconnected');expect(signal).toHaveBeenCalledTimes(3);
    await hostEvent('host-disconnected');expect(signal).toHaveBeenCalledTimes(3);
    status='connected';await hostEvent('host-connected');expect(signal).toHaveBeenCalledTimes(4);
    await deps().adapter.listChildren('coord');expect(options.mock.calls.length).toBe(warm);
    const publish=vi.spyOn(deps().adapter,'publishStateChanged');
    callbacks.get('system:config-changed')!({changes:['config-changed']});expect(signal).toHaveBeenLastCalledWith('config');await passes();
    expect(publish).toHaveBeenCalledWith('proj_test');
    await deps().adapter.listChildren('coord');expect(options.mock.calls.length).toBeGreaterThan(warm);
  });

  it.each(['live','dispose during the first lookup'] as const)('P4 20 host-connected hints with the first hosts.get held (%s): one running and at most one trailing lookup',async mode=>{
    const {f,deps,callbacks,signal,passes}=await p4();
    const unhandled=vi.fn();process.on('unhandledRejection',unhandled);cleanups.push(async()=>{process.off('unhandledRejection',unhandled);});
    let release!:()=>void;const gate=new Promise<void>(r=>release=r);
    const hostGet=vi.fn(async()=>{if(hostGet.mock.calls.length===1)await gate;return {id:'host_a',status:'connected',maxPermissionMode:'full'};});
    f.harness.inspection.sdk.stub('hosts.get',hostGet as any);
    for(let i=0;i<20;i++)callbacks.get('host:changed')!({id:'host_a',changes:['host-connected']});
    expect(hostGet).toHaveBeenCalledTimes(1);
    if(mode==='live'){release();await vi.waitFor(()=>expect(hostGet).toHaveBeenCalledTimes(2));await new Promise(r=>setImmediate(r));await passes();
      expect(hostGet).toHaveBeenCalledTimes(2);expect(signal).toHaveBeenCalledTimes(1);}
    else {let finish!:()=>void;void deps().protocol.maintenance.run('hold',()=>new Promise<void>(r=>finish=r)); // keeps the adapter hook waiting
      const disposed=f.harness.lifecycle.dispose();await vi.waitFor(()=>expect(unloading(deps().protocol)).toBe(true));release();for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));finish();await disposed;await new Promise(r=>setImmediate(r));
      expect(hostGet).toHaveBeenCalledTimes(1);expect(signal).not.toHaveBeenCalled();}
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('M1 unload during a trailing lookup on a warm host: an unchanged answer starts no further hosts.get',async()=>{
    const {f,deps,callbacks,signal}=await p4();
    let held:Promise<void>|undefined;
    const hostGet=vi.fn(async()=>{if(held)await held;return {id:'host_a',status:'connected',maxPermissionMode:'full'};});
    f.harness.inspection.sdk.stub('hosts.get',hostGet as any);
    callbacks.get('host:changed')!({id:'host_a',changes:['host-connected']});
    await vi.waitFor(()=>expect(signal).toHaveBeenCalledTimes(1)); // the host state is now known
    let release!:()=>void;held=new Promise<void>(r=>release=r);
    for(let i=0;i<3;i++)callbacks.get('host:changed')!({id:'host_a',changes:['host-connected']}); // one running, the rest trailing
    expect(hostGet).toHaveBeenCalledTimes(2);
    // A running maintenance job keeps Protocol.dispose in its drain: the adapter's own hook (which clears `active`) waits.
    let finish!:()=>void;void deps().protocol.maintenance.run('hold',()=>new Promise<void>(r=>finish=r));
    const disposed=f.harness.lifecycle.dispose();
    await vi.waitFor(()=>expect(unloading(deps().protocol)).toBe(true));
    release();for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));
    expect(hostGet).toHaveBeenCalledTimes(2);expect(signal).toHaveBeenCalledTimes(1);
    finish();await disposed;
  });

  // P4 hour driver. The same block runs on main (base) and on the candidate: registered plugin, fake SDK events,
  // 7 enabled projects with explicit profiles (6 active, 1 quiet), one queued item that cannot start, each realtime
  // `state` output answered by one display build. Events every 6 minutes: catalog, repeated host-connected, config,
  // two real catalog changes (a model no profile uses appears, then leaves), a provider outage and its recovery.
  // Counts per hour, cold then warm: only display builds that completed without error, only fills that finished.
  const P4_DRIVER=[undefined,15,5] as const;
  it.each(P4_DRIVER)('P4 hour driver (tick minutes: %s; undefined is the registered default)',async tick=>{
    const readsModule=await import('./project-reads');
    const f=await host();let deps!:Parameters<typeof readsModule.createProjectReads>[0];let reads!:ReturnType<typeof readsModule.createProjectReads>;
    const create=readsModule.createProjectReads;
    const capture=vi.spyOn(readsModule,'createProjectReads').mockImplementation(d=>{deps=d;reads=create(d);return reads;});
    cleanups.push(async()=>{capture.mockRestore();vi.useRealTimers();});
    const ids=Array.from({length:7},(_,i)=>i===0?'proj_test':`proj_p${i}`),quiet=ids[6]!;
    const callbacks=new Map<string,(value:any)=>void>();
    f.harness.inspection.sdk.stub('subscribe',((args:any)=>{callbacks.set(args.event,args.callback);return ()=>{};}) as any);
    f.harness.inspection.sdk.stub('projects.list',async()=>ids.map(id=>({id})) as any);
    f.harness.inspection.sdk.stub('projects.get',async({projectId}:any)=>({id:projectId,name:projectId}) as any);
    let extra=false,outage=false,outageCalls=0;
    const mk=(model:string)=>({model,isDefault:false,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]});
    f.harness.inspection.sdk.stub('providers.list',(async()=>{if(outage){outageCalls++;throw new Error('host down');}return [{id:'codex',available:true,capabilities:{permissionModes:['full']}},{id:'claude-code',available:true,capabilities:{permissionModes:['full']}}];} ) as any);
    f.harness.inspection.sdk.stub('providers.models',async({providerId}:any)=>({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models:providerId==='codex'?[mk('cheap'),...(extra?[mk('new')]:[])]:[mk('opus')]}) as any);
    f.harness.inspection.sdk.stub('system.executionOptions',async()=>({permissionCeiling:'full',providers:[],models:[],selectedOnlyModels:[],modelLoadError:null}) as any);
    f.harness.inspection.sdk.stub('hosts.get',async()=>({id:'host_a',status:'connected',maxPermissionMode:'full'}) as any);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date']});
    const settle=async()=>{for(let i=0;i<20;i++){await deps.protocol.maintenance.drain();await deps.protocol.queues.drain();await new Promise<void>(r=>setImmediate(r));}};
    await registerServer(f.bb);
    for(const id of ids){await f.harness.behavior.runCli(['enable',id]);
      await writeFile(join(deps.brain.path(id),'profiles.json'),JSON.stringify({version:1,default:'general',presets:[],minted:{},profiles:[{id:'general',name:'General',recommendedUse:'Routine',providerId:id===quiet?'claude-code':'codex',model:id===quiet?'opus':'cheap',permissionMode:'full',effort:{min:'low',default:'low',max:'low'},enabled:true,fallback:[],autoFallback:false,explicitOnly:false}]}));}
    const loop=(deps.protocol as unknown as {catalog?:{d:{periodMs?:number};start():void}}).catalog;
    if(tick&&loop){loop.d.periodMs=tick*60_000;loop.start();}
    if(tick&&!loop)return; // main has no tick: only the default row is the base
    const q=await deps.protocol.queues.create('proj_p1','Stuck');await deps.protocol.queues.add('proj_p1',q.id,[{title:'W',role:'builder',profile:'general',prompt:'P'}]);
    await settle();
    // A display build per realtime publish (no forced poll): the profile view read of the project state.
    const builds=new Map<string,number>();const pendingBuilds:Promise<unknown>[]=[];const readErrors:unknown[]=[];
    const realtime=vi.spyOn(f.bb.realtime,'publish').mockImplementation(((channel:string,payload:any)=>{if(channel!=='state')return;
      // The whole display build: a build counts only once projectState resolved, enabled, on the explicit profiles.
      pendingBuilds.push(reads.projectState(payload.projectId,'display')
        .then(state=>{const s=state as {enabled?:boolean;implicitProfile?:boolean};if(s.enabled!==true||s.implicitProfile!==false)throw new Error('incomplete display build');builds.set(payload.projectId,(builds.get(payload.projectId)??0)+1);})
        .catch(error=>{readErrors.push(error);}));}) as any);
    // A fill counts when it finished with a result: a start or the stuck item's stop (an empty pass found nothing).
    type Pass={started:unknown[];stopped?:unknown};
    const queues=deps.protocol.queues as unknown as {fillUnlocked:(...a:unknown[])=>Promise<Pass>};
    let fills=0;const fill=queues.fillUnlocked.bind(queues);queues.fillUnlocked=async(...a:unknown[])=>{const r=await fill(...a);if(r.started.length||r.stopped)fills++;return r;};
    const publish=vi.spyOn(deps.adapter,'publishStateChanged'),kvList=vi.spyOn(deps.adapter,'kvList'),kvSet=vi.spyOn(deps.adapter,'kvSet');
    const threads=new Map(ids.map(id=>[id,makeThreadResponse({id:'t-'+id,projectId:id})]));
    const calls=()=>f.harness.inspection.sdk.calls.map(c=>(c as {path:string}).path);
    const hour=async()=>{
      const before=calls().length;builds.clear();publish.mockClear();kvList.mockClear();kvSet.mockClear();realtime.mockClear();fills=0;outageCalls=0;
      let bursts=0;
      for(let minute=0;minute<60;minute++){
        for(const id of ids)if(id!==quiet)await f.harness.behavior.emitThreadEvent('thread.active',{thread:threads.get(id)} as never);
        await vi.advanceTimersByTimeAsync(30_000);await settle();await Promise.all(pendingBuilds.splice(0));
        if(minute%6===3){
          const n=(minute-3)/6,emitted=realtime.mock.calls.length;
          if(n===2)extra=true;if(n===6)extra=false;if(n===5)outage=true;if(n===7)outage=false;
          if([1,4,9].includes(n))callbacks.get('host:changed')!({id:'host_a',changes:['host-connected']});
          else if([3,8].includes(n))callbacks.get('system:config-changed')!({changes:['config-changed']});
          else callbacks.get('host:changed')!({changes:['provider-model-catalog-changed']});
          await new Promise<void>(r=>setImmediate(r));await settle();await vi.advanceTimersByTimeAsync(1_000);await settle();
          // A series: realtime outputs for most projects after one event (coalesced outputs, not incoming publishes).
          if(new Set(realtime.mock.calls.slice(emitted).filter(([c])=>c==='state').map(([,p])=>(p as {projectId:string}).projectId)).size>=5)bursts++;
        }
        await vi.advanceTimersByTimeAsync(30_000);await settle();await Promise.all(pendingBuilds.splice(0));
      }
      const made=calls().slice(before),count=(...paths:string[])=>made.filter(p=>paths.includes(p)).length;
      return {catalogSdk:count('providers.list','system.executionOptions','providers.models'),hostsGet:count('hosts.get'),totalSdk:made.length,
        queueListings:kvList.mock.calls.filter(([k])=>String(k).startsWith('dq:')).length,dqWrites:kvSet.mock.calls.filter(([k])=>String(k).startsWith('dq:')).length,
        publishes:publish.mock.calls.length,realtime:realtime.mock.calls.filter(([c])=>c==='state').length,publishAllSeries:bursts,quietBuilds:builds.get(quiet)??0,fills,outageSdk:outageCalls};
    };
    const cold=await hour(),warm=await hour();
    expect(readErrors).toEqual([]);
    const line=JSON.stringify({variant:loop?`candidate T=${tick??'default'}`:'base main',cold,warm});
    console.log('P4-HOUR '+line);
    if(process.env.P4_HOUR_OUT)await writeFile(process.env.P4_HOUR_OUT+'/'+(loop?`candidate-${tick??'default'}`:'base')+'.json',line+'\n');
    if(loop){ // candidate bounds; the base numbers come from the same block run on main
      expect(warm.quietBuilds).toBeGreaterThanOrEqual(2);expect(warm.quietBuilds).toBeLessThanOrEqual(10); // config twice, outage and recovery
      expect(warm.publishAllSeries).toBeGreaterThanOrEqual(2);expect(warm.publishAllSeries).toBeLessThanOrEqual(4);
      expect(warm.fills).toBeGreaterThanOrEqual(60/(tick??5)); // every tick wakes the stuck item, and its fill finishes
      // Provider cache budgets belong to Models; this synthetic legacy evaluator is not a Models performance gate.
      // Queue listings beyond the display builds: one per recovery pass (never one per project) plus the fills' own.
      expect(warm.queueListings-warm.realtime).toBeLessThanOrEqual(60/(tick??5)+10+3*warm.fills);
    }
  },120_000);

  it("registers while a slow initial board snapshot is still pending", async () => {
    const f = await host();
    const brain = new BrainStore(f.dir, createServerAdapter(f.bb));
    await brain.init(); await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
    brain.dispose();
    const { BoardStore } = await import('./board');
    const original = BoardStore.prototype.scan;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const scan = vi.spyOn(BoardStore.prototype, 'scan').mockImplementation(async function(this:InstanceType<typeof BoardStore>, id:string) {
      await barrier; return original.call(this,id);
    });
    const loading = registerServer(f.bb);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      expect(await Promise.race([loading.then(()=>'ready'),new Promise(resolve=>{timer=setTimeout(()=>resolve('blocked'),150);})])).toBe('ready');
    } finally { if(timer)clearTimeout(timer); release(); await loading; scan.mockRestore(); }
  });
  it("registers without waiting for a slow startup recovery sweep", async () => {
    const f = await host();
    const brain = new BrainStore(f.dir, createServerAdapter(f.bb));
    await brain.init(); await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
    const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config); brain.dispose();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    f.harness.inspection.sdk.stub("threads.list", async () => { await barrier; return []; });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const loading = registerServer(f.bb);
    try {
      const outcome = await Promise.race([loading.then(() => "ready"), new Promise<string>(resolve => { timeout = setTimeout(() => resolve("blocked"), 150); })]);
      expect(outcome).toBe("ready");
    } finally {
      if (timeout) clearTimeout(timeout);
      release(); await loading;
    }
  });
  it("does not poll the provider catalog in the background", async () => {
    const f = await host(); vi.useFakeTimers();
    try {
      await registerServer(f.bb);
      await f.harness.behavior.runCli(["enable", "proj_test"]);
      await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
      let calls = 0;
      f.harness.inspection.sdk.stub("providers.list", async () => { calls++; return []; });
      await vi.advanceTimersByTimeAsync(15000);
      expect(calls).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("idempotent enable and disable still work when project.json is invalid", async () => {
    const f = await host(); await registerServer(f.bb);
    expect((await f.harness.behavior.runCli(["enable", "proj_test"])).exitCode).toBe(0);
    const file = join(f.dir, "projects/proj_test/project.json");
    await writeFile(file, "{invalid project config");
    const alreadyEnabled = await f.harness.behavior.runCli(["enable", "proj_test"]);
    const result = await f.harness.behavior.runCli(["disable", "proj_test"]);
    expect(result.exitCode).toBe(0); expect(result.stdout).toContain("Files kept");
    expect(alreadyEnabled.exitCode).toBe(0);
    expect(await readFile(file, "utf8")).toBe("{invalid project config");
    expect(await f.bb.storage.kv.get("enabled-projects")).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it("creation and restart prompts include configured reply language", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(["enable", "proj_test"]);
    const path = join(f.dir, "projects/proj_test/project.json");
    const config = JSON.parse(await readFile(path, "utf8")); config.coordinator = { providerId: "codex", model: "cheap", effort: "low", permissionMode: "full", language: "English" };
    cheapCatalog(f);
    await writeFile(path, JSON.stringify(config));
    f.harness.inspection.sdk.stub("projects.get", async () => ({ sources: [{ hostId: "host", isDefault: true }] }));
    f.harness.inspection.sdk.stub("threads.spawn", async () => { f.records.set("newcoord", makeThreadResponse({ id: "newcoord", projectId: "proj_test", environmentId: "env" })); return { id: "newcoord" }; });
    expect((await f.harness.behavior.runCli(["coordinator", "proj_test", "--new"])).exitCode).toBe(0);
    // Stock: the bootstrap is the spawn's own agent-only first input.
    const spawned = f.harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0] as any;
    expect(spawned.input.every((p: any) => p.visibility === "agent-only")).toBe(true);
    expect(JSON.stringify(spawned.input)).toContain("Reply in English");
    await mkdir(join(f.dir,"projects/proj_test/handoff"),{recursive:true});
    await writeFile(join(f.dir,"projects/proj_test/handoff/manual.md"),"Continue");
    const result = await f.harness.behavior.callAgentTool(TOOL_NAMES.restart, {handoff:"handoff/manual.md"}, { threadId: "newcoord", projectId: "proj_test" });
    expect(JSON.parse(result as string).ok).toBe(true);
    // The restart envelope names the language as a field (it never carried the bootstrap's sentence).
    const restart = f.harness.inspection.sdk.callsTo("threads.send").map(([args]) => JSON.stringify(args)).find(text => text.includes("wprojects.restart/1"));
    expect(restart).toContain('\\"language\\":\\"English\\"');
  });
});

describe('wprojects_outcome registered schema', () => {
  // Hosts publish a tool's JSON schema only with a root `type: object`; a root union reached agents as a bare
  // `{type:'object'}`, so their evidence arrived untyped and the host's parse refused it ("Invalid input").
  async function outcomeTool() {
    const f = await host(); await registerServer(f.bb);
    return f.harness.inspection.registrations.agentTools.find((t: any) => t.name === TOOL_NAMES.outcome)! as any;
  }
  it('publishes a root object schema naming evidence and both item shapes', async () => {
    const tool = await outcomeTool();
    expect(tool.inputSchema.type).toBe('object');
    expect(tool.inputSchema.anyOf).toBeUndefined();
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['action', 'evidence', 'implications', 'kind', 'next', 'question', 'summary']);
    expect(tool.inputSchema.properties.evidence).toMatchObject({ type: 'array', maxItems: 10, items: { anyOf: [{ type: 'string' }, { type: 'object', required: ['label', 'href'] }] } });
  });
  it('the host parse accepts a plain href and {label, href}, and refuses a bad href by path', async () => {
    const tool = await outcomeTool();
    const parse = (evidence: unknown) => tool.parse({ kind: 'result', summary: 'done', evidence });
    expect(parse(['/tmp/a.log'])).toMatchObject({ ok: true, value: { action: 'report', evidence: ['/tmp/a.log'] } });
    expect(parse([{ label: 'log', href: 'https://example.org/run/1' }, 'file:///tmp/b.md'])).toMatchObject({ ok: true });
    const bad = parse(['relative/path']);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('evidence');
    expect(bad.error).toContain('Use a local absolute/file reference or HTTPS URL');
    expect(tool.parse({ action: 'pause', summary: 'waiting' })).toEqual({ ok: true, value: { action: 'pause', summary: 'waiting' } });
    for (const input of [{ action: 'pause', summary: 'x', kind: 'result' }, { action: 'pause', summary: 'x', evidence: [] }, { action: 'pause', summary: 'x', evidence: undefined }, { summary: 'no kind' }])
      expect(tool.parse(input).ok).toBe(false);
  });
});

describe('child navigation access',()=>{
  it('checks live project identity and ancestry without aggregate history or execution reads',async()=>{
    const f=await host();await registerServer(f.bb);
    await f.harness.behavior.runCli(['enable','proj_test']);
    await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
    f.records.set('thr_navigation',makeThreadResponse({id:'thr_navigation',projectId:'proj_test',parentThreadId:'coord'}));
    expect(await f.harness.behavior.callRpc('childAccess',{threadId:'coord',targetId:'thr_missing'})).toBe('missing');
    // Harness ids are legacy names; a malformed target must never grant access.
    expect(await f.harness.behavior.callRpc('childAccess',{threadId:'coord',targetId:'child'})).toBe('malformed');
    expect(await f.harness.behavior.callRpc('childAccess',{threadId:'child',targetId:'thr_missing'})).toBe('foreign');
    expect(await f.harness.behavior.callRpc('childAccess',{threadId:'coord',targetId:'thr_navigation'})).toBe('ready');
    for(const method of ['threads.events.list','threads.defaultExecutionOptions']) expect(f.harness.inspection.sdk.callsTo(method).filter((args:any)=>args[0].threadId==='thr_navigation')).toHaveLength(0);
    const configPath=join(f.dir,'projects/proj_test/project.json');
    const config=JSON.parse(await readFile(configPath,'utf8'));config.coordinatorThreadId='child';await writeFile(configPath,JSON.stringify(config));
    expect(await f.harness.behavior.callRpc('childAccess',{threadId:'coord',targetId:'thr_navigation'})).toBe('foreign');
    await f.harness.behavior.runCli(['disable','proj_test']);
    expect(await f.harness.behavior.callRpc('childAccess',{threadId:'coord',targetId:'thr_missing'})).toBe('foreign');
  });
});

describe("persisted turn drain", () => {
  it("only returns exact reports for managed descendants of the configured coordinator", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(['enable','proj_test']);
    await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
    f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]); f.nextTurn('later');
    expect(await f.harness.behavior.callRpc('reportAt',{coordinatorId:'coord',threadId:'child',turn:42})).toEqual({text:'STATE: done\ndone',truncated:false});
    expect(await f.harness.behavior.callRpc('reportAt',{coordinatorId:'child',threadId:'grandchild',turn:42})).toBeNull();
    expect(await f.harness.behavior.callRpc('reportAt',{coordinatorId:'coord',threadId:'outside',turn:42})).toBeNull();
  });
  it("does not hold the protocol queue while history is slow", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(['enable','proj_test']);
    await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
    f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
    let release!: () => void, started!: () => void;
    const blocked = new Promise<void>(resolve => {release=resolve;});
    const entered = new Promise<void>(resolve => {started=resolve;});
    f.harness.inspection.sdk.stub('threads.events.list', async (args: any) => {
      // Block the historical transcript read only; the real outcome port reads native turn identity separately.
      if (args.order === 'asc' && args.types?.includes('item/completed')) {started(); await blocked;}
      return args.order === 'desc' ? f.events.slice(-1) : f.events;
    });
    const pending = f.harness.behavior.callRpc('reportAt',{coordinatorId:'coord',threadId:'child',turn:42});
    await entered;
    try {
      const result = await Promise.race([f.harness.behavior.callRpc('setPaused',{threadId:'coord',paused:true}), new Promise<null>(resolve => setTimeout(() => resolve(null),1000))]);
      expect(result).toMatchObject({paused:true});
    } finally { release(); await pending; }
  });
  it("reads the requested historical completion rather than latest output", async () => {
    const f = await host(); f.nextTurn('later');
    expect(await serverRuntime(f.bb).reportAt('child',42)).toEqual({text:'STATE: done\ndone',truncated:false});
    expect(await serverRuntime(f.bb).reportAt('child',52)).toEqual({text:'later',truncated:false});
    expect(await serverRuntime(f.bb).reportAt('child',99)).toBeNull();
  });

});

const profileOps = [["list"], ["show", "quick"], ["validate"], ["providers"]];
const validProfile = { id: "quick", name: "Quick", recommendedUse: "Routine", providerId: "codex", model: "cheap",
  effort: { min: "low", default: "low", max: "low" }, permissionMode: "full", enabled: true,
  fallback: [], autoFallback: false, explicitOnly: false };
const validProfiles = { version: 1, profiles: [validProfile], default: "quick", presets: [], minted: {} };
const callingContext = { threadId: "coord", projectId: "proj_test" };
async function enabledHost() {
  const f = await host(); await registerServer(f.bb);
  await f.harness.behavior.runCli(["enable", "proj_test"]);
  await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
  return { ...f, projectFile: join(f.dir, "projects/proj_test/project.json"), profilesFile: join(f.dir, "projects/proj_test/profiles.json") };
}

it("brain RPC keeps a draft from overwriting externally changed instructions", async () => {
  const f = await enabledHost();
  const input = { projectId: "proj_test", kind: "instructions" };
  const before = await f.harness.behavior.callRpc("brainContext", input) as { version: string };
  const path = join(f.dir, "projects/proj_test/instructions.md");
  await writeFile(path, "External instruction");
  await expect(f.harness.behavior.callRpc("brainSave", { projectId: "proj_test", baseVersion: before.version, text: "Draft" })).rejects.toThrow(/changed/i);
  expect(await readFile(path, "utf8")).toBe("External instruction");
});
function readable(result: { stdout?: string; stderr?: string }, expected: string) {
  // The stock SDK CLI wraps a failure in its own `{"ok":false,"error":{"code":"command_failed",...}}` envelope;
  // what must never leak is a validator issue code.
  const text = ((result.stdout ?? "") + (result.stderr ?? "")).replaceAll('"code": "command_failed"', '');
  expect(text).toContain(expected);
  expect(text).not.toContain('"code":');
  expect(text).not.toContain('"received":');
  expect(text).not.toContain("SECRET_DOCUMENT_CONTENT");
}

describe("readable configuration errors through registered boundaries", () => {
  it.each(["json", "schema"])("every project command reading project.json identifies file and path (%s)", async kind => {
    const f = await enabledHost();
    const config = JSON.parse(await readFile(f.projectFile, "utf8"));
    config.caps.maxSpawns = "SECRET_DOCUMENT_CONTENT";
    await writeFile(f.projectFile, kind === "json" ? '{"secret":"SECRET_DOCUMENT_CONTENT",' : JSON.stringify(config));
    const expected = kind === "json" ? "project.json: $: Invalid JSON" : "project.json: caps.maxSpawns:";
    for (const op of ["coordinator", "state"]) {
      const result = await f.harness.behavior.runCli([op, "proj_test"]);
      expect(result.exitCode, op).toBe(1); readable(result, expected);
    }
    for (const args of profileOps) {
      const result = await f.harness.behavior.runCli(["profiles", "proj_test", ...args, "--json"]);
      expect(result.exitCode, args.join(" ")).toBe(1); readable(result, expected);
    }
    // Repeated enable and disable intentionally do not read project.json.
    expect((await f.harness.behavior.runCli(["enable", "proj_test"])).exitCode).toBe(0);
    for (const tool of Object.values(TOOL_NAMES)) {
      const result = await f.harness.behavior.runCli(["invoke", tool, "{}"], callingContext);
      expect(result.exitCode).toBe(1); readable(result, expected);
    }
    await expect(f.harness.behavior.callRpc("state", { threadId: "coord" })).rejects.toThrow(expected);
    expect((await f.harness.behavior.runCli(["disable", "proj_test"])).exitCode).toBe(0);
    const firstEnable = await f.harness.behavior.runCli(["enable", "proj_test"]);
    expect(firstEnable.exitCode).toBe(1); readable(firstEnable, expected);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("rejects an unknown tool name only after requiring calling context", async () => {
    const f = await enabledHost();
    const name = "unknown_spawn";
    expect((await f.harness.behavior.runCli(["invoke", name, "{}"])).stderr).toContain("calling thread context");
    expect((await f.harness.behavior.runCli(["invoke", name, "{}"], callingContext)).stderr).toContain("Unknown WProjects tool");
  });
});


function cheapCatalog(f: Awaited<ReturnType<typeof host>>) {
  f.harness.inspection.sdk.stub("providers.list", async () => [{ id: "codex", available: true, capabilities: { permissionModes: ["full"] } }]);
  f.harness.inspection.sdk.stub("providers.models", async () => ({ permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models: [{ model: "cheap", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }));
}



describe("Job 2 registered state surfaces", () => {
  it("disabled state is JSON, enable/coordinator next commands are exact, missing coordinator has no recovery", async () => {
    const f = await host(); await registerServer(f.bb);
    const run = (args: string[]) => f.harness.behavior.runCli(args);
    const disabled = await run(["state", "proj_test"]);
    expect(disabled.exitCode).toBe(0); expect(disabled.stderr).toBe("");
    expect(JSON.parse(disabled.stdout!)).toMatchObject({ enabled: false, next: "bb wprojects enable proj_test" });
    for (const op of ["coordinator", "profiles"]) expect((await run([op, "proj_test"])).stderr).toContain("bb wprojects enable proj_test");
    expect((await run(["enable", "proj_test"])).stdout).toContain("Next: bb wprojects coordinator proj_test --new");
    const empty = JSON.parse((await run(["state", "proj_test"])).stdout!);
    expect(empty).toMatchObject({ enabled: true, coordinatorStatus: "none", next: "bb wprojects coordinator proj_test --new", state: { enabled: true, implicitProfile: true, reachedCaps: [] } });
    await run(["coordinator", "proj_test", "--thread", "coord"]);
    const ready = JSON.parse((await run(["state", "proj_test"])).stdout!);
    expect(ready).toMatchObject({ coordinatorStatus: "ready", state: { coordinatorStatus: "ready" } });
    const file = join(f.dir, "projects/proj_test/project.json");
    const config = JSON.parse(await readFile(file, "utf8")); config.coordinatorThreadId = "does-not-exist";
    await writeFile(file, JSON.stringify(config));
    const missing = JSON.parse((await run(["state", "proj_test"])).stdout!);
    expect(missing).toMatchObject({ coordinatorStatus: "missing", next: null, state: { coordinatorStatus: "missing", next: null } });
    expect(missing.message).toContain("does-not-exist");
    const coordinator = await run(["coordinator", "proj_test", "--new"]);
    expect(coordinator.exitCode).toBe(1); expect(coordinator.stderr).toContain("--replace");
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it("RPC preserves a disabled marked coordinator's project identity", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(["enable", "proj_test"]);
    await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
    await f.harness.behavior.runCli(["disable", "proj_test"]);
    expect(await f.harness.behavior.callRpc("state", { threadId: "coord" })).toMatchObject({ enabled: false, projectId: "proj_test", next: "bb wprojects enable proj_test" });
  });
  it("RPC carries rate window state and reset through the validated contract", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(["enable", "proj_test"]);
    await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
    const file = join(f.dir, "projects/proj_test/project.json");
    const config = JSON.parse(await readFile(file, "utf8")); config.caps.spawnsPerWindow = 1; config.caps.windowMs = 3600000;
    await writeFile(file, JSON.stringify(config));
    const timestamp = Date.now();
    await f.bb.storage.kv.set("counters:proj_test", { spawnsUsed: 1, reportsSent: 0, spawnTimes: [timestamp] });
    const state = await f.harness.behavior.callRpc("state", { threadId: "coord" });
    expect(state).toMatchObject({ rateWindows: { spawn: { used: 1, cap: 1, nextAt: timestamp + 3600000 } } });
  });
  it("RPC exposes actual counters/caps, implicit catalog, exclusion and unreadable catalog transitions", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(["enable", "proj_test"]);
    await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
    const file = join(f.dir, "projects/proj_test/project.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    config.paused = true; config.caps = { maxSpawns: 0, maxChildren: 0 }; config.limits = { perProvider: { codex: 0 } };
    await writeFile(file, JSON.stringify(config));
    const read = () => f.harness.behavior.callRpc("state", { threadId: "coord" }) as Promise<any>;
    const implicit = await read();
    expect(implicit).toMatchObject({ enabled: true, paused: true, implicitProfile: true });
    expect(implicit.reachedCaps.map((c: any) => c.counter)).toEqual(["running children", "running codex"]);
    const profilesFile = join(f.dir, "projects/proj_test/profiles.json");
    await writeFile(profilesFile, "{");
    expect(await read()).toMatchObject({ implicitProfile: false, profilesExcluded: 1, configurationErrors: ["profiles.json: $: Invalid JSON"] });
    await writeFile(profilesFile, JSON.stringify({ version: 1, profiles: [{ id: "broken" }], default: "broken", presets: [], minted: {} }));
    const partial = await read(); expect(partial.configurationErrors[0]).toContain("profiles.json: profiles[0]");
  });
  it("an invalid rhythm block is a configuration notice and the project still loads (coordinator-rhythm 2.1)", async () => {
    const f = await host(); await registerServer(f.bb);
    await f.harness.behavior.runCli(["enable", "proj_test"]);
    await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
    const file = join(f.dir, "projects/proj_test/project.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...config, rhythm: { timezone: "Mars/Olympus" } }));
    const read = () => f.harness.behavior.callRpc("state", { threadId: "coord" }) as Promise<any>;
    expect(await read()).toMatchObject({ enabled: true, configurationErrors: [], configurationNotices: ["project.json: rhythm.timezone: Unknown IANA timezone; rhythm is off"] });
    await writeFile(file, JSON.stringify({ ...config, rhythm: { timezone: "Europe/Moscow" } }));
    expect(await read()).toMatchObject({ configurationErrors: [], configurationNotices: [] });
  });
});

it("disabled state neither reads broken configuration nor invents counter/cap values", async () => {
  const f = await host(); await registerServer(f.bb);
  await f.harness.behavior.runCli(["enable", "proj_test"]);
  await writeFile(join(f.dir, "projects/proj_test/project.json"), "{");
  await f.harness.behavior.runCli(["disable", "proj_test"]);
  const cli = await f.harness.behavior.runCli(["state", "proj_test"]);
  expect(cli.exitCode).toBe(0); expect(JSON.parse(cli.stdout!)).toEqual({ enabled: false, projectId: "proj_test", next: "bb wprojects enable proj_test" });
  expect(await f.harness.behavior.callRpc("state", { threadId: "coord" })).toEqual(JSON.parse(cli.stdout!));
});
it("state provider-cap attribution matches the profile guard's persisted spawn metadata", async () => {
  const f = await host(); await registerServer(f.bb);
  await f.harness.behavior.runCli(["enable", "proj_test"]);
  await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
  f.records.get("child")!.status = "active"; f.records.get("child")!.providerId = "claude-code";
  f.setMetadata("child", { providerId: "codex", projectChild: true });
  const file = join(f.dir, "projects/proj_test/project.json"); const config = JSON.parse(await readFile(file, "utf8"));
  config.limits = { perProvider: { codex: 1 } }; await writeFile(file, JSON.stringify(config));
  expect(await f.harness.behavior.callRpc("state", { threadId: "coord" })).toMatchObject({ reachedCaps: [{ counter: "running codex", used: 1, cap: 1, path: "limits.perProvider.codex" }] });
});

it("maps optional fast to SDK and checks authoritative readback; a dropped tier is a created failure", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb);
  f.harness.inspection.sdk.stub("environments.get", async () => ({ hostId: "host" }));
  f.harness.inspection.sdk.stub("threads.spawn", async (args: any) => {
    f.records.set("fast", makeThreadResponse({ id: "fast", projectId: "proj_test", parentThreadId: "coord", environmentId: "env" }));
    f.setMetadata("fast", args.pluginMetadata); return { id: "fast" };
  });
  f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "cheap", reasoningLevel: "low", permissionMode: "full", serviceTier: "fast", source: "client/thread/start" }));
  const args = { projectId: "proj_test", coordinatorThreadId: "coord", title: "fast", prompt: "Echo", providerId: "codex", model: "cheap", effort: "low", serviceTier: "fast", metadata: { projectChild: true } };
  expect(await adapter.spawnChild(args)).toMatchObject({ serviceTier: "fast" });
  expect(f.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({ serviceTier: "fast" });
  f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "cheap", reasoningLevel: "low", permissionMode: "full", serviceTier: "default", source: "client/thread/start" }));
  await expect(adapter.spawnChild(args)).rejects.toMatchObject({ createdThreadId: "fast" });
});
it.each(["fast", "ultrafast"])("refuses disabled non-default tier %s before creating a child or Project chat", async serviceTier => {
  const f = await host();
  f.harness.inspection.sdk.stub("system.config", async () => ({generalSettings:{allowFastServiceTier:false}}) as any);
  f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
  f.harness.inspection.sdk.stub("projects.get", async () => ({sources:[{hostId:"host",isDefault:true}]}));
  f.harness.inspection.sdk.stub("threads.spawn", async () => ({id:"child"}));
  const args = {projectId:"proj_test",coordinatorThreadId:"coord",title:"Child",prompt:"Echo",providerId:"codex",model:"cheap",effort:"high",serviceTier,metadata:{profileId:"builder",projectChild:true}};
  await expect(createServerAdapter(f.bb).spawnChild(args)).rejects.toMatchObject({spawnPreflightRefusal:true,message:"Fast service tier is disabled in bb settings (Allow Fast Service Tier); enable it or remove serviceTier from profile builder"});
  await expect(serverRuntime(f.bb).createCoordinator({projectId:"proj_test",coordinator:{providerId:"codex",model:"cheap",effort:"high",serviceTier}} as ProjectConfig,"Wait")).rejects.toThrow("Fast service tier is disabled in bb settings");
  expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  expect(f.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
});
it.each([undefined,"default"])("allows tier %s while Fast is disabled", async serviceTier => {
  const f = await host();
  f.harness.inspection.sdk.stub("system.config", async () => ({generalSettings:{allowFastServiceTier:false}}) as any);
  f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
  f.harness.inspection.sdk.stub("threads.spawn", async () => ({id:"child"}));
  await expect(createServerAdapter(f.bb).spawnChild({projectId:"proj_test",coordinatorThreadId:"coord",title:"Child",prompt:"Echo",providerId:"codex",model:"cheap",effort:"low",serviceTier,metadata:{}})).resolves.toMatchObject({serviceTier:"default"});
  expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
});
it("reports requested and actual tiers if the setting changes after preflight", async () => {
  const f = await host();
  f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
  f.harness.inspection.sdk.stub("projects.get", async () => ({sources:[{hostId:"host",isDefault:true}]}));
  f.harness.inspection.sdk.stub("threads.spawn", async () => ({id:"child"}));
  const args={projectId:"proj_test",coordinatorThreadId:"coord",title:"Child",prompt:"Echo",providerId:"codex",model:"cheap",effort:"high",serviceTier:"fast",metadata:{profileId:"builder"}};
  await expect(createServerAdapter(f.bb).spawnChild(args)).rejects.toThrow('Service tier readback mismatch: requested "fast", actual "default"');
  await expect(serverRuntime(f.bb).createCoordinator({projectId:"proj_test",coordinator:{providerId:"codex",model:"cheap",effort:"high",serviceTier:"fast"}} as ProjectConfig,"Wait")).rejects.toThrow('Project chat service tier readback mismatch: requested "fast", actual "default"');
  expect(f.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(2);
});
it("waits for native stop completion before clearing a starting coordinator", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb);
  f.records.set("coord", { ...f.records.get("coord")!, status: "starting" });
  f.harness.inspection.sdk.stub("threads.stop", async () => { f.records.set("coord", { ...f.records.get("coord")!, status: "stopping" }); return { ok: true }; });
  f.harness.inspection.sdk.stub("threads.wait", async () => { f.records.set("coord", { ...f.records.get("coord")!, status: "idle" }); return { matched: true }; });
  f.harness.inspection.sdk.stub("threads.clearContext", async () => { expect(f.records.get("coord")!.status).toBe("idle"); return { ok: true }; });
  await adapter.restartCoordinator("coord", restartSeed());
  expect(f.harness.inspection.sdk.callsTo("threads.wait")).toEqual([[{ threadId: "coord", status: "idle", timeoutMs: 30000 }]]);
});

it("reads the coordinator's context tokens and reports null for no usage or a failed read (coordinator-rotation)", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb);
  f.harness.inspection.sdk.stub("threads.context", async () => ({ usage: { usedTokens: 162000, modelContextWindow: 1000000, estimated: false } }));
  expect(await adapter.contextUsage("coord")).toBe(162000);
  expect(f.harness.inspection.sdk.callsTo("threads.context")).toEqual([[{ threadId: "coord" }]]);
  f.harness.inspection.sdk.stub("threads.context", async () => ({ usage: null }));
  expect(await adapter.contextUsage("coord")).toBeNull();
  f.harness.inspection.sdk.stub("threads.context", async () => { throw new Error("provider unavailable"); });
  expect(await adapter.contextUsage("coord")).toBeNull();
});

it("holds only bootstrap dispatch and permits reports and ordinary user input", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb);
  f.setMetadata("coord", { coordinatorAttemptId: "attempt" });
  const guard = vi.fn(async () => "wait" as "wait" | "proceed" | "reject"); adapter.guardCoordinatorDispatch(guard);
  const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
  const { coordinatorPrompt } = await import("./protocol");
  const parts = [{ type: "text", text: coordinatorPrompt, mentions: [], visibility: "agent-only" }, descriptorPart({ reason: "coordinator-background" })];
  const ctx = { originPluginId: "wprojects", input: { text: coordinatorPrompt, blocks: parts }, queuedMessages: [], thread: f.records.get("coord"), project: { id: "proj_test" } } as any;
  expect(await hook(ctx)).toMatchObject({ action: "wait" }); expect(guard).toHaveBeenCalledWith("proj_test", "coord", "attempt");
  expect(await hook({ ...ctx, originPluginId: "mixed", input: { text: "Owner message plus bootstrap", blocks: [] }, queuedMessages: [{ initiator: "user", originPluginId: null, content: [{ type: "text", text: "Owner message" }] }, { originPluginId: "wprojects", content: parts }] })).toMatchObject({ action: "wait" });
  guard.mockResolvedValue("proceed"); expect(await hook(ctx)).toEqual({ action: "proceed" });
  guard.mockResolvedValue("reject"); expect(await hook(ctx)).toMatchObject({ action: "reject" });
  guard.mockClear();
  // Without the plugin's own descriptor nothing is a bootstrap: a report text, or the same parts from another origin.
  expect(await hook({ ...ctx, input: { text: "[Project child report]", blocks: [{ type: "text", text: "[Project child report]" }] } })).toEqual({ action: "proceed" });
  expect(await hook({ ...ctx, originPluginId: null })).toEqual({ action: "proceed" }); expect(guard).not.toHaveBeenCalled();
});
describe("resolved mark cleared by message dispatch", () => {
  it('observes measured native null-origin followups and preserves internal input, including grouped rows',async()=>{
    const f=await host(),a=createServerAdapter(f.bb),seen=vi.fn(async()=>{});
    const off=a.onChildInput(seen);a.guardCoordinatorDispatch(async()=> 'proceed');
    const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
    const owner={initiator:'user',senderThreadId:null,origin:'app',originPluginId:null,content:[]};
    const base={...owner,input:{text:'Any text, including do it'},queuedMessages:[],thread:f.records.get('child'),project:{id:'proj_test'}} as any;
    await hook(base);expect(seen).toHaveBeenLastCalledWith({projectId:'proj_test',threadId:'child',kind:'owner',sender:null,ownerInput:true,texts:['Any text, including do it'],turn:'start'});
    await hook({...base,origin:'cli'});expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'owner'}));
    await hook({...base,origin:null});expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'owner'}));
    await hook({...base,initiator:'system'});expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'internal'}));
    for(const patch of [{origin:undefined},{senderThreadId:undefined},{originPluginId:undefined},{origin:'sdk'},{origin:'plugin',originPluginId:'wprojects'},{initiator:'agent',senderThreadId:'coord'},{senderThreadId:'mixed'}]){
      await hook({...base,...patch});expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'work'}));
    }
    await hook({...base,initiator:'mixed',origin:'mixed',queuedMessages:[owner,{...owner,origin:'cli'}]});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'owner'}));
    await hook({...base,queuedMessages:[owner,{...owner,origin:'plugin',originPluginId:'wprojects'}]});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'work'}));
    await hook({...base,queuedMessages:[owner,{...owner,initiator:'system'}]});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'owner'}));
    // The plugin's own wake (stock: no sender, agent-only descriptor) is a wake, not new work; a forward from the coordinator is work with its sender.
    await hook({...base,initiator:'user',senderThreadId:null,origin:'plugin',originPluginId:'wprojects',input:{text:'A',blocks:[descriptorPart({reason:'self-reminder'})]}});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'wake'}));
    // The same parts from another plugin are not this plugin's delivery: work.
    await hook({...base,initiator:'user',senderThreadId:null,origin:'plugin',originPluginId:'other',input:{text:'A',blocks:[descriptorPart({reason:'self-reminder'})]}});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'work'}));
    await hook({...base,initiator:'agent',senderThreadId:'coord',origin:'plugin',originPluginId:'wprojects',input:{text:'A'}});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({projectId:'proj_test',threadId:'child',kind:'work',sender:'coord',ownerInput:false}));
    await hook({...base,queuedMessages:[{...owner,initiator:'system'}]});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'internal'}));
    await hook({...base,origin:'plugin',originPluginId:'another-plugin',input:{text:'A'}});
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({kind:'work'}));
    off();seen.mockClear();await hook(base);expect(seen).not.toHaveBeenCalled();
  });
  describe("upward guard in the dispatch hook", () => {
    const guarded = async (upward: boolean | ((sender: string, target: string) => boolean)) => {
      const f = await host(), a = createServerAdapter(f.bb);
      const check = vi.fn(async (_p: string, sender: string, target: string) => typeof upward === "function" ? upward(sender, target) : upward);
      a.guardCoordinatorDispatch(async () => "proceed"); a.guardUpwardInput(check);
      const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
      const base = { initiator: "agent", origin: null, input: { text: "hi" }, queuedMessages: [], thread: f.records.get("coord"), project: { id: "proj_test" } } as any;
      return { f, hook, base, check };
    };
    it("rejects an agent's tell to its parent or the coordinator with the agent-facing refusal", async () => {
      const { hook, base, check } = await guarded(true);
      for (const patch of [{ senderThreadId: "child", originPluginId: null }, { senderThreadId: "child", originPluginId: "another-plugin" }]) {
        expect(await hook({ ...base, ...patch })).toEqual({ action: "reject", message: UPWARD_REFUSAL });
      }
      expect(check).toHaveBeenCalledWith("proj_test", "child", "coord");
    });
    it("rejects a queued batch only when every row is an upward agent message", async () => {
      const { hook, base } = await guarded(sender => sender === "child");
      const row = { initiator: "agent", senderThreadId: "child", origin: null, originPluginId: null, content: [] };
      expect(await hook({ ...base, queuedMessages: [row, row] })).toEqual({ action: "reject", message: UPWARD_REFUSAL });
      // The owner's message in the same drained batch is not dropped with it.
      const owner = { initiator: "user", senderThreadId: null, origin: "app", originPluginId: null, content: [] };
      expect(await hook({ ...base, queuedMessages: [row, owner] })).toEqual({ action: "proceed" });
    });
    it("lets the plugin's own digest through, even though it goes upward", async () => {
      const { hook, base, check } = await guarded(true);
      expect(await hook({ ...base, senderThreadId: "child", originPluginId: "wprojects", origin: "plugin" })).toEqual({ action: "proceed" });
      expect(check).not.toHaveBeenCalled();
    });
    it("lets a downward forward, an owner message and a self-wake through", async () => {
      const { hook, base } = await guarded(false);
      for (const patch of [{ senderThreadId: "coord", originPluginId: "wprojects" }, { initiator: "user", senderThreadId: null, originPluginId: null }, { senderThreadId: "coord", originPluginId: null }])
        expect(await hook({ ...base, thread: base.thread, ...patch })).toEqual({ action: "proceed" });
    });
    it("fails open to the dispatch when the guard itself throws", async () => {
      const { hook, base } = await guarded(() => { throw new Error("boom"); });
      expect(await hook({ ...base, senderThreadId: "child" })).toEqual({ action: "proceed" });
    });
  });
  it("turn.failed reaches the failure handler with the request and attempt", async () => {
    const f = await host(), a = createServerAdapter(f.bb), seen = vi.fn();
    a.onChildFailed(seen);
    await f.harness.behavior.emitThreadEvent("turn.failed", { threadId: "child", requestId: "req_9", turnId: null, errorInfo: null, inputAccepted: false, rateLimits: null, attemptNumber: 2, originPluginId: null });
    expect(seen).toHaveBeenCalledWith({ threadId: "child", requestId: "req_9", attemptNumber: 2 });
  });
  it('treats starting and stopping threads as waits, like active ones',async()=>{
    const f=await host(),a=createServerAdapter(f.bb),seen=vi.fn(async(_event:import('../types').ChildInputEvent)=>{});
    a.onChildInput(seen);a.guardCoordinatorDispatch(async()=> 'proceed');
    const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
    const base={initiator:'user',senderThreadId:null,origin:'app',originPluginId:null,content:[],input:{text:'x'},queuedMessages:[],project:{id:'proj_test'},attempt:'start-turn'} as any;
    for(const status of ['starting','stopping','active'])await hook({...base,thread:{...f.records.get('child'),status}}),expect(seen.mock.lastCall![0]).toMatchObject({turn:'wait'});
    await hook({...base,thread:{...f.records.get('child'),status:'error'}});expect(seen.mock.lastCall![0]).toMatchObject({turn:'start'});
  });
  it('wires the owner-turn latch: hook, thread.active, message.queued (F2), thread.failed (F1) and thread.idle decide tool reopen only',async()=>{
    const f=await host();await registerServer(f.bb);
    await f.harness.behavior.runCli(['enable','proj_test']);
    await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
    f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
    const hook=f.harness.inspection.registrations.hooks['message.dispatch']!,emit=f.harness.behavior.emitThreadEvent;
    const coord=f.records.get('coord')!,ownerRow={initiator:'user',senderThreadId:null,origin:'cli',originPluginId:null};
    const dispatch=(patch:object={})=>hook({...ownerRow,content:[],input:{text:'Reopen it'},queuedMessages:[],thread:{...coord,status:'idle'},project:{id:'proj_test'},attempt:'start-turn',...patch} as any);
    const resolve=async()=>{const r=JSON.parse(await f.harness.behavior.callAgentTool(TOOL_NAMES.resolve,{threadId:'child',resolved:false},{threadId:'coord',projectId:'proj_test'}) as string);return r;};
    const refused=async(why:string)=>{const r=await resolve();expect(r,why).toMatchObject({ok:false,refusal:'failed',message:expect.stringContaining('Reopen only when the owner asks')});};
    const active=()=>emit('thread.active',{thread:{...coord,status:'active'}});
    await refused('no turn');
    // The hook only admits; the owner turn begins when the thread becomes active.
    await dispatch();await refused('admitted, not started');
    await active();const r1=await resolve();expect(r1,JSON.stringify(r1)).toMatchObject({ok:true});
    // thread.idle ends the owner turn.
    await emit('thread.idle',{thread:{...coord,status:'idle',updatedAt:Date.now()+1000},lastAssistantText:null});await refused('after idle');
    // F1: a failed owner turn ends it too.
    await dispatch();await active();expect(await resolve()).toMatchObject({ok:true});
    await emit('thread.failed',{thread:{...coord,status:'error',updatedAt:Date.now()+1000},error:null});await refused('after failure');
    // F2: core queued the admitted owner message after the hook; the turn that starts is a background one.
    await dispatch();
    await emit('message.queued',{entry:{...ownerRow,threadId:'coord',content:[{type:'text',text:'Reopen it',mentions:[]}]} as any});
    await active();await refused('owner message queued behind another start');
    // F2, other order: the latch was set, then the queued event withdraws it.
    await dispatch();await active();
    await emit('message.queued',{entry:{...ownerRow,threadId:'coord',content:[{type:'text',text:'Reopen it',mentions:[]}]} as any});await refused('queued after the start');
    // Queued rows of other authors do not touch an owner turn.
    await dispatch();await active();
    await emit('message.queued',{entry:{...ownerRow,initiator:'agent',senderThreadId:'child',threadId:'coord',content:[{type:'text',text:'Reopen it',mentions:[]}]} as any});
    expect((await resolve()).ok).toBe(true);
  });
  it('reports ownerInput and the turn kind from the attempt and the thread status',async()=>{
    const f=await host(),a=createServerAdapter(f.bb),seen=vi.fn(async(_event:import('../types').ChildInputEvent)=>{});
    a.onChildInput(seen);a.guardCoordinatorDispatch(async()=> 'proceed');
    const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
    const owner={initiator:'user',senderThreadId:null,origin:'app',originPluginId:null,content:[]};
    const idle={...f.records.get('child'),status:'idle'},active={...idle,status:'active'};
    const base={...owner,input:{text:'x'},queuedMessages:[],thread:idle,project:{id:'proj_test'},attempt:'start-turn'} as any;
    const last=()=>seen.mock.lastCall![0] as any;
    await hook(base);expect(last()).toMatchObject({ownerInput:true,turn:'start'});
    await hook({...base,thread:active});expect(last()).toMatchObject({ownerInput:true,turn:'wait'});
    await hook({...base,thread:active,attempt:'join-turn'});expect(last()).toMatchObject({ownerInput:true,turn:'join'});
    // Work and internal rows are never owner input; a batch with one owner row is.
    await hook({...base,originPluginId:'another-plugin'});expect(last()).toMatchObject({kind:'work',ownerInput:false,turn:'start'});
    await hook({...base,initiator:'system'});expect(last()).toMatchObject({kind:'internal',ownerInput:false});
    await hook({...base,initiator:'mixed',queuedMessages:[owner,{...owner,initiator:'agent',senderThreadId:'coord'}]});
    expect(last()).toMatchObject({kind:'work',ownerInput:true});
  });
  async function setup(meta: object = { resolved: true, resolvedAt: 5, autoArchivedAt: 6 }, thread = "plain") {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    f.records.set("plain", { ...f.records.get("coord")!, id: "plain", parentThreadId: null });
    f.records.set("kid", { ...f.records.get("coord")!, id: "kid", parentThreadId: "coord" });
    for (const id of ["plain", "kid"]) f.setMetadata(id, { ...meta });
    f.setMetadata("coord", { ...meta, coordinator: true });
    const cleared = vi.fn(); adapter.guardCoordinatorDispatch(async () => "proceed"); adapter.clearResolvedOnUserMessage(cleared);
    const hook = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    const send = (initiator: string, id = thread) => hook({ originPluginId: null, initiator, input: { text: "hi" }, queuedMessages: [], thread: f.records.get(id), project: { id: "proj_test" } } as any);
    return { f, hook, send, cleared };
  }
  it.each(["user", "agent", "mixed"])("a %s message clears the marks and still proceeds", async initiator => {
    const { f, send, cleared } = await setup();
    expect(await send(initiator)).toEqual({ action: "proceed" });
    expect(f.metadata.get("plain")).toMatchObject({ resolved: false });
    expect(f.metadata.get("plain")).not.toHaveProperty("resolvedAt");
    expect(f.metadata.get("plain")).not.toHaveProperty("autoArchivedAt");
    expect(cleared).toHaveBeenCalledWith("proj_test");
  });
  it("a system message leaves the marks", async () => {
    const { f, send } = await setup();
    expect(await send("system")).toEqual({ action: "proceed" });
    expect(f.metadata.get("plain")).toMatchObject({ resolved: true, resolvedAt: 5 });
  });
  it("audits who resolved and who reopened", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    f.setMetadata("plain", { reopenPending: true, reopenedBy: "tool", reopenedAt: 1 });
    await adapter.markResolved("plain", true);
    expect(f.metadata.get("plain")).toMatchObject({ resolved: true, resolvedBy: "unknown", resolvedAt: expect.any(Number) });
    expect(f.metadata.get("plain")).not.toHaveProperty("reopenedBy");
    await adapter.markResolved("plain", false, "tool");
    expect(f.metadata.get("plain")).toMatchObject({ resolved: false, reopenedBy: "tool", reopenedAt: expect.any(Number) });
    expect(f.metadata.get("plain")).not.toHaveProperty("resolvedAt");
    expect(f.metadata.get("plain")).not.toHaveProperty("resolvedBy");
  });
  it("verified binding is atomic, round-trips and clears on reopen, manual resolve and later quiet close", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    await adapter.markResolved("plain", true, "tool", { closeReason: "quiet", closedAt: 7, verifiedCloseId: "operation" });
    expect(await adapter.getMetadata("plain")).toMatchObject({ resolved: true, closeReason: "quiet", closedAt: 7, verifiedCloseId: "operation" });
    await adapter.markResolved("plain", false);
    expect(f.metadata.get("plain")).not.toHaveProperty("verifiedCloseId");
    f.setMetadata("plain", { resolved: false, verifiedCloseId: "left-by-old-build" });
    await adapter.markResolved("plain", true, "tool", { closeReason: "quiet", closedAt: 8 });
    expect(await adapter.getMetadata("plain")).not.toHaveProperty("verifiedCloseId");
    f.setMetadata("plain", { resolved: true, closeReason: "quiet", closedAt: 7, verifiedCloseId: "operation" });
    await adapter.markResolved("plain", true, "tool");
    expect(f.metadata.get("plain")).not.toHaveProperty("verifiedCloseId");
    const { f: g, send } = await setup({ resolved: true, closeReason: "quiet", closedAt: 7, verifiedCloseId: "operation" });
    await send("user");
    expect(g.metadata.get("plain")).not.toHaveProperty("verifiedCloseId");
  });
  it("a custody close points the root at its record in the one resolve write; it clears stale close keys, and a reopen or plain resolve clears the pointer", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    f.setMetadata("plain", { resolved: false, closeReason: "quiet", closedAt: 3, verifiedCloseId: "old" });
    await adapter.markResolved("plain", true, "tool", { closeCustodyId: "plain/9" });
    expect(await adapter.getMetadata("plain")).toMatchObject({ resolved: true, closeCustodyId: "plain/9" });
    for (const key of ["closeReason", "closedAt", "verifiedCloseId"]) expect(f.metadata.get("plain")).not.toHaveProperty(key);
    await adapter.markResolved("plain", false, "tool");
    expect(f.metadata.get("plain")).not.toHaveProperty("closeCustodyId");
    await adapter.markResolved("plain", true, "tool", { closeReason: "quiet", closedAt: 8, verifiedCloseId: "op", closeCustodyId: "plain/8" });
    expect(await adapter.getMetadata("plain")).toMatchObject({ verifiedCloseId: "op", closeCustodyId: "plain/8" });
    await adapter.markResolved("plain", true, "app");
    expect(f.metadata.get("plain")).not.toHaveProperty("closeCustodyId");
  });
  it("a quiet close round-trips closeReason and closedAt in the one resolve write; every reopen clears them and stamps reopenedAt", async () => {
    const quiet = { resolved: true, resolvedAt: 5, closeReason: "quiet" as const, closedAt: 5 };
    const f = await host(); const adapter = createServerAdapter(f.bb);
    f.setMetadata("plain", {});
    await adapter.markResolved("plain", true, "tool", { closeReason: "quiet", closedAt: 7 });
    expect(await adapter.getMetadata("plain")).toMatchObject({ resolved: true, resolvedBy: "tool", closeReason: "quiet", closedAt: 7 });
    await adapter.markResolved("plain", false, "app");
    expect(f.metadata.get("plain")).toMatchObject({ resolved: false, reopenedAt: expect.any(Number) });
    expect(f.metadata.get("plain")).not.toHaveProperty("closeReason");
    expect(f.metadata.get("plain")).not.toHaveProperty("closedAt");
    // owner message path (clearResolvedMark)
    const { f: g, send } = await setup(quiet);
    expect(await send("user")).toEqual({ action: "proceed" });
    expect(g.metadata.get("plain")).toMatchObject({ resolved: false, reopenedAt: expect.any(Number) });
    expect(g.metadata.get("plain")).not.toHaveProperty("closeReason");
    expect(g.metadata.get("plain")).not.toHaveProperty("closedAt");
  });
  it("a resolve without the quiet extra clears a leftover close key, so the delayed archive proceeds", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    f.setMetadata("plain", { closeReason: "quiet", closedAt: 5 });
    await adapter.markResolved("plain", true, "app");
    expect(f.metadata.get("plain")).toMatchObject({ resolved: true });
    expect(f.metadata.get("plain")).not.toHaveProperty("closeReason");
    expect(f.metadata.get("plain")).not.toHaveProperty("closedAt");
  });
  it("preserves coordinators and clears child schedules", async () => {
    const { f, send } = await setup();
    expect(await send("user", "coord")).toEqual({ action: "proceed" });
    expect(await send("user", "kid")).toEqual({ action: "proceed" });
    expect(f.metadata.get("coord")).toMatchObject({ resolved: true });
    expect(f.metadata.get("kid")).toMatchObject({ resolved: false });
    expect(f.metadata.get("kid")).not.toHaveProperty("resolvedAt");
  });
  it("new user activity cannot bypass incomplete environment restoration", async () => {
    const { f, send } = await setup({ resolved: true, resolvedAt: 1, autoArchivedAt: 2, reopenPending: true }, "kid");
    expect(await send("user")).toEqual({ action: "proceed" });
    expect(f.metadata.get("kid")).toMatchObject({ resolved: true, reopenPending: true });
  });
  it("an RPC error does not block the send", async () => {
    const { f, send } = await setup();
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async () => { throw new Error("down"); });
    expect(await send("user")).toEqual({ action: "proceed" });
  });
});

it("rechecks a retained bootstrap, sends a missing one after commit, and refreshes an orphan-dispatched session", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb); const { coordinatorPrompt } = await import("./protocol");
  f.setMetadata("coord", { coordinatorAttemptId: "attempt" });
  const recheck = vi.spyOn(f.bb.experimental_hooks, "recheck");
  f.harness.inspection.sdk.stub("threads.queuedMessages.list", async () => [{ originPluginId: "wprojects", content: [{ type: "text", text: coordinatorPrompt + "\nReply in English.", visibility: "agent-only" }, descriptorPart({ reason: "coordinator-background" })] }]);
  await adapter.releaseCoordinator("coord", coordinatorPrompt); expect(recheck).toHaveBeenCalledOnce(); expect(f.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  f.harness.inspection.sdk.stub("threads.queuedMessages.list", async () => [{ originPluginId: "wprojects", content: [{ type: "text", text: "arbitrary wording", visibility: "agent-only" }, descriptorPart({ reason: "coordinator-background" })] }]);
  await adapter.releaseCoordinator("coord", coordinatorPrompt); expect(recheck).toHaveBeenCalledTimes(2); expect(f.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  f.harness.inspection.sdk.stub("threads.queuedMessages.list", async () => []);
  f.harness.inspection.sdk.stub("threads.events.list", async () => []);
  await adapter.releaseCoordinator("coord", coordinatorPrompt); expect(f.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1); expect(f.harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(0);
  f.nextTurn();
  f.harness.inspection.sdk.stub("threads.events.list", async () => f.events.slice(-1));
  await adapter.releaseCoordinator("coord", coordinatorPrompt); expect(f.harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(0);
  f.setMetadata("coord", { coordinatorAttemptId: "attempt" });
  await adapter.releaseCoordinator("coord", coordinatorPrompt); expect(f.harness.inspection.sdk.callsTo("threads.clearContext")).toHaveLength(1);
});


describe("configured role skills", () => {
  async function session(f: Awaited<ReturnType<typeof host>>, id: string, prepare = true) {
    const thread = f.records.get(id)!;
    if (prepare) {
      const dispatch = f.harness.inspection.registrations.hooks["message.dispatch"]!;
      expect(await dispatch(makeMessageDispatchHookContext({ thread, project: { id: thread.projectId } }))).toEqual({ action: "proceed" });
    }
    return f.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
      thread: { id, parentThreadId: thread.parentThreadId, sourceThreadId: thread.sourceThreadId },
      project: { id: thread.projectId }, pluginMetadata: f.metadata.get(id) as any ?? {},
      origin: { kind: thread.originKind, pluginId: thread.originPluginId },
    }));
  }
  it("opts only the coordinator into Plane from the instructions line, including cold selection", async () => {
    const f = await enabledHost();
    const path = join(f.dir, "projects/proj_test/instructions.md");
    const original = await readFile(path, "utf8");
    const baseline = await session(f, "coord", false);
    expect(baseline.skills).toEqual(["wprojects-coordinator"]);
    expect(baseline.instructions).toBe("Read and follow the wprojects-coordinator skill for this session.");
    for (const suffix of ["\nPlane project: \n", "\nUse Plane project: example\n"]) {
      await writeFile(path, original + suffix);
      expect(await session(f, "coord", false)).toEqual(baseline);
    }
    await writeFile(path, original + "\nPlane project: plane-project-id\r\n");
    const enabled = await session(f, "coord", false);
    expect(enabled.skills).toEqual(["wprojects-coordinator", "plane-coordination"]);
    expect(enabled.instructions).toContain("wprojects-coordinator and plane-coordination");
    expect(enabled.tools).toEqual(baseline.tools);
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord" });
    expect((await session(f, "child")).skills).toEqual(["wprojects-direction"]);
    f.setMetadata("grandchild", { projectChild: true, coordinatorThreadId: "coord" });
    expect((await session(f, "grandchild")).skills).toEqual(["wprojects-thread"]);
    await writeFile(path, original);
    expect(await session(f, "coord", false)).toEqual(baseline);
  });
  it("selects coordinator without a warm snapshot and only managed descendants get the child skill", async () => {
    const f = await enabledHost();
    const coord = await session(f, "coord", false);
    expect(coord.skills).toEqual(["wprojects-coordinator"]);
    expect(coord.instructions).toBe("Read and follow the wprojects-coordinator skill for this session.");
    expect(coord.tools.map(t => t.name).sort()).toEqual([...Object.values(TOOL_NAMES).filter(n => n !== TOOL_NAMES.wake)].sort());
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord" });
    expect((await session(f, "child")).skills).toEqual(["wprojects-direction"]);
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer" });
    const child = await session(f, "child");
    expect(child.skills).toEqual(["wprojects-direction"]); expect(child.tools.map((t: any) => t.name).sort()).toEqual([TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.spawn, TOOL_NAMES.send, TOOL_NAMES.report, TOOL_NAMES.restart, TOOL_NAMES.profiles, TOOL_NAMES.remember].sort());
    expect(child.instructions).toContain('"reviewer"');
    f.setMetadata("grandchild", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer" });
    const helper = await session(f, "grandchild");
    expect(helper.skills).toEqual(["wprojects-thread"]); expect(helper.tools.map((t: any) => t.name).sort()).toEqual([TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.profiles, TOOL_NAMES.remember].sort()); // no spawn, send, report, restart, fork
    // A helper moved under the coordinator keeps its spawn-time parentRole and never becomes a direction.
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer", parentRole: "direction", directionThreadId: "gone" });
    const moved = await session(f, "child");
    expect(moved.skills).toEqual(["wprojects-thread"]); expect(moved.tools.map((t: any) => t.name).sort()).toEqual([TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.profiles, TOOL_NAMES.remember].sort());
    // A coordinator-commissioned reviewer (parentRole widening, coordinator-commissioned-review) parses and is a helper, never a direction.
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer", parentRole: "reviewer", reviewFor: "dir" });
    expect((await session(f, "child")).skills).toEqual(["wprojects-thread"]);
    f.setMetadata("outside", { coordinator: true, projectChild: true, coordinatorThreadId: "coord", role: "coordinator" });
    expect((await session(f, "outside")).skills).toEqual([]);
    f.records.set("unrelated", makeThreadResponse({ id: "unrelated", projectId: "proj_test" }));
    f.setMetadata("unrelated", f.metadata.get("outside")!);
    expect((await session(f, "unrelated")).skills).toEqual([]);
  });
  it("withdraws child selection for forks, changed ancestry, disabled projects and replaced coordinators", async () => {
    const f = await enabledHost();
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "echo" });
    expect((await session(f, "child")).skills).toEqual(["wprojects-direction"]);
    f.records.get("child")!.sourceThreadId = "coord"; f.records.get("child")!.originKind = "fork";
    expect((await session(f, "child")).skills).toEqual([]);
    f.records.get("child")!.sourceThreadId = null; f.records.get("child")!.originKind = null;
    await f.reparented("child", "outside");
    expect((await session(f, "child")).skills).toEqual([]);
    const config = JSON.parse(await readFile(f.projectFile, "utf8")); config.coordinatorThreadId = "grandchild";
    await writeFile(f.projectFile, JSON.stringify(config));
    expect((await session(f, "coord")).skills).toEqual([]);
    expect((await session(f, "grandchild", false)).skills).toEqual(["wprojects-coordinator"]);
    await f.harness.behavior.runCli(["disable", "proj_test"]);
    const disabled = await session(f, "grandchild"); expect(disabled.skills).toEqual([]); expect(disabled.tools).toEqual([]);
  });
  // C5: a session rebuilt with an empty selection loses its tools until the next rebuild.
  const directionTools = [TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.spawn, TOOL_NAMES.send, TOOL_NAMES.report, TOOL_NAMES.restart, TOOL_NAMES.profiles, TOOL_NAMES.remember].sort();
  const names = (s: { tools: { name: string }[] }) => s.tools.map(t => t.name).sort();
  it("selects a direction from its metadata before any dispatch, as after a reload followed by /compact", async () => {
    const f = await enabledHost();
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer" });
    f.setMetadata("grandchild", { projectChild: true, coordinatorThreadId: "coord", parentRole: "direction" });
    const direction = await session(f, "child", false);
    expect(direction.skills).toEqual(["wprojects-direction"]); expect(names(direction)).toEqual(directionTools);
    expect((await session(f, "grandchild", false)).skills).toEqual(["wprojects-thread"]);
    f.setMetadata("outside", { projectChild: true, coordinatorThreadId: "other" });
    expect((await session(f, "outside", false)).tools).toEqual([]);
  });
  it("keeps the selection while a dispatch's prepare is in flight, fails or meets an unreadable brain", async () => {
    const f = await enabledHost();
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord" });
    expect(names(await session(f, "child"))).toEqual(directionTools);
    let release!: () => void; const gate = new Promise<void>(done => { release = done; });
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async ({ threadId }: { threadId: string }) => { await gate; return f.metadata.get(threadId) ?? {}; });
    const dispatch = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    const pending = dispatch(makeMessageDispatchHookContext({ thread: f.records.get("child")!, project: { id: "proj_test" } }));
    await new Promise(done => setTimeout(done, 20));
    expect(names(await session(f, "child", false))).toEqual(directionTools);
    release(); await pending;
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async () => { throw new Error("fetch failed"); });
    expect(names(await session(f, "child"))).toEqual(directionTools);
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async ({ threadId }: { threadId: string }) => f.metadata.get(threadId) ?? {});
    await writeFile(f.projectFile, "{");
    expect(names(await session(f, "child"))).toEqual(directionTools);
    expect((await session(f, "coord", false)).skills).toEqual(["wprojects-coordinator"]);
  });
  const helperTools = [TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.profiles, TOOL_NAMES.remember].sort();
  async function movedOut() {
    const f = await enabledHost();
    f.records.set("elsewhere", makeThreadResponse({ id: "elsewhere", projectId: "proj_test" }));
    f.setMetadata("grandchild", { projectChild: true, coordinatorThreadId: "coord", parentRole: "direction" });
    await f.reparented("grandchild", "elsewhere");
    return f;
  }
  it("gives a cold session the custom role pointer from the same metadata", async () => {
    const f = await enabledHost();
    const file = join(f.dir, "projects/proj_test/roles/reviewer.md");
    await writeFile(file, "CUSTOM_ROLE_BODY");
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer" });
    expect((await session(f, "child", false)).instructions).toContain(file);
    await rm(file); const { symlink } = await import("node:fs/promises"); await symlink(f.projectFile, file);
    const unsafe = await session(f, "child", false);
    expect(unsafe.instructions).toContain("Role context unavailable"); expect(unsafe.instructions).not.toContain(file);
  });
  it("keeps a proven non-member without tools while a later prepare is in flight or fails", async () => {
    const f = await movedOut();
    expect(names(await session(f, "grandchild", false))).toEqual(helperTools); // cold: listed from metadata only
    expect((await session(f, "grandchild")).tools).toEqual([]); // the dispatch proves it moved out
    let release!: () => void; const gate = new Promise<void>(done => { release = done; });
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async ({ threadId }: { threadId: string }) => { await gate; return f.metadata.get(threadId) ?? {}; });
    const dispatch = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    const pending = dispatch(makeMessageDispatchHookContext({ thread: f.records.get("grandchild")!, project: { id: "proj_test" } }));
    await new Promise(done => setTimeout(done, 20));
    expect((await session(f, "grandchild", false)).tools).toEqual([]);
    release(); await pending;
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async () => { throw new Error("fetch failed"); });
    expect((await session(f, "grandchild")).tools).toEqual([]);
  });
  it("does not let a superseded prepare overwrite the newer verdict", async () => {
    const f = await movedOut();
    expect((await session(f, "grandchild")).tools).toEqual([]);
    let hold = true, release!: () => void; const gate = new Promise<void>(done => { release = done; });
    f.harness.inspection.sdk.stub("threads.getPluginMetadata", async ({ threadId }: { threadId: string }) => { if (hold) await gate; return f.metadata.get(threadId) ?? {}; });
    const dispatch = f.harness.inspection.registrations.hooks["message.dispatch"]!;
    // A system row skips the hook's bounded resolved-mark read, so this prepare starts first.
    const older = dispatch({ ...makeMessageDispatchHookContext({ thread: { ...f.records.get("grandchild")! }, project: { id: "proj_test" } }), initiator: "system" } as any);
    await new Promise(done => setTimeout(done, 20));
    hold = false; await f.reparented("grandchild", "child");
    expect(names(await session(f, "grandchild"))).toEqual(helperTools);
    release(); await older; // the older prepare now sees a parent mismatch and would store null
    expect(names(await session(f, "grandchild", false))).toEqual(helperTools);
  });
  it("lists a moved-out helper's tools in a cold session but refuses every call", async () => {
    const f = await movedOut();
    expect(names(await session(f, "grandchild", false))).toEqual(helperTools);
    const context = { threadId: "grandchild", projectId: "proj_test" };
    const calls: [string, object][] = [[TOOL_NAMES.wake, { inMinutes: 5 }], [TOOL_NAMES.remember, { text: "probe" }], [TOOL_NAMES.profiles, {}]];
    for (const [tool, args] of calls) expect(JSON.parse(await f.harness.behavior.callAgentTool(tool, args, context) as string), tool).toMatchObject({ ok: false });
    // The CLI path reaches submitOutcome without the provider turn origin check: a moved-out helper stops at managed(), a member gets past it.
    const outcome = async () => JSON.stringify(await f.harness.behavior.runCli(["invoke", TOOL_NAMES.outcome, JSON.stringify({ action: "pause", summary: "probe" })], context));
    expect(await outcome()).toContain("Current unresolved managed caller required");
    await f.reparented("grandchild", "child");
    expect(await outcome()).not.toContain("Current unresolved managed caller required");
  });
  it("withdraws a retired coordinator while the edited project.json is unreadable and drops the fallback when it is gone", async () => {
    const f = await enabledHost();
    const config = JSON.parse(await readFile(f.projectFile, "utf8")); config.coordinatorThreadId = "child";
    await writeFile(f.projectFile, JSON.stringify(config));
    expect((await session(f, "coord")).skills).toEqual([]);
    await writeFile(f.projectFile, "{");
    expect((await session(f, "coord")).tools).toEqual([]);
    expect((await session(f, "child", false)).skills).toEqual(["wprojects-coordinator"]);
    await rm(f.projectFile);
    expect((await session(f, "coord")).tools).toEqual([]);
    expect((await session(f, "child", false)).tools).toEqual([]);
  });
  it("delivers a bounded custom role pointer through configure and refreshes unsafe files without chat prefixes", async () => {
    const f = await enabledHost();
    const file = join(f.dir, "projects/proj_test/roles/reviewer.md");
    await writeFile(file, "CUSTOM_ROLE_BODY".repeat(1500));
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "reviewer" });
    const child = await session(f, "child");
    expect(child.skills).toEqual(["wprojects-direction"]); expect(child.instructions).toContain(file);
    expect(child.instructions!.length).toBeLessThanOrEqual(4096); expect(child.instructions).toContain("32,000");
    await writeFile(file, "x".repeat(32001));
    const invalid = await session(f, "child"); expect(invalid.skills).toEqual(["wprojects-direction"]);
    expect(invalid.instructions).toContain("Role context unavailable");
    await rm(file); const { symlink } = await import("node:fs/promises"); await symlink(f.projectFile, file);
    const unsafe = await session(f, "child"); expect(unsafe.skills).toEqual(["wprojects-direction"]);
    expect(unsafe.instructions).not.toContain(file);
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "Review the full change" });
    const free = await session(f, "child"); expect(free.skills).toEqual(["wprojects-direction"]);
    expect(free.instructions).toContain('"Review the full change"'); expect(free.instructions).not.toContain("roles/");
  });
});

it('loads both lifecycle pages into the membership graph',async()=>{
  const f=await host();
  f.harness.inspection.sdk.stub('threads.list',async ({archived,offset}:any)=>offset?[]:archived?[makeThreadResponse({id:'archived',projectId:'proj_test',parentThreadId:'coord',archivedAt:123})]:[makeThreadResponse({id:'active',projectId:'proj_test',parentThreadId:'coord'})]);
  const adapter=createServerAdapter(f.bb),graph=await adapter.threadGraph('proj_test');
  expect(graph.map(x=>x.id).sort()).toEqual(['active','archived']);
  // The graph is the thread index: later calls list nothing, and host thread events keep it current.
  const lists=f.harness.inspection.sdk.callsTo('threads.list').length;
  await f.harness.behavior.emitThreadEvent('thread.archived',{thread:makeThreadResponse({id:'active',projectId:'proj_test',parentThreadId:'coord',archivedAt:456,updatedAt:Date.now()})});
  expect(((await adapter.threadGraph('proj_test')).find(x=>x.id==='active') as {archivedAt?:number|null}|undefined)?.archivedAt).toBe(456);
  expect(f.harness.inspection.sdk.callsTo('threads.list')).toHaveLength(lists);
});

it('unarchives before restoring a destroyed environment and refuses unsupported restore',async()=>{
  const f=await host();let archived=true;const steps:string[]=[];
  f.harness.inspection.sdk.stub('threads.get',async()=>makeThreadResponse({id:'child',projectId:'proj_test',environmentId:'env',archivedAt:archived?123:null,canRestoreEnvironment:true}));
  f.harness.inspection.sdk.stub('threads.unarchive',async()=>{steps.push('unarchive');archived=false;return {ok:true}});
  f.harness.inspection.sdk.stub('environments.get',async()=>({status:'destroyed'}));
  f.harness.inspection.sdk.stub('threads.restoreEnvironment',async()=>{steps.push('restore');return makeThreadResponse({id:'child'})});
  await createServerAdapter(f.bb).prepareReopen('child');expect(steps).toEqual(['unarchive','restore']);
  f.harness.inspection.sdk.stub('threads.get',async()=>makeThreadResponse({id:'child',projectId:'proj_test',environmentId:'env',canRestoreEnvironment:false}));
  await expect(createServerAdapter(f.bb).prepareReopen('child')).rejects.toThrow('cannot be restored');
});

it('reopens an archived thread with no environment without attempting restoration',async()=>{
  const f=await host();let archived=true;
  f.harness.inspection.sdk.stub('threads.get',async()=>makeThreadResponse({id:'child',projectId:'proj_test',environmentId:null,archivedAt:archived?123:null,canRestoreEnvironment:false}));
  f.harness.inspection.sdk.stub('threads.unarchive',async()=>{archived=false;return {ok:true}});
  await expect(createServerAdapter(f.bb).prepareReopen('child')).resolves.toBeUndefined();
  expect(f.harness.inspection.sdk.callsTo('threads.restoreEnvironment')).toHaveLength(0);
});

it("reads coordinator settings from the native execution choice and refuses stale edits", async () => {
  const f = await host(); await registerServer(f.bb);
  await f.harness.behavior.runCli(["enable", "proj_test"]);
  await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
  const native = await (f.harness.behavior as any).callRpc("coordinatorExecution", { projectId: "proj_test" });
  expect(native).toMatchObject({ model: "cheap", effort: "low", permissionMode: "full" });
  expect(native).not.toHaveProperty("contextCap");
  await expect((f.harness.behavior as any).callRpc("setCoordinatorExecution", { projectId: "proj_test", base: { ...native, effort: "high" }, model: "cheap", effort: "low" })).rejects.toThrow(/changed/i);
});

it("CLI state reports current native coordinator execution separately from its seed", async () => {
  const f = await enabledHost();
  f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "native-model", reasoningLevel: "high", permissionMode: "full", serviceTier: "default", source: "client/turn/requested" }));
  const result = await f.harness.behavior.runCli(["state", "proj_test"]);
  expect(result.exitCode).toBe(0);
  const state = JSON.parse(result.stdout!);
  expect(state.coordinatorExecution).toMatchObject({ model: "native-model", effort: "high" });
});

it("registered pack tool refuses a preset-shaped selection and names the pack argument", async () => {
  const f = await enabledHost();
  // The registered schema is strict: the host refuses a preset-shaped call before the handler and names `pack`.
  await expect(f.harness.behavior.callAgentTool(TOOL_NAMES.applyPack, {preset:"Default"}, {threadId:"coord",projectId:"proj_test"})).rejects.toThrow(/pack: .*Unrecognized key: "preset"/s);
});

it("saves coordinator effort through native update and confirms its readback", async () => {
  const f = await enabledHost(); let effort = 'low';
  f.records.set('coord', {...f.records.get('coord')!, providerId:'codex'});
  f.harness.inspection.sdk.stub('threads.defaultExecutionOptions', async () => ({model:'cheap',reasoningLevel:effort,permissionMode:'full',serviceTier:'default',source:'client/turn/requested'}));
  f.harness.inspection.sdk.stub('threads.update', async (args: any) => { if (args.reasoningLevel !== undefined) effort = args.reasoningLevel; return f.records.get('coord')!; });
  f.harness.inspection.sdk.stub('providers.list', async () => [{id:'codex',available:true,capabilities:{permissionModes:['full']},serviceTiers:[{id:'default',label:'Default'}]}] as any);
  f.harness.inspection.sdk.stub('providers.models', async () => ({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models:[{model:'cheap',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]}]}) as any);
  const base = await f.harness.behavior.callRpc('coordinatorExecution',{projectId:'proj_test'}) as any;
  const saved = await f.harness.behavior.callRpc('setCoordinatorExecution',{projectId:'proj_test',base,model:'cheap',effort:'high'});
  expect(saved).toMatchObject({model:'cheap',effort:'high'});
  expect(f.harness.inspection.sdk.callsTo('threads.update')).toContainEqual([expect.objectContaining({threadId:'coord',model:'cheap',reasoningLevel:'high'})]);
});

it('refuses coordinator settings edits while replacement is pending', async () => {
  const f = await enabledHost();
  const base = await f.harness.behavior.callRpc('coordinatorExecution',{projectId:'proj_test'}) as any;
  await f.bb.storage.kv.set('coordinator-transition:proj_test',{oldId:'coord'});
  await expect(f.harness.behavior.callRpc('setCoordinatorExecution',{projectId:'proj_test',base,model:'cheap',effort:'high'})).rejects.toThrow(/transition pending/);
  expect(f.harness.inspection.sdk.callsTo('threads.update').filter(([args]: any) => 'model' in args)).toHaveLength(0);
});

it('reports a mismatch rather than claiming success when native readback stays stale', async () => {
  const f = await enabledHost(); f.records.set('coord', {...f.records.get('coord')!,providerId:'codex'});
  f.harness.inspection.sdk.stub('threads.defaultExecutionOptions', async () => ({model:'cheap',reasoningLevel:'low',permissionMode:'full',serviceTier:'default',source:'client/turn/requested'}));
  f.harness.inspection.sdk.stub('threads.update', async () => f.records.get('coord')!);
  f.harness.inspection.sdk.stub('providers.list', async () => [{id:'codex',available:true,capabilities:{permissionModes:['full']},serviceTiers:[{id:'default',label:'Default'}]}] as any);
  f.harness.inspection.sdk.stub('providers.models', async () => ({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models:[{model:'cheap',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]}]}) as any);
  const base = await f.harness.behavior.callRpc('coordinatorExecution',{projectId:'proj_test'}) as any;
  await expect(f.harness.behavior.callRpc('setCoordinatorExecution',{projectId:'proj_test',base,model:'cheap',effort:'high'})).rejects.toThrow(/readback mismatch/i);
});


it('accepts an effort-only readback difference for an ACP model whose efforts bb has not discovered (any-harness-coordinator D3)', async () => {
  for (const recorded of ['low', null]) {
    const f = await enabledHost(); f.records.set('coord', {...f.records.get('coord')!,providerId:'acp-fx'});
    f.harness.inspection.sdk.stub('threads.defaultExecutionOptions', async () => ({model:'undisc',reasoningLevel:recorded,permissionMode:'full',source:'client/turn/requested'}));
    f.harness.inspection.sdk.stub('threads.update', async () => f.records.get('coord')!);
    f.harness.inspection.sdk.stub('providers.list', async () => [{id:'acp-fx',family:'acp',available:true,capabilities:{permissionModes:['accept-edits','full']},reasoningLevels:[{id:'low'},{id:'medium'},{id:'high'}]}] as any);
    f.harness.inspection.sdk.stub('providers.models', async () => ({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models:[{model:'undisc',reasoningDiscovery:'unknown',defaultReasoningEffort:'medium',supportedReasoningEfforts:[]}]}) as any);
    const base = recorded ? await f.harness.behavior.callRpc('coordinatorExecution',{projectId:'proj_test'}) as any : {providerId:'acp-fx',model:'undisc',effort:'high',permissionMode:'full'};
    if (!recorded) { const config = JSON.parse(await readFile(f.projectFile,'utf8')); config.coordinator = {providerId:'acp-fx',model:'undisc',effort:'high',permissionMode:'full'}; await writeFile(f.projectFile,JSON.stringify(config)); }
    const saved = await f.harness.behavior.callRpc('setCoordinatorExecution',{projectId:'proj_test',base,model:'undisc',effort:'high'});
    expect(saved).toMatchObject({providerId:'acp-fx',model:'undisc',effort:recorded ?? 'high'});
  }
});

it('accepts a Project chat on an ACP model bb lists only as selected (selectedOnlyModels, any-harness-coordinator D1)', async () => {
  const f = await enabledHost();
  f.harness.inspection.sdk.stub('providers.list', async () => [{id:'acp-fx',family:'acp',available:true,capabilities:{permissionModes:['accept-edits','full']},reasoningLevels:[{id:'low'},{id:'medium'}]}] as any);
  f.harness.inspection.sdk.stub('providers.models', async () => ({permissionCeiling:'full',providers:[],modelLoadError:null,models:[],
    selectedOnlyModels:[{model:'custom:pool:opus',reasoningDiscovery:'unknown',defaultReasoningEffort:'medium',supportedReasoningEfforts:[]}]}) as any);
  const providers = await f.harness.behavior.callRpc('catalog',{projectId:'proj_test'}) as any;
  expect(() => validateExecution({providerId:'acp-fx',model:'custom:pool:opus',effort:'medium',permissionMode:'full'},providers)).not.toThrow();
});

it('keeps an ACP Project chat readable after it moves between undiscovered models with no recorded effort, and still fails a model mismatch (D3)', async () => {
  const f = await enabledHost(); f.records.set('coord', {...f.records.get('coord')!,providerId:'acp-fx'});
  let model = 'm1', ignored: string | null = null;
  f.harness.inspection.sdk.stub('threads.defaultExecutionOptions', async () => ({model,reasoningLevel:null,permissionMode:'full',source:'client/turn/requested'}));
  f.harness.inspection.sdk.stub('threads.update', async (input: any) => { model = ignored ?? input.model ?? model; return f.records.get('coord')!; });
  f.harness.inspection.sdk.stub('providers.list', async () => [{id:'acp-fx',family:'acp',available:true,capabilities:{permissionModes:['accept-edits','full']},reasoningLevels:[{id:'low'},{id:'medium'},{id:'high'}]}] as any);
  f.harness.inspection.sdk.stub('providers.models', async () => ({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,
    models:['m1','m2','m3'].map(m=>({model:m,reasoningDiscovery:'unknown',defaultReasoningEffort:'medium',supportedReasoningEfforts:[]}))}) as any);
  const config = JSON.parse(await readFile(f.projectFile,'utf8')); config.coordinator = {providerId:'acp-fx',model:'m1',effort:'medium',permissionMode:'full'}; await writeFile(f.projectFile,JSON.stringify(config));
  const base = await f.harness.behavior.callRpc('coordinatorExecution',{projectId:'proj_test'}) as any;
  expect(base).toMatchObject({model:'m1',effort:'medium'});
  await f.harness.behavior.callRpc('setCoordinatorExecution',{projectId:'proj_test',base,model:'m2',effort:'high'});
  const after = await f.harness.behavior.callRpc('coordinatorExecution',{projectId:'proj_test'}) as any;
  expect(after).toMatchObject({providerId:'acp-fx',model:'m2',effort:'high'});
  ignored = 'm2'; // bb keeps the old model
  await expect(f.harness.behavior.callRpc('setCoordinatorExecution',{projectId:'proj_test',base:after,model:'m3',effort:'low'})).rejects.toThrow(/readback mismatch/);
});

it("heals labels on start and after external coordinator edits", async () => {
  const f = await host();
  f.records.set("former", makeThreadResponse({ id: "former", projectId: "proj_test", environmentId: "env" }));
  const brain = new BrainStore(f.dir, createServerAdapter(f.bb)); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config); brain.dispose();
  f.setMetadata("former", { coordinator: true });
  await registerServer(f.bb);
  await vi.waitFor(() => { expect(f.metadata.get("coord")?.coordinator).toBe(true); expect(f.metadata.get("former")?.coordinator).toBeUndefined(); });
  config.coordinatorThreadId = "former";
  await writeFile(join(f.dir, "projects/proj_test/project.json"), JSON.stringify(config));
  await vi.waitFor(() => { expect(f.metadata.get("former")?.coordinator).toBe(true); expect(f.metadata.get("coord")?.coordinator).toBeUndefined(); });
  const state = await f.harness.behavior.callRpc("projectState", { projectId: "proj_test" });
  expect(state).toMatchObject({ coordinatorThreadId: "former", coordinatorStatus: "ready" });
});


it("reports metadata reconciliation failure without blocking the project state", async () => {
  const f = await host();
  f.records.set("plain", makeThreadResponse({id:"plain",projectId:"proj_test"}));
  const brain = new BrainStore(f.dir, createServerAdapter(f.bb)); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config); brain.dispose();
  f.harness.inspection.sdk.stub("threads.experimental_listPluginMetadata", async ({threadIds}: {threadIds:string[]}) => { if(threadIds.includes("plain"))throw new Error("unavailable");return {threads:threadIds.map(threadId=>({threadId,metadata:f.metadata.get(threadId) ?? {}}))}; });
  // Unreadable everywhere: a single read would otherwise fill the thread index and serve the batch.
  f.harness.inspection.sdk.stub("threads.getPluginMetadata", async ({threadId}: {threadId:string}) => { if(threadId==="plain")throw new Error("unavailable");return f.metadata.get(threadId) ?? {}; });
  await registerServer(f.bb);
  await vi.waitFor(async () => {
    const state = await f.harness.behavior.callRpc("projectState", { projectId: "proj_test" }) as any;
    expect(state.coordinatorStatus).toBe("ready");
    expect(state.configurationNotices).toContain("Coordinator label reconciliation unavailable");
    expect(state.configurationErrors).toEqual([]);
  });
});

it('returns unavailable for a failed coordinator lookup instead of missing', async () => {
  const f=await host(); const brain=new BrainStore(f.dir,createServerAdapter(f.bb)); await brain.init();
  await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
  const config=await brain.read('proj_test'); config.coordinatorThreadId='coord'; await brain.save(config); brain.dispose();
  f.harness.inspection.sdk.stub('threads.get',async()=>{throw new Error('transport unavailable');});
  await registerServer(f.bb);
  const state=await f.harness.behavior.callRpc('projectState',{projectId:'proj_test'}) as any;
  expect(state.coordinatorStatus).toBe('unavailable'); expect(state.message).not.toContain('not found');
});

it('does not block state and coalesces reconciliation while metadata is slow', async () => {
  const f=await host(); f.records.set('plain',makeThreadResponse({id:'plain',projectId:'proj_test'}));
  const brain=new BrainStore(f.dir,createServerAdapter(f.bb)); await brain.init();
  await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
  const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);brain.dispose();
  let release!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});
  f.harness.inspection.sdk.stub('threads.experimental_listPluginMetadata',async({threadIds}: {threadIds:string[]})=>{if(threadIds.includes('plain'))await barrier;return {threads:threadIds.map(threadId=>({threadId,metadata:f.metadata.get(threadId) ?? {}}))};});
  await registerServer(f.bb);
  try {
    await vi.waitFor(()=>expect(f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata').filter(([args]:any)=>args.threadIds.includes('plain'))).toHaveLength(1));
    const states=await Promise.all(Array.from({length:5},()=>f.harness.behavior.callRpc('projectState',{projectId:'proj_test'})));
    expect(states.every((state:any)=>state.coordinatorStatus==='ready')).toBe(true);
    expect(f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata').filter(([args]:any)=>args.threadIds.includes('plain'))).toHaveLength(1);
  } finally {release();}
});

it('backs off failed scans and retries on a stale state read', async () => {
  const f=await host(); f.records.set('plain',makeThreadResponse({id:'plain',projectId:'proj_test'}));
  const brain=new BrainStore(f.dir,createServerAdapter(f.bb));await brain.init();
  await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
  const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);brain.dispose();
  let now=1000000;const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  f.harness.inspection.sdk.stub('threads.experimental_listPluginMetadata',async({threadIds}: {threadIds:string[]})=>{if(threadIds.includes('plain'))throw Error('unavailable');return {threads:threadIds.map(threadId=>({threadId,metadata:f.metadata.get(threadId) ?? {}}))};});
  f.harness.inspection.sdk.stub('threads.getPluginMetadata',async({threadId}: {threadId:string})=>{if(threadId==='plain')throw Error('unavailable');return f.metadata.get(threadId) ?? {};});
  try {
    await registerServer(f.bb);
    await vi.waitFor(async()=>{const state=await f.harness.behavior.callRpc('projectState',{projectId:'proj_test'}) as any;expect(state.configurationNotices).toHaveLength(1);});
    const before=f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata').filter(([args]:any)=>args.threadIds.includes('plain')).length;
    await Promise.all(Array.from({length:3},()=>f.harness.behavior.callRpc('projectState',{projectId:'proj_test'})));
    expect(f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata').filter(([args]:any)=>args.threadIds.includes('plain'))).toHaveLength(before);
    now+=30001;
    await f.harness.behavior.callRpc('projectState',{projectId:'proj_test'});
    await vi.waitFor(()=>expect(f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata').filter(([args]:any)=>args.threadIds.includes('plain')).length).toBeGreaterThan(before));
  } finally {clock.mockRestore();}
});

it('reads lightweight coordinator identity for enabled, disabled and absent threads', async () => {
  const f=await enabledHost();
  expect(await f.harness.behavior.callRpc('coordinatorIdentity',{threadId:'coord'})).toEqual({isCoordinator:true});
  expect(await f.harness.behavior.callRpc('coordinatorIdentity',{threadId:'child'})).toEqual({isCoordinator:false});
  expect(await f.harness.behavior.callRpc('coordinatorIdentity',{threadId:'absent'})).toEqual({isCoordinator:false});
  expect((await f.harness.behavior.runCli(['disable','proj_test'])).exitCode).toBe(0);
  expect(await f.harness.behavior.callRpc('coordinatorIdentity',{threadId:'coord'})).toEqual({isCoordinator:false});
});

it('returns expected missing-project and disabled-task RPC refusals', async () => {
  const f = await host(); await registerServer(f.bb);
  await expect(f.harness.behavior.callRpc('project',{projectId:'proj_deleted'})).rejects.toMatchObject({code:'not_found'});
  f.records.set('thr_child',makeThreadResponse({id:'thr_child',projectId:'proj_test',parentThreadId:'coord'}));
  await expect(f.harness.behavior.callRpc('taskGate',{threadId:'thr_child'})).rejects.toMatchObject({code:'forbidden'});
});

it('keeps unexpected project lookup failures visible as handler errors', async () => {
  const f = await host(); await registerServer(f.bb);
  f.harness.inspection.sdk.stub('projects.list',async()=>{throw Error('transport unavailable');});
  await expect(f.harness.behavior.callRpc('project',{projectId:'proj_test'})).rejects.toMatchObject({code:'handler_error'});
});


it('refuses queued reads during disposal without turning unload into a crash', async () => {
  const f = await host(); await registerServer(f.bb);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.fn(async () => { await barrier; return []; });
  f.harness.inspection.sdk.stub('projects.list',lookup);
  // `roster` is an unqueued read (it must not wait behind mutations), so a queued call here is `setup`.
  const first = f.harness.behavior.callRpc('setup',{projectId:'proj_test'}).catch(e=>e);
  await vi.waitFor(()=>expect(lookup).toHaveBeenCalled());
  const queued = f.harness.behavior.callRpc('setup',{projectId:'proj_test'}).catch(e=>e);
  const dispose = vi.spyOn(Protocol.prototype,'dispose');
  const disposing = f.harness.lifecycle.dispose();
  try { await vi.waitFor(()=>expect(dispose).toHaveBeenCalled()); }
  finally { release(); dispose.mockRestore(); }
  expect(await first).toMatchObject({code:'not_found'}); // the in-flight call finishes normally: the stubbed listing is empty
  expect(await queued).toMatchObject({code:'conflict'});
  await disposing;
});

it('disposes protocol and brain even when host logging throws on every disposal phase',async()=>{
 const f=await host();await registerServer(f.bb);
 const protocol=vi.spyOn(Protocol.prototype,'dispose'),brain=vi.spyOn(BrainStore.prototype,'dispose');
 const original=f.bb.log.info.bind(f.bb.log);
 const log=vi.spyOn(f.bb.log,'info').mockImplementation((...args)=>{
  if(String(args[0]).startsWith('wprojects-dispose '))throw Error('host logger unavailable');
  return original(...args);
 });
 try{await f.harness.lifecycle.dispose();expect(protocol).toHaveBeenCalled();expect(brain).toHaveBeenCalled();}
 finally{log.mockRestore();protocol.mockRestore();brain.mockRestore();}
});


it('returns lifecycle conflict when an unqueued read resumes on a retired SDK handle', async () => {
  const f = await host(); await registerServer(f.bb);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.fn(async () => { await barrier; return f.records.get('coord')!; });
  f.harness.inspection.sdk.stub('threads.get',lookup);
  // cardTarget reads two identities; the second one runs after the handle is retired.
  const read = f.harness.behavior.callRpc('cardTarget',{threadId:'coord',targetId:'thr_other'}).catch(e=>e);
  await vi.waitFor(()=>expect(lookup).toHaveBeenCalled());
  await f.harness.lifecycle.dispose(); release();
  expect(await read).toMatchObject({code:'conflict'});
});


it('collapses a burst of state-change signals to a leading and one trailing publish per project', async () => {
  vi.useFakeTimers();
  try {
    const f = await host();
    const publish = vi.spyOn(f.bb.realtime, 'publish');
    const adapter = createServerAdapter(f.bb);
    for (let i = 0; i < 5; i++) adapter.publishStateChanged('proj_test');
    adapter.publishStateChanged('proj_other');
    expect(publish.mock.calls.map(c => (c[1] as any).projectId)).toEqual(['proj_test', 'proj_other']);
    await vi.advanceTimersByTimeAsync(250);
    expect(publish.mock.calls.map(c => (c[1] as any).projectId)).toEqual(['proj_test', 'proj_other', 'proj_test']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(3); // the trailing signal opened a window that closes quietly
    adapter.publishStateChanged('proj_test');
    expect(publish).toHaveBeenCalledTimes(4); // a new quiet period publishes at once
  } finally { vi.useRealTimers(); }
});

it('keeps unrelated errors during closing visible as handler errors', async () => {
  const f = await host(); await registerServer(f.bb);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.fn(async () => { await barrier; throw Error('foreign transport failure'); });
  f.harness.inspection.sdk.stub('threads.get',lookup);
  const read = f.harness.behavior.callRpc('state',{threadId:'coord'}).catch(e=>e);
  await vi.waitFor(()=>expect(lookup).toHaveBeenCalled());
  await f.harness.lifecycle.dispose(); release();
  expect(await read).toMatchObject({code:'handler_error',message:expect.stringContaining('foreign transport failure')});
});

it('drops undefined result properties inside the RPC wrapper (host answers them with non_json_result)', async () => {
  const f = await host(); const a = createServerAdapter(f.bb);
  const handlers = Object.fromEntries(Object.keys(rpcContract).map(name => [name, name === 'taskGates' ? async () => ({ gates: { thr_a: { projectId: 'p', coordinatorId: '', threadId: 'thr_a', resolved: false, pending: false, notice: undefined } }, errors: [], families: {thr_a:['thr_a']} }) : async () => { throw Error('unused'); }])) as any;
  a.registerRpc(handlers);
  const out: any = await f.harness.behavior.callRpc('taskGates', { threadIds: ['thr_a'] });
  expect('notice' in out.gates.thr_a).toBe(false);
});

it('answers a refused resolve with a conflict carrying its reason, not a handler error', async () => {
  const f = await host(); await registerServer(f.bb);
  f.records.set('thr_busy', makeThreadResponse({ id: 'thr_busy', projectId: 'proj_test', status: 'active', environmentId: 'env' }));
  await expect(f.harness.behavior.callRpc('setResolved', { threadId: 'thr_busy', resolved: true }))
    .rejects.toMatchObject({ code: 'conflict', message: 'Finish current work or answer the request before resolving.' });
});

it('keeps stale-handle messages outside closing visible as handler errors', async () => {
  const f = await host(); await registerServer(f.bb);
  f.harness.inspection.sdk.stub('projects.list',async()=>{throw Error('plugin "wprojects" used a stale API handle — unexpected while active');});
  await expect(f.harness.behavior.callRpc('project',{projectId:'proj_test'})).rejects.toMatchObject({code:'handler_error'});
});

it('returns not_found when a mutation targets a missing thread', async () => {
  const f = await host(); await registerServer(f.bb);
  await expect(f.harness.behavior.callRpc('setPaused',{threadId:'thr_absent',paused:true})).rejects.toMatchObject({code:'not_found'});
});

it('batches detail reads for project descendants and falls back to spawn metadata', async () => {
  const f = await host();
  f.records.set('thr_a',makeThreadResponse({id:'thr_a',projectId:'proj_test',parentThreadId:'coord',environmentId:'env'}));
  f.records.set('thr_b',makeThreadResponse({id:'thr_b',projectId:'proj_test',parentThreadId:'coord',environmentId:'env'}));
  f.setMetadata('thr_a',{model:'old',effort:'old',coordinatorThreadId:'coord'});
  f.setMetadata('thr_b',{model:'fallback',effort:'medium',coordinatorThreadId:'coord'});
  await registerServer(f.bb);
  await f.harness.behavior.runCli(['enable','proj_test']);
  await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
  f.harness.inspection.sdk.stub('threads.defaultExecutionOptions',async ({threadId}:any) => {
    if (threadId === 'thr_b') throw Error('unavailable');
    return {model:'current',reasoningLevel:'high',permissionMode:'full',source:'client/thread/start'};
  });
  const result=await f.harness.behavior.callRpc('threadDetails',{threadIds:['thr_a','thr_b']}) as any;
  expect(result.details.thr_a).toMatchObject({model:'current',effort:'high'});
  expect(result.details.thr_b).toMatchObject({model:'fallback',effort:'medium'});
});

it('audits a native promote confirmation with its interaction id and unknown responder', async () => {
  const f = await host();
  let issued: any;
  f.harness.inspection.sdk.stub('threads.interactions.list', async () => {
    const request = f.harness.inspection.pendingInteractions[0]!;
    issued = { id: request.id, origin: { kind: 'plugin', pluginId: 'wprojects', rendererId: request.rendererId }, payload: { kind: 'plugin', data: request.payload, title: request.title } };
    return [issued];
  });
  f.harness.inspection.sdk.stub('threads.interactions.get', async () => issued);
  const row = { id: 'quick', name: 'Quick', recommendedUse: '', providerId: 'codex', model: 'cheap', effort: { min: 'low', default: 'low', max: 'low' }, permissionMode: 'full' as const, enabled: true, fallback: [], autoFallback: false, explicitOnly: false };
  const pending = serverRuntime(f.bb).confirmProfilePromotion('coord', 'proj_test', { outcome: 'needs-confirmation', id: 'quick', globalHash: 'a', forkHash: 'b', diff: [], global: row, fork: row });
  await vi.waitFor(() => expect(f.harness.inspection.pendingInteractions).toHaveLength(1));
  const id = f.harness.inspection.pendingInteractions[0]!.id;
  f.harness.behavior.submitInteraction(id, { confirmed: true, interactionId: id });
  expect(await pending).toEqual({ confirmed: true, interactionId: id });
  const audit = JSON.parse((await readFile(join(f.dir, 'profile-promote-audit.jsonl'), 'utf8')).trim());
  expect(audit).toMatchObject({ interactionId: id, responder: 'unknown', outcome: 'confirmed', projectId: 'proj_test', profileId: 'quick' });
  expect(Number.isNaN(Date.parse(audit.time))).toBe(false);
});

it('startup remains available with a damaged promotion receipt', async () => {
  const f = await host(); await writeFile(join(f.dir, 'profile-promote-pending.json'), '{');
  await expect(registerServer(f.bb)).resolves.toBeUndefined();
  const result = await f.harness.behavior.runCli(['profiles', '--global', 'list'], callingContext);
  expect(result.exitCode).toBe(2);
});

it('project navigation bypasses an unrelated serialized roster read',async()=>{
  const f=await host();await registerServer(f.bb);
  let release!:()=>void;let calls=0;
  const barrier=new Promise<void>(resolve=>{release=resolve;});
  f.harness.inspection.sdk.stub('projects.list',async()=>{if(++calls===1)await barrier;return [];});
  const roster=f.harness.behavior.callRpc('roster',{});
  await vi.waitFor(()=>expect(calls).toBe(1));
  try { await expect(f.harness.behavior.callRpc('project',{projectId:'proj_deleted'})).rejects.toMatchObject({code:'not_found'}); }
  finally {release();await roster;}
});


describe("native child notice (leaf)", () => {
  const leaf = { projectId: "proj_test", coordinatorThreadId: "coord", directionThreadId: "dir", title: "Leaf", prompt: "Echo", providerId: "codex", model: "cheap", effort: "low", metadata: { projectChild: true, parentRole: "direction" as const } };

  it("asks for the stock parent notice for a leaf only", () => {
    expect(buildChildSpawn(leaf, "host")).toMatchObject({ parentThreadId: "dir", parentNotifications: "auto" });
    const { directionThreadId: _direction, ...direction } = leaf;
    expect(buildChildSpawn(direction, "host")).toMatchObject({ parentThreadId: "coord", parentNotifications: "off" });
  });

  it("keeps a leaf on the automatic notice at adoption, and still forces a direction off", async () => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    const updates: any[] = [];
    f.harness.inspection.sdk.stub("threads.update", async (args: any) => { updates.push(args); return f.records.get(args.threadId); });
    f.records.set("leaf", { ...f.records.get("coord")!, id: "leaf", parentThreadId: "dir", parentNotifications: "auto" } as any);
    f.setMetadata("leaf", { projectChild: true, coordinatorThreadId: "coord", parentRole: "direction" });
    expect(await adapter.usesNativeChildNotice!("leaf")).toBe(true);
    expect(await adapter.ensureOutcomePolicy("leaf")).toBe(true);
    expect(updates).toEqual([]);
    f.records.set("dir", { ...f.records.get("coord")!, id: "dir", parentThreadId: "coord", parentNotifications: "auto" } as any);
    f.setMetadata("dir", { projectChild: true, coordinatorThreadId: "coord" });
    expect(await adapter.usesNativeChildNotice!("dir")).toBe(false);
    await adapter.ensureOutcomePolicy("dir").catch(() => {});
    expect(updates).toContainEqual({ threadId: "dir", parentNotifications: "off" });
  });
});

describe("explicit spawn default tier", () => {
  it("includes readback mismatch in the warning and spawn failure message", async () => {
    const f = await host(), adapter = createServerAdapter(f.bb);
    const warn = vi.spyOn(f.bb.log, "warn");
    f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
    f.harness.inspection.sdk.stub("threads.spawn", async () => ({id:"child"}));
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({model:"cheap", reasoningLevel:"low", permissionMode:"full", serviceTier:"wrong", source:"client/thread/start"}));
    await expect(adapter.spawnChild({projectId:"proj_test", coordinatorThreadId:"coord", title:"Child", prompt:"Echo", providerId:"codex", model:"cheap", effort:"low", metadata:{}})).rejects.toMatchObject({createdThreadId:"child", message:expect.stringContaining("Service tier readback mismatch")});
    expect(warn).toHaveBeenCalledWith("WProjects failed spawn created child child; stopped=true; cause=Service tier readback mismatch: requested \"default\", actual \"wrong\"");
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{threadId:"child"}]]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  });
  it("withholds a credential-bearing readback error from the warning and thrown message", async () => {
    const f = await host(), adapter = createServerAdapter(f.bb);
    const warn = vi.spyOn(f.bb.log, "warn");
    f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
    f.harness.inspection.sdk.stub("threads.spawn", async () => ({id:"child"}));
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => { throw new Error("refresh_token=fixture-value\nstack must not leak"); });
    await expect(adapter.spawnChild({projectId:"proj_test", coordinatorThreadId:"coord", title:"Child", prompt:"Echo", providerId:"codex", model:"cheap", effort:"low", metadata:{}})).rejects.toMatchObject({createdThreadId:"child", message:"Spawn failure message withheld (possible credentials)"});
    expect(warn).toHaveBeenCalledWith("WProjects failed spawn created child child; stopped=true; cause=Spawn failure message withheld (possible credentials)");
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toEqual([[{threadId:"child"}]]);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  });
  it.each([undefined, "fast"])("passes and verifies child tier %s despite remembered fast", async (serviceTier) => {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
    let actual = "fast";
    f.harness.inspection.sdk.stub("threads.spawn", async (args: any) => {
      actual = args.serviceTier ?? "fast";
      return {id:"child"};
    });
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({model:"cheap",reasoningLevel:"low",permissionMode:"full",serviceTier:actual,source:"client/thread/start"}));
    const args = {projectId:"proj_test", coordinatorThreadId:"coord", title:"Child", prompt:"Echo", providerId:"codex", model:"cheap", effort:"low",serviceTier,metadata:{projectChild:true}};
    await expect(adapter.spawnChild(args)).resolves.toMatchObject({serviceTier:serviceTier ?? "default"});
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({model:"cheap",reasoningLevel:"low",permissionMode:"full",serviceTier:"wrong",source:"client/thread/start"}));
    await expect(adapter.spawnChild(args)).rejects.toMatchObject({createdThreadId:"child"});
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toContainEqual([{threadId:"child"}]);
  });
  it.each([undefined, "fast"])("passes and verifies coordinator tier %s despite remembered fast", async (serviceTier) => {
    const f = await host();
    f.harness.inspection.sdk.stub("projects.get", async () => ({sources:[{hostId:"host",isDefault:true}]}));
    let actual = "fast";
    f.harness.inspection.sdk.stub("threads.spawn", async (args: any) => {actual=args.serviceTier ?? "fast";return {id:"new-coord"};});
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({model:"cheap",reasoningLevel:"low",permissionMode:"full",serviceTier:actual,source:"client/thread/start"}));
    const config = {projectId:"proj_test",coordinator:{providerId:"codex",model:"cheap",effort:"low",permissionMode:"full",serviceTier}} as ProjectConfig;
    await expect(serverRuntime(f.bb).createCoordinator(config,"Wait")).resolves.toBe("new-coord");
    expect(actual).toBe(serviceTier ?? "default");
    f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({model:"cheap",reasoningLevel:"low",permissionMode:"full",serviceTier:"wrong",source:"client/thread/start"}));
    await expect(serverRuntime(f.bb).createCoordinator(config,"Wait")).rejects.toThrow("tier readback mismatch");
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toContainEqual([{threadId:"new-coord"}]);
  });
});


it("preserves child and coordinator spawning for providers without tiers", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb);
  f.harness.inspection.sdk.stub("providers.list", async () => [{id:"tierless"}] as any);
  f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
  f.harness.inspection.sdk.stub("projects.get", async () => ({sources:[{hostId:"host",isDefault:true}]}));
  f.harness.inspection.sdk.stub("threads.spawn", async (args: any) => {expect(args).not.toHaveProperty("serviceTier");return {id:"child"};});
  f.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({model:"cheap",reasoningLevel:"low",permissionMode:"full",source:"client/thread/start"}));
  await expect(adapter.spawnChild({projectId:"proj_test",coordinatorThreadId:"coord",title:"Child",prompt:"Echo",providerId:"tierless",model:"cheap",effort:"low",metadata:{}})).resolves.toMatchObject({id:"child"});
  await expect(serverRuntime(f.bb).createCoordinator({projectId:"proj_test",coordinator:{providerId:"tierless",model:"cheap",effort:"low",permissionMode:"full"}} as ProjectConfig,"Wait")).resolves.toBe("child");
  expect(f.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
});

it("refuses before spawning when a tier-bearing provider has no explicit default", async () => {
  const f = await host(); const adapter = createServerAdapter(f.bb);
  f.harness.inspection.sdk.stub("providers.list", async () => [{id:"codex",serviceTiers:[{id:"fast",label:"Fast"}]}] as any);
  f.harness.inspection.sdk.stub("environments.get", async () => ({hostId:"host"}));
  f.harness.inspection.sdk.stub("projects.get", async () => ({sources:[{hostId:"host",isDefault:true}]}));
  await expect(adapter.spawnChild({projectId:"proj_test",coordinatorThreadId:"coord",title:"Child",prompt:"Echo",providerId:"codex",model:"cheap",effort:"low",metadata:{}})).rejects.toThrow("no explicit default");
  await expect(serverRuntime(f.bb).createCoordinator({projectId:"proj_test",coordinator:{providerId:"codex",model:"cheap",effort:"low",permissionMode:"full"}} as ProjectConfig,"Wait")).rejects.toThrow("no explicit default");
  expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
});

describe("custodyFacts (close-custody host reads)", () => {
  const sh = promisify(execFile);
  async function custody(hostId = "h1") {
    const f = await host();
    const dir = join(f.dir, "wt"), storage = join(f.dir, "storage"), units = join(f.dir, "units");
    const git = (...args: string[]) => sh("git", ["-C", dir, ...args]);
    await mkdir(dir); await mkdir(join(storage, "child"), { recursive: true }); await mkdir(join(storage, "grandchild"));
    await git("init", "-q", "-b", "main"); await git("config", "user.email", "t@t.t"); await git("config", "user.name", "t");
    await writeFile(join(dir, "a.txt"), "a"); await git("add", "."); await git("commit", "-qm", "init"); await git("checkout", "-qb", "work");
    const env = { hostId, workspaceProvisionType: "managed-worktree", status: "ready", isGitRepo: true, path: dir, branchName: "work", defaultBranch: "main" };
    f.harness.inspection.sdk.stub("environments.get", async () => env as any);
    f.harness.inspection.sdk.stub("system.config", async () => ({ primaryHostId: "h1", generalSettings: { allowFastServiceTier: true } }) as any);
    f.harness.inspection.sdk.stub("threads.storageLocation", async ({ threadId }: { threadId: string }) => ({ storageRootPath: join(storage, threadId) }) as any);
    const overview: { automations: unknown[] } = { automations: [] };
    const rpc = vi.fn(async (): Promise<unknown> => overview);
    f.harness.inspection.sdk.stub("plugins.callRpc", rpc as any);
    vi.stubEnv("WPROJECTS_CUSTODY_SYSTEMD_ROOT", units); cleanups.push(async () => vi.unstubAllEnvs());
    const facts = createServerAdapter(f.bb).custodyFacts!;
    const subject = { projectId: "proj_test", rootThreadId: "child", members: ["child", "grandchild"], brainDir: join(f.dir, "brain"), paths: [] };
    return { f, git, dir, env, storage, units, overview, rpc, check: () => facts(subject) };
  }
  const refs = (r: { hits: { ref: string }[] }) => r.hits.map(h => h.ref).sort();
  it("on the primary host: an unlanded worktree blocks, a preserve/ tag turns it into information, open cards block", async () => {
    const { f, git, dir, check } = await custody();
    f.harness.inspection.sdk.stub("threads.interactions.list", async ({ threadId }: { threadId: string }) => (threadId === "child" ? [{ id: "qst_one", threadId }] : []) as any);
    expect(refs(await check())).toEqual(["question:qst_one"]);
    await writeFile(join(dir, "b.txt"), "b"); await git("add", "."); await git("commit", "-qm", "work");
    const unlanded = await check();
    expect(refs(unlanded)).toEqual(["question:qst_one", "worktree:child", "worktree:grandchild"]);
    expect(unlanded.hits.find(h => h.ref === "worktree:child")!.detail).toContain("(work)");
    expect(unlanded.checked).toEqual(["questions", "worktree", "storage", "storage-ref", "automations", "systemd"]);
    await git("tag", "preserve/work-1");
    const kept = await check();
    expect(refs(kept)).toEqual(["question:qst_one"]);
    expect(kept.info.map(h => h.ref)).toEqual(["worktree:child", "worktree:grandchild"]);
    await writeFile(join(dir, "c.txt"), "dirty");
    expect(refs(await check())).toContain("worktree:child"); // a tag preserves commits, never uncommitted files
  });
  it("on another host: worktree, systemd and storage references are unchecked for that host", async () => {
    const { check } = await custody("h2");
    const r = await check();
    expect(refs(r)).toEqual(["unchecked:storage-ref@h2", "unchecked:systemd@h2", "unchecked:worktree@h2"]);
    expect(r.checked).toEqual(["questions", "storage", "automations"]);
  });
  it("reads automations through the automations plugin; not running or a different shape is unchecked", async () => {
    const { overview, rpc, storage, check } = await custody();
    const script = join(storage, "tick.sh"); await writeFile(script, "bb thread tell grandchild tick\n");
    const row = (id: string, enabled: boolean, execution: object) => ({ automation: { id, enabled, execution }, project: { id: "proj_test", name: "T" } });
    overview.automations = [row("auto_on", true, { mode: "agent", prompt: "check", targetThreadId: "child" }), row("auto_off", false, { mode: "agent", prompt: "ping grandchild" }), row("auto_file", true, { mode: "script", storedScriptPath: script, workingDirectory: { type: "home" } })];
    const r = await check();
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "automations", method: "automations_overview", input: null }));
    expect(refs(r)).toEqual(["automation:auto_file", "automation:auto_on"]);
    expect(r.info.map(h => h.ref)).toEqual(["automation:auto_off"]);
    rpc.mockRejectedValueOnce(Object.assign(Error("Plugin automations is not running"), { code: "plugin-unavailable" }));
    expect(refs(await check())).toEqual(["unchecked:automations"]);
    rpc.mockResolvedValueOnce({ items: [] });
    const mismatch = await check();
    expect(mismatch.hits).toEqual([expect.objectContaining({ ref: "unchecked:automations", detail: expect.stringContaining("expected shape") })]);
    expect(mismatch.checked).not.toContain("automations");
  });
  it("reads the injected unit directories without systemctl", async () => {
    const { units, storage, check } = await custody();
    await mkdir(join(units, "user"), { recursive: true });
    await writeFile(join(units, "user", "watch.service"), `[Service]\nExecStart=/bin/sh ${join(storage, "child")}/w.sh\n`);
    expect(refs(await check())).toEqual(["unit:watch.service"]);
  });
});

describe("worktreeState before archive", () => {
  const sh = promisify(execFile);
  async function repo() {
    const f = await host(); const adapter = createServerAdapter(f.bb);
    const dir = join(f.dir, "wt");
    const git = (...args: string[]) => sh("git", ["-C", dir, ...args]);
    await mkdir(dir);
    await git("init", "-q", "-b", "main"); await git("config", "user.email", "t@t.t"); await git("config", "user.name", "t");
    await writeFile(join(dir, "a.txt"), "a"); await git("add", "."); await git("commit", "-qm", "init"); await git("checkout", "-qb", "work");
    const env = { workspaceProvisionType: "managed-worktree", status: "ready", isGitRepo: true, path: dir, mergeBaseBranch: "main", defaultBranch: "main" };
    f.harness.inspection.sdk.stub("environments.get", async () => env);
    return { adapter, git, dir, env, f };
  }
  it("is safe for a clean branch merged into its base", async () => {
    const { adapter } = await repo();
    expect(await adapter.worktreeState("child")).toEqual({ safe: true });
  });
  it("is unsafe with an untracked file, a modified file, or a commit beyond the base", async () => {
    const { adapter, git, dir } = await repo();
    await writeFile(join(dir, "new.txt"), "x");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false, reason: expect.stringContaining("uncommitted") });
    await git("add", "."); await git("commit", "-qm", "work");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false, reason: expect.stringContaining("not merged into refs/heads/main") });
    await git("checkout", "-q", "main"); await git("merge", "-q", "work"); await git("checkout", "-q", "work");
    expect(await adapter.worktreeState("child")).toEqual({ safe: true });
    await writeFile(join(dir, "a.txt"), "changed");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false });
  });
  it.each(["allowlisted only", "extra ignored", "dirty", "unmerged", "untracked", "similar prefix", "same-name file"])("sweep with rebuildable directories: %s", async mode => {
    const { adapter, git, dir, f } = await repo();
    await writeFile(join(dir, ".gitignore"), ".codegraph/\nplugins/projects/dist/\nplugins/projects/node_modules/\nprivate.txt\n.codegraph-backup/\n");
    await git("add", "."); await git("commit", "-qm", "ignore rebuildable output");
    await git("checkout", "main"); await git("merge", "work"); await git("checkout", "work");
    for (const path of [".codegraph", "plugins/projects/dist", "plugins/projects/node_modules"]) {
      await mkdir(join(dir, path), { recursive: true });
      await writeFile(join(dir, path, "generated"), "rebuildable");
    }
    if (mode === "extra ignored") await writeFile(join(dir, "private.txt"), "keep");
    if (mode === "dirty") await writeFile(join(dir, "a.txt"), "changed");
    if (mode === "untracked") await writeFile(join(dir, "new.txt"), "keep");
    if (mode === "unmerged") {
      await writeFile(join(dir, "a.txt"), "changed");
      await git("add", "a.txt"); await git("commit", "-qm", "unmerged work");
    }
    if (mode === "similar prefix") {
      await mkdir(join(dir, ".codegraph-backup"));
      await writeFile(join(dir, ".codegraph-backup", "keep"), "keep");
    }
    if (mode === "same-name file") {
      await rm(join(dir, ".codegraph"), { recursive: true });
      await writeFile(join(dir, ".codegraph"), "keep");
      await writeFile(join(dir, ".git/info/exclude"), ".codegraph\n");
    }
    f.records.delete("grandchild");
    f.harness.inspection.sdk.stub("threads.interactions.list", async () => []);
    f.setMetadata("child", { resolved: true, resolvedAt: 1 });
    f.harness.inspection.sdk.stub("threads.archive", async () => ({} as any));
    const result = await sweepResolvedChats(adapter, 3, 4 * 86400000);
    expect(result.failed).toEqual([]);
    expect(result.archived).toBe(0); // P4 requires native guards even for clean owner resolves.
    expect(f.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
  });
  it("ignores the plugin's auto-memory redirect file, and nothing else under .claude", async () => {
    const { adapter, dir } = await repo();
    await mkdir(join(dir, ".claude"));
    await writeFile(join(dir, ".claude/settings.local.json"), '{"autoMemoryDirectory":"/x"}');
    expect(await adapter.worktreeState("child")).toEqual({ safe: true });
    await writeFile(join(dir, ".claude/other.json"), "{}");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false });
  });
  it("retains ignored bytes and uses main even if the configured base is the work branch", async () => {
    const { adapter, git, dir, env } = await repo();
    await writeFile(join(dir, ".gitignore"), "local/\n");
    await git("add", "."); await git("commit", "-qm", "ignore");
    await git("checkout", "main"); await git("merge", "work"); await git("checkout", "work");
    await mkdir(join(dir, "local")); await writeFile(join(dir, "local", "keep.txt"), "irreplaceable");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false, reason: expect.stringContaining("ignored files") });
    await rm(join(dir, "local"), { recursive: true });
    env.mergeBaseBranch = "work";
    await writeFile(join(dir, "a.txt"), "new"); await git("add", "."); await git("commit", "-qm", "local commit");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false, reason: expect.stringContaining("not merged") });
  });
  it("fails closed when the path or base cannot be read, and trusts the owner's own checkout", async () => {
    const { adapter, env } = await repo();
    env.path = join(env.path, "missing");
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false, reason: expect.stringContaining("could not be checked") });
    env.mergeBaseBranch = null as any; env.defaultBranch = null as any;
    expect(await adapter.worktreeState("child")).toMatchObject({ safe: false });
    env.workspaceProvisionType = "unmanaged";
    expect(await adapter.worktreeState("child")).toEqual({ safe: true });
  });
});

describe("archive close path wiring (disk-retention R3)", () => {
  const sh = promisify(execFile);
  it("records on archive, sweeps after the provider's removal event and shows what it kept on the board row", async () => {
    const f = await host(); createServerAdapter(f.bb);
    const id = "thr_cccccccccc", lab = join(f.dir, "lab"), wt = join(f.dir, "environment-git-worktree/host-data/worktrees", `${id}-1`, "lab"), wip = join(f.dir, `lab-${id}-wip`);
    const git = (cwd: string, ...args: string[]) => sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args]);
    await mkdir(lab); await git(lab, "init", "-q", "-b", "main"); await writeFile(join(lab, "a"), "a"); await git(lab, "add", "a"); await git(lab, "commit", "-qm", "a");
    await git(lab, "worktree", "add", "-q", "-b", `bb/${id}`, wt); await writeFile(join(wt, "b"), "b"); await git(wt, "add", "b"); await git(wt, "commit", "-qm", "b");
    const tip = (await git(wt, "rev-parse", "HEAD")).stdout.trim();
    await git(lab, "worktree", "add", "-q", "-b", `wip-${id}`, wip); await writeFile(join(wip, "dirty"), "x");
    f.records.set(id, makeThreadResponse({ id, projectId: "proj_test", environmentId: "env_r3", archivedAt: 1, parentThreadId: "coord" }));
    f.setMetadata(id, { projectChild: true, coordinatorThreadId: "coord" });
    let env: Record<string, unknown> = { workspaceProvisionType: "managed-worktree", status: "ready", lifecycle: { phase: "active", retireAt: 2, teardown: null }, isGitRepo: true, path: wt, branchName: `bb/${id}` };
    f.harness.inspection.sdk.stub("environments.get", async () => env as any);
    f.harness.inspection.sdk.stub("threads.storageLocation", async () => ({ storageRootPath: "" }) as any);
    expect((await f.harness.behavior.emitThreadEvent("thread.archived", { thread: f.records.get(id)! })).errors).toEqual([]);
    await vi.waitFor(async () => expect(await f.bb.storage.kv.list("archive-close:")).toEqual([`archive-close:env_r3:${id}`]));
    await git(lab, "worktree", "remove", "--force", wt); // the provider's teardown
    env = { ...env, status: "destroyed", lifecycle: { phase: "destroyed", retireAt: 2, teardown: { status: "removed", attempt: 1 } } };
    expect((await f.harness.behavior.emitThreadEvent("experimental_environment.removed", { removal: { environmentId: "env_r3", removedAt: 3, hostId: null, path: wt, providerOwnedPath: true } })).errors).toEqual([]);
    await vi.waitFor(async () => expect(await f.bb.storage.kv.list("archive-close:")).toEqual([]));
    expect((await git(lab, "rev-parse", `refs/tags/preserve/${id}`)).stdout.trim()).toBe(tip);
    expect((await git(lab, "rev-parse", "--verify", `refs/heads/bb/${id}`)).stdout.trim()).toBe(tip); // tag-keep: an unarchive restores it
    expect((await git(lab, "rev-parse", "--verify", `refs/heads/wip-${id}`)).stdout.trim()).not.toBe("");
    expect(f.metadata.get(id)?.archiveBlockedReason).toMatch(/^Archive cleanup kept 1: worktree .*-wip \(uncommitted changes; kept\)$/);
  });

  it("a coordinator and a plain chat of another project are never recorded or written to", async () => {
    const f = await host(); createServerAdapter(f.bb);
    const env = { workspaceProvisionType: "managed-worktree", status: "destroyed", lifecycle: { phase: "destroyed", retireAt: 2, teardown: null }, isGitRepo: true, path: f.dir, branchName: "bb/x" };
    f.harness.inspection.sdk.stub("environments.get", async () => env as any);
    f.harness.inspection.sdk.stub("threads.storageLocation", async () => ({ storageRootPath: "" }) as any);
    const coordinator = "thr_dddddddddd", chat = "thr_eeeeeeeeee";
    f.records.set(coordinator, makeThreadResponse({ id: coordinator, projectId: "proj_test", environmentId: "env_c", archivedAt: 1, parentThreadId: null }));
    f.setMetadata(coordinator, { coordinator: true });
    f.records.set(chat, makeThreadResponse({ id: chat, projectId: "proj_other", environmentId: "env_p", archivedAt: 1, parentThreadId: "thr_ffffffffff" }));
    for (const id of [coordinator, chat]) expect((await f.harness.behavior.emitThreadEvent("thread.archived", { thread: f.records.get(id)! })).errors).toEqual([]);
    await new Promise(r => setTimeout(r, 100));
    expect(await f.bb.storage.kv.list("archive-close:")).toEqual([]);
    expect(f.metadata.get(coordinator)).toEqual({ coordinator: true });
    expect(f.metadata.has(chat)).toBe(false);
  });

  it("names a WProjects task by its metadata only", () => {
    const task = { id: "t", parentThreadId: "c" };
    expect(isArchiveCloseTask(task, { projectChild: true, coordinatorThreadId: "c" })).toBe(true);
    expect(isArchiveCloseTask(task, undefined)).toBe(false); // a plain chat or another project's thread
    expect(isArchiveCloseTask(task, {})).toBe(false);
    expect(isArchiveCloseTask(task, { projectChild: true, coordinatorThreadId: "c", coordinator: true })).toBe(false);
    expect(isArchiveCloseTask(task, { projectChild: true, coordinatorThreadId: "c", coordinatorAttemptId: "a" })).toBe(false);
    expect(isArchiveCloseTask(task, { projectChild: true, coordinatorThreadId: "t" })).toBe(false);
    expect(isArchiveCloseTask({ id: "t", parentThreadId: null }, { projectChild: true, coordinatorThreadId: "c" })).toBe(false);
  });
});

it('RPC and CLI state derive task status from facts: no declaration state exists',async()=>{
  const f=await enabledHost();
  await f.harness.behavior.callRpc('state',{threadId:'coord'});await f.harness.behavior.callRpc('setPaused',{threadId:'coord',paused:false});f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
  Object.assign(f.records.get('child')!,{queuedWork:'none',hasPendingInteraction:false,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0}});
  const expected={outcomes:{child:{taskManaged:true,taskStatus:'ready',nextActor:'coordinator'}}};
  const state=await f.harness.behavior.callRpc('state',{threadId:'coord'}) as any;
  expect(state).toMatchObject(expected);expect(state.outcomes.child.state).toBeUndefined();expect(state.outcomes.child.owner).toBeUndefined();
  const cli=await f.harness.behavior.runCli(['state','proj_test']);expect(cli.exitCode).toBe(0);expect(JSON.parse(cli.stdout!).state).toMatchObject(expected);
});

it('RPC preserves explicit native descendant exemption without manufacturing task status',async()=>{
 const f=await enabledHost();
 const state=await f.harness.behavior.callRpc('state',{threadId:'coord'}) as any;
 expect(state.outcomes.child.taskManaged).toBe(false);
 expect(state.outcomes.child.taskStatus).toBeUndefined();
});

it('a native question counts toward attention',async()=>{
  const f=await enabledHost();await f.bb.storage.kv.set('direction-cutover',{at:0});f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
  Object.assign(f.records.get('child')!,{queuedWork:'none',hasPendingInteraction:false,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0}});
  expect(await f.harness.behavior.callRpc('state',{threadId:'coord'})).toMatchObject({attentionCount:0});
  Object.assign(f.records.get('child')!,{hasPendingInteraction:true});
  expect(await f.harness.behavior.callRpc('state',{threadId:'coord'})).toMatchObject({attentionCount:1,outcomes:{child:{taskStatus:'needs-you',nextActor:'owner'}}});
});

it('counts a native question under an owner dialog and a failed queued send, like the panel does',async()=>{
  const f=await enabledHost();await f.bb.storage.kv.set('direction-cutover',{at:0});f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
  Object.assign(f.records.get('child')!,{queuedWork:'none',hasPendingInteraction:false,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0}});
  await f.bb.storage.kv.set('owner-dialog:child',true);
  expect(await f.harness.behavior.callRpc('state',{threadId:'coord'})).toMatchObject({attentionCount:0});
  Object.assign(f.records.get('child')!,{hasPendingInteraction:true});
  expect(await f.harness.behavior.callRpc('state',{threadId:'coord'})).toMatchObject({attentionCount:1});
  Object.assign(f.records.get('child')!,{hasPendingInteraction:false,queuedWork:'failed'});
  expect(await f.harness.behavior.callRpc('state',{threadId:'coord'})).toMatchObject({attentionCount:0});
});

it('counts attention for directions only: a pre-cutover child is Earlier and not counted',async()=>{
  const f=await enabledHost();f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
  Object.assign(f.records.get('child')!,{queuedWork:'none',hasPendingInteraction:false,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0}});
  await f.bb.storage.kv.set('direction-cutover',{at:Date.now()+60_000});
  expect(await f.harness.behavior.callRpc('state',{threadId:'coord'})).toMatchObject({attentionCount:0,directionCutover:expect.any(Number)});
});

it('saves presentation for an unconfigured native project without starting a coordinator',async()=>{
 const f=await host();f.harness.inspection.sdk.stub('projects.list',async()=>[{id:'proj_test',name:'Project',sources:[]}]);await registerServer(f.bb);
 const result=await f.harness.behavior.callRpc('presentation',{projectId:'proj_test',baseVersion:'absent',value:{version:1,icon:'Folder',color:'stone'}});
 expect(result).toMatchObject({enabled:false,coordinatorId:null,presentation:{icon:'Folder',color:'stone'}});
 expect(f.harness.inspection.sdk.callsTo('threads.create')).toHaveLength(0);
});

describe("coordinator posts", () => {
  const asCoordinator = { threadId: "coord", projectId: "proj_test" };
  const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;

  it("stock host: activates without policy calls and a post is an ordinary tool row carrying its text", async () => {
    const f = await enabledHost();
    const post = f.harness.inspection.registrations.agentTools.find(t => t.name === TOOL_NAMES.post)!;
    expect(post.presentation).toBeNull();
    expect(JSON.parse(await f.harness.behavior.callAgentTool(TOOL_NAMES.post, { text: "**Done** @thread:child" }, asCoordinator) as string)).toEqual({ ok: true, message: "Posted." });
    expect(f.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("post refuses empty, blank and oversize text as a failed call, and any non-coordinator caller", async () => {
    const f = await enabledHost();
    for (const bad of ["", "  \n", "x".repeat(4001)]) {
      const result = await f.harness.behavior.callAgentTool(TOOL_NAMES.post, { text: bad }, asCoordinator);
      expect(result).toMatchObject({ isError: true });
      expect(text(result)).toBe("Post text is empty or longer than 4000 characters.");
    }
    expect(JSON.parse(await f.harness.behavior.callAgentTool(TOOL_NAMES.post, { text: "x".repeat(4000) }, asCoordinator) as string)).toMatchObject({ ok: true });
    for (const threadId of ["child", "grandchild"]) {
      const result = await f.harness.behavior.callAgentTool(TOOL_NAMES.post, { text: "hello" }, { threadId, projectId: "proj_test" });
      expect(result).toMatchObject({ isError: true });
      expect(text(result)).toBe("Only Project chat may call this tool");
    }
  });

  it("post still works when instructions.md is too long to load", async () => {
    const f = await enabledHost();
    await writeFile(join(f.dir, "projects/proj_test/instructions.md"), "x".repeat(20000));
    const refused = JSON.parse(await f.harness.behavior.callAgentTool(TOOL_NAMES.profiles, {}, asCoordinator) as string);
    expect(refused.ok).toBe(false);
    expect(JSON.parse(await f.harness.behavior.callAgentTool(TOOL_NAMES.post, { text: "Still reachable" }, asCoordinator) as string)).toEqual({ ok: true, message: "Posted." });
  });
});

describe("createDirection RPC", () => {
  // The success path (createdBy owner, managed spawn) is covered in protocol.test.ts and by the lab e2e; a fake host has no usable provider.
  it("refuses an empty result or task without spawning", async () => {
    const f = await enabledHost();
    await expect(f.harness.behavior.callRpc("createDirection", { coordinatorId: "coord", result: "  ", task: "Do it" })).rejects.toThrow("Name the result");
    await expect(f.harness.behavior.callRpc("createDirection", { coordinatorId: "coord", result: "Fast search", task: " " })).rejects.toThrow("Describe the task");
  });
});

describe("project memory (inbox and auto-memory redirect)", () => {
  const call = (f: Awaited<ReturnType<typeof enabledHost>>, threadId: string, text: unknown) => f.harness.behavior.callAgentTool(TOOL_NAMES.remember, { text }, { threadId, projectId: "proj_test" });
  const inboxDir = (f: Awaited<ReturnType<typeof enabledHost>>, id: string) => join(f.dir, "projects/proj_test/memory/inbox", id);

  it("stores a proposal for the coordinator and for a managed child, refuses a stranger, and never touches memory/", async () => {
    const f = await enabledHost();
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "echo" });
    expect(JSON.parse(await call(f, "coord", "Briefs name the work dir.") as string)).toMatchObject({ ok: true });
    expect(JSON.parse(await call(f, "child", "Run tests with --run.") as string)).toMatchObject({ ok: true });
    const [file] = await readdir(inboxDir(f, "child"));
    expect(await readFile(join(inboxDir(f, "child"), file!), "utf8")).toMatch(/^---\nfrom: child\nat: .+\n---\nRun tests with --run\.\n$/);
    expect((await readdir(join(f.dir, "projects/proj_test/memory"))).sort()).toEqual(["MEMORY.md", "inbox"]);
    expect(await readFile(join(f.dir, "projects/proj_test/memory/MEMORY.md"), "utf8")).not.toContain("Briefs name the work dir");
    const stranger = await call(f, "outside", "x") as string;
    expect(JSON.parse(stranger)).toMatchObject({ refusal: expect.any(String) });
    expect(await readdir(join(f.dir, "projects/proj_test/memory/inbox"))).toEqual(expect.not.arrayContaining(["outside"]));
  });
  it("refuses a credential shape and an oversize text without storing them", async () => {
    const f = await enabledHost();
    expect(JSON.parse(await call(f, "coord", "key sk-abcdefghijklmnopqrstuvwx") as string)).toMatchObject({ refusal: "invalid-args" });
    expect(JSON.parse(await call(f, "coord", "a".repeat(2001)) as string)).toMatchObject({ refusal: "invalid-args" });
    await expect(readdir(inboxDir(f, "coord"))).rejects.toThrow();
  });
  it("memoryInbox RPC lists proposals with the sender's thread title and counts them in the digest", async () => {
    const f = await enabledHost();
    f.records.get("child")!.title = "Routing review";
    f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "echo" });
    await call(f, "child", "Release via script only.");
    const view = await f.harness.behavior.callRpc("memoryInbox", { projectId: "proj_test" }) as any;
    expect(view.total).toBe(1);
    expect(view.entries[0]).toMatchObject({ threadId: "child", title: "Routing review", text: "Release via script only." });
    await expect(f.harness.behavior.callRpc("memoryInbox", { projectId: "proj_other" })).rejects.toThrow();
  });

  describe("redirect", () => {
    async function claudeHost(seesBrain: boolean | (() => boolean) = true) {
      const f = await enabledHost();
      const roots = new Map<string, string>();
      for (const id of ["coord", "child"]) {
        const path = await mkdtemp(join(tmpdir(), "wp-wt-")); cleanups.push(() => rm(path, { recursive: true, force: true })); roots.set(id, path);
        Object.assign(f.records.get(id)!, { providerId: "claude-code", environmentId: `env_${id}` });
      }
      f.harness.inspection.sdk.stub("environments.get", async ({ environmentId }: any) => ({ id: environmentId, hostId: "host", path: roots.get(environmentId.replace("env_", "")), status: "ready" }) as any);
      f.harness.inspection.sdk.stub("files.read", async ({ path }: any) => {
        if (path.endsWith("project.json")) return { sha256: (typeof seesBrain === "function" ? seesBrain() : seesBrain) ? createHash("sha256").update(await readFile(path)).digest("hex") : "0".repeat(64), content: "", contentEncoding: "utf8" } as any;
        const content = await readFile(path, "utf8").catch(error => { throw (error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`HTTP 404: Path does not exist: ${path}`) : error; }); return { content, contentEncoding: "utf8", sha256: createHash("sha256").update(content).digest("hex") } as any;
      });
      return { f, roots };
    }
    const dispatchFor = (f: Awaited<ReturnType<typeof enabledHost>>, id: string) => f.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: f.records.get(id)!, project: { id: "proj_test" } }));
    const settings = async (roots: Map<string, string>, id: string) => JSON.parse(await readFile(join(roots.get(id)!, ".claude/settings.local.json"), "utf8"));

    it("points the coordinator at memory/ and a managed child at its own inbox folder; other settings keep", async () => {
      const { f, roots } = await claudeHost();
      f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "echo" });
      await mkdir(join(roots.get("child")!, ".claude"), { recursive: true });
      await writeFile(join(roots.get("child")!, ".claude/settings.local.json"), '{"env":{"A":"1"}}');
      await dispatchFor(f, "coord"); await dispatchFor(f, "child");
      expect(await settings(roots, "coord")).toEqual({ autoMemoryDirectory: join(f.dir, "projects/proj_test/memory") });
      expect(await settings(roots, "child")).toEqual({ env: { A: "1" }, autoMemoryDirectory: join(f.dir, "projects/proj_test/memory/inbox/child") });
      expect((await f.harness.behavior.callRpc("state", { threadId: "coord" }) as any).memoryRedirectUnavailable).toBeUndefined();
    });
    it("lists a thread whose host cannot see the brain, and leaves its settings alone", async () => {
      const { f, roots } = await claudeHost(false);
      await dispatchFor(f, "coord");
      await expect(settings(roots, "coord")).rejects.toThrow(); // nothing is written: no redirect, and no guard rules to drop
      expect((await f.harness.behavior.callRpc("state", { threadId: "coord" }) as any).memoryRedirectUnavailable).toEqual(["coord"]);
    });
    it("tries an unavailable thread again at its next dispatch and clears it from the list", async () => {
      let sees = false;
      const { f, roots } = await claudeHost(() => sees);
      await dispatchFor(f, "coord");
      expect((await f.harness.behavior.callRpc("state", { threadId: "coord" }) as any).memoryRedirectUnavailable).toEqual(["coord"]);
      sees = true; await dispatchFor(f, "coord");
      expect(await settings(roots, "coord")).toEqual({ autoMemoryDirectory: join(f.dir, "projects/proj_test/memory") });
      expect((await f.harness.behavior.callRpc("state", { threadId: "coord" }) as any).memoryRedirectUnavailable).toBeUndefined();
    });
    it("does not replace another thread's redirect in a shared environment", async () => {
      const { f, roots } = await claudeHost();
      f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "echo" });
      Object.assign(f.records.get("child")!, { environmentId: "env_coord" });
      await dispatchFor(f, "coord"); await dispatchFor(f, "child");
      expect(await settings(roots, "coord")).toEqual({ autoMemoryDirectory: join(f.dir, "projects/proj_test/memory") });
      expect((await f.harness.behavior.callRpc("state", { threadId: "coord" }) as any).memoryRedirectUnavailable).toEqual(["child"]);
    });
    it("drops the deny rules the former source guard wrote from the coordinator's settings; owner rules and keys kept, a managed child left alone", async () => {
      const { f, roots } = await claudeHost();
      f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord", role: "echo" });
      const root = roots.get("coord")!;
      const old = [`Read(/${root}/docs/**)`, `Read(/${root}/plugins/**)`, `Read(/${root}/**)`, "Bash(git diff:*)", "Bash(npm:*)", "Bash(node:*)", "Bash(git log:*)", "Edit(.claude/**)"];
      for (const id of ["coord", "child"]) await mkdir(join(roots.get(id)!, ".claude"), { recursive: true });
      await writeFile(join(root, ".claude/settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"], deny: ["Read(.env)", ...old] } }));
      await writeFile(join(roots.get("child")!, ".claude/settings.local.json"), '{"permissions":{"deny":["Bash(npm:*)"]}}');
      await dispatchFor(f, "coord"); await dispatchFor(f, "child");
      expect((await settings(roots, "coord")).permissions).toEqual({ allow: ["Bash(ls:*)"], deny: ["Read(.env)"] });
      expect((await settings(roots, "child")).permissions).toEqual({ deny: ["Bash(npm:*)"] });
    });
    it("tries an unreadable coordinator settings file again at the next dispatch and leaves it unmodified meanwhile", async () => {
      const { f, roots } = await claudeHost();
      const file = join(roots.get("coord")!, ".claude/settings.local.json");
      await mkdir(join(roots.get("coord")!, ".claude"), { recursive: true });
      await writeFile(file, "not json");
      await dispatchFor(f, "coord");
      expect(await readFile(file, "utf8")).toBe("not json");
      await writeFile(file, '{"permissions":{"deny":["Bash(npm:*)","Read(.env)"]}}');
      await dispatchFor(f, "coord");
      expect((await settings(roots, "coord")).permissions).toEqual({ deny: ["Read(.env)"] });
    });
    it("does nothing for a thread that is not on Claude (Codex memory has no per-thread switch)", async () => {
      const f = await enabledHost();
      const write = vi.fn(); f.harness.inspection.sdk.stub("files.write", write as any);
      await dispatchFor(f, "coord");
      expect(write).not.toHaveBeenCalled();
      expect((await f.harness.behavior.callRpc("state", { threadId: "coord" }) as any).memoryRedirectUnavailable).toBeUndefined();
    });
  });
});

it('reads child queues with bounded overlap and keeps one failed queue conservative',async()=>{
 const f=await host();f.records.delete('child');f.records.delete('grandchild');
 for(let i=0;i<20;i++)f.records.set(`queue${i}`,makeThreadResponse({id:`queue${i}`,projectId:'proj_test',parentThreadId:'coord'}));
 let active=0,peak=0;const releases:(()=>void)[]=[];
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async({threadId}:any)=>{active++;peak=Math.max(peak,active);await new Promise<void>(r=>releases.push(r));active--;if(threadId==='queue0')throw Error('unavailable');return[];});
 f.harness.inspection.sdk.stub('threads.list',async()=>[...f.records.values()].filter(t=>t.projectId==='proj_test').map(t=>({...t,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},queuedWork:'none',hasPendingInteraction:false})) as any);
 const a=createServerAdapter(f.bb);await a.listChildren('coord');
 const read=a.idleSignalsMany!(Array.from({length:20},(_,i)=>`queue${i}`));await new Promise(r=>setTimeout(r,0));
 expect(active).toBe(8);
 while(releases.length || active){releases.splice(0).forEach(r=>r());await new Promise(r=>setTimeout(r,0));}
 const signals=await read;expect(peak).toBe(8);expect(signals.queue0).toMatchObject({busy:true,pending:false});expect(signals.queue1).toMatchObject({busy:false});
});
it('reads presentation signals from native rows without inspecting per-thread queues',async()=>{
 const f=await host();
 f.harness.inspection.sdk.stub('threads.list',async()=>[{...f.records.get('child')!,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},queuedWork:'waiting',hasPendingInteraction:true}] as any);
 const queue=vi.fn(async()=>[]);f.harness.inspection.sdk.stub('threads.queuedMessages.list',queue);
 const a=createServerAdapter(f.bb);const signals=await a.statusSignalsMany!(['child']);
 expect(signals.child).toMatchObject({pending:true,queuedWork:'waiting'});expect(queue).not.toHaveBeenCalled();
 await a.idleSignals('child');expect(queue).toHaveBeenCalledOnce();
});

it('preserves unknown task counts across state and roster without canonical plans',async()=>{
 const f=await enabledHost();
 await f.harness.behavior.callRpc('state',{threadId:'coord'});await f.harness.behavior.callRpc('setPaused',{threadId:'coord',paused:false});await f.bb.storage.kv.set('direction-cutover',{at:0});
 f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
 Object.assign(f.records.get('child')!,{queuedWork:'none',hasPendingInteraction:true,status:'idle',activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0}});
 const state=await f.harness.behavior.callRpc('state',{threadId:'coord'}) as any;
 expect(state.agents).toBeUndefined();
 expect(state.attentionCount).toBe(1);
 f.harness.inspection.sdk.stub('projects.list',async()=>[{id:'proj_test',name:'Test'}]);
 const roster=await f.harness.behavior.callRpc('roster',{}) as any;
 expect(roster.projects.find((p:any)=>p.id===state.projectId).agents).toBeUndefined();
 expect(roster.projects.find((p:any)=>p.id===state.projectId)).toMatchObject({running:state.running});
});
it('does not serialize mutations behind slow roster aggregate reads',async()=>{
 const f=await enabledHost();
 // Complete the pre-existing one-time recovery scan before testing a presentation poll.
 await f.harness.behavior.callRpc('state',{threadId:'coord'});
 await f.harness.behavior.callRpc('setPaused',{threadId:'coord',paused:false});
 f.harness.inspection.sdk.stub('projects.list',async()=>[{id:'proj_test',name:'Test'}]);
 let release!:()=>void,enter!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});const entered=new Promise<void>(resolve=>{enter=resolve;});
 // Plugin metadata is indexed by now; the roster's slow host read is its project listing.
 f.harness.inspection.sdk.stub('threads.list',async({projectId}:{projectId:string})=>{enter();await barrier;return [...f.records.values()].filter(t=>t.projectId===projectId);});
 const roster=f.harness.behavior.callRpc('roster',{});await entered;
 const mutation=f.harness.behavior.callRpc('setPaused',{threadId:'coord',paused:true});
 try {
   // The RPC response also reads state; check the actual serialized write before releasing its shared read.
   await vi.waitFor(async()=>expect(JSON.parse(await readFile(f.projectFile,'utf8')).paused).toBe(true),{timeout:500});
 } finally {release();await Promise.all([roster,mutation]);}
});

describe("recent inputs adapter", () => {
  const wrap = (id: string, text: string) => `[bb message from thread:${id}]\n\n${text}`;
  const event = (seq: number, at: number, data: object) => ({ type: "client/turn/requested", seq, createdAt: at, data });
  it("keeps only the caller's agent-sent inputs, newest first, as the message text without wrapper or agent-only blocks", async () => {
    const f = await host(), order: string[] = [], long = "x".repeat(500);
    const list = vi.fn(async () => { order.push("events"); return [
      event(9, 90, { initiator: "agent", senderThreadId: "other", input: [{ type: "text", text: wrap("other", "someone else") }] }),
      event(8, 80, { initiator: "user", senderThreadId: null, input: [{ type: "text", text: "owner typed" }] }),
      event(7, 70, { initiator: "system", senderThreadId: "coord", input: [{ type: "text", text: '{"consultationReply":"token"}' }] }),
      event(6, 60, { initiator: "agent", senderThreadId: "coord", input: [{ type: "text", text: wrap("coord", long) }, { type: "text", text: "board line", visibility: "agent-only" }, { type: "image" }] }),
      event(2, 20, { initiator: "agent", senderThreadId: "coord", input: [{ type: "text", text: wrap("coord", "older") }] }),
    ]; });
    f.harness.inspection.sdk.stub("threads.events.list", list as any);
    f.harness.inspection.sdk.stub("threads.queuedMessages.list", async () => { order.push("queue"); return [
      { createdAt: 100, initiator: "agent", senderThreadId: "coord", content: [{ type: "text", text: "queued mine" }] },
      { createdAt: 95, initiator: "agent", senderThreadId: "other", content: [{ type: "text", text: "queued theirs" }] },
    ] as any; });
    const rows = await createServerAdapter(f.bb).recentInputs("child", "coord", 2);
    expect(rows).toEqual([
      { at: 100, initiator: "agent", senderThreadId: "coord", state: "queued", text: "queued mine" },
      { at: 60, initiator: "agent", senderThreadId: "coord", state: "accepted", text: "x".repeat(200) },
    ]);
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ types: ["client/turn/requested"], order: "desc", limit: "20" }));
    expect(order).toEqual(["queue", "events"]); // a row moving from queue to turn between the reads still shows in one
  });
});

describe("routing candidate adapter", () => {
  it.each(["sent", "queued"] as const)("returns %s delivery and the native queued id", async delivery => {
    const f = await host();
    f.harness.inspection.sdk.stub("threads.send", async () => ({ delivery, ok: true, ...(delivery === "queued" ? { queuedMessage: { id: "q1" } } : {}) }) as any);
    const a = createServerAdapter(f.bb);
    expect(await a.sendUserMessage("child", "hello", "coord")).toEqual(delivery === "queued" ? { delivery, queuedId: "q1" } : { delivery });
  });
  it("reads the failed request and terminal timestamp in exactly one bounded page", async () => {
    const f = await host(), list = vi.fn(async () => [
      { type: "turn/completed", seq: 7, createdAt: 123, scope: { kind: "turn", turnId: "t" }, data: { status: "failed",error:{message:'Native provider failure'} } },
      { type: "turn/input/accepted", seq: 3, scope: { kind: "turn", turnId: "t" }, data: { clientRequestId: "r1" } },
    ]);
    f.harness.inspection.sdk.stub("threads.events.list", list as any);
    expect(await createServerAdapter(f.bb).candidateFailure("child")).toEqual({ requestId: "r1", createdAt: 123,turnId:'t',reason:'Native provider failure' });
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ order: "desc", limit: "100" }));
  });
});

it("I5 real adapter reconciliation reads zero event pages after warmup and at most two for a Ready candidate", async () => {
  const f = await host(), a = createServerAdapter(f.bb);
  f.setMetadata("child", { projectChild: true, coordinatorThreadId: "coord" });
  f.setMetadata("grandchild", { projectChild: true, coordinatorThreadId: "coord", parentRole: "direction" });
  const brain = new BrainStore(join(f.dir, "brain"), a); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config);
  const p = new Protocol(a, brain, async () => null); cleanups.push(async () => { await p.dispose(); brain.dispose(); });
  await p.router.reconcile("proj_test");
  const count = () => f.harness.inspection.sdk.callsTo("threads.events.list").length;
  const warm = count();
  for (let i = 0; i < 3; i++) await p.router.reconcile("proj_test");
  expect(count() - warm).toBe(0);
  f.nextTurn("fresh candidate"); f.records.get("child")!.updatedAt = Date.now() + 1;
  // R4: the full pass reads index-served rows; the turn's terminal event is what refreshes them.
  await f.harness.behavior.emitThreadEvent("thread.idle", { thread: f.records.get("child")!, lastAssistantText: null } as any);
  await p.router.reconcile("proj_test");
  expect(count() - warm).toBeGreaterThan(0); expect(count() - warm).toBeLessThanOrEqual(2);
});

describe('2g hidden service events',()=>{
 it('forwards content unchanged with native sender',async()=>{
  const f=await host();await createServerAdapter(f.bb).forwardToChild('child','Hello','coord');
  expect(f.harness.inspection.sdk.callsTo('threads.send')[0]![0]).toMatchObject({input:[{type:'text',text:'Hello',mentions:[]}],senderThreadId:'coord'});
 });
 it.each(['sent','queued'] as const)('returns the host delivery (%s) from a forward',async delivery=>{
  const f=await host();f.harness.inspection.sdk.stub('threads.send',vi.fn().mockResolvedValue({delivery}));
  expect(await createServerAdapter(f.bb).forwardToChild('child','Hello','coord')).toEqual({delivery});
 });
 it('lets a host error from a forward reach the caller with its status and name',async()=>{
  const f=await host();const error=Object.assign(Error('HTTP 404: gone'),{name:'BbHttpError',status:404,code:'thread_not_found'});
  f.harness.inspection.sdk.stub('threads.send',vi.fn().mockRejectedValue(error));
  await expect(createServerAdapter(f.bb).forwardToChild('child','Hello','coord')).rejects.toMatchObject({name:'BbHttpError',status:404});
 });
 it('an abort that arrives before the host call sends nothing and says so',async()=>{
  const f=await host();const send=vi.fn().mockResolvedValue({delivery:'sent'});f.harness.inspection.sdk.stub('threads.send',send);
  const c=new AbortController();c.abort();
  await expect(createServerAdapter(f.bb).forwardToChild('child','Hello','coord',undefined,c.signal)).rejects.toMatchObject({notSent:true,name:'AbortError'});
  expect(send).not.toHaveBeenCalled();
 });
 it('an abort during the wait behind an earlier send to the same thread also sends nothing',async()=>{
  const f=await host();let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  const send=vi.fn().mockImplementationOnce(async()=>{await gate;return {delivery:'sent'};}).mockResolvedValue({delivery:'sent'});
  f.harness.inspection.sdk.stub('threads.send',send);const a=createServerAdapter(f.bb);const c=new AbortController();
  const first=a.forwardToChild('child','one','coord');const second=a.forwardToChild('child','two','coord',undefined,c.signal);
  await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(1));c.abort();release();
  await expect(first).resolves.toEqual({delivery:'sent'});await expect(second).rejects.toMatchObject({notSent:true});
  expect(send).toHaveBeenCalledTimes(1);
 });
 it('schedules a typed wake without a prefix',async()=>{
  const f=await host();await createServerAdapter(f.bb).scheduleSend('coord','CI ready',123,'coord');
  const send=f.harness.inspection.sdk.callsTo('threads.send')[0]![0] as any;
  expect(JSON.parse(send.input[0].text)).toEqual({schema:'wprojects.wake/1',note:'CI ready'});
 });
 it('rejects untyped restart content before stop',async()=>{
  const f=await host();await expect(createServerAdapter(f.bb).restartCoordinator('coord','Fresh')).rejects.toThrow();
  expect(f.harness.inspection.sdk.callsTo('threads.stop')).toHaveLength(0);
 });
});

it('2g recovers a crash after clear before seed once on activation',async()=>{
 const f=await host();let fail=true;const sent:any[]=[];
 f.harness.inspection.sdk.stub('threads.send',async(args:any)=>{if(fail)throw Error('crash after clear');sent.push(args);return {delivery:'sent'} as any;});
 const a=createServerAdapter(f.bb);await expect(a.restartCoordinator('coord',restartSeed())).rejects.toThrow('crash');
 expect(f.harness.inspection.sdk.callsTo('threads.clearContext')).toHaveLength(1);
 expect(await f.bb.storage.kv.get('service-restart-seed:coord')).toMatchObject({cleared:true});
 fail=false;await createServerAdapter(f.bb).resumeRestartSeeds!();await a.resumeRestartSeeds!();
 expect(sent).toHaveLength(1);expect(sent[0]).not.toHaveProperty('senderThreadId');
 expect(deliveryDescriptor({originPluginId:'wprojects',input:sent[0].input})).toMatchObject({reason:'context-restart'});
 expect(sent[0].input.every((part:any)=>part.visibility==='agent-only')).toBe(true);
 expect(f.harness.inspection.sdk.callsTo('threads.clearContext')).toHaveLength(1);
});
it('2g consumes a retained native request receipt after a crash without another send',async()=>{
 const f=await host();let calls=0;
 const deliveryId='seed-receipt';
 await f.bb.storage.kv.set('service-restart-seed:coord',{threadId:'coord',projectId:'proj_test',envelope:JSON.parse(restartSeed()),deliveryId,cleared:true});
 f.events.push({type:'client/turn/requested',seq:99,data:{originPluginId:'wprojects',input:[descriptorPart({reason:'context-restart',deliveryId})]}});
 f.harness.inspection.sdk.stub('threads.send',async()=>{calls++;return {delivery:'sent'} as any;});
 await createServerAdapter(f.bb).resumeRestartSeeds!();expect(calls).toBe(0);expect(await f.bb.storage.kv.get('service-restart-seed:coord')).toBeUndefined();
});
it('2g distinguishes bootstrap from another plugin delivery at the first dispatch independent of prompt',async()=>{
 const f=await host();const a=createServerAdapter(f.bb),guard=vi.fn(async()=> 'wait' as const);a.guardCoordinatorDispatch(guard);
 f.setMetadata('coord',{coordinatorAttemptId:'attempt',coordinatorBootstrapToken:'token'});
 const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
 const blocks=(deliveryId:string)=>[{type:'text',text:'wording'},descriptorPart({reason:'coordinator-background',deliveryId})];
 const ctx={input:{text:'wording',blocks:blocks('other')},originPluginId:'wprojects',queuedMessages:[],thread:f.records.get('coord'),project:{id:'proj_test'}} as any;
 expect(await hook(ctx)).toEqual({action:'proceed'});expect(guard).not.toHaveBeenCalled();
 expect(await hook({...ctx,input:{text:'any changed wording',blocks:blocks('token')}})).toMatchObject({action:'wait'});
 guard.mockResolvedValue('reject' as never);expect(await hook({...ctx,input:{text:'wording',blocks:blocks('token')}})).toMatchObject({action:'reject'});
 // Another plugin's identical part is never this plugin's bootstrap.
 guard.mockClear();expect(await hook({...ctx,originPluginId:'other',input:{text:'wording',blocks:blocks('token')}})).toEqual({action:'proceed'});expect(guard).not.toHaveBeenCalled();
});
it.each([undefined,'attempt'])('2g bootstrap token is atomic at spawn, including no attempt (%s)',async(attempt)=>{
 const f=await host(),a=createServerAdapter(f.bb);const guard=vi.fn(async()=> 'proceed' as const);a.guardCoordinatorDispatch(guard);
 f.harness.inspection.sdk.stub('projects.get',async()=>({sources:[{isDefault:true,hostId:'host'}]}) as any);
 let spawned:any;
 f.harness.inspection.sdk.stub('threads.spawn',async(args:any)=>{spawned=args;f.setMetadata('coord',args.pluginMetadata);return {id:'coord'} as any;});
 await a.createCoordinator({projectId:'proj_test',coordinator:{providerId:'codex',model:'cheap',effort:'low',permissionMode:'full'}} as ProjectConfig,'changed initial wording',attempt);
 const token=spawned.pluginMetadata.coordinatorBootstrapToken;
 expect(token).toEqual(expect.any(String));
 expect(deliveryDescriptor({originPluginId:'wprojects',input:spawned.input})).toEqual({version:1,reason:'coordinator-background',deliveryId:token});
 const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
 expect(await hook({input:{text:'wording',blocks:spawned.input},originPluginId:'wprojects',queuedMessages:[],thread:f.records.get('coord'),project:{id:'proj_test'}} as any)).toEqual({action:'proceed'});
 expect(guard).toHaveBeenCalledTimes(attempt?1:0);
});
it('2g an unrelated plugin delivery does not replace the retained bootstrap on release',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);f.setMetadata('coord',{coordinatorAttemptId:'attempt',coordinatorBootstrapToken:'initial'});
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>[{originPluginId:'wprojects',content:[descriptorPart({reason:'self-reminder',deliveryId:'wake'})]}] as any);
 const sends:any[]=[];f.harness.inspection.sdk.stub('threads.send',async(args:any)=>{sends.push(args);expect(f.metadata.get('coord')!.coordinatorBootstrapToken).toBe(deliveryDescriptor({originPluginId:'wprojects',input:args.input})?.deliveryId);return {delivery:'queued',queuedMessage:{id:'real-bootstrap'}} as any;});
 await a.releaseCoordinator('coord','new wording');expect(sends).toHaveLength(1);expect(f.metadata.get('coord')).toMatchObject({coordinatorBootstrapReleased:true});
});
it('2g serializes visible and hidden plugin sends to the same thread',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);let unblock!:()=>void;const hold=new Promise<void>(r=>{unblock=r;});let entered!:()=>void;const ready=new Promise<void>(r=>{entered=r;});
 f.harness.inspection.sdk.stub('threads.send',async()=>{entered();await hold;return {delivery:'sent'} as any;});
 const first=a.forwardToChild('child','work','coord');await ready;
 const second=a.scheduleSend('child','reminder',123,'child');await Promise.resolve();
 expect(f.harness.inspection.sdk.callsTo('threads.send')).toHaveLength(1);unblock();await Promise.all([first,second]);expect(f.harness.inspection.sdk.callsTo('threads.send')).toHaveLength(2);
});
it('2g reopening clears archive reason and its timestamp together',async()=>{
 const f=await host();f.setMetadata('child',{resolved:true,resolvedAt:1,archiveBlockedReason:'retained',archiveBlockedAt:123});
 await createServerAdapter(f.bb).markResolved('child',false);
 expect(f.metadata.get('child')).not.toHaveProperty('archiveBlockedReason');expect(f.metadata.get('child')).not.toHaveProperty('archiveBlockedAt');
});

it.each(['stop','wait','clear'])('2g review B1 failed %s leaves no uncleared intent for activation', async phase => {
 const f=await host(),a=createServerAdapter(f.bb);
 const fail=async()=>{throw Error(phase+' refused');};
 if(phase==='stop')f.harness.inspection.sdk.stub('threads.stop',fail);
 if(phase==='wait'){f.records.get('coord')!.status='active';f.harness.inspection.sdk.stub('threads.wait',fail);}
 if(phase==='clear')f.harness.inspection.sdk.stub('threads.clearContext',fail);
 await expect(a.restartCoordinator('coord',restartSeed())).rejects.toThrow(phase+' refused');
 expect(await f.bb.storage.kv.get('service-restart-seed:coord')).toBeUndefined();
 expect(await f.bb.storage.kv.list('service-restart-seed:')).not.toContain('service-restart-seed:coord');
 expect(f.harness.inspection.sdk.callsTo('threads.clearContext')).toHaveLength(phase==='clear'?1:0);
});
it('2g review B1 activation drops an uncleared restart without stopping', async () => {
 const f=await host();await f.bb.storage.kv.set('service-restart-seed:coord',{threadId:'coord',projectId:'proj_test',envelope:JSON.parse(restartSeed()),deliveryId:'stale',cleared:false});
 await createServerAdapter(f.bb).resumeRestartSeeds!();
 expect(await f.bb.storage.kv.get('service-restart-seed:coord')).toBeUndefined();
 expect(f.harness.inspection.sdk.callsTo('threads.stop')).toHaveLength(0);
 expect(f.harness.inspection.sdk.callsTo('threads.send')).toHaveLength(0);
});
it.each(['gone','archived'])('2g review B1 drops %s restart targets', async state => {
 const f=await host();if(state==='gone')f.records.delete('coord');else f.records.get('coord')!.archivedAt=1;
 await f.bb.storage.kv.set('service-restart-seed:coord',{threadId:'coord',projectId:'proj_test',envelope:JSON.parse(restartSeed()),deliveryId:'stale',cleared:true});
 await createServerAdapter(f.bb).resumeRestartSeeds!();
 expect(await f.bb.storage.kv.get('service-restart-seed:coord')).toBeUndefined();
 expect(f.harness.inspection.sdk.callsTo('threads.send')).toHaveLength(0);
});
it.each([undefined,'proj_test'])('2g review B1 a poisoned restart is dropped and never throws (%s)', async projectId => {
 const f=await host();await f.bb.storage.kv.set('service-restart-seed:coord',{threadId:'coord',projectId:'proj_test',envelope:{bad:true},deliveryId:'poison',cleared:true});
 await expect(createServerAdapter(f.bb).resumeRestartSeeds!(projectId)).resolves.toBeUndefined();
 expect(await f.bb.storage.kv.get('service-restart-seed:coord')).toBeUndefined();
 expect(f.harness.inspection.sdk.callsTo('threads.send')).toHaveLength(0);
});
// Core labels every threads.stop "manual-stop": a raw stop would silently become a person's stop.
// Structural: only the two adapters reach the host SDK, and in them the property or key `stop`
// (member, optional member, computed key, destructuring, string such as Reflect.get(x,'stop'))
// occurs once, inside pluginStop. Comments are ignored.
it('P0 no plugin path calls threads.stop except pluginStop',async()=>{
 const root=join(dirname(fileURLToPath(import.meta.url)),'..');const files:string[]=[];
 const walk=async(dir:string):Promise<void>=>{for(const e of await readdir(dir,{withFileTypes:true})){const p=join(dir,e.name);
  if(e.isDirectory())await walk(p);else if(/\.(ts|tsx)$/.test(e.name)&&!/\.test\.tsx?$/.test(e.name)&&!/-fixture\.ts$/.test(e.name))files.push(p);}};
 await walk(root);
 const code=(text:string)=>text.replace(/\/\*[\s\S]*?\*\//g,m=>m.replace(/[^\n]/g,' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g,'$1');
 const lineOf=(text:string,index:number)=>text.slice(0,index).split('\n').length;
 const sdk=/(?:\?\.|\.)\s*sdk\b|\[\s*['"`]sdk['"`]\s*\]|\{[^{}]*\bsdk\b[^{}]*\}\s*=/g;
 const stop=/(?:\?\.|\.)\s*stop\b|['"`]stop['"`]|\{[^{}]*\bstop\b[^{}]*\}\s*=/g;
 const adapters=new Set(['bb-adapter-server.ts','bb-adapter-app.ts']);const sdkUse:string[]=[],stopUse:string[]=[];
 for(const file of files){
  const rel=file.slice(root.length+1),text=code(await readFile(file,'utf8'));
  if(!adapters.has(rel))for(const m of text.matchAll(sdk))sdkUse.push(rel+':'+lineOf(text,m.index));
  else for(const m of text.matchAll(stop))stopUse.push(rel+':'+lineOf(text,m.index));
 }
 expect(sdkUse).toEqual([]);
 const server=code(await readFile(join(root,'bb-adapter-server.ts'),'utf8'));
 const start=server.indexOf('async function pluginStop('),end=server.indexOf('\n}\n',start);
 expect(start).toBeGreaterThan(0);
 const raw=server.indexOf('bb.sdk.threads.stop({threadId});',start);
 expect(raw>start&&raw<end).toBe(true);
 expect(stopUse).toEqual(['bb-adapter-server.ts:'+lineOf(server,raw)]);
});
it('2g review L1 release without an attempt is a no-op',async()=>{
 const f=await host();
 await expect(createServerAdapter(f.bb).releaseCoordinator('coord','unused')).resolves.toBeUndefined();
});
it('2g review mixed owner and wake dispatch remains an owner input',async()=>{
 const f=await host(),a=createServerAdapter(f.bb),observe=vi.fn(async()=>{});a.onChildInput!(observe);a.guardCoordinatorDispatch(async()=> 'proceed');
 const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
 await hook({thread:f.records.get('child'),project:{id:'proj_test'},input:{text:'mixed'},queuedMessages:[
  {initiator:'user',senderThreadId:null,origin:null,originPluginId:null,content:[{type:'text',text:'Owner task'}]},
  {initiator:'user',senderThreadId:null,originPluginId:'wprojects',content:[{type:'text',text:'wake',visibility:'agent-only'},descriptorPart({reason:'self-reminder'})]},
 ]} as any);
 expect(observe).toHaveBeenCalledWith(expect.objectContaining({kind:'owner',ownerInput:true,texts:['Owner task']}));
});

it.each(['task-settled', 'self-reminder', 'restart-seed'])('%s plugin self-delivery classifies as wake and never owner input', async reason => {
  const f = await host(), a = createServerAdapter(f.bb), observe = vi.fn(async () => {}); a.onChildInput(observe); a.guardCoordinatorDispatch(async () => 'proceed');
  const hook = f.harness.inspection.registrations.hooks['message.dispatch']!;
  await hook({ thread: f.records.get('child'), project: { id: 'proj_test' }, input: { text: 'completion' }, queuedMessages: [
    { initiator: 'user', senderThreadId: null, originPluginId: 'wprojects', content: [{ type: 'text', text: 'completion', visibility: 'agent-only' }, descriptorPart({ reason })] },
  ] } as any);
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ kind: 'wake', ownerInput: false }));
});

it('completion bridge normalizes native clears and keeps journal read arguments bounded', async () => {
  const f = await host();
  const list = vi.fn(async () => [{ seq: 51, createdAt: 1, type: 'system/operation', scope: { kind: 'thread' }, data: { operation: 'context_clear', status: 'completed' } }]);
  f.harness.inspection.sdk.stub('threads.events.list', list as any);
  const bridge = completionBridge(f.bb), h = bridge.host();
  expect(await h.latest('child')).toBe(51);
  expect(await h.events('child', 42, ['system/operation'], 100)).toEqual([{ seq: 51, at: 1, type: 'thread/context/cleared' }]);
  expect(list.mock.calls).toEqual([[{ threadId: 'child', order: 'desc', limit: '1' }], [{ threadId: 'child', afterSeq: '42', order: 'asc', limit: '100', types: ['system/operation'] }]]);
  const observe = vi.fn(async () => {}), off = bridge.onEvents(observe);
  await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: f.records.get('child')!, sequence: 51 });
  expect(observe).toHaveBeenCalledTimes(1); off();
  await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: f.records.get('child')!, sequence: 52 });
  expect(observe).toHaveBeenCalledTimes(1);
});

it('completion bridge applies backpressure before managed-thread host reads', async () => {
  const f = await host(); let release!: () => void;
  const observe = vi.fn<() => Promise<void>>()
    .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }))
    .mockResolvedValue(undefined);
  const off = completionBridge(f.bb).onEvents(observe);
  const emit = () => f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: f.records.get('child')!, sequence: 51 });
  const first = emit(); await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
  const burst = Array.from({ length: 1_000 }, emit);
  await Promise.resolve(); expect(observe).toHaveBeenCalledTimes(1);
  release(); await Promise.all([first, ...burst]);
  expect(observe).toHaveBeenCalledTimes(2); off();
});

it.each([TOOL_NAMES.outcome, TOOL_NAMES.send, TOOL_NAMES.report])('native %s returns its classified timeout within the deadline on a stuck host', async name => {
  const f = await host(), registrations: any[] = [];
  vi.spyOn(f.bb.agents, 'registerTool').mockImplementation((def: any) => { registrations.push(def); });
  createServerAdapter(f.bb).registerTool({ name, parameters: {}, description: 'probe', execute: () => new Promise(() => {}) });
  vi.useFakeTimers();
  try {
    const result = registrations[0].execute({}, { threadId: 'child', projectId: 'proj_test', turnId: 'turn', turnOrigin: 'provider' });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS);
    if(name===TOOL_NAMES.send)expect(JSON.parse(await result)).toMatchObject({ok:false,refusal:'failed',delivery:'not-sent',phase:'send',message:expect.stringContaining('Nothing was sent')});
    else expect(await result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('timed out after 8000 ms') }] });
  } finally { vi.useRealTimers(); }
});

it.each([TOOL_NAMES.spawn, TOOL_NAMES.send])('retains the real SDK %s receipt beyond eight seconds', async name => {
  const f = await host(), adapter = createServerAdapter(f.bb);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.harness.inspection.sdk.stub('environments.get', async () => ({ hostId: 'host' }) as any);
  const sdk = vi.fn(async () => { await gate; return name === TOOL_NAMES.spawn ? f.records.get('child')! : { delivery: 'queued' }; });
  f.harness.inspection.sdk.stub(name === TOOL_NAMES.spawn ? 'threads.spawn' : 'threads.send', sdk as any);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const action = withToolDeadline<unknown>(name, callingContext, () => name === TOOL_NAMES.spawn
    ? adapter.spawnChild({ projectId: 'proj_test', coordinatorThreadId: 'coord', title: 'Probe', prompt: 'Echo', providerId: 'codex', model: 'cheap', effort: 'low', metadata: {} })
    : adapter.forwardToChild('child', 'One message', 'coord'));
  let settled = false; void action.then(() => { settled = true; }, () => { settled = true; });
  try {
    await vi.waitFor(() => expect(sdk).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(30_000); expect(settled).toBe(false);
    release(); expect(await action).toMatchObject(name === TOOL_NAMES.spawn ? { id: 'child' } : { delivery: 'queued' });
    expect(sdk).toHaveBeenCalledTimes(1);
  } finally { release(); await action.catch(() => {}); vi.useRealTimers(); }
});

it('keeps slow spawn adapter preflight inside the deadline and never creates a late thread', async () => {
  const f = await host(), adapter = createServerAdapter(f.bb);
  let release!: () => void, continuation!: Promise<unknown>;
  f.harness.inspection.sdk.stub('environments.get', () => new Promise(resolve => { release = () => resolve({ hostId: 'host' } as any); }));
  const spawn = vi.fn(); f.harness.inspection.sdk.stub('threads.spawn', spawn);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const action = withToolDeadline(TOOL_NAMES.spawn, callingContext, () => continuation = adapter.spawnChild({ projectId: 'proj_test', coordinatorThreadId: 'coord', title: 'Probe', prompt: 'Echo', providerId: 'codex', model: 'cheap', effort: 'low', metadata: {} }));
  const rejected = expect(action).rejects.toThrow('timed out');
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS); await rejected;
    const late = expect(continuation).rejects.toThrow('timed out'); release(); await late;
    expect(spawn).not.toHaveBeenCalled();
  } finally { release?.(); vi.useRealTimers(); }
});

it.each([false, true])('known: dual clear rows without a shared clear epoch count twice (plugin clear=%s)', async pluginClear => {
  const f = await host(), rows: any[] = [];
  f.harness.inspection.sdk.stub('threads.events.list', async (args: any) => {
    const selected = rows.filter(row => row.seq > Number(args.afterSeq ?? 0) && (!args.types || args.types.includes(row.type)));
    return (args.order === 'desc' ? selected.reverse() : selected).slice(0, Number(args.limit));
  });
  const bridge = completionBridge(f.bb), h = bridge.host();
  const service = new CompletionEvents(h, { deliver: vi.fn() });
  const thread = { id: 'child', projectId: 'proj_test', providerId: 'claude-code' }, changed = vi.fn();
  service.onContextChanged(changed); await service.activate([thread]);
  if (pluginClear) await service.clear('child', async () => {});
  rows.push(
    { seq: 1, createdAt: 1, type: 'system/operation', scope: { kind: 'thread' }, data: { operation: 'context_clear', operationId: 'clear1', status: 'completed' } },
    { seq: 2, createdAt: 2, type: 'thread/context/cleared', scope: { kind: 'thread' }, data: { threadId: 'child', providerThreadId: 'session' } },
  );
  // The provider row has no operationId or epoch to correlate with the operation row.
  expect((await h.events('child', 0, EVENT_TYPES, 100)).map(row => row.type)).toEqual(['thread/context/cleared', 'thread/context/cleared']);
  await service.notify(thread); await service.notify(thread);
  expect(changed.mock.calls.map(([event]) => event.epoch)).toEqual([1, 2]);
  expect(await f.bb.storage.kv.get('route-event:child')).toMatchObject({ seq: 2, epoch: 2 });
});

it('registration replays a down-time settle through the shared once service exactly once per key', async () => {
  const f = await host(), rows = providerFacts as Record<string, ProviderFacts>;
  rows['completion-test'] = { signalsBackgroundSettle: true, resumesOnBackgroundSettle: false, signalsCompaction: true };
  cleanups.push(async () => { delete rows['completion-test']; });
  f.records.set('child', makeThreadResponse({ ...f.records.get('child')!, providerId: 'completion-test', status: 'idle', activity: { activeBackgroundCommandCount: 0, activeBackgroundAgentCount: 0 } } as any));
  f.setMetadata('child', { projectChild: true, coordinatorThreadId: 'coord' });
  const brain = new BrainStore(f.dir, createServerAdapter(f.bb));
  await brain.init(); await brain.enable('proj_test', { providerId: 'codex', model: 'cheap', effort: 'low' });
  const config = await brain.read('proj_test'); config.coordinatorThreadId = 'coord'; await brain.save(config); brain.dispose();
  await f.bb.storage.kv.set('route-event:child', { seq: 42, since: 1, items: [], epoch: 0 });
  f.events.push({ seq: 50, threadId: 'child', createdAt: 2, type: 'item/backgroundTask/completed', scope: { kind: 'turn', turnId: 'old' }, data: { item: { id: 'settled-down', taskStatus: 'completed', taskType: 'local_bash' } } });
  f.harness.inspection.sdk.stub('threads.events.list', async (args: { threadId: string; afterSeq?: string; types?: readonly string[]; order?: string; limit?: string }) => {
    const found = f.events.filter(e => e.threadId === args.threadId && e.seq > Number(args.afterSeq ?? 0) && (!args.types || args.types.includes(e.type)));
    return (args.order === 'desc' ? [...found].reverse() : found).slice(0, Number(args.limit ?? 100));
  });
  // The real shared once service: an agent-only self-send whose descriptor carries reason task-settled.
  let accepted!: () => void; const received = new Promise<void>(resolve => { accepted = resolve; });
  const sends: any[] = [];
  const reason = (args: any) => deliveryDescriptor({ originPluginId: 'wprojects', input: args.input });
  f.harness.inspection.sdk.stub('threads.send', async (args: any) => {
    sends.push(args); if (reason(args)?.reason === 'task-settled') accepted(); return { delivery: 'queued', queuedMessage: { id: 'q-' + sends.length } } as any;
  });
  const settled = () => sends.filter(args => reason(args)?.reason === 'task-settled');
  vi.useFakeTimers();
  try {
    await registerServer(f.bb);
    await received; // No timer advance: delivery must come from activation, not the stale tick.
    await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: f.records.get('child')!, sequence: 50 });
    // R4: the host handler schedules the drain and returns; the cursor lands when the drain does.
    await vi.waitFor(async () => expect(await f.bb.storage.kv.get('route-event:child')).toMatchObject({ seq: 50 }));
    expect(settled()).toEqual([expect.not.objectContaining({ senderThreadId: expect.anything() })]);
    expect(settled()[0]).toMatchObject({ threadId: 'child' });
    expect(reason(settled()[0])).toMatchObject({ deliveryId: 'completion:child:settled-down' });
    expect(settled()[0].input.every((part: any) => part.visibility === 'agent-only')).toBe(true);
    expect(JSON.parse(settled()[0].input[0].text)).toMatchObject({ schema: 'wprojects.completion/1', itemId: 'settled-down' });
    expect(await f.bb.storage.kv.get(onceKey('proj_test', 'completion:child:settled-down'))).toMatchObject({ state: 'accepted', reason: 'task-settled', sender: 'child' });
    // A replayed journal re-presents the same key: the once service answers from its state, nothing is resent.
    await f.bb.storage.kv.set('route-event:child', { seq: 42, since: 1, items: [], epoch: 0 });
    await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: f.records.get('child')!, sequence: 50 });
    await vi.waitFor(async () => expect(await f.bb.storage.kv.get('route-event:child')).toMatchObject({ seq: 50 }));
    expect(settled()).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

// Stock tool context names no turn (loss L5): caller fields are never trusted, and a turn-scoped tool binds the turn
// that is running when the call arrives, read from the thread's own journal.
describe('trusted outcome caller context',()=>{
 const registered=async(turnScoped:boolean)=>{
  const f=await host(),registrations:any[]=[];vi.spyOn(f.bb.agents,'registerTool').mockImplementation((def:any)=>{registrations.push(def);});
  const execute=vi.fn(async(_args:unknown,_ctx:any)=> 'ack');createServerAdapter(f.bb).registerTool({name:TOOL_NAMES.outcome,parameters:{type:'object'},description:'probe',turnScoped,execute});
  return {f,tool:registrations[0],execute};
 };
 const forged={threadId:'child',projectId:'proj_test',turnId:'forged-turn',turnOrigin:'provider',callId:'forged-call',signal:new AbortController().signal};
 it('drops caller turn fields for an ordinary tool',async()=>{
  const {tool,execute}=await registered(false);
  await tool.execute({},forged);
  expect(execute).toHaveBeenCalledExactlyOnceWith({},{threadId:'child',projectId:'proj_test',signal:expect.any(AbortSignal)});
 });
 it('binds a turn-scoped call to the turn running at arrival, and to none when nothing runs',async()=>{
  const {f,tool,execute}=await registered(true);
  f.harness.inspection.sdk.stub('threads.get',async({threadId}:any)=>({id:threadId,projectId:'proj_test',status:'active'}) as any);
  f.harness.inspection.sdk.stub('threads.events.list',async()=>[{seq:1,createdAt:1,type:'turn/started',scope:{kind:'turn',turnId:'running-turn'},data:{}}] as any);
  await tool.execute({},forged);
  expect(execute.mock.calls[0]![1]).toMatchObject({turnId:'running-turn'});
  const {tool:idle,execute:idleExecute}=await registered(true);
  await idle.execute({},forged);
  expect(idleExecute.mock.calls[0]![1].turnId).toBeUndefined();
 });
});
describe('outcome replay persistence', () => {
 it.each([false, true])('does not write an empty replay (stored journal: %s)', async stored => {
  const f = await host(); f.events.length = 0;
  const key = 'route-outcome-observed:host/child';
  const journal = {seq: 42, requests: {}, turns: []};
  if (stored) await f.bb.storage.kv.set(key, journal);
  const set = vi.spyOn(f.bb.storage.kv, 'set');
  const a = createServerAdapter(f.bb);
  expect(await a.outcomeHost('child')).toMatchObject({seq: stored ? 42 : 0});
  expect(set).not.toHaveBeenCalled();
  expect(await f.bb.storage.kv.get(key)).toEqual(stored ? journal : undefined);
 });
 it('does not persist the empty final page after a full replay page', async () => {
  const f = await host(); f.events.length = 0;
  for (let seq = 1; seq <= 100; seq++) f.events.push({seq, createdAt: seq, type: 'client/turn/rejected', scope: {kind: 'thread'}, data: {requestId: 'r-' + seq}});
  const set = vi.spyOn(f.bb.storage.kv, 'set');
  expect(await createServerAdapter(f.bb).outcomeHost('child')).toMatchObject({seq: 100});
  expect(set).toHaveBeenCalledExactlyOnceWith('route-outcome-observed:host/child', expect.objectContaining({seq: 100}));
 });
 it('persists new events once and leaves the replayed cursor untouched on subsequent reads', async () => {
  const f = await host(); const a = createServerAdapter(f.bb);
  const set = vi.spyOn(f.bb.storage.kv, 'set');
  await a.outcomeHost('child');
  expect(set).toHaveBeenCalledExactlyOnceWith('route-outcome-observed:host/child', expect.objectContaining({seq: 42}));
  set.mockClear();
  await a.outcomeHost('child');
  expect(set).not.toHaveBeenCalled();
 });
});

it('replays an owner request consumed between the native replay and queue read',async()=>{
 const f=await host();f.events.length=0;f.records.get('child')!.status='active';
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>{
  if(!f.events.length)f.events.push(
   {seq:1,createdAt:1,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'owner-r',initiator:'user'}},
   {seq:2,createdAt:2,type:'turn/started',scope:{kind:'turn',turnId:'owner-t'},data:{}},
   {seq:3,createdAt:3,type:'turn/input/accepted',scope:{kind:'turn',turnId:'owner-t'},data:{clientRequestId:'owner-r'}}
  );
  return [];
 });
 const result=await createServerAdapter(f.bb).outcomeHost('child');
 expect(result).toMatchObject({ownerEpisode:{requestId:'owner-r',turnId:'owner-t',closed:false},active:{id:'owner-t',kind:'owner',running:true}});
});
// A once-delivery state as outcome dispatch persists it: key = batch id, payload = the envelope text.
const onceState=(envelope:{batchId:string;[k:string]:unknown},extra:object={}):any=>({key:envelope.batchId,projectId:'proj_test',target:'child',digest:'d',payload:JSON.stringify(envelope),reason:'helper-result',sender:'coord',state:'uncertain',tries:1,nextAt:0,at:0,...extra});
it('outcome recovery resumes after persisted native cursor and requires content plus provenance',async()=>{
 const f=await host(),a=createServerAdapter(f.bb),envelope={version:1 as const,batchId:'outcome-batch',records:[]};
 const intent:any=onceState(envelope,{probeStartSeq:1200,probeAfterSeq:1300});
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>[]);
 f.harness.inspection.sdk.stub('threads.events.list',async(args:any)=>{
  expect(args.afterSeq).toBe('1300');
  return [{seq:1301,createdAt:1,type:'client/turn/requested',scope:{kind:'thread'},data:{senderThreadId:'coord',originPluginId:'wprojects',input:[{type:'text',text:JSON.stringify(envelope)},descriptorPart({reason:'helper-result',deliveryId:envelope.batchId})]}}];
 });
 expect(await a.onceDelivery.probe(intent)).toEqual({state:'accepted'});
 intent.sender='foreign';expect(await a.onceDelivery.probe(intent)).toEqual({state:'uncertain',afterSeq:1301});
});
it('outcome recovery pages at most ten native pages and keeps incomplete absence uncertain',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);let pages=0;
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>[]);
 f.harness.inspection.sdk.stub('threads.events.list',async(args:any)=>{
  pages++;const after=Number(args.afterSeq);return Array.from({length:100},(_,n)=>({seq:after+n+1,createdAt:1,type:'client/turn/requested',scope:{kind:'thread'},data:{}}));
 });
 expect(await a.onceDelivery.probe(onceState({version:1,batchId:'b',records:[]},{probeStartSeq:1200,probeAfterSeq:1300}))).toEqual({state:'uncertain',afterSeq:2300});
 expect(pages).toBe(10);
});
it('joins native userMessage content to retained request provenance across probe pages and restart',async()=>{
 const f=await host(),a=createServerAdapter(f.bb),envelope={version:1 as const,batchId:'join-batch',records:[]};
 const intent:any=onceState(envelope);
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>[]);
 f.harness.inspection.sdk.stub('threads.events.list',async()=>[{seq:1,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'r',senderThreadId:'coord',originPluginId:'wprojects',input:[descriptorPart({reason:'helper-result',deliveryId:envelope.batchId})]}}]);
 const first:any=await a.onceDelivery.probe(intent);expect(first).toMatchObject({state:'uncertain',afterSeq:1,requestIds:['r']});
 f.harness.inspection.sdk.stub('threads.events.list',async()=>[{seq:2,type:'item/completed',scope:{kind:'turn',turnId:'t'},data:{item:{type:'userMessage',clientRequestId:'r',content:[{type:'text',text:JSON.stringify(envelope)}]}}}]);
 const restarted=createServerAdapter(f.bb);
 expect(await restarted.onceDelivery.probe({...intent,probeAfterSeq:first.afterSeq,probeRequestIds:first.requestIds})).toEqual({state:'accepted'});
 for(const clientRequestId of ['foreign',undefined]){
  f.harness.inspection.sdk.stub('threads.events.list',async()=>[{seq:2,type:'item/completed',scope:{kind:'turn',turnId:'t'},data:{item:{type:'userMessage',clientRequestId,content:[{type:'text',text:JSON.stringify(envelope)}]}}}]);
  expect(await restarted.onceDelivery.probe({...intent,probeAfterSeq:1,probeRequestIds:['r']})).toMatchObject({state:'uncertain'});
 }
});
it('queue triggers follow existing idle/failure handling, resume and catalog changes',async()=>{
 const {DirectionQueueService}=await import('./direction-queue');const kick=vi.spyOn(DirectionQueueService.prototype,'kick');
 try{const f=await enabledHost();f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord',directionQueue:{queueId:'q',itemId:'i',claimId:'c'}});
 kick.mockClear();await f.harness.behavior.emitThreadEvent('thread.idle',{thread:f.records.get('child')!,lastAssistantText:null});expect(kick).toHaveBeenCalledWith('proj_test');
 kick.mockClear();await f.harness.behavior.emitThreadEvent('turn.failed',{threadId:'child',requestId:'request',turnId:null,errorInfo:null,inputAccepted:false,rateLimits:null,attemptNumber:2,originPluginId:null});
 // R4: turn.failed only schedules the journal pass; the queue hears of the failure when that pass ends.
 await vi.waitFor(()=>expect(kick).toHaveBeenCalledWith('proj_test'));
 kick.mockClear();await f.harness.behavior.callRpc('setPaused',{threadId:'coord',paused:false});expect(kick).toHaveBeenCalledWith('proj_test');
 }finally{kick.mockRestore();}
});

// P3b plan review M2: the counter signal is wired at the host boundary. A ThreadResponse-shaped `experimental_thread.events`
// goes through completionBridge().onEvents and register into the stale detector, with no timer advance.
it('P3b a changed agent count on experimental_thread.events evaluates the idle thread; an unchanged one does not', async () => {
  const { StaleBackground } = await import('./stale-background');
  const armIdle = vi.spyOn(StaleBackground.prototype, 'armIdle'), tick = vi.spyOn(StaleBackground.prototype, 'tick');
  const own = () => tick.mock.calls.filter(([, ids]) => ids?.length === 1 && ids[0] === 'child').length;
  try {
    const f = await enabledHost(); f.setMetadata('child', { projectChild: true, coordinatorThreadId: 'coord' });
    const child = (agents: number) => ({ ...f.records.get('child')!, status: 'idle' as const, activeBackgroundAgentCount: agents });
    await f.harness.behavior.emitThreadEvent('thread.idle', { thread: child(0), lastAssistantText: null });
    await vi.waitFor(() => expect(armIdle).toHaveBeenCalledWith('proj_test', 'child'));
    const before = own();
    await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: child(0), sequence: 61 });
    await new Promise(r => setTimeout(r, 50));
    expect(own()).toBe(before);
    await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: child(1), sequence: 62 });
    await vi.waitFor(() => expect(own()).toBe(before + 1));
  } finally { armIdle.mockRestore(); tick.mockRestore(); }
});

// P3b code review H2: the counter signal does not wait behind the coalesced completion drain of an earlier event.
it('P3b review H2: a DTO reaches the stale detector while the previous event of that thread is still draining', async () => {
  const { StaleBackground } = await import('./stale-background');
  const signal = vi.spyOn(StaleBackground.prototype, 'signal');
  let release!: () => void; const held = new Promise<void>(r => { release = r; });
  const notify = vi.spyOn(CompletionEvents.prototype, 'notify').mockImplementationOnce(() => held);
  try {
    const f = await enabledHost(); f.setMetadata('child', { projectChild: true, coordinatorThreadId: 'coord' });
    const child = (agents: number) => ({ ...f.records.get('child')!, status: 'idle' as const, activeBackgroundAgentCount: agents });
    await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: child(0), sequence: 61 });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1)); // the first event's drain is held
    await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: child(1), sequence: 62 });
    expect(signal).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'child', activeBackgroundAgentCount: 1 }));
    release();
  } finally { release(); signal.mockRestore(); notify.mockRestore(); }
});

// R4: the host event handler records and schedules, then returns; it never awaits a coalesced job.
it('R4 a journal event handler returns while its coalesced completion job is still running', async () => {
  const f = await host(); const observe = vi.fn(() => new Promise<void>(() => {}));
  const off = completionBridge(f.bb).onEvents(observe);
  // observe never settles, so a handler that awaited it would never return: returning is the proof, no wall-clock race.
  const emitted = f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: f.records.get('child')!, sequence: 51 }).then(() => 'returned');
  expect(await emitted).toBe('returned');
  expect(observe).toHaveBeenCalledTimes(1); off();
});

// R4: journal recovery runs on terminal thread events only (idle, failed, archived, deleted and turn.failed),
// with the event's own facts; a non-terminal journal event starts none. Each handler returns before its pass.
it('R4 terminal thread events schedule journal passes with their facts and return; journal events schedule none', async () => {
  const { Router } = await import('./router'); const original = Router.prototype.maintain;
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  // Each pass call re-checks the pending waits, so the test waits on passes themselves, not on a polling ceiling.
  const waits = new Set<() => void>();
  const until = (done: () => boolean) => new Promise<void>(resolve => { const check = () => { if (done()) { waits.delete(check); resolve(); } }; waits.add(check); check(); });
  const maintain = vi.spyOn(Router.prototype, 'maintain').mockImplementation(async function (this: InstanceType<typeof Router>, ...args: Parameters<typeof original>) {
    if (args[1]) return original.apply(this, args); for (const check of [...waits]) check(); await gate;
  });
  const passes = () => maintain.mock.calls.filter(args => !args[1]);
  // The latest maintenance job per journal lane: it settles when that lane's drain has run all its rounds,
  // whatever facts they carried, so a lost fact fails on the assertion below instead of hanging a wait.
  const { Maintenance } = await import('./maintenance'); const run = Maintenance.prototype.run;
  const lanes = new Map<string, Promise<void>>();
  const jobs = vi.spyOn(Maintenance.prototype, 'run').mockImplementation(function (this: InstanceType<typeof Maintenance>, key, job) {
    const promise = run.call(this, key, job); if (key.startsWith('journal:')) lanes.set(key, promise); return promise;
  });
  try {
    const f = await enabledHost(); f.setMetadata('child', { projectChild: true, coordinatorThreadId: 'coord' });
    // The gate holds every pass until release(), so a handler that awaited its pass would never return.
    const returned = async (run: () => Promise<unknown>) => expect(await run().then(() => 'returned')).toBe('returned');
    const child = () => f.records.get('child')!;
    await returned(() => f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: child(), sequence: 60 }));
    await new Promise(r => setTimeout(r, 50)); expect(passes()).toEqual([]);
    await returned(() => f.harness.behavior.emitThreadEvent('thread.failed', { thread: child(), error: 'boom' } as any));
    await until(() => passes().length > 0); expect(passes()).toEqual([['proj_test', false, ['child'], []]]);
    // While that pass waits, later facts are recorded for its next round; no handler waits for it.
    await returned(() => f.harness.behavior.emitThreadEvent('turn.failed', { threadId: 'child', requestId: 'request', turnId: null, errorInfo: null, inputAccepted: false, rateLimits: null, attemptNumber: 2, originPluginId: null }));
    await returned(() => f.harness.behavior.emitThreadEvent('thread.idle', { thread: child(), lastAssistantText: null }));
    await returned(() => f.harness.behavior.emitThreadEvent('thread.archived', { thread: { ...child(), archivedAt: 1 } } as any));
    await returned(() => f.harness.behavior.emitThreadEvent('thread.deleted', { thread: { ...child(), id: 'gone' } } as any));
    release();
    // `turn.failed` carries no project, so its facts drain in their own lane after an index lookup; the project
    // lane may finish first (that ordering is free, not a contract). Wait for both lanes' drains to settle.
    expect([...lanes.keys()].sort()).toEqual(['journal:proj_test', 'journal:thread:child']);
    await Promise.all(lanes.values()); expect(passes().flatMap(args => args[2] ?? [])).toEqual(expect.arrayContaining(['child', 'gone']));
    expect(passes().flatMap(args => args[3] ?? [])).toEqual([expect.objectContaining({ threadId: 'child', requestId: 'request', attemptNumber: 2 })]);
    expect(passes().every(args => args[2]?.length)).toBe(true);
  } finally { maintain.mockRestore(); jobs.mockRestore(); }
});

it('project RPC preserves the additive queue view and an old reader can omit it',async()=>{
 const f=await enabledHost();
 await f.bb.storage.kv.set('dq:proj_test:q',{schema:1,id:'q',projectId:'proj_test',name:'Build',createdAt:1,version:1,items:[{id:'i',title:'Task',role:'builder',profile:'quick',addedAt:1}]});
 const state=await f.harness.behavior.callRpc('projectState',{projectId:'proj_test'}) as any;
 expect(state.queues).toMatchObject({total:1,truncated:false,concurrency:{limit:5,occupied:0},queues:[{id:'q',items:[{id:'i',status:'queued'}]}]});
 // The full state is the union's last member (versioned-project-state); its enabled member is what an old reader parses.
 const enabled=(rpcContract.projectState.output as any).options.at(-1).options.find((option:any)=>option.shape.enabled.value===true);const oldState=enabled.omit({queues:true}).parse(state);expect(oldState).not.toHaveProperty('queues');expect(oldState).toMatchObject({enabled:true,projectId:'proj_test',coordinatorThreadId:'coord'});
});

it('final-failure handling completes its fake record write before the queue pass',async()=>{
 const {DirectionQueueService}=await import('./direction-queue');const {Router}=await import('./router');const order:string[]=[];
 const failed=vi.spyOn(Router.prototype,'failed').mockImplementation(async()=>{await Promise.resolve();order.push('final-write');});
 const pass=vi.spyOn(DirectionQueueService.prototype,'fillUnlocked').mockImplementation(async()=>{order.push('queue-pass');return{started:[]};});
 try{
  const f=await enabledHost();f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord',directionQueue:{queueId:'q',itemId:'i',claimId:'c'}});order.length=0;
  await f.harness.behavior.emitThreadEvent('turn.failed',{threadId:'child',requestId:'request',turnId:null,errorInfo:null,inputAccepted:false,rateLimits:null,attemptNumber:2,originPluginId:null});
  await vi.waitFor(()=>expect(order).toContain('queue-pass'));expect(order.indexOf('final-write')).toBeLessThan(order.indexOf('queue-pass'));
 }finally{pass.mockRestore();failed.mockRestore();}
});

it('production entrypoint exposes real 2a queue outcomes through the project RPC',async()=>{
 const f=await host(),a=createServerAdapter(f.bb),brain=new BrainStore(f.dir,a),at=1_700_000_000_000;
 await brain.init();await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
 const config=await brain.read('proj_test');config.coordinatorThreadId='coord';config.paused=true;await brain.save(config);brain.dispose();
 f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord',directionQueue:{queueId:'q',itemId:'i',claimId:'claim'}});
 await a.kvSet('dq:proj_test:q',{schema:1,id:'q',projectId:'proj_test',name:'Build',createdAt:1,version:1,items:[{id:'i',title:'Task',role:'builder',profile:'quick',addedAt:1,start:{claimId:'claim',claimedAt:2,executorThreadId:'child'}}]});
 f.records.get('child')!.status='active';f.events.splice(0,f.events.length,
  {seq:1,createdAt:at,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'r',initiator:'user'}},
  {seq:2,createdAt:at+1,type:'turn/started',scope:{kind:'turn',turnId:'work'},data:{}},
  {seq:3,createdAt:at+2,type:'turn/input/accepted',scope:{kind:'turn',turnId:'work'},data:{clientRequestId:'r'}});
 const {outcomeId}=await new Outcomes(a,()=>at+3).submit({projectId:'proj_test',threadId:'child',turnId:'work'},{projectId:'proj_test',threadId:'child',parentId:'coord'},{kind:'result',summary:'Built'},async()=>{});
 await registerServer(f.bb);
 const read=async()=>(await f.harness.behavior.callRpc('projectState',{projectId:'proj_test'}) as any).queues;
 expect(await read()).toMatchObject({concurrency:{occupied:1},queues:[{items:[{status:'running',outcome:{outcomeId,kind:'result'}}]}]});
 f.events.push({seq:4,createdAt:at+4,type:'turn/completed',scope:{kind:'turn',turnId:'work'},data:{status:'completed'}});f.records.get('child')!.status='idle';
 expect(await read()).toMatchObject({concurrency:{occupied:0},queues:[{items:[{status:'finished',outcome:{outcomeId,kind:'result'}}]}]});
});

describe('bounded result preview RPC', () => {
  const state={enabled:true,projectId:'proj_test',coordinatorThreadId:'coord',paused:false,spawnsUsed:0,brainPath:'/brain',claudeAcceptEditsInPlay:false,next:null};
  it('accepts 200 characters and rejects an unbounded lastResults entry', () => {
    expect(rpcContract.state.output.safeParse({...state,lastResults:{child:'x'.repeat(200)}}).success).toBe(true);
    expect(rpcContract.state.output.safeParse({...state,lastResults:{child:'x'.repeat(201)}}).success).toBe(false);
  });
});

describe('typed acceptance rework facts',()=>{
 it.each([['return',true],['ordinary',false],['other-result',false],['agent',false]])('reads the exact native request after reload: %s',async(kind,expected)=>{
  const f=await host();
  const envelope={schema:1,kind:'acceptance-return',outcomeId:kind==='other-result'?'different':'old',remark:'Fix',instruction:'Historical instruction'};
  f.events.push({seq:1,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'r',initiator:kind==='agent'?'agent':'user',senderThreadId:kind==='agent'?'coord':null,input:kind==='ordinary'?[{type:'text',text:'Hello'}]:[{type:'text',text:'Fix'},{type:'text',visibility:'agent-only',text:JSON.stringify(envelope)}]}});
  const nativeBytes=JSON.stringify(f.events);
  await f.bb.storage.kv.set('route-outcome-observed:host/child',{seq:42,requests:{},turns:[],latestWork:{id:'rework',requestId:'r',kind:'owner',running:false,seq:1}});
  expect(await createServerAdapter(f.bb).isAcceptanceRework!('child','rework','old')).toBe(expected);
  expect(await createServerAdapter(f.bb).isAcceptanceRework!('child','rework','old')).toBe(expected);
  expect(JSON.stringify(f.events)).toBe(nativeBytes);
  await expect(createServerAdapter(f.bb).isAcceptanceRework!('child','wrong','old')).rejects.toThrow('Work turn changed');
 });
});

describe('acceptance rework lineage',()=>{
 it('a retry or continuation turn of a rework is still the rework',async()=>{
  const f=await host();
  const envelope={schema:1,kind:'acceptance-return',outcomeId:'old',remark:'Fix',instruction:'Historical instruction'};
  f.events.push({seq:1,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'r',initiator:'user',senderThreadId:null,input:[{type:'text',text:'Fix'},{type:'text',visibility:'agent-only',text:JSON.stringify(envelope)}]}});
  await f.bb.storage.kv.set('route-outcome-observed:host/child',{seq:42,requests:{},turns:[],latestWork:{id:'cont',kind:'owner',running:false,seq:30,originRequestId:'r'}});
  expect(await createServerAdapter(f.bb).isAcceptanceRework!('child','cont','old')).toBe(true);
 });
});

it('P4 pages include hidden/archived intermediates with a fixed bound and never call archive',async()=>{
 const f=await host(),adapter=createServerAdapter(f.bb);
 f.harness.inspection.sdk.stub('threads.list',async()=>Array.from({length:21},(_,i)=>({id:`thr_fixture${i}`,parentThreadId:'thr_archived',archivedAt:1})) as any);
 const page=await adapter.archiveReadPage!('proj_test',true,20,20);
 expect(page.rows).toHaveLength(20);expect(page.hasMore).toBe(true);
 expect(f.harness.inspection.sdk.callsTo('threads.list').at(-1)?.[0]).toEqual({projectId:'proj_test',archived:true,includeHidden:true,offset:20,limit:21});
 expect(f.harness.inspection.sdk.callsTo('threads.archive')).toHaveLength(0);
 await expect(adapter.archiveReadPage!('proj_test',false,0,21)).rejects.toThrow(/bound/);
});

it('P4 observes replayed native events without journal writes; normal readers keep their durable cursor',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);
 f.harness.inspection.sdk.stub('threads.events.list',async()=>[{seq:42,type:'client/turn/rejected',createdAt:42,scope:{kind:'thread'},data:{requestId:'r'}}] as any);
 const set=vi.spyOn(f.bb.storage.kv,'set');set.mockClear();
 const observe=()=>a.archiveObservation!(()=>a.outcomeHost('child'));
 expect(await observe()).toMatchObject({seq:42});
 expect(set).not.toHaveBeenCalled();
 await a.outcomeHost('child');
 expect(set).toHaveBeenCalledExactlyOnceWith('route-outcome-observed:host/child',expect.objectContaining({seq:42}));
});

describe('native replay beyond its page bound (daily 2026-11-21: coordinator journal 1000+ events behind)',()=>{
 // `count` relevant events (2500 by default) after the stored seq 100: a replay reads at most 1000 per attempt.
 // `before` runs inside each synchronous native read, so a test can hold the event loop or record what it saw.
 const backlog=async(threadId='child',count=2500,before=(_afterSeq:number):void|Promise<void>=>{})=>{
  const f=await host(),a=createServerAdapter(f.bb),key=outcomeKey(OUTCOME_PREFIXES.observed,'host',threadId);
  await f.bb.storage.kv.set(key,{seq:100,requests:{},turns:[]});
  const events=Array.from({length:count},(_,n)=>({seq:101+n,type:'client/turn/rejected',createdAt:101+n,scope:{kind:'thread'},data:{requestId:`r${n}`}}));
  f.harness.inspection.sdk.stub('threads.events.list',async(args:any)=>{
   if(args.order==='desc')return events.slice(-1) as any;
   const after=Number(args.afterSeq??0),answer=events.slice(Math.max(0,after-100),Math.max(0,after-100)+Number(args.limit));await before(after);return answer as any;
  });
  const set=vi.spyOn(f.bb.storage.kv,'set');set.mockClear();
  const grow=(n:number)=>{for(let i=0;i<n;i++){const seq=101+events.length;events.push({seq,type:'client/turn/rejected',createdAt:seq,scope:{kind:'thread'},data:{requestId:`r${seq}`}});}};
  return {f,a,key,set,grow,head:()=>events.at(-1)!.seq,stored:async()=>((await f.bb.storage.kv.get(key)) as {seq:number}|undefined)?.seq};
 };
 const attempts=async(read:()=>Promise<{seq:number}>)=>{
  for(let n=1;n<=5;n++)try{return {n,seq:(await read()).seq};}catch(error){expect(error).toBeInstanceOf(NativeReplayIncomplete);}
  throw Error('no completion within five attempts');
 };
 it('durable replay persists each page, so the third attempt completes',async()=>{
  const {a,stored}=await backlog();
  await expect(a.outcomeHost('child')).rejects.toBeInstanceOf(NativeReplayIncomplete);
  expect(await stored()).toBe(1100);
  expect(await attempts(()=>a.outcomeHost('child'))).toEqual({n:2,seq:2600});
  expect(await stored()).toBe(2600);
 });
 it('archive and display observations carry replay progress in memory without KV writes',async()=>{
  const {a,set,stored}=await backlog();
  expect(await attempts(()=>a.archiveObservation!(()=>a.outcomeHost('child')))).toEqual({n:3,seq:2600});
  expect(set).not.toHaveBeenCalled();expect(await stored()).toBe(100);
  // A later observation starts from the retained prefix instead of failing again from the stored seq.
  expect(await attempts(()=>a.displayObservation!(()=>a.outcomeHost('child')))).toEqual({n:1,seq:2600});
  // A durable reader persists that prefix once, then the memory copy retires.
  expect(await attempts(()=>a.outcomeHost('child'))).toEqual({n:1,seq:2600});
  expect(await stored()).toBe(2600);
 });
 it('rotation continuity completes over the backlog in one capture instead of aborting the rotation',async()=>{
  const {f,a,stored}=await backlog('coord');
  f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
  const coordinator={id:'coord',projectId:'proj_test',providerId:'codex'} as any;
  const manifest=await collectContinuity({adapter:a,outcomes:new Outcomes(a,()=>1),queues:async()=>[],brain:f.dir,coordinator,children:[],directions:[],now:1});
  expect(manifest.watermark).toBe(2600);expect(await stored()).toBe(2600);
 });
 // Review of a18832e9: an attempt-count cap cut a strictly advancing replay off at 10,000 events.
 it.each([10_000,10_500])('rotation continuity completes over %i events, past ten bounded attempts',async count=>{
  const {f,a,stored}=await backlog('coord',count);
  f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
  const coordinator={id:'coord',projectId:'proj_test',providerId:'codex'} as any;
  const manifest=await collectContinuity({adapter:a,outcomes:new Outcomes(a,()=>1),queues:async()=>[],brain:f.dir,coordinator,children:[],directions:[],now:1});
  expect(manifest.watermark).toBe(100+count);expect(await stored()).toBe(100+count);
 });
 const capture=(f:any,a:any)=>{
  f.harness.inspection.sdk.stub('threads.interactions.list',async()=>[]);
  return collectContinuity({adapter:a,outcomes:new Outcomes(a,()=>1),queues:async()=>[],brain:f.dir,coordinator:{id:'coord',projectId:'proj_test',providerId:'codex'} as any,children:[],directions:[],now:1});
 };
 it('rotation continuity ends at a finite head while the journal grows faster than a page per read',async()=>{
  let reads=0,grow=(_n:number)=>{};
  const b=await backlog('coord',3000,()=>{if(++reads>500)throw Error('capture never ends');grow(120);});grow=b.grow;
  const manifest=await capture(b.f,b.a);
  expect(manifest.watermark).toBeGreaterThanOrEqual(3100);expect(await b.stored()).toBe(manifest.watermark);
  expect(reads).toBeLessThanOrEqual(40);expect(b.head()).toBeGreaterThan(manifest.watermark);
 });
 // Review of 89cbef46: a capture joined an in-flight replay whose answer predates events appended before the capture began.
 it('rotation continuity never takes a joined replay that predates its own head read',async()=>{
  let release!:()=>void,gated!:()=>void;const gate=new Promise<void>(r=>{release=r;}),inFlight=new Promise<void>(r=>{gated=r;});
  const b=await backlog('coord',950,after=>{if(after===1000&&gated){const g=gated;gated=undefined as any;g();return gate;}});
  const normal=b.a.outcomeHost('coord');
  await inFlight;b.grow(10);
  const manifest=capture(b.f,b.a);setTimeout(release,50);
  expect((await normal).seq).toBe(1050);
  expect((await manifest).watermark).toBe(1060);expect(await b.stored()).toBe(1060);
 });
 it('a series of short bounded attempts still yields to the event loop',async()=>{
  let fired=false;const seen:boolean[]=[];
  const {f,a}=await backlog('coord',60_000,()=>{seen.push(fired);});
  setTimeout(()=>{fired=true;},0);
  expect((await capture(f,a)).watermark).toBe(60_100);
  expect(seen.length).toBeGreaterThanOrEqual(600);expect(seen.indexOf(true)).toBeGreaterThan(0);expect(seen.indexOf(true)).toBeLessThan(seen.length-1);
 });
 it('yields to the event loop between full pages even when native reads resolve at once',async()=>{
  let fired=false;const seen:boolean[]=[];
  const {a}=await backlog('child',1000,()=>{const until=performance.now()+2;while(performance.now()<until){}seen.push(fired);});
  setTimeout(()=>{fired=true;},0);
  await expect(a.outcomeHost('child')).rejects.toBeInstanceOf(NativeReplayIncomplete);
  expect(seen).toHaveLength(10);expect(seen[0]).toBe(false);expect(seen.at(-1)).toBe(true);
 });
});

it('P4 and durable native replay do not share an in-flight writer; the observation scope rejects KV mutations',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);
 let release!:()=>void;const ready=new Promise<void>(r=>{release=r;});let reads=0;
 f.harness.inspection.sdk.stub('threads.events.list',async()=>{reads++;await ready;return [{seq:42,type:'client/turn/rejected',createdAt:42,scope:{kind:'thread'},data:{requestId:'r'}}] as any;});
 const set=vi.spyOn(f.bb.storage.kv,'set');set.mockClear();
 const observation=a.archiveObservation!(()=>a.outcomeHost('child')),durable=a.outcomeHost('child');release();
 await Promise.all([observation,durable]);expect(reads).toBe(2);expect(set).toHaveBeenCalledTimes(1);
 await expect(a.archiveObservation!(async()=>a.kvSet('synthetic',1))).rejects.toThrow(/discovery/);
 await expect(a.archiveObservation!(async()=>a.kvDelete('synthetic'))).rejects.toThrow(/discovery/);
 expect(set).toHaveBeenCalledTimes(1);
});



it('P1 observations leave inherited listing memoization and keep ordinary listing memoization intact',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);
 let pending=false,lists=0;
 f.harness.inspection.sdk.stub('threads.list',async()=>{lists++;return [...f.records.values()].map(t=>({...t,queuedWork:'none',activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},hasPendingInteraction:t.id==='child'&&pending}));});
 await a.listingPass!(async()=>{
  expect((await a.idleSignals('child')).pending).toBe(false);
  pending=true;
  expect((await a.idleSignals('child')).pending).toBe(false);
  expect(lists).toBe(1);
  await a.archiveObservation!(async()=>{
   expect((await a.idleSignals('child')).pending).toBe(true);
   await expect(async()=>a.kvSet('forbidden',1)).rejects.toThrow('discovery');
  });
  expect(lists).toBe(2);
  expect((await a.idleSignals('child')).pending).toBe(false);
  expect(lists).toBe(2);
 });
});
it('P1 concurrent and nested observations own replay promises; same-session reads and ordinary reads still coalesce',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});let reads=0;
 f.harness.inspection.sdk.stub('threads.events.list',async()=>{reads++;await gate;return [] as any;});
 const set=vi.spyOn(f.bb.storage.kv,'set');set.mockClear();
 const session=()=>a.archiveObservation!(()=>Promise.all([a.outcomeHost('child'),a.outcomeHost('child')]));
 const one=session(),two=session();
 const nested=a.archiveObservation!(async()=>Promise.all([a.outcomeHost('child'),a.archiveObservation!(()=>a.outcomeHost('child'))]));
 // Start ordinary reads while all observation reads remain in flight.
 const durable=Promise.all([a.outcomeHost('child'),a.outcomeHost('child')]);
 release();await Promise.all([one,two,nested,durable]);
 expect(reads).toBe(5);expect(set).not.toHaveBeenCalled();
});

it('explicit commit scope leaves observation-only KV protection for its owned mutation',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);
 await a.archiveObservation!(async()=>{
  await expect((async()=>a.kvSet('synthetic',1))()).rejects.toThrow(/discovery/);
  await a.commitScope!(async()=>a.kvSet('synthetic',2));
  await expect((async()=>a.kvSet('synthetic',3))()).rejects.toThrow(/discovery/);
 });
 expect(await a.kvGet('synthetic')).toBe(2);
});

it('spawn fence compares after board preparation and never reaches the SDK when revoked',async()=>{
 const f=await host(),adapter=createServerAdapter(f.bb);let allowed=true;
 f.harness.inspection.sdk.stub('environments.get',async()=>({hostId:'host'}));
 bindBoardDelivery(f.bb,{prepareFor:async()=>{allowed=false;return {blocks:[]};}} as any);
 await expect(adapter.spawnChild({projectId:'proj_test',coordinatorThreadId:'coord',title:'Child',prompt:'Work',providerId:'codex',model:'cheap',effort:'low',metadata:{}},()=>allowed)).rejects.toMatchObject({spawnPreflightRefusal:true,code:'fenced'});
 expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(0);
});
it('spawn preserves the service-assigned correlation ID only in existing metadata',async()=>{
 const f=await host(),adapter=createServerAdapter(f.bb);
 f.harness.inspection.sdk.stub('environments.get',async()=>({hostId:'host'}));f.harness.inspection.sdk.stub('threads.spawn',async()=>f.records.get('child')!);
 await adapter.spawnChild({spawnAttemptId:'service-attempt',projectId:'proj_test',coordinatorThreadId:'coord',title:'Child',prompt:'Work',providerId:'codex',model:'cheap',effort:'low',metadata:{}},()=>true);
 const [args]=f.harness.inspection.sdk.callsTo('threads.spawn')[0]!;
 expect(args).toMatchObject({pluginMetadata:{spawnAttemptId:'service-attempt'}});expect(args).not.toHaveProperty('spawnAttemptId');expect(args).not.toHaveProperty('fence');
});
async function nativeSpawnFixture(){
 const f=await host(),adapter=createServerAdapter(f.bb),brain=new BrainStore(f.dir,adapter);await brain.init();
 cleanups.push(async()=>brain.dispose());await brain.enable('proj_test',{providerId:'codex',model:'cheap',effort:'low'});
 const config=await brain.read('proj_test');config.coordinatorThreadId='coord';await brain.save(config);
 installFakeModels(adapter,brain);
 const protocol=new Protocol(adapter,brain,async()=>null);cleanups.push(()=>protocol.dispose());
 await writeFile(join(brain.path('proj_test'),'profiles.json'),JSON.stringify({version:1,default:'general',presets:[],minted:{},profiles:[{id:'general',name:'General',recommendedUse:'Routine',providerId:'codex',model:'cheap',permissionMode:'full',effort:{min:'low',default:'low',max:'low'},enabled:true,fallback:[],autoFallback:false,explicitOnly:false}]}));
 f.harness.inspection.sdk.stub('providers.models',async()=>({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models:[{model:'cheap',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]}));
 f.harness.inspection.sdk.stub('environments.get',async()=>({hostId:'host'}));
 return {...f,adapter,brain,protocol,config};
}
it('native spawn capacity reads the thread index inside an open listing pass; one build batch permits omitted IDs',async()=>{
 const f=await nativeSpawnFixture(),{adapter,protocol}=f;f.config.caps.maxChildren=1;await f.brain.save(f.config);
 await adapter.listingPass!(async()=>{
  await adapter.listChildFacts!('coord'); // Builds the project index once.
  const child=Object.assign(f.records.get('child')!,{status:'active',updatedAt:200});
  await f.harness.behavior.emitThreadEvent('thread.active',{thread:child});
  const before=f.harness.inspection.sdk.callsTo('threads.list').length;
  expect(await protocol.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'Work'},{projectId:'proj_test',threadId:'coord'})).toMatchObject({ok:false,refusal:'cap-reached'});
  expect(f.harness.inspection.sdk.callsTo('threads.list').length).toBe(before);
 });
 expect(f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata')).toEqual([[{threadIds:['coord','child','grandchild'],pluginId:'wprojects'}]]);
 expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(0);
});

it('a child metadata read that lands before spawn returns cannot leave the index without the spawn metadata',async()=>{
 const f=await nativeSpawnFixture(),{adapter,protocol}=f;
 f.harness.inspection.sdk.stub('threads.spawn',async(args:any)=>{
  const t=makeThreadResponse({id:'fresh',projectId:'proj_test',parentThreadId:'coord',environmentId:'env'});f.records.set('fresh',t);
  // The child's first tool call reads its metadata before the host stores it.
  expect(await adapter.getMetadata('fresh')).not.toHaveProperty('projectChild');
  f.metadata.set('fresh',args.pluginMetadata);return t;
 });
 expect(await protocol.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'Work'},{projectId:'proj_test',threadId:'coord'})).toMatchObject({ok:true,threadId:'fresh'});
 expect(await adapter.getMetadata('fresh')).toMatchObject({projectChild:true,coordinatorThreadId:'coord'});
});

it('refuses a spawn whose Project chat parent is reparented between claim and fence; nothing is created',async()=>{
 const f=await nativeSpawnFixture(),{protocol}=f;
 bindBoardDelivery(f.bb,{current:async()=>undefined,prepareFor:async()=>{await f.reparented('coord','outside');return {blocks:[]};}} as any);
 expect(await protocol.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'Work'},{projectId:'proj_test',threadId:'coord'})).toMatchObject({ok:false});
 expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(0);expect((await protocol.counters('proj_test')).spawnsUsed).toBe(0);
});

it('spawn fence keeps its captured chain: a direction spawn refuses when its Project chat moved on the host without an event',async()=>{
 const f=await nativeSpawnFixture(),{protocol}=f;f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
 bindBoardDelivery(f.bb,{current:async()=>undefined,prepareFor:async()=>{f.records.get('coord')!.projectId='proj_other';return {blocks:[]};}} as any);
 expect(await protocol.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'Work',profile:'general',direction:'child'},{projectId:'proj_test',threadId:'child'})).toMatchObject({ok:false,message:expect.stringContaining('Thread identity changed')});
 expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(0);expect((await protocol.counters('proj_test')).spawnsUsed).toBe(0);
});

it.each(['prepare','committed'] as const)('registered native spawn group respects the %s deadline boundary',async phase=>{
 const f=await nativeSpawnFixture(),registrations:any[]=[];let enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(r=>{enter=r;}),gate=new Promise<void>(r=>{release=r;});
 vi.spyOn(f.bb.agents,'registerTool').mockImplementation((def:any)=>{registrations.push(def);});
 f.adapter.registerTool({name:TOOL_NAMES.spawn,description:'Probe',parameters:{},execute:async(args,ctx)=>JSON.stringify(await f.protocol.invoke(TOOL_NAMES.spawn,args,ctx))});
 if(phase==='prepare')bindBoardDelivery(f.bb,{current:async()=>undefined,prepareFor:async()=>{enter();await gate;return {blocks:[]};}} as any);
 f.harness.inspection.sdk.stub('threads.spawn',async()=>{enter();await gate;return f.records.get('child')!;});
 vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
 const call=registrations[0].execute({role:'builder',prompt:'Echo'},{...callingContext,threadId:'coord'});let settled=false;void call.then(()=>{settled=true;});
 try{
  await Promise.race([entered,call.then((result:unknown)=>{throw Error('Spawn settled before effect: '+JSON.stringify(result));})]);expect(f.protocol.scheduler.owners(['project:proj_test','global-profiles'])).toEqual([]);await f.protocol.mutate('proj_test',async()=>{});
  await vi.advanceTimersByTimeAsync(9000);
  if(phase==='prepare'){expect(await call).toMatchObject({isError:true,content:[{type:'text',text:expect.stringContaining('No thread was created by this call')}]});release();await vi.waitFor(()=>expect(f.protocol.scheduler.owners(['project:proj_test'])).toEqual([]));expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(0);}
  else{expect(settled).toBe(false);release();expect(JSON.parse(await call)).toMatchObject({ok:true,threadId:'child'});expect(f.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(1);}
 }finally{release();await f.protocol.dispose();vi.useRealTimers();}
});

// Before R3 (e9884f27, same probe): send 18 RPCs (8 threads.get, 3 getPluginMetadata, 2 queue, 2 events, execution options),
// spawn 18 (7 threads.get, 1 threads.list), outcome 21 (11 threads.get, 6 getPluginMetadata). Authority now comes from the
// thread index; what remains is one parallel host read per captured authority row at the fence, the live turn journal and the write.
describe('R3 SDK RPCs per warm tool call (registered tools over the real adapter)',()=>{
 const tally=(calls:readonly {path:string}[])=>{const counts:Record<string,number>={};for(const call of calls)counts[call.path]=(counts[call.path]??0)+1;return counts;};
 async function warm(){
  const f=await host(),ctx={threadId:'coord',projectId:'proj_test'},profilesFile=join(f.dir,'projects/proj_test/profiles.json');
  // The pinned SDK harness strips per-call origin; supply it at the adapter seam (as above).
  const register=f.bb.agents.registerTool.bind(f.bb.agents);
  vi.spyOn(f.bb.agents,'registerTool').mockImplementation((def:any)=>register({...def,execute:(args:any,ctx:any)=>def.execute(args,{...ctx,turnOrigin:'provider',turnId:'turn-99'})}));
  await registerServer(f.bb);await f.harness.behavior.runCli(['enable','proj_test']);await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
  f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
  f.harness.inspection.sdk.stub('providers.models',async()=>({permissionCeiling:'full',providers:[],selectedOnlyModels:[],modelLoadError:null,models:[{model:'cheap',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]}));
  f.harness.inspection.sdk.stub('environments.get',async()=>({hostId:'host'}));
  await writeFile(profilesFile,JSON.stringify({version:1,default:'general',presets:[],minted:{},profiles:[{id:'general',name:'General',recommendedUse:'Routine',providerId:'codex',model:'cheap',permissionMode:'full',effort:{min:'low',default:'low',max:'low'},enabled:true,fallback:[],autoFallback:false,explicitOnly:false}]}));
  const measure=async(run:()=>Promise<unknown>)=>{const start=f.harness.inspection.sdk.calls.length;const result=await run();const calls=f.harness.inspection.sdk.calls.slice(start);return {result,counts:tally(calls),order:calls.map((c:any)=>c.path+(c.args?.[0]?.threadId?'('+c.args[0].threadId+')':''))};};
  return {...f,ctx,measure};
 }
 it('send',async()=>{
  const f=await warm();
  const send=()=>f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'child',text:'hello'},f.ctx).then(raw=>JSON.parse(raw as string));
  await send();
  const {result,counts,order}=await f.measure(send);
  expect(result).toMatchObject({ok:true,delivery:'sent'});
  // Target turn journal (queue, events, status), fresh authority for the captured chain (target and caller, in parallel), the send and its receipt.
  expect(order).toEqual(['threads.queuedMessages.list(child)','threads.events.list(child)','threads.get(child)','threads.get(child)','threads.get(coord)','threads.send(child)','threads.updatePluginMetadata(child)']);
  expect(counts['threads.getPluginMetadata']).toBeUndefined();
 });
 it('spawn',async()=>{
  const f=await warm();
  f.harness.inspection.sdk.stub('threads.spawn',async()=>{const id='spawned-'+f.records.size;const t=makeThreadResponse({id,projectId:'proj_test',parentThreadId:'coord',environmentId:'env'});f.records.set(id,t);return t;});
  const spawn=()=>f.harness.behavior.callAgentTool(TOOL_NAMES.spawn,{role:'builder',prompt:'Work'},f.ctx).then(raw=>JSON.parse(raw as string));
  await spawn();
  const {result,counts,order}=await f.measure(spawn);
  expect(result).toMatchObject({ok:true});
  // Catalog through Models (effective, then resolve; the provider reads nested in each are the fake Models' own), the
  // spawn's provider check, environment, one identity read of the parent, the create, then the created child's readback.
  expect(order.slice(0,order.indexOf('threads.spawn')+1)).toEqual(['plugins.callRpc','providers.list','providers.models','plugins.callRpc','providers.list','providers.models','providers.list','environments.get','threads.get(coord)','threads.spawn']);
  expect(counts).toMatchObject({'threads.get':2,'threads.events.list':2});expect(counts['threads.list']).toBeUndefined();
 });
 it('outcome',async()=>{
  const f=await warm();
  await f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'child',text:'hello'},f.ctx); // Warms the index.
  f.events.push({id:'start-99',threadId:'child',seq:99,type:'turn/started',data:{},scope:{kind:'turn',turnId:'turn-99'},createdAt:2});
  const child=Object.assign(f.records.get('child')!,{status:'active',updatedAt:300});
  await f.harness.behavior.emitThreadEvent('thread.active',{thread:child});
  const outcome=()=>f.harness.behavior.callAgentTool(TOOL_NAMES.outcome,{kind:'result',summary:'done'},{threadId:'child',projectId:'proj_test'}).then(raw=>JSON.parse(raw as string));
  const {result,counts,order}=await f.measure(outcome);
  expect(result).toMatchObject({ok:true});
  // Only the live turn journal remains: read once at arrival to bind the running turn (L5), by preflight and again at commit; authority reads none.
  expect(counts).toEqual({'threads.queuedMessages.list':3,'threads.events.list':3,'threads.get':3});
 });
});

// The pre-SDK fence re-reads every row the claim decided on and compares the host with the claim's capture, never
// with the live index: a change between claim and fence, an intermediate hop or the caller itself refuses not-sent.
describe('R3 fresh authority at the pre-SDK fence',()=>{
 async function sendFixture(){
  const f=await host(),ctx={threadId:'coord',projectId:'proj_test'};
  const register=f.bb.agents.registerTool.bind(f.bb.agents);
  vi.spyOn(f.bb.agents,'registerTool').mockImplementation((def:any)=>register({...def,execute:(args:any,ctx:any)=>def.execute(args,{...ctx,turnOrigin:'provider',turnId:'turn-99'})}));
  await registerServer(f.bb);await f.harness.behavior.runCli(['enable','proj_test']);await f.harness.behavior.runCli(['coordinator','proj_test','--thread','coord']);
  f.setMetadata('child',{projectChild:true,coordinatorThreadId:'coord'});
  const send=(threadId:string,text='hello')=>f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId,text},ctx).then(raw=>JSON.parse(raw as string));
  const sent=()=>f.harness.inspection.sdk.callsTo('threads.send').length;
  return {...f,send,sent};
 }
 it('refuses when the target is reparented between claim and fence, even though the index and the host agree',async()=>{
  const f=await sendFixture();expect(await f.send('child')).toMatchObject({ok:true});
  let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>{enter=r;}),gate=new Promise<void>(r=>{release=r;});
  bindBoardDelivery(f.bb,{prepare:async()=>{enter();await gate;return {blocks:[]};},accepted:async()=>{}} as any);
  const before=f.sent(),call=f.send('child','two');
  await entered;await f.reparented('child',null);release();
  expect(await call).toMatchObject({ok:false,delivery:'not-sent'});expect(f.sent()).toBe(before);
 });
 it('refuses when an intermediate hop moved on the host before its event arrived',async()=>{
  const f=await sendFixture();expect(await f.send('grandchild')).toMatchObject({ok:true});
  const before=f.sent();f.records.get('child')!.parentThreadId=null;
  expect(await f.send('grandchild','two')).toMatchObject({ok:false,delivery:'not-sent'});expect(f.sent()).toBe(before);
  // The fresh rows healed the index: the next claim refuses before any host write.
  expect(await f.send('grandchild','three')).toMatchObject({ok:false,refusal:'not-descendant'});expect(f.sent()).toBe(before);
 });
 it('a failed identity read at the fence is not-sent and refunds the send slot',async()=>{
  const f=await sendFixture();expect(await f.send('child')).toMatchObject({ok:true});
  const sends=async()=>((await f.bb.storage.kv.get('counters:proj_test')) as any)?.sendTimes?.length??0,before=f.sent(),used=await sends();expect(used).toBeGreaterThan(0);
  // Fail only the fence's identity reads: the board is prepared after the claim and right before them.
  bindBoardDelivery(f.bb,{prepare:async()=>{f.harness.inspection.sdk.stub('threads.get',async()=>{throw Error('HTTP 503: transient');});return {blocks:[]};},accepted:async()=>{}} as any);
  expect(await f.send('child','two')).toMatchObject({ok:false,delivery:'not-sent'});
  expect(f.sent()).toBe(before);expect(await sends()).toBe(used);
 });
 it.each([['archived',(t:any)=>{t.archivedAt=123;}],['moved to another project',(t:any)=>{t.projectId='proj_other';}]] as const)('refuses when the caller was %s on the host before its event arrived',async(_name,change)=>{
  const f=await sendFixture();expect(await f.send('child')).toMatchObject({ok:true});
  const before=f.sent();change(f.records.get('coord')!);
  expect(await f.send('child','two')).toMatchObject({ok:false,delivery:'not-sent'});expect(f.sent()).toBe(before);
 });
});

describe("A1r report reads named rows, never the project", () => {
  /** Threads whose plan (stock head state, L7) was read since call `start`. */
  const planReads=(f:{harness:any},start:number)=>f.harness.inspection.sdk.calls.slice(start).filter((c:any)=>c.path==='threads.experimental_headState').map((c:any)=>(c.args[0] as {threadId:string}).threadId);
  /** A warm index (as after activation), Tasks plans served, and the host calls made after warming. */
  async function warm(setup: (f: Awaited<ReturnType<typeof host>>) => void = () => {}) {
    const f = await host();
    for (const id of ["child", "grandchild"]) f.setMetadata(id, { projectChild: true, coordinatorThreadId: "coord" });
    setup(f);
    f.harness.inspection.sdk.stub("threads.experimental_headState", async () => ({ pendingTodos: null }) as any);
    const a = createServerAdapter(f.bb), brain = new BrainStore(f.dir, a);
    await brain.init(); await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
    const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config);
    const p = new Protocol(a, brain, async () => null); a.workOutcomes = p.router.outcomes;
    cleanups.push(async () => { await p.dispose(); brain.dispose(); });
    await a.warmThreadIndex!("proj_test");
    const start = f.harness.inspection.sdk.calls.length;
    const lists = () => f.harness.inspection.sdk.calls.slice(start).filter(c => c.path === "threads.list").map(c => c.args[0] as { threadIds?: string[] });
    const report = (threadId: string) => p.invoke(TOOL_NAMES.report, { threadId }, { projectId: "proj_test", threadId: "coord" }) as Promise<any>;
    return { ...f, a, p, lists, report };
  }

  it("report depth-2 open records project parents without threads.get", async () => {
    const f=await warm(),outcomes=f.p.router.outcomes;
    for(let i=0;i<10;i++)await outcomes.insert({version:1,
      outcomeId:outcomeKey(OUTCOME_PREFIXES.record,"proj_test","grandchild","t"+i,"result"),
      projectId:"proj_test",threadId:"grandchild",parentId:"child",turnId:"t"+i,
      createdAt:i+1,kind:"result",summary:"done",evidence:[],implications:[]});
    // Measure the report's projection, excluding independent preflight/journal reads.
    const delivery=f.p.router.outcomeDelivery,view=delivery.view.bind(delivery);
    const parentGets:string[]=[],scope=new AsyncLocalStorage<boolean>();
    f.harness.inspection.sdk.stub('threads.get',async({threadId}:{threadId:string})=>{
      if(scope.getStore())parentGets.push(threadId);
      const t=f.records.get(threadId);if(!t)throw Error('HTTP 404');return t;
    });
    // Attribute reads to this projection's async chain, not unrelated concurrent
    // board outcomeHost reads that happen between view's start and finish.
    const projection=vi.spyOn(delivery,"view").mockImplementation((...args)=>scope.run(true,()=>view(...args)));
    expect(await f.report("grandchild")).toMatchObject({ok:true});
    expect(projection).toHaveBeenCalled();
    expect(parentGets).toEqual([]);
    expect(await f.p.router.outcomeDelivery.view("coord","proj_test")).toMatchObject({queued:true});
  });

  it("S3 sweep reads named rows and pins without thread gets", async () => {
    const f = await warm();
    f.records.get("child")!.pinnedAt = 42;
    f.records.get("grandchild")!.updatedAt = Date.now();
    f.listOnly.set("grandchild", {hasPendingInteraction:true,activity:{activeBackgroundCommandCount:1,activeBackgroundAgentCount:0}});
    const start=f.harness.inspection.sdk.calls.length;
    const facts = await f.p.closeSweep.facts("proj_test");
    expect(f.lists()).toEqual([expect.objectContaining({threadIds:expect.arrayContaining(["coord","child","grandchild"])})]);
    expect(facts.tasks.find(t=>t.id==="child")).toMatchObject({pinned:true,pending:true,backgroundWork:true});
    expect(f.harness.inspection.sdk.calls.slice(start).filter(c=>c.path==="threads.get" && (c.args[0] as {threadId:string}).threadId!=="coord")).toEqual([]);
  });

  it("S3 sweep fails instead of hiding questions when rows fail", async () => {
    const f = await warm();
    f.harness.inspection.sdk.stub("threads.list", async () => {throw Error("HTTP 503 list down");});
    expect(await f.p.invoke(TOOL_NAMES.sweep,{}, {projectId:"proj_test",threadId:"coord"})).toMatchObject({ok:false});
    await expect(f.p.closeSweep.facts("proj_test")).rejects.toThrow("503");
  });


  it('S1 state shares fresh plans including coordinator and emits complete content-free read spans',async()=>{
    const f=await warm();
    const {createProjectReads}=await import('./project-reads');
    const logs:string[]=[];f.a.deliveryLog=message=>logs.push(message);
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
    const before=f.harness.inspection.sdk.calls.length;
    const state=await reads.projectState('proj_test');
    expect(state).toMatchObject({enabled:true,agents:{ready:1}});
    expect(planReads(f,before).sort()).toEqual(['child','coord','grandchild']);
    const spans=logs.filter(line=>line.startsWith('wprojects-tool-stage ')).map(line=>JSON.parse(line.slice('wprojects-tool-stage '.length)));
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({stage:'projectState.total',phase:'end',status:'ok'});
    expect(new Set(spans.map(s=>s.invocationId)).size).toBe(1);
    expect(spans[0]).toMatchObject({projectId:'proj_test',caller:'other',joiners:{}});
    expect(spans.every(s=>!JSON.stringify(s).includes('grandchild'))).toBe(true);
    for(const stage of ['config','counters','coordinator','children','profiles','metadata','router','rotation','tasksBoard','plans','queues','board']){
      expect(spans[0].stages['projectState.'+stage]).toEqual(expect.any(Number));
    }
    logs.length=0;
    // README § Plan reads: with no thread signal the next build answers plans from memory; a signal re-reads only its thread.
    const second=f.harness.inspection.sdk.calls.length;
    await reads.projectState('proj_test');
    expect(planReads(f,second)).toEqual([]);
    await f.harness.behavior.emitThreadEvent('thread.idle',{thread:f.records.get('child')!,lastAssistantText:null} as any);
    const third=f.harness.inspection.sdk.calls.length;
    await reads.projectState('proj_test');
    expect(planReads(f,third)).toEqual(['child']);
  });

  it.each(['unavailable','wrong-project'] as const)('S1 configured coordinator attention survives a %s state lookup',async failure=>{
    const f=await warm();
    const coordinator=await f.a.getThread('coord');
    const lookup=vi.spyOn(f.a,'getThread');
    if(failure==='unavailable')lookup.mockRejectedValueOnce(Error('transient lookup failure'));
    else lookup.mockResolvedValueOnce({...coordinator!,projectId:'proj_other'});
    f.listOnly.set('coord',{hasPendingInteraction:true});
    const {createProjectReads}=await import('./project-reads');
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
    const before=f.harness.inspection.sdk.calls.length;
    const state=await reads.projectState('proj_test');
    expect(state).toMatchObject({enabled:true,coordinatorStatus:failure==='unavailable'?'unavailable':'missing',waiting:{attention:[expect.objectContaining({threadId:'coord',kind:'question',role:'coordinator'})]}});
    expect(planReads(f,before)).toEqual(['coord']);
  });

  it('S1 the live listing heals membership and status before nodes, outcomes and Tasks counts',async()=>{
    const f=await warm();
    const routing=vi.spyOn(f.p.router,'readState');
    const {createProjectReads}=await import('./project-reads'),{readTasksBoard}=await import('./tasks-board-read');
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
    await reads.projectState('proj_test');
    // Native edits between builds, without events: the index is stale, and the next build's live listing is the fresh evidence.
    f.records.get('child')!.status='active';
    f.records.get('grandchild')!.parentThreadId='outside';
    const state=await reads.projectState('proj_test');
    expect(state.enabled).toBe(true);if(!state.enabled)throw Error('enabled');
    expect((await routing.mock.results.at(-1)!.value).nodes).toEqual([expect.objectContaining({id:'child',parentId:'coord',status:'active'})]);
    expect(Object.keys(state.outcomes??{})).toEqual(['child']);
    expect(state.rows).toMatchObject({working:1});
    const config=await f.p.brain.read('proj_test');
    const board=await f.p.observe(()=>readTasksBoard(f.a,config,{}));
    expect(board.status).toBe('available');expect(board.rows?.map(row=>row.rowThreadId)).toEqual(['child']);
    expect(state.agents).toMatchObject(board.counts!);expect(state.agents?.working).toBe(1);
  });

  it('S1 maintenance stays outside state stage observation',async()=>{
    const f=await warm(),logs:string[]=[],jobs:Promise<void>[]=[];
    const {toolStage}=await import('./tool-deadline'),{createProjectReads}=await import('./project-reads');
    const maintenance=()=>{const job=toolStage('listChildren.index',async()=>{});jobs.push(job);return job;};
    f.a.deliveryLog=line=>logs.push(line);
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{void maintenance();},labelNotice:()=>undefined,recoverCoordinator:maintenance});
    await reads.projectState('proj_test');await Promise.all(jobs);
    expect(jobs).toHaveLength(2);
    const records=logs.filter(line=>line.startsWith('wprojects-tool-stage ')).map(line=>JSON.parse(line.slice('wprojects-tool-stage '.length)));
    expect(records).toHaveLength(1);expect(records[0].stages).not.toHaveProperty('listChildren.index');
  });

  it('S1 state reuses only named idle helper stamps and shares the board workspace queue proof',async()=>{
    const f=await warm(f=>{f.records.get('grandchild')!.archivedAt=10;});
    const {createProjectReads}=await import('./project-reads');
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
    await reads.projectState('proj_test');
    expect(await f.bb.storage.kv.get(outcomeKey(OUTCOME_PREFIXES.observed,'host','grandchild'))).toMatchObject({rowAt:f.records.get('grandchild')!.updatedAt});
    const start=f.harness.inspection.sdk.calls.length;
    await reads.projectState('proj_test');
    expect(f.harness.inspection.sdk.calls.slice(start).filter(c=>c.path==='threads.events.list'&&(c.args[0] as {threadId:string}).threadId==='grandchild'&&(c.args[0] as any).order!=='desc')).toEqual([]);
  });

  it.each(['clear','service','unavailable'] as const)('S1 state and board keep identical helper proofs with %s workspace queues and newer work',async mode=>{
    const f=await warm(f=>{f.records.get('grandchild')!.updatedAt=100;f.records.get('grandchild')!.archivedAt=10;});
    f.harness.inspection.sdk.stub('threads.events.list',async()=>[] as any);
    const global=vi.fn(async()=>{if(mode==='unavailable')throw Error('queue unavailable');return mode==='service'?[{threadId:'grandchild',state:'queued',serviceTurn:{version:1,visibility:'hidden'}}]:[];});
    f.harness.inspection.sdk.stub('threads.queue.list',global as any);
    const record={version:1 as const,outcomeId:outcomeKey(OUTCOME_PREFIXES.record,'proj_test','grandchild','work','s1'),projectId:'proj_test',threadId:'grandchild',parentId:'child',turnId:'work',createdAt:1,kind:'result' as const,summary:'Delivered',evidence:[],implications:[]};
    await f.p.router.outcomes.insert(record);await f.p.router.outcomes.settle(record,{state:'accepted',at:1});
    const key=outcomeKey(OUTCOME_PREFIXES.observed,'host','grandchild');
    await f.bb.storage.kv.set(key,{seq:1,requests:{},turns:[],latestWork:{id:'work',kind:'work',seq:1,running:false,endedAt:1}});
    const helperModule=await import('./helper-progress'),proofs=vi.spyOn(helperModule,'readHelperProgress');
    const {createProjectReads}=await import('./project-reads'),{readTasksBoard}=await import('./tasks-board-read');
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
    const set=vi.spyOn(f.bb.storage.kv,'set');
    const state=await reads.projectState('proj_test') as any;
    const expected=mode==='clear'?{grandchild:'result'}:{};
    expect(state.helperProgress).toEqual(expected);expect(global).toHaveBeenCalledTimes(1);
    expect(set.mock.calls.every(([k,v])=>String(k).startsWith(OUTCOME_PREFIXES.observed)&&typeof (v as any).rowAt==='number')).toBe(true);
    const config=await f.p.brain.read('proj_test');
    expect(await f.p.observe(()=>readTasksBoard(f.a,config,{}))).toMatchObject({status:'available'});
    expect(await proofs.mock.results.at(-1)!.value).toEqual(state.helperProgress);
    expect(global).toHaveBeenCalledTimes(2);
    f.records.get('grandchild')!.updatedAt=101;
    // New work on a thread comes with a host event, which drops its settled row (README § Settled reads).
    await f.harness.behavior.emitThreadEvent('experimental_thread.events' as any,{thread:f.records.get('grandchild')!,sequence:4} as any);
    f.harness.inspection.sdk.stub('threads.events.list',async({threadId,afterSeq}:any)=>threadId==='grandchild'&&Number(afterSeq??0)<4?[
      {seq:2,createdAt:2,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'new',initiator:'user',senderThreadId:'child'}},
      {seq:3,createdAt:3,type:'turn/started',scope:{kind:'turn',turnId:'new-work'},data:{}},
      {seq:4,createdAt:4,type:'turn/input/accepted',scope:{kind:'turn',turnId:'new-work'},data:{clientRequestId:'new'}},
    ] as any:[]);
    expect((await reads.projectState('proj_test') as any).helperProgress).toEqual({});
    expect((await f.bb.storage.kv.get(key) as any).rowAt).toBe(100); // Reduced active work cannot stamp.
    proofs.mockRestore();
  });

  // Stock has no plan-only attention fallback (L6): attention is the row's pending interaction; a failed plan read is per thread.
  it('S1 shared raw plans retain per-thread errors; attention is the rows\' pending interactions',async()=>{
    const f=await warm();
    for(const id of ['coord','child','grandchild'])f.listOnly.set(id,{hasPendingInteraction:true});
    f.harness.inspection.sdk.stub('threads.experimental_headState',async({threadId}:any)=>{if(threadId==='grandchild')throw Error('unavailable');return {pendingTodos:null} as any;});
    const {createProjectReads}=await import('./project-reads');
    const reads=createProjectReads({adapter:f.a,runtime:serverRuntime(f.bb),brain:f.p.brain,protocol:f.p,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
    const state=await reads.projectState('proj_test') as any;
    expect(state.agents).toBeUndefined();
    expect(state.attentionCount).toBe(3); // A failed plan read does not hide the row's pending question.
    const start=f.harness.inspection.sdk.calls.length;
    await reads.projectState('proj_test');
    expect(planReads(f,start)).toEqual(['grandchild']); // A failed read is never kept; settled plans are.
  });

  it('public board reads reuse archived helper stamps while discovery remains separate',async()=>{
    const f=await warm(f=>{
      f.records.get('grandchild')!.archivedAt=10;
      f.records.set('deep',{...f.records.get('grandchild')!,id:'deep',parentThreadId:'grandchild'});
      f.setMetadata('deep',{projectChild:true,coordinatorThreadId:'coord'});
    });
    const {readTasksBoard}=await import('./tasks-board-read');
    const config=await f.p.brain.read('proj_test');
    const board=()=>readTasksBoard(f.a,config,{});
    const cold=await board();expect(cold).toMatchObject({status:'available'});
    for(const id of ['grandchild','deep'])expect(await f.bb.storage.kv.get(outcomeKey(OUTCOME_PREFIXES.observed,'host',id))).toMatchObject({rowAt:f.records.get(id)!.updatedAt});
    const start=f.harness.inspection.sdk.calls.length,warmRead=await board();
    expect({...warmRead,observedAt:0}).toEqual({...cold,observedAt:0});
    expect(f.harness.inspection.sdk.calls.slice(start).filter(c=>c.path==='threads.events.list')).toEqual([]);
    // Public display observation reuses the same named-row stamps.
    const before=f.harness.inspection.sdk.calls.length;
    expect(await f.report('child')).toMatchObject({ok:true});
    const calls=f.harness.inspection.sdk.calls.slice(before);
    expect(calls.filter(c=>c.path==='threads.events.list'&&['grandchild','deep'].includes((c.args[0] as {threadId:string}).threadId)).length).toBe(0);
    expect(calls.filter(c=>c.path==='threads.list').some(c=>(c.args[0] as {threadIds?:string[]}).threadIds?.includes('deep'))).toBe(true);
  });
  it('display observation stamps an idle named row and discovery never does',async()=>{
    const f=await warm(),a=f.a,key='route-outcome-observed:host/child';
    const display=()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child'));
    await a.archiveObservation!(display);
    expect(await f.bb.storage.kv.get(key)).toBeUndefined();
    await a.displayObservation!(display);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({rowAt:100});
    const start=f.harness.inspection.sdk.calls.length;
    await a.displayObservation!(display);
    expect(f.harness.inspection.sdk.calls.slice(start).filter(c=>c.path==='threads.events.list')).toEqual([]);
    await expect(a.displayObservation!(async()=>a.kvSet('other',1))).rejects.toThrow(/discovery/);
    await expect(a.displayObservation!(async()=>a.kvDelete(key))).rejects.toThrow(/discovery/);
  });

  it('display joins its own in-flight canonical replay without another KV lookup',async()=>{
    const f=await warm(),a=f.a;
    let release!:()=>void,entered!:()=>void;
    const held=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
    f.harness.inspection.sdk.stub('threads.events.list',async()=>{entered();await held;return [] as any;});
    const get=vi.spyOn(f.bb.storage.kv,'get');
    await a.displayObservation!(async()=>{
      const replay=a.outcomeHost('child');await started;
      const count=get.mock.calls.length,display=a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child'));
      await new Promise<void>(r=>setImmediate(r));expect(get.mock.calls.length).toBe(count);
      release();await Promise.all([replay,display]);
    });
  });

  it('display observation loads a cold journal once and shares display reads only within that invocation',async()=>{
    const f=await warm(),a=f.a,key='route-outcome-observed:host/child';
    const get=vi.spyOn(f.bb.storage.kv,'get');
    const display=()=>a.rowPass!('proj_test',['child'],async()=>{
      await a.displayOutcomeHost!('child');await a.displayOutcomeHost!('child');
    });
    await a.displayObservation!(display);
    expect(get.mock.calls.filter(([k])=>k===key)).toHaveLength(1);
    get.mockClear();await a.displayObservation!(display);
    expect(get.mock.calls.filter(([k])=>k===key)).toHaveLength(1);
    get.mockClear();await a.outcomeHost('child');
    expect(get.mock.calls.filter(([k])=>k===key)).toHaveLength(1);
  });

  it.each(['unnamed','active','missing updatedAt','queued','reduced active'])('display observation does not stamp %s',async kind=>{
    const f=await warm(),a=f.a;
    if(kind==='active')f.records.get('child')!.status='active';
    if(kind==='missing updatedAt')delete (f.records.get('child') as any).updatedAt;
    if(kind==='queued')f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>[{initiator:'user',senderThreadId:null,origin:null,originPluginId:null}] as any);
    if(kind==='reduced active')await f.bb.storage.kv.set('route-outcome-observed:host/child',{seq:100,requests:{},turns:[],active:{id:'work',kind:'work',seq:100,running:true}});
    const before=await f.bb.storage.kv.get('route-outcome-observed:host/child');
    await a.displayObservation!(()=>a.rowPass!('proj_test',kind==='unnamed'?[]:['child'],()=>a.displayOutcomeHost!('child')));
    expect(await f.bb.storage.kv.get('route-outcome-observed:host/child')).toEqual(before);
  });
  it('an older observation cannot roll back a newer observed cursor',async()=>{
    const f=await warm(),a=f.a;
    let release!:()=>void,entered!:()=>void,first=true;
    const held=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
    f.harness.inspection.sdk.stub('threads.events.list',async()=>{
      const seq=first?4:8;first=false;
      if(seq===4){entered();await held;}
      return [{seq,createdAt:seq,type:'turn/completed',scope:{kind:'turn',turnId:'t'+seq},data:{status:'completed'}}] as any;
    });
    const display=()=>a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    const old=display();await started;f.records.get('child')!.updatedAt=200;
    await display();release();await old;
    expect(await f.bb.storage.kv.get('route-outcome-observed:host/child')).toMatchObject({seq:8,rowAt:200});
  });
  it.each([false,true])('stamp chain orders writes and survives failure=%s',async fail=>{
    const f=await warm(),a=f.a,key='route-outcome-observed:host/child';
    let release!:()=>void,entered!:()=>void,writes=0;
    const held=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
    const set=f.bb.storage.kv.set.bind(f.bb.storage.kv);
    vi.spyOn(f.bb.storage.kv,'set').mockImplementation(async(k,v)=>{
      if(k===key&&(v as any).rowAt!==undefined){writes++;if(writes===1){entered();await held;if(fail)throw Error('disk full');}}
      return set(k,v);
    });
    const display=()=>a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    const first=display();await started;f.records.get('child')!.updatedAt=200;
    const second=display();await new Promise<void>(r=>setImmediate(r));
    expect(writes).toBe(1);release();await Promise.all([first,second]);
    expect(writes).toBe(2);expect(await f.bb.storage.kv.get(key)).toMatchObject({rowAt:200});
  });
  it('failed stamp does not poison a waiting durable replay or the observed result',async()=>{
    const f=await warm(),a=f.a;
    let release!:()=>void,entered!:()=>void;
    const held=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
    vi.spyOn(f.bb.storage.kv,'set').mockImplementation(async(k,v)=>{if((v as any).rowAt!==undefined){entered();await held;throw Error('disk full');}});
    const observed=a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    await started;const durable=a.outcomeHost('child');release();
    await expect(observed).resolves.toHaveProperty('seq');await expect(durable).resolves.toHaveProperty('seq');
  });

  it('two display observations own separate replays and write identical stamps',async()=>{
    const f=await warm(),a=f.a,values:unknown[]=[];
    const set=f.bb.storage.kv.set.bind(f.bb.storage.kv);
    vi.spyOn(f.bb.storage.kv,'set').mockImplementation(async(key,value)=>{if(key==='route-outcome-observed:host/child')values.push(structuredClone(value));return set(key,value);});
    const display=()=>a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    await Promise.all([display(),display()]);
    expect(values).toHaveLength(2);expect(values[0]).toEqual(values[1]);
    expect(values[0]).not.toHaveProperty('active');expect(values[0]).not.toHaveProperty('queuedOwner');
  });
  it('an observation held across a complete durable replay cannot overwrite its cursor',async()=>{
    const f=await warm(),a=f.a;
    let entered!:()=>void,release!:()=>void,first=true;
    const started=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r);
    f.harness.inspection.sdk.stub('threads.events.list',async()=>{if(first){first=false;entered();await held;return [];}return [{seq:100,type:'turn/completed',createdAt:100,scope:{kind:'turn',turnId:'new'},data:{status:'completed'}}] as any;});
    const observed=a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    await started;await a.outcomeHost('child');release();await observed;
    expect(await f.bb.storage.kv.get('route-outcome-observed:host/child')).toMatchObject({seq:100});
    expect(await f.bb.storage.kv.get('route-outcome-observed:host/child')).not.toHaveProperty('rowAt');
  });
  it('a durable replay waits for an admitted observed stamp write',async()=>{
    const f=await warm(),a=f.a;
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r);
    const set=f.bb.storage.kv.set.bind(f.bb.storage.kv);
    vi.spyOn(f.bb.storage.kv,'set').mockImplementation(async(key,value)=>{if(key==='route-outcome-observed:host/child'&&(value as any).rowAt!==undefined){entered();await held;}return set(key,value);});
    const observed=a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    await started;let settled=false;const durable=a.outcomeHost('child').then(()=>settled=true);
    await new Promise<void>(r=>setImmediate(r));expect(settled).toBe(false);
    release();await Promise.all([observed,durable]);
  });

  it('a newer native work event changes updatedAt and misses the observed stamp',async()=>{
    const f=await warm(),a=f.a;
    const events=(base:number,id:string)=>[
      {seq:base+1,createdAt:base+1,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:id,initiator:'agent',senderThreadId:'coord'}},
      {seq:base+2,createdAt:base+2,type:'turn/started',scope:{kind:'turn',turnId:id},data:{}},
      {seq:base+3,createdAt:base+3,type:'turn/input/accepted',scope:{kind:'turn',turnId:id},data:{clientRequestId:id}},
      {seq:base+4,createdAt:base+4,type:'turn/completed',scope:{kind:'turn',turnId:id},data:{status:'completed'}},
    ];
    let newer=false;
    f.harness.inspection.sdk.stub('threads.events.list',async({afterSeq}:any)=>[...events(0,'old'),...(newer?events(4,'new'):[])].filter(e=>e.seq>Number(afterSeq)) as any);
    const display=()=>a.displayObservation!(()=>a.rowPass!('proj_test',['child'],()=>a.displayOutcomeHost!('child')));
    expect((await display()).latestWork).toMatchObject({id:'old',running:false});
    newer=true;f.records.get('child')!.updatedAt=200;
    expect((await display()).latestWork).toMatchObject({id:'new',running:false});
    expect(await f.bb.storage.kv.get('route-outcome-observed:host/child')).toMatchObject({seq:8,rowAt:200,latestWork:{id:'new'}});
  });

  it('S1 display reuses only a current idle pass stamp; authority and observations replay',async()=>{
    const f=await warm(),a=f.a;
    const display=()=>a.rowPass!("proj_test",["child"],()=>a.displayOutcomeHost!("child"));
    await display();
    f.harness.inspection.sdk.stub("threads.queuedMessages.list",async()=>[{
      initiator:"user",senderThreadId:null,origin:null,originPluginId:null,
    }] as any);
    await a.rowPass!("proj_test",["child"],async()=>{
      const start=f.harness.inspection.sdk.calls.length;
      const journal=await a.displayOutcomeHost!("child");
      expect(f.harness.inspection.sdk.calls.slice(start)).toEqual([]);
      expect(journal).not.toHaveProperty("queuedOwner");
      expect(journal).not.toHaveProperty("ownerEpisode");
    });
    expect(await a.outcomeHost("child")).toMatchObject({queuedOwner:true});
    const before=f.harness.inspection.sdk.calls.length;
    await Promise.all([display(),a.outcomeHost("child"),a.archiveObservation!(()=>a.outcomeHost("child"))]);
    const calls=f.harness.inspection.sdk.calls.slice(before);
    expect(calls.filter(c=>c.path==="threads.events.list")).toHaveLength(2);
    expect(calls.filter(c=>c.path==="threads.get")).toHaveLength(2);
    const previous=f.harness.inspection.sdk.calls.length;
    await a.displayOutcomeHost!("child"); // index row outside the pass is not fresh
    expect(f.harness.inspection.sdk.calls.slice(previous).some(c=>c.path==="threads.events.list")).toBe(true);
  });
  it('stamp preserves reduced active so a later interrupt ends the turn',async()=>{
    const f=await warm();
    let interrupted=false;
    f.harness.inspection.sdk.stub("threads.events.list",async({afterSeq}:any)=>[
      {seq:1,createdAt:1,type:"client/turn/requested",scope:{kind:"thread"},data:{requestId:"r",initiator:"agent",senderThreadId:"coord",originPluginId:null}},
      {seq:2,createdAt:2,type:"turn/started",scope:{kind:"turn",turnId:"work"},data:{}},
      {seq:3,createdAt:3,type:"turn/input/accepted",scope:{kind:"turn",turnId:"work"},data:{clientRequestId:"r"}},
      ...(interrupted?[{seq:4,createdAt:4,type:"system/thread/interrupted",scope:{kind:"thread"},data:{}}]:[]),
    ].filter(e=>e.seq>Number(afterSeq)) as any);
    await f.a.rowPass!("proj_test",["child"],()=>f.a.displayOutcomeHost!("child"));
    interrupted=true;
    expect((await f.a.outcomeHost("child")).latestWork).toMatchObject({id:"work",running:false});
  });

  it.each(['direct','observed'])('%s display stamps the pre-replay row and newer updatedAt misses at unchanged seq',async mode=>{
    const f=await warm(),a=f.a;
    f.harness.inspection.sdk.stub("threads.events.list",async()=>{f.records.get("child")!.updatedAt=200;return [];});
    const display=()=>{const read=()=>a.rowPass!("proj_test",["child"],()=>a.displayOutcomeHost!("child"));return mode==='direct'?read():a.displayObservation!(read);};
    await display();
    expect(await f.bb.storage.kv.get("route-outcome-observed:host/child")).toMatchObject({rowAt:100,seq:0});
    const start=f.harness.inspection.sdk.calls.length;
    await display();
    expect(f.harness.inspection.sdk.calls.slice(start).some(c=>c.path==="threads.events.list")).toBe(true);
    expect(await f.bb.storage.kv.get("route-outcome-observed:host/child")).toMatchObject({rowAt:200,seq:0});
    f.records.get("child")!.status="active";
    const active=f.harness.inspection.sdk.calls.length;
    await display();await display();
    expect(f.harness.inspection.sdk.calls.slice(active).filter(c=>c.path==="threads.events.list")).toHaveLength(2);
  });

  it('sweep tasksBoard reads named rows and no project pages',async()=>{
    const f=await warm();
    const result=await f.p.invoke(TOOL_NAMES.sweep,{section:"tasksBoard"},{projectId:"proj_test",threadId:"coord"}) as any;
    expect(result).toMatchObject({ok:true,tasksBoard:{status:"available"}});
    expect(f.lists()).toEqual([expect.objectContaining({threadIds:expect.arrayContaining(["coord","child","grandchild"])})]);
  });

  it.each(['direct','observed'])('S1 %s never stamps a row newer than an already running authority replay',async mode=>{
    const f=await warm(),a=f.a;
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(r=>{entered=r;}),held=new Promise<void>(r=>{release=r;});
    f.harness.inspection.sdk.stub("threads.events.list",async()=>{entered();await held;return [];});
    const authority=a.outcomeHost("child");await started;
    const get=vi.spyOn(f.bb.storage.kv,'get');get.mockClear();
    f.records.get("child")!.updatedAt=200;
    const read=()=>a.rowPass!("proj_test",["child"],()=>a.displayOutcomeHost!("child"));
    const display=mode==='direct'?read():a.displayObservation!(read);
    await new Promise<void>(r=>setImmediate(r));release();
    await Promise.all([authority,display]);
    if(mode==='observed')expect(get.mock.calls.filter(([k])=>k==='route-outcome-observed:host/child')).toHaveLength(1);
    const journal=await f.bb.storage.kv.get("route-outcome-observed:host/child") as {rowAt?:number}|undefined;
    expect(journal?.rowAt).not.toBe(200);
  });
  it("the fake host behaves like the host: get has no list-only fields; list honours threadIds and archived", async () => {
    const f = await host();
    f.records.set("old", makeThreadResponse({ id: "old", projectId: "proj_test", parentThreadId: "child", archivedAt: 5 }));
    f.listOnly.set("child", { hasPendingInteraction: true });
    expect(await f.bb.sdk.threads.get({ threadId: "child" })).not.toHaveProperty("hasPendingInteraction");
    expect(await f.bb.sdk.threads.list({ projectId: "proj_test", threadIds: ["child", "missing", "outside"], limit: 200 })).toEqual([expect.objectContaining({ id: "child", hasPendingInteraction: true })]);
    expect((await f.bb.sdk.threads.list({ projectId: "proj_test", archived: false, limit: 200 })).map(t => t.id)).not.toContain("old");
    expect((await f.bb.sdk.threads.list({ projectId: "proj_test", limit: 200 })).map(t => t.id)).toContain("old");
  });

  it("report reads its rows with one threadIds list and makes no project listing", async () => {
    const f = await warm(); f.records.get("grandchild")!.status = "active";
    await f.harness.behavior.emitThreadEvent("thread.active", { thread: f.records.get("grandchild")! });
    const result = await f.report("grandchild");
    expect(result).toMatchObject({ ok: true, derived: { direction: "child", state: "working", holder: "agent" }, tasksBoard: { status: "available" } });
    expect(f.lists()).toEqual([expect.objectContaining({ projectId: "proj_test", threadIds: expect.arrayContaining(["grandchild", "child", "coord"]) })]);
  });

  it("a helper on page 2 of a 250-thread project, its pending question seen through the row pass", async () => {
    const f = await warm(f => {
      for (let i = 0; i < 250; i++) f.records.set(`filler-${i}`, makeThreadResponse({ id: `filler-${i}`, projectId: "proj_test", parentThreadId: null }));
      f.records.set("late", makeThreadResponse({ id: "late", projectId: "proj_test", parentThreadId: "child", updatedAt: 100 }));
      f.setMetadata("late", { projectChild: true, coordinatorThreadId: "coord" });
    });
    expect([...f.records.keys()].indexOf("late")).toBeGreaterThanOrEqual(200);
    f.listOnly.set("late", { hasPendingInteraction: true });
    expect(await f.report("late")).toMatchObject({ ok: true, derived: { direction: "child", state: "needsYou", holder: "owner" } });
    expect(f.lists()).toEqual([expect.objectContaining({ threadIds: expect.arrayContaining(["late", "child", "coord"]) })]);
  });

  it("Board background Working is read from the row pass: no extra host listing or queue read", async () => {
    const f = await warm();
    f.listOnly.set("child", { activity: { activeBackgroundCommandCount: 1, activeBackgroundAgentCount: 0 } });
    f.records.get("child")!.updatedAt = Date.now();
    // Every signal read below must be served from rows the pass already read: host calls made inside one are attributed to it.
    const inside = new AsyncLocalStorage<string[]>(), signals = f.a.statusSignalsMany!.bind(f.a), added: string[][] = [];
    const calls = f.harness.inspection.sdk.calls, push = calls.push.bind(calls);
    calls.push = (...items) => { inside.getStore()?.push(...items.map(c => c.path)); return push(...items); };
    f.a.statusSignalsMany = ids => { const mine: string[] = []; added.push(mine); return inside.run(mine, () => signals(ids)); };
    const start = f.harness.inspection.sdk.calls.length;
    const sweep = await f.p.invoke(TOOL_NAMES.sweep, { section: "tasksBoard" }, { projectId: "proj_test", threadId: "coord" }) as any;
    expect(sweep.tasksBoard).toMatchObject({ status: "available", counts: { working: 1, idle: 0 }, rows: [{ rowThreadId: "child", group: "working" }] });
    expect(f.lists()).toEqual([expect.objectContaining({ threadIds: expect.arrayContaining(["coord", "child", "grandchild"]) })]);
    // The same host calls as the sweep made before Board background Working (recorded at 3ac0b179).
    const paths: Record<string, number> = {};
    for (const c of f.harness.inspection.sdk.calls.slice(start)) paths[c.path] = (paths[c.path] ?? 0) + 1;
    // Stock plans are one head-state and one interactions read per live Task row (L7) instead of one batched fork read.
    expect(paths).toEqual({ "threads.events.list": 1, "threads.experimental_headState": 2, "threads.get": 1, "threads.interactions.list": 2, "threads.list": 1, "threads.queuedMessages.list": 1 });
    expect((await f.report("child")).tasksBoard).toMatchObject({ status: "available", rows: [{ rowThreadId: "child", group: "working" }] });
    expect(f.lists().filter(args => !args.threadIds)).toEqual([]);
    const { createProjectReads } = await import("./project-reads");
    const reads = createProjectReads({ adapter: f.a, runtime: serverRuntime(f.bb), brain: f.p.brain, protocol: f.p, reconcile: () => {}, labelNotice: () => undefined, recoverCoordinator: async () => {} });
    // Admission is unchanged: background work does not occupy a task slot.
    expect(await reads.projectState("proj_test")).toMatchObject({ enabled: true, agents: { working: 1, ready: 0 }, running: { used: 0 }, limits: { children: { used: 0 } } });
    expect(added.length).toBeGreaterThanOrEqual(3);
    expect(added.flat()).toEqual([]);
    // Control: outside a pass the same port does list the project, and the attribution sees it.
    await f.a.statusSignalsMany(["child"]);
    expect(added.at(-1)).toContain("threads.list");
  });

  it("the Tasks board reads the index, archived rows included, with no listing", async () => {
    const f = await warm(f => {
      f.records.set("old", makeThreadResponse({ id: "old", projectId: "proj_test", parentThreadId: "child", archivedAt: 5, updatedAt: 100 }));
      f.setMetadata("old", { projectChild: true, coordinatorThreadId: "coord" });
    });
    const board = vi.spyOn(f.a, "readBoardThreads");
    const result = await f.report("child");
    expect(result).toMatchObject({ ok: true, tasksBoard: { status: "available" } });
    expect((await board.mock.results[0]!.value as { id: string }[]).map(t => t.id)).toEqual(expect.arrayContaining(["child", "grandchild", "old"]));
    expect(f.lists().filter(args => !args.threadIds)).toEqual([]);
  });

  it("report repairs a row whose event was missed", async () => {
    const f = await warm();
    Object.assign(f.records.get("child")!, { status: "active", updatedAt: Date.now() });
    expect((await f.a.threadRow!("child"))?.status).toBe("idle");
    expect(await f.report("child")).toMatchObject({ ok: true, derived: { direction: "child", state: "working", holder: "agent" } });
    expect((await f.a.threadRow!("child"))?.status).toBe("active");
  });

  it("an archived helper keeps its live descendant's question in derived, as the project listing did", async () => {
    const f = await warm(f => {
      f.records.set("arch", makeThreadResponse({ id: "arch", projectId: "proj_test", parentThreadId: "child", archivedAt: 5, updatedAt: 100 }));
      f.records.set("live", makeThreadResponse({ id: "live", projectId: "proj_test", parentThreadId: "arch", status: "active", updatedAt: 100 }));
      for (const id of ["arch", "live"]) f.setMetadata(id, { projectChild: true, coordinatorThreadId: "coord" });
      f.listOnly.set("live", { hasPendingInteraction: true });
    });
    expect(await f.report("child")).toMatchObject({ ok: true, derived: { direction: "child", state: "needsYou", holder: "owner" } });
    expect(f.lists()).toEqual([expect.objectContaining({ threadIds: expect.arrayContaining(["child", "arch", "live"]) })]);
  });

  it("a failed row read fails the report instead of hiding a question", async () => {
    const f = await warm(f => f.listOnly.set("grandchild", { hasPendingInteraction: true }));
    expect(await f.report("child")).toMatchObject({ ok: true, derived: { state: "needsYou" } });
    f.harness.inspection.sdk.stub("threads.list", async () => { throw new Error("HTTP 503 list down"); });
    const r = await f.report("child");
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty("derived");
  });
});

describe('bounded named row chunks',()=>{
 it.each([false,true])('runs at most four, preserves order and heals all rows; fails atomically (%s)',async(fail)=>{
  const f=await host(),a=createServerAdapter(f.bb),ids=Array.from({length:1001},(_,i)=>'named-'+i);
  const pending:{ids:string[];resolve:()=>void}[]=[];let active=0,max=0;
  f.harness.inspection.sdk.stub('threads.list',async({threadIds}:any)=>{
   max=Math.max(max,++active);await new Promise<void>(resolve=>pending.push({ids:threadIds,resolve}));active--;
   if(fail&&(threadIds[0]==='named-200'||threadIds[0]==='named-400'))throw Error('named chunk failed');
   return threadIds.map((id:string)=>makeThreadResponse({id,projectId:'proj_test',title:id,parentThreadId:'coord'}));
  });
  const consume=vi.fn(async()=>{const rows=[];for(const id of ids)rows.push(await a.threadRow!(id));return rows;});
  const read=a.rowPass!('proj_test',ids,consume),check=fail?expect(read).rejects.toThrow('named chunk failed'):undefined;
  await vi.waitFor(()=>expect(pending.length).toBe(4));expect(active).toBe(4);
  for(const job of pending.splice(0).reverse())job.resolve();
  if(fail){await check;expect(consume).not.toHaveBeenCalled();}
  else{
   await vi.waitFor(()=>expect(pending.length).toBe(2));for(const job of pending.splice(0).reverse())job.resolve();
   expect((await read).map(r=>r?.id)).toEqual(ids);
   expect((await a.threadRow!(ids[1000]!))?.title).toBe(ids[1000]);
  }
  expect(max).toBe(4);
 });
});

it.each([false,true])('board helper queue batching preserves mixed-state progress (queue failure=%s)',async failed=>{
 const f=await host();f.records.clear();
 const ids=['service','ordinary','claimed','exhausted','background','pending','clear','failure'];
 const rows=[makeThreadResponse({id:'coord',projectId:'proj_test'}),makeThreadResponse({id:'root',projectId:'proj_test',parentThreadId:'coord'}),...ids.map(id=>makeThreadResponse({id,projectId:'proj_test',parentThreadId:'root',status:'idle',updatedAt:Date.now()}))];
 for(const row of rows)f.records.set(row.id,row);
 f.harness.inspection.sdk.stub('threads.list',async()=>rows.map(t=>({...t,queuedWork:t.id==='ordinary'?'waiting':'none',hasPendingInteraction:t.id==='pending',activity:{activeBackgroundCommandCount:t.id==='background'?1:0,activeBackgroundAgentCount:0}})) as any);
 // Both endpoints use the host's state!=claimed predicate, including service rows.
 const stored=[{threadId:'service',state:'queued',serviceTurn:{version:1,visibility:'hidden'}},{threadId:'ordinary',state:'queued'},{threadId:'claimed',state:'claimed'},{threadId:'exhausted',state:'failed_exhausted'},{threadId:'outside',state:'queued'}];
 const live=stored.filter(row=>row.state!=='claimed');
 const single=vi.fn(async({threadId}:{threadId:string})=>{if(failed)throw Error('queue unavailable');return live.filter(row=>row.threadId===threadId);});
 const global=vi.fn(async()=>{if(failed)throw Error('queue unavailable');return live;});
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',single as any);f.harness.inspection.sdk.stub('threads.queue.list',global as any);
 const a=createServerAdapter(f.bb),{readHelperProgress}=await import('./helper-progress'),{readTasksBoard}=await import('./tasks-board-read');
 const outcome=(id:string)=>({outcomeId:'o-'+id,threadId:id,kind:id==='failure'?'failure' as const:'result' as const,createdAt:1,summary:'Delivered'});
 const port={latestWorkOutcome:async(_p:string,id:string)=>({latestWorkTurn:'t',running:false,state:'outcome' as const,outcome:outcome(id)}),hasAnyOutcome:async()=>true,readOutcome:async(_p:string,id:string)=>outcome(id.slice(2)),latestTerminal:async()=>undefined};
 const candidates=rows.filter(t=>ids.includes(t.id)),receipt=async()=>({state:'accepted' as const,at:1});
 const before=await readHelperProgress('proj_test','coord',candidates,port,receipt,id=>a.idleSignals(id));
 single.mockClear();
 const after=await readHelperProgress('proj_test','coord',candidates,port,receipt,id=>a.idleSignals(id),ids=>a.idleSignalsMany!(ids,'workspace'));
 expect(after).toEqual(before);expect(after).toEqual(failed?{}:{claimed:'result',clear:'result',failure:'failure'});
 expect(global).toHaveBeenCalledExactlyOnceWith();expect(single).not.toHaveBeenCalled();
 // Exercise the real board caller too; repeated reads must not cache queue presence.
 const boardAdapter={...a,displayOutcomeHost:undefined,workOutcomes:port,kvGet:async()=>({state:'accepted',at:1}),readThreadPlans:async(ids:string[])=>({errors:{},plans:Object.fromEntries(ids.map(threadId=>[threadId,{threadId,revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]}]))})} as typeof a;
 for(let i=0;i<2;i++){
  global.mockClear();single.mockClear();
  expect((await readTasksBoard(boardAdapter,{projectId:'proj_test',coordinatorThreadId:'coord'} as ProjectConfig,{})).status).toBe('available');
  expect(global).toHaveBeenCalledExactlyOnceWith();expect(single).not.toHaveBeenCalled();
 }
 global.mockClear();single.mockClear();
 await readTasksBoard(boardAdapter,{projectId:'proj_test',coordinatorThreadId:'coord'} as ProjectConfig,{threadId:'root'});
 expect(global).not.toHaveBeenCalled();expect(single).toHaveBeenCalledTimes(ids.length);
 single.mockClear();await a.idleSignals('clear');await a.idleSignalsMany!(['clear']);await a.statusSignalsMany!(['clear']);
 expect(global).not.toHaveBeenCalled();expect(single).toHaveBeenCalledTimes(2);
});

it('owner activity uses one bounded page and fresh owner queue identity; failures are unknown',async()=>{
 const f=await host(),a=createServerAdapter(f.bb);let queue:any[]=[];
 f.events.splice(0);
 const owner={initiator:'user',senderThreadId:null,origin:null,originPluginId:null};
 f.harness.inspection.sdk.stub('threads.queuedMessages.list',async()=>queue);
 queue=[{...owner,id:'one'},{...owner,id:'two'}];
 expect(await a.ownerActivity!('coord')).toMatchObject({queuedOwner:true,runningOwner:false});
 queue.splice(0,1);expect((await a.ownerActivity!('coord'))?.queuedOwner).toBe(true);
 queue=[];expect((await a.ownerActivity!('coord'))?.queuedOwner).toBe(false);
 f.events.push({seq:1,createdAt:1,type:'client/turn/requested',scope:{kind:'thread'},data:{initiator:'user',senderThreadId:null,threadId:'coord',requestId:'r'}},
 {seq:2,createdAt:2,type:'turn/started',scope:{kind:'turn',turnId:'t'},data:{}},
 {seq:3,createdAt:3,type:'turn/input/accepted',scope:{kind:'turn',turnId:'t'},data:{clientRequestId:'r'}});
 expect((await a.ownerActivity!('coord'))?.runningOwner).toBe(true);
 // Stock requests carry a top-level originPluginId only when a plugin sent them; there is no client origin.
 for(const [extra,expected] of [[{},true],[{originPluginId:'wprojects'},false],[{senderThreadId:'child'},false]] as const){
  f.events[0].data={initiator:'user',senderThreadId:null,threadId:'coord',requestId:'r',...extra};
  expect((await a.ownerActivity!('coord'))?.runningOwner).toBe(expected);
 }
 f.events[0].data={initiator:'user',senderThreadId:null,threadId:'coord',requestId:'r'};
 f.events.push({seq:4,createdAt:4,type:'turn/completed',scope:{kind:'turn',turnId:'t'},data:{status:'failed'}});
 expect(await a.ownerActivity!('coord')).toMatchObject({runningOwner:false,lastOwnerTerminalAt:4});
 expect(f.harness.inspection.sdk.calls.filter(c=>c.path==='threads.events.list').at(-1)?.args[0]).toMatchObject({limit:'100',order:'desc'});
 f.harness.inspection.sdk.stub('threads.events.list',async()=>{throw Error('offline')});
 expect(await a.ownerActivity!('coord')).toBeUndefined();
});
it.each(['add','edit','remove','enable','disable','default','reset','preset','seed','fork','revert','promote','hide','unhide','acknowledge-global-change'])('legacy CLI %s refuses before file reads or confirmation',async action=>{
 const f=await host();await registerServer(f.bb);
 const result=await f.harness.behavior.runCli(['profiles','proj_test',action,'card']);
 expect(result.exitCode).toBe(2);expect(result.stderr).toContain('bb models');
 expect(f.harness.inspection.sdk.callsTo('ui.requestInput')).toHaveLength(0);
});

describe("registered tool and RPC authority", () => {
  it("every registered tool refuses when not enabled, and wrong RPC callers cannot mutate", async () => {
    const f = await host();
    // The pinned SDK harness predates .54 and strips additional call context.
    // Supply the trusted per-call field at its adapter seam, not in tool args.
    const register = f.bb.agents.registerTool.bind(f.bb.agents);
    vi.spyOn(f.bb.agents, 'registerTool').mockImplementation((def: any) => register({ ...def,
      execute: (args: any, ctx: any) => def.execute(args, { ...ctx, turnOrigin: 'provider' }) }));
    await registerServer(f.bb);
    for (const name of Object.values(TOOL_NAMES)) {
      const args = name === TOOL_NAMES.decide ? {outcomeId:'route-outcome:proj_test/child/t/hash',decision:'noted',note:'nothing remains'} : name === TOOL_NAMES.queue ? {action:'list'} : name === TOOL_NAMES.outcome ? {kind:"result",summary:"test"} : name === TOOL_NAMES.wake ? { inMinutes: 5 } : [TOOL_NAMES.profileFork, TOOL_NAMES.profileRevert, TOOL_NAMES.profilePromote].includes(name as never) ? { id: "quick" } : name === TOOL_NAMES.applyPack ? { pack: "default" } : name === TOOL_NAMES.post ? { text: "hello" } : name === TOOL_NAMES.remember ? { text: "remember this" } : name === TOOL_NAMES.spawn ? { role: "echo", prompt: "test" } : name === TOOL_NAMES.send ? { threadId: "child", text: "test" } : name === TOOL_NAMES.resolve ? { threadId: "child" } : name === TOOL_NAMES.report ? { threadId: "child" } : {};
      const result = await f.harness.behavior.callAgentTool(name, args, { threadId: "coord", projectId: "proj_test" });
      // A refused post fails the call, so the host never renders it as an owner message.
      if (name === TOOL_NAMES.post) expect(result).toMatchObject({ isError: true, content: [{ text: "WProjects mode is not enabled for this project" }] });
      else expect(JSON.parse(result as string)).toMatchObject({ refusal: "not-enabled" });
    }
    await f.harness.behavior.runCli(["enable", "proj_test"]);
    await f.harness.behavior.runCli(["coordinator", "proj_test", "--thread", "coord"]);
    await expect(f.harness.behavior.callRpc("setPaused", { threadId: "child", paused: true })).rejects.toThrow("Only Project chat");
    expect(f.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  });
});

describe('turnRequests: the owner test of a coordinator turn (coordinator-rhythm 3.3)',()=>{
 const turn=async(rows:Record<string,unknown>[])=>{
  const f=await host(),a=createServerAdapter(f.bb),scope={kind:'turn',turnId:'t1'};
  f.harness.inspection.sdk.stub('threads.events.list',async()=>rows.flatMap((data,i)=>[
   {seq:10+2*i,type:'client/turn/requested',createdAt:1,scope:{kind:'thread'},data:{requestId:`r${i}`,...data}},
   {seq:11+2*i,type:'turn/input/accepted',createdAt:1,scope,data:{clientRequestId:`r${i}`}},
  ]).reverse() as any);
  return a.turnRequests!('coord','t1');
 };
 const owner={initiator:'user',senderThreadId:null,originPluginId:null};
 it('is the owner only for a user request with no sender thread and no plugin origin',async()=>{
  expect(await turn([owner])).toEqual([{owner:true}]);
  // Stock requests carry no app/CLI/SDK origin: an origin-less client request counts as the owner's.
  expect(await turn([{initiator:'user',senderThreadId:null}])).toEqual([{owner:true}]);
 });
 it.each([
  ['a sender thread',{...owner,senderThreadId:'thr_x'}],
  ['another plugin origin',{...owner,originPluginId:'other'}],
  ['this plugin origin',{...owner,originPluginId:'wprojects'}],
 ])('a user request with %s is not the owner (unknown, counted)',async(_label,row)=>{
  expect(await turn([row])).toEqual([{owner:false}]);
 });
});

describe('wprojects_post under rhythm through the real tool path (coordinator-rhythm 3.3)',()=>{
 const service=(reason:string)=>({initiator:'user',senderThreadId:'child',originPluginId:'wprojects',input:[{type:'text',text:'Delivery',mentions:[],visibility:'agent-only'},descriptorPart({reason})]});
 const owner={initiator:'user',senderThreadId:null,originPluginId:null};
 const setup=async(rhythm:Record<string,unknown>)=>{
  const f=await enabledHost(),config=JSON.parse(await readFile(f.projectFile,'utf8'));
  await writeFile(f.projectFile,JSON.stringify({...config,rhythm}));
  const turns=new Map<string,Record<string,unknown>>();
  // The coordinator's journal: every posted turn was requested, started and accepted; only the newest is still running.
  f.records.get('coord')!.status='active';
  f.harness.inspection.sdk.stub('threads.events.list',async(args:any)=>{
   const all=[...turns].flatMap(([turnId,data],i,list)=>[
    {seq:200+4*i,type:'client/turn/requested',createdAt:1,scope:{kind:'thread'},data:{requestId:`r-${turnId}`,...data}},
    {seq:201+4*i,type:'turn/started',createdAt:1,scope:{kind:'turn',turnId},data:{}},
    {seq:202+4*i,type:'turn/input/accepted',createdAt:1,scope:{kind:'turn',turnId},data:{clientRequestId:`r-${turnId}`}},
    ...(i<list.length-1?[{seq:203+4*i,type:'turn/completed',createdAt:1,scope:{kind:'turn',turnId},data:{}}]:[]),
   ]).filter(e=>(!args.types||args.types.includes(e.type))&&e.seq>Number(args.afterSeq??0));
   const ordered=args.order==='desc'?all.reverse():all;
   return (args.limit?ordered.slice(0,Number(args.limit)):ordered) as any;
  });
  // Stock binds the post to the turn running when it arrives (L5); caller turn fields are ignored.
  const tool=f.harness.inspection.registrations.agentTools.find(t=>t.name===TOOL_NAMES.post)! as any;
  const post=async(turnId:string,data:Record<string,unknown>)=>{turns.delete(turnId);turns.set(turnId,data);return tool.execute({text:'News'},{threadId:'coord',projectId:'proj_test',signal:new AbortController().signal});};
  return {post};
 };
 const body=(result:unknown)=>typeof result==='string'?result:JSON.stringify(result);
 // The post tool is an observation whose KV writes are refused; its rhythm account must still be written (found here).
 it('a counted turn past the ceiling refuses with attention-ceiling; an owner turn still posts; a quiet turn refuses with quiet-turn',async()=>{
  const {post}=await setup({timezone:'UTC',quietHours:null,urgentCeiling:1});
  expect(body(await post('bg1',service('coordinator-background')))).toContain('Posted.');
  expect(body(await post('bg2',service('coordinator-background')))).toContain('attention-ceiling');
  expect(body(await post('own',owner))).toContain('Posted.');
  expect(body(await post('q',service('direction-quiet')))).toContain('quiet-turn');
 });
 it('a slot turn posts once; the second post refuses with turn-posted',async()=>{
  const {post}=await setup({timezone:'UTC',quietHours:null,urgentCeiling:0});
  expect(body(await post('s',service('coordinator-slot')))).toContain('Posted.');
  expect(body(await post('s',service('coordinator-slot')))).toContain('turn-posted');
 });
});

it.each(['unarchive','restore','mark'] as const)('refuses a project move during the preparatory read for %s',async phase=>{
  const f=await host(), sdk=f.harness.inspection.sdk, a=createServerAdapter(f.bb);
  let project='proj_test';
  sdk.stub('threads.get',async()=> {
    const row=makeThreadResponse({id:'child',projectId:project,environmentId:'env',archivedAt:phase==='unarchive'?123:null,canRestoreEnvironment:true});
    if(phase==='unarchive')project='other';
    return row;
  });
  sdk.stub('environments.get',async()=>{project='other';return {status:'destroyed'};});
  sdk.stub('threads.getPluginMetadata',async()=>{project='other';return {};});
  const scope={rootId:'child',projectId:'proj_test'};
  const action=phase==='mark'?a.markResolved('child',true,'app',undefined,scope):a.prepareReopen('child',scope);
  await expect(action).rejects.toThrow('Thread project changed');
  expect(sdk.callsTo('threads.unarchive')).toHaveLength(0);
  expect(sdk.callsTo('threads.restoreEnvironment')).toHaveLength(0);
  expect(sdk.callsTo('threads.updatePluginMetadata')).toHaveLength(0);
});
