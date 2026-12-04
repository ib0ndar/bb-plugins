// One project-state build lists the project's threads a bounded number of times, not once per direction child.
import { expect, it, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter, serverRuntime } from '../bb-adapter-server';
import { createProjectReads } from './project-reads';
import { Outcomes, OUTCOME_PREFIXES, outcomeKey } from './outcomes';
import { Router } from './router';
import type { BrainStore } from './brain';
import type { Protocol } from './protocol';
import type { ProjectConfig } from '../types';

type Coordinator = 'running' | 'pending' | 'quiet';
const PAGE = 200;

async function fixture(directions: number, coordinator: Coordinator, extra: Array<Record<string, unknown>> = []) {
  const live = { activeBackgroundCommandCount: 0, activeBackgroundAgentCount: 0 };
  const row = (base: Parameters<typeof makeThreadResponse>[0], pending = false) => ({ ...makeThreadResponse(base), activity: live, queuedWork: 'none' as const, hasPendingInteraction: pending });
  const rows = [
    row({ id: 'coord', projectId: 'proj_test', status: coordinator === 'running' ? 'active' : 'idle', updatedAt: 100 }, coordinator === 'pending'),
    ...Array.from({ length: directions }, (_, i) => row({ id: `d${i}`, projectId: 'proj_test', parentThreadId: 'coord', status: 'idle', updatedAt: 100 + i })),
    ...extra.map(e => row(e as Parameters<typeof makeThreadResponse>[0])),
  ];
  const meta = (id: string) => id === 'coord' ? {} : { projectChild: true, coordinatorThreadId: 'coord', resolved: id === 'd1', ...(id === 'helper' ? { parentRole: 'direction' } : {}) };
  const host = createFakePluginHost({ pluginId: 'wprojects', sdk: { threads: {
    get: async ({ threadId }) => rows.find(r => r.id === threadId)!,
    list: async ({ offset = 0, limit = PAGE, threadIds }) => threadIds ? rows.filter(row=>threadIds.includes(row.id)) : rows.slice(offset, offset + limit),
    defaultExecutionOptions: async () => ({ model: 'm', permissionMode: 'full' } as any),
    events: { list: async () => [] },
    queuedMessages: { list: async () => [] },
    experimental_listPluginMetadata: async ({ threadIds }) => ({ threads: threadIds.map(threadId => ({ threadId, metadata: meta(threadId) })) }),
    getPluginMetadata: async ({ threadId }) => meta(threadId),
  } } });
  const a = createServerAdapter(host.bb);
  // A queued result of d0 makes the coordinator's hold observable: d0 shows "waiting for parent choice" while the coordinator is busy.
  const record = { version: 1 as const, projectId: 'proj_test', threadId: 'd0', parentId: 'coord', turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'proj_test', 'd0', 'work', 'listing'), createdAt: 104, kind: 'result' as const, summary: 'Result', evidence: [], implications: [] };
  await new Outcomes(a, () => 104).insert(record);
  const config = { projectId: 'proj_test', coordinatorThreadId: 'coord', caps: {}, limits: {}, paused: false } as ProjectConfig;
  const brain = { isEnabled: () => true, read: async () => config, path: () => '/synthetic' } as unknown as BrainStore;
  const router = new Router(a, brain, () => 1_000, () => {}, (_projectId,job) => job());
  const protocol = { observe:<T,>(read:()=>Promise<T>)=>a.displayObservation!(read), queues: { view: vi.fn(async () => undefined) }, counters: async () => ({ spawnsUsed: 0 }), models: { read: async () => ({ implicit: false, excluded: [] }) }, router, rotation: { state: async () => undefined } } as unknown as Protocol;
  const reads = createProjectReads({ adapter: a, runtime: serverRuntime(host.bb), brain, protocol, reconcile: () => {}, labelNotice: () => undefined, recoverCoordinator: async () => {} });
  const calls = () => host.harness.inspection.sdk.callsTo('threads.list');
  const listings = () => calls().filter(call=>!(call[0] as {threadIds?:string[]}).threadIds).length;
  const named = () => calls().filter(call=>(call[0] as {threadIds?:string[]}).threadIds);
  const close = async () => { router.dispose(); await host.harness.lifecycle.dispose(); };
  return { reads, config, listings, named, close, adapter: a, router, rows: rows.length };
}

