import { expect, it, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter, serverRuntime } from '../bb-adapter-server';
import { createProjectReads } from './project-reads';
import { Router } from './router';
import type { BrainStore } from './brain';
import type { Protocol } from './protocol';

it.each(['throw','malformed'] as const)('falls back to individual metadata when a batch is %s', async failure=>{
 const metadata={projectChild:true,coordinatorThreadId:'coord',resolved:true};
 const rows=[makeThreadResponse({id:'coord',projectId:'proj_test'}),makeThreadResponse({id:'child',projectId:'proj_test',parentThreadId:'coord',status:'idle'})];
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{get:async({threadId})=>rows.find(t=>t.id===threadId)!,list:async()=>rows,defaultExecutionOptions:async()=>({model:'m',permissionMode:'full'} as any),events:{list:async()=>[]},getPluginMetadata:async()=>metadata}}});
 const adapter=createServerAdapter(host.bb);
 vi.spyOn(adapter,'metadataBatch').mockImplementation(async()=>{if(failure==='throw')throw Error('batch unsupported');return {child:null};});
 const individual=vi.spyOn(adapter,'getMetadata');
  const brain={isEnabled:()=>true,read:async()=>({projectId:'proj_test',coordinatorThreadId:'coord',caps:{},limits:{},paused:false}),path:()=>'/synthetic'} as unknown as BrainStore;
 const router=new Router(adapter,brain,Date.now,()=>{},(_projectId,job)=>job());
 const protocol={observe:<T,>(read:()=>Promise<T>)=>adapter.displayObservation!(read),queues:{view:vi.fn(async()=>undefined)},counters:async()=>({spawnsUsed:0}),models:{read:async()=>({implicit:false,excluded:[]})},router,rotation:{state:async()=>undefined}} as unknown as Protocol;
 const reads=createProjectReads({adapter,runtime:serverRuntime(host.bb),brain,protocol,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
 try {
  const state=await reads.projectState('proj_test');
  expect(state.enabled && state.outcomes?.child?.taskStatus).toBe('done');
  expect(individual.mock.calls.filter(([id])=>id==='child')).toHaveLength(1);
  individual.mockRejectedValueOnce(Error('individual unavailable'));
  await expect(reads.projectState('proj_test')).rejects.toThrow('individual unavailable');
 } finally {router.dispose();await host.harness.lifecycle.dispose();}
});

it('omits queues and logs a corrupt queue without losing the project state',async()=>{
 const {DirectionQueueService}=await import('./direction-queue');
 const rows=[makeThreadResponse({id:'coord',projectId:'proj_test'}),makeThreadResponse({id:'child',projectId:'proj_test',parentThreadId:'coord',status:'idle'})];
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{get:async({threadId})=>rows.find(t=>t.id===threadId)!,list:async()=>rows,defaultExecutionOptions:async()=>({model:'m',permissionMode:'full'} as any),events:{list:async()=>[]},getPluginMetadata:async()=>({projectChild:true,coordinatorThreadId:'coord',resolved:true})}}});
 const adapter=createServerAdapter(host.bb),runtime={...serverRuntime(host.bb),logError:vi.fn()};
 const brain={isEnabled:()=>true,read:async()=>({projectId:'proj_test',coordinatorThreadId:'coord',caps:{},limits:{},paused:false}),path:()=>'/synthetic'} as unknown as BrainStore;
 const router=new Router(adapter,brain,Date.now,()=>{},(_projectId,job)=>job());
 const queues=new DirectionQueueService({adapter,now:Date.now,ready:async()=>{},nodes:async()=>new Map(),spawn:async()=>{throw Error('No spawn in a state read');},serial:(_projectId,job)=>job(),logError:runtime.logError});
 const protocol={observe:<T,>(read:()=>Promise<T>)=>adapter.displayObservation!(read),queues,counters:async()=>({spawnsUsed:0}),models:{read:async()=>({implicit:false,excluded:[]})},router,rotation:{state:async()=>undefined}} as unknown as Protocol;
 const reads=createProjectReads({adapter,runtime,brain,protocol,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
 await adapter.kvSet('dq:proj_test:bad',{schema:'broken'});
 try{
  const state=await reads.projectState('proj_test');
  expect(state).not.toHaveProperty('queues');expect(state).toMatchObject({enabled:true,projectId:'proj_test',coordinatorThreadId:'coord',outcomes:{child:{taskStatus:'done'}}});
  expect(runtime.logError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({message:'Unreadable direction queue'}));
 }finally{queues.dispose();router.dispose();await host.harness.lifecycle.dispose();}
});


it('logs a rejected fire-and-forget outcome scan from project state',async()=>{
 const host=createFakePluginHost({pluginId:'wprojects'});
 const adapter=createServerAdapter(host.bb),runtime={...serverRuntime(host.bb),logError:vi.fn()};
 const error=new Error('scan unavailable');
 const brain={isEnabled:()=>true,read:async()=>({coordinatorThreadId:'coord'}),path:()=>'/synthetic'} as unknown as BrainStore;
 // Stop the display read after it has triggered recovery; no router fixture is needed.
 const protocol={counters:async()=>{throw Error('display stopped');}} as unknown as Protocol;
 const reads=createProjectReads({adapter,runtime,brain,protocol,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{throw error;}});
 try {
  await expect(reads.projectState('proj_test')).rejects.toThrow('display stopped');
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(runtime.logError).toHaveBeenCalledExactlyOnceWith(error);
 }finally{await host.harness.lifecycle.dispose();}
});

it('joins coordinator recovery once per coordinator, for its own project only (journal-driven-startup-recovery)',async()=>{
 const host=createFakePluginHost({pluginId:'wprojects'});
 const adapter=createServerAdapter(host.bb),runtime={...serverRuntime(host.bb),logError:vi.fn()};
 let coordinator='coord';
 const brain={isEnabled:()=>true,read:async()=>({coordinatorThreadId:coordinator}),path:()=>'/synthetic'} as unknown as BrainStore;
 const protocol={counters:async()=>{throw Error('display stopped');}} as unknown as Protocol;
 const recoverCoordinator=vi.fn(async()=>{});
 const reads=createProjectReads({adapter,runtime,brain,protocol,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator});
 try {
  for(const next of ['coord','coord','coord-2'])  {coordinator=next;await expect(reads.projectState('proj_test')).rejects.toThrow('display stopped');}
  expect(recoverCoordinator.mock.calls).toEqual([['proj_test','coord'],['proj_test','coord-2']]);
 }finally{await host.harness.lifecycle.dispose();}
});
