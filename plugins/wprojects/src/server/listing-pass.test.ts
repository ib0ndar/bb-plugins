// A listing pass lives exactly as long as one state build: work started inside it (serial jobs, timers) reads fresh rows afterwards.
import { expect, it, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter, serverRuntime } from '../bb-adapter-server';
import { createProjectReads } from './project-reads';
import { Outcomes, OUTCOME_PREFIXES, outcomeKey } from './outcomes';
import { Router } from './router';
import type { BrainStore } from './brain';
import type { Protocol } from './protocol';
import type { ProjectConfig } from '../types';

const live = { activeBackgroundCommandCount: 0, activeBackgroundAgentCount: 0 };
const row = (base: Parameters<typeof makeThreadResponse>[0], pending = false) => ({ ...makeThreadResponse(base), activity: live, queuedWork: 'none' as const, hasPendingInteraction: pending });

function host(extra: ReturnType<typeof row>[] = [], meta: (id: string) => Record<string, unknown> = () => ({})) {
  const rows = [row({ id: 'coord', projectId: 'p', status: 'idle', updatedAt: 1 }), ...extra];
  const h = createFakePluginHost({ pluginId: 'wprojects', sdk: { threads: {
    get: async ({ threadId }) => rows.find(r => r.id === threadId)!,
    list: async ({ offset = 0, limit = 200 }) => rows.slice(offset, offset + limit),
    defaultExecutionOptions: async () => ({ model: 'm', permissionMode: 'full' } as any),
    events: { list: async () => [] },
    queuedMessages: { list: async () => [] },
    experimental_listPluginMetadata: async ({ threadIds }) => ({ threads: threadIds.map(threadId => ({ threadId, metadata: meta(threadId) })) }),
    getPluginMetadata: async ({ threadId }) => meta(threadId),
  } } });
  const coordinatorAsks = () => { rows[0] = { ...rows[0]!, hasPendingInteraction: true }; };
  return { a: createServerAdapter(h.bb), h, coordinatorAsks };
}
const queue = () => {
  let gate!: () => void; let tail: Promise<unknown> = new Promise<void>(r => { gate = r; });
  const serial = <T,>(run: () => Promise<T>) => { const next = tail.then(run); tail = next.catch(() => {}); return next; };
  return { serial, gate: () => gate() };
};

it('a serial job queued inside the pass reads fresh rows after the pass ended', async () => {
  const { a, coordinatorAsks } = host();
  const q = queue();
  let seen: Promise<boolean> | undefined;
  await a.listingPass!(async () => {
    expect((await a.idleSignals('coord')).pending).toBe(false);
    seen = q.serial(async () => (await a.idleSignals('coord')).pending);
  });
  coordinatorAsks(); q.gate();
  expect(await seen).toBe(true);
});

it('a timer armed inside the pass reads fresh rows after the pass ended', async () => {
  const { a, coordinatorAsks } = host();
  let seen: Promise<boolean> | undefined;
  await a.listingPass!(async () => {
    await a.idleSignals('coord');
    seen = new Promise(r => setTimeout(() => r(a.idleSignals('coord').then(s => s.pending)), 20));
  });
  coordinatorAsks();
  expect(await seen).toBe(true);
});

it('outside a pass the same read is fresh', async () => {
  const { a, coordinatorAsks } = host();
  await a.listingPass!(async () => { await a.idleSignals('coord'); });
  coordinatorAsks();
  expect((await a.idleSignals('coord')).pending).toBe(true);
});

it('work started with outsideListingPass during a pass never reads the pass rows, even while the pass runs', async () => {
  const { a, coordinatorAsks } = host();
  await a.listingPass!(async () => {
    expect((await a.idleSignals('coord')).pending).toBe(false);
    coordinatorAsks();
    expect((await a.idleSignals('coord')).pending).toBe(false); // the pass is consistent with itself
    expect(await a.outsideListingPass!(async () => (await a.idleSignals('coord')).pending)).toBe(true);
  });
});

it('the serial job that readProjectState starts (reconcile, recoverCoordinator) reads fresh rows even while the build still runs', async () => {
  const { a, h, coordinatorAsks } = host();
  const q = queue();
  let seen: Promise<boolean> | undefined;
  let duringBuild: boolean | undefined; // recorded here: the build swallows a throw from rotation.state
  const config = { projectId: 'p', coordinatorThreadId: 'coord', caps: {}, limits: {}, paused: false } as ProjectConfig;
  const brain = { isEnabled: () => true, read: async () => config, path: () => '/x' } as unknown as BrainStore;
  const router = new Router(a, brain, () => 1_000, () => {}, (_projectId,job) => job());
  const protocol = {observe:<T,>(read:()=>Promise<T>)=>a.displayObservation!(read), queues: { view: vi.fn(async () => undefined) }, counters: async () => ({ spawnsUsed: 0 }), models: { read: async () => ({ implicit: false, excluded: [] }) }, router, rotation: { state: async () => { coordinatorAsks(); q.gate(); duringBuild = await seen; return undefined; } } } as unknown as Protocol;
  const reads = createProjectReads({ adapter: a, runtime: serverRuntime(h.bb), brain, protocol, labelNotice: () => undefined,
    reconcile: () => { void q.serial(async () => { await a.idleSignals('coord'); }); },
    recoverCoordinator: async () => { seen = q.serial(async () => (await a.idleSignals('coord')).pending); } });
  try {
    // The gate opens inside the build (rotation.state runs after the build listed the project), so only the outside(...) wrappers can make the job read fresh rows.
    await reads.projectState('p');
    expect(duringBuild).toBe(true);
  } finally { router.dispose(); await h.harness.lifecycle.dispose(); }
});