it.each(['running', 'pending', 'quiet'] as const)('lists the project a bounded number of times per build with %s coordinator', async coordinator => {
  const f = await fixture(250, coordinator);
  try {
    const state = await f.reads.projectState('proj_test');
    expect(state.enabled && Object.keys(state.outcomes ?? {}).filter(id => id.startsWith('d'))).toHaveLength(250);
    // Membership lists once; the named pass takes its rows from that listing (README § Settled reads).
    const pages = Math.ceil(f.rows / PAGE);
    expect(f.listings()).toBeLessThanOrEqual(pages);
    expect(f.named()).toHaveLength(0);
    // A later build lists live threads only, and still reads no row by name.
    await f.reads.projectState('proj_test');
    expect(f.listings()).toBeLessThanOrEqual(pages + pages);
    expect(f.named()).toHaveLength(0);
  } finally { await f.close(); }
});

it('keeps listings flat as direction children grow', async () => {
  const small = await fixture(5, 'pending'), large = await fixture(150, 'pending');
  try {
    await small.reads.projectState('proj_test'); await large.reads.projectState('proj_test');
    expect(large.listings()).toBe(small.listings());
  } finally { await small.close(); await large.close(); }
});

it.each([
  ['running', undefined],
  ['pending', 'parent-choice'],
  ['quiet', undefined],
] as const)('reads identical state for a %s coordinator', async (coordinator, deferred) => {
  const f = await fixture(4, coordinator, [{ id: 'helper', projectId: 'proj_test', parentThreadId: 'd2', status: 'active', updatedAt: 120 }]);
  try {
    const state = await f.reads.projectState('proj_test');
    if (!state.enabled) throw Error('enabled');
    expect(state.outcomes?.d0?.route?.deliveryDeferred).toBe(deferred);
    expect(state.outcomes?.d0?.route?.queued).toBe(true);
    expect(state.outcomes?.d1?.taskStatus).toBe('done');
    expect(state.outcomes?.d3?.route?.deliveryDeferred).toBeUndefined();
    expect({ outcomes: state.outcomes, agents: state.agents, rows: state.rows, attentionCount: state.attentionCount, questions: state.questions, running: state.running }).toMatchSnapshot();
  } finally { await f.close(); }
});


// Stock: a pending interaction counts through the plan's ownAttention; the waiting card list of the removed question display (L6) is gone.
it('counts native question attention only in display while native coordination stays free', async () => {
 const f=await fixture(0,'quiet',[{id:'d0',projectId:'proj_test',parentThreadId:'coord',status:'active',updatedAt:100}]);
 try {
  let open=true;
  f.adapter.readThreadPlans=vi.fn(async (ids:string[])=>({plans:Object.fromEntries(ids.map(id=>[id,{threadId:id,revision:1,current:null,previousPlans:[],historyTruncated:false,unboundInteractionIds:[],attentionInteractionIds:[],ownAttention:id==='d0'&&open?'needs_input':'none'}])),errors:{}}));
  const before=await f.router.readState(f.config,await f.adapter.listChildren('coord'));
  const state=await f.reads.projectState('proj_test');
  if(!state.enabled)throw Error('enabled');
  expect(state.agents?.needsYou).toBe(1);expect(state.attentionCount).toBe(1);
  expect((await f.adapter.idleSignals('d0')).pending).toBe(false);
  const after=await f.router.readState(f.config,await f.adapter.listChildren('coord'));
  expect(after.model).toEqual(before.model);
  open=false;
  const settled=await f.reads.projectState('proj_test');
  expect(settled.enabled&&settled.agents?.needsYou).toBe(0);
 }finally{await f.close();}
});

it('header and cap share the mixed task fixture with canonical Board groups',async()=>{
 const f=await fixture(0,'quiet',[
  {id:'taskA',projectId:'proj_test',parentThreadId:'coord',status:'idle'},
  {id:'workerA',projectId:'proj_test',parentThreadId:'taskA',status:'active'},
  {id:'reviewerA',projectId:'proj_test',parentThreadId:'taskA',status:'active'},
  {id:'taskB',projectId:'proj_test',parentThreadId:'coord',status:'pending'},
  {id:'d0',projectId:'proj_test',parentThreadId:'coord',status:'idle'},
  {id:'d1',projectId:'proj_test',parentThreadId:'coord',status:'active'},
 ]);
 try{
  f.adapter.readThreadPlans=vi.fn(async(ids:string[])=>({plans:Object.fromEntries(ids.map(id=>[id,{threadId:id,revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]}])),errors:{}}));
  const state=await f.reads.projectState('proj_test');if(!state.enabled)throw Error('enabled');
  expect(state.agents).toMatchObject({working:1,waiting:1,ready:1,resolved:1,failed:0,needsYou:0});
  expect(state.running?.used).toBe(2);
 }finally{await f.close();}
});