it('holds each parent separately inside one pass: a busy coordinator defers its direction, a quiet one does not', async () => {
  const meta = (id: string) => id.startsWith('d') ? { projectChild: true, coordinatorThreadId: 'coord' } : id.startsWith('e') ? { projectChild: true, coordinatorThreadId: 'coord2' } : {};
  const { a, h, coordinatorAsks } = host([
    row({ id: 'coord2', projectId: 'p', status: 'idle', updatedAt: 1 }),
    row({ id: 'd0', projectId: 'p', parentThreadId: 'coord', status: 'idle', updatedAt: 5 }),
    row({ id: 'e0', projectId: 'p', parentThreadId: 'coord2', status: 'idle', updatedAt: 6 }),
  ], meta);
  coordinatorAsks(); // coord waits on the owner; coord2 is quiet
  const outcomes = new Outcomes(a, () => 104);
  for (const [threadId, parentId] of [['d0', 'coord'], ['e0', 'coord2']] as const)
    await outcomes.insert({ version: 1, projectId: 'p', threadId, parentId, turnId: 'work', outcomeId: outcomeKey(OUTCOME_PREFIXES.record, 'p', threadId, 'work', 'two-parents'), createdAt: 104, kind: 'result', summary: 'Result', evidence: [], implications: [] });
  const config = { projectId: 'p', coordinatorThreadId: 'coord', caps: {}, limits: {}, paused: false } as ProjectConfig;
  const brain = { isEnabled: () => true, read: async () => config, path: () => '/x' } as unknown as BrainStore;
  const router = new Router(a, brain, () => 1_000, () => {}, (_projectId,job) => job());
  try {
    const children = [await a.getThread('d0'), await a.getThread('e0')].map(t => t!);
    const { outcomes: views } = await router.readState(config, children);
    expect(views.d0?.route?.deliveryDeferred).toBe('parent-choice');
    expect(views.e0?.route?.deliveryDeferred).toBeUndefined();
    expect(views.e0?.route?.queued).toBe(true);
  } finally { router.dispose(); await h.harness.lifecycle.dispose(); }
});

it('collects background quiet expiry in the idle-signal pass across observation/listing exits, with equality expired',async()=>{
 const {stateBoundaries}=await import('./state-boundary');const {BACKGROUND_QUIET_WINDOW_MS:quiet}=await import('../background-activity');
 let now=1000;const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
 const activity={...live,activeBackgroundCommandCount:1};
 const {a,h}=host([{...row({id:'d',projectId:'p',parentThreadId:'coord',status:'idle',updatedAt:1000}),activity}]);
 const build=()=>stateBoundaries(()=>a.displayObservation!(()=>a.outsideListingPass!(()=>a.idleSignals('d'))));
 try{
  expect(await build()).toMatchObject({backgroundRunning:true,nextChangeInMs:quiet,nextChangeKey:JSON.stringify(['background-quiet','d',1000+quiet])});
  now+=1000;expect(await build()).toMatchObject({nextChangeInMs:quiet-1000});
  now=1000+quiet;const expired=await build();expect(expired.backgroundRunning).toBe(false);expect(expired).not.toHaveProperty('nextChangeKey');
  activity.activeBackgroundAgentCount=1;expect(await build()).toMatchObject({backgroundRunning:true,nextChangeInMs:quiet,nextChangeKey:JSON.stringify(['background-quiet','d',now+quiet])});
 }finally{clock.mockRestore();await h.harness.lifecycle.dispose();}
});
it('state boundary collection adds no Router, native-plan or idle-signal pass and ignores maintenance',async()=>{
 const {collectStateBoundary}=await import('./state-boundary');const {a,h}=host();
 const clock=vi.spyOn(Date,'now').mockReturnValue(1000);
 const config={projectId:'p',coordinatorThreadId:'coord',caps:{maxSpawns:10,spawnsPerWindow:1,windowMs:5000},paused:false} as ProjectConfig;
 const counters={spawnsUsed:0,spawnTimes:[] as number[]};
 const brain={isEnabled:()=>true,read:async()=>config,path:()=>'/x'} as unknown as BrainStore;
 const router=new Router(a,brain,()=>1000,()=>{},(_p,job)=>job());const views=vi.spyOn(router,'readState');
 const plans=vi.spyOn(a,'readThreadPlans');const idle=vi.spyOn(a,'idleSignals');
 const protocol={observe:<T,>(job:()=>Promise<T>)=>a.displayObservation!(job),counters:async()=>counters,models:{read:async()=>({implicit:false,excluded:[]})},router,rotation:{state:async()=>undefined},queues:{view:async()=>undefined}} as unknown as Protocol;
 const reads=createProjectReads({adapter:a,runtime:serverRuntime(h.bb),brain,protocol,labelNotice:()=>undefined,
  reconcile:()=>collectStateBoundary('wake','maintenance',2000,1000),recoverCoordinator:async()=>{collectStateBoundary('wake','maintenance',2000,1000);}});
 try{
  const state=await reads.projectState('p');
  expect(state).not.toHaveProperty('nextChangeKey');expect(state).not.toHaveProperty('nextChangeInMs');
  expect(views).toHaveBeenCalledTimes(1);expect(plans).toHaveBeenCalledTimes(1);expect(idle).toHaveBeenCalledTimes(1);
  counters.spawnTimes.push(1000);
  const capped=await reads.projectState('p');
  expect(capped).toMatchObject({nextChangeKey:JSON.stringify(['rate-cap','p',6000]),nextChangeInMs:5000});
  expect(capped.nextChangeInMs).toBeGreaterThan(0);
  expect(views).toHaveBeenCalledTimes(2);expect(plans).toHaveBeenCalledTimes(2);expect(idle).toHaveBeenCalledTimes(2);
 }finally{clock.mockRestore();router.dispose();await h.harness.lifecycle.dispose();}
});
