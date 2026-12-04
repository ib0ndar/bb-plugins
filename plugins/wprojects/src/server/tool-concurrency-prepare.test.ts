import {afterEach,describe,expect,it,vi} from 'vitest';
import {createFakePluginHost,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {bindBoardDelivery,createServerAdapter} from '../bb-adapter-server';
import type {BoardDelivery,PreparedBoard} from './board-attach';
import {TOOL_NAMES} from '../types';
import {withToolDeadline} from './tool-deadline';
import {admissionFixture,cleanup as admissionCleanup} from './admission-simulation-fixture';
import {registerTools} from './tools';
import {authorityFence} from './authority-fence';
import {installVirtualClock,deferred,createSdkProbe,createLatencyTape} from './tool-concurrency/virtual-runtime';

const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const clean of cleanups.splice(0).reverse())await clean();});

// ASSUMED per-read latencies, not daily measurements. Real adapter code is never mocked.
// R3: send preparation reads nothing; spawn preparation reads its environment and the provider list, and the
// Project chat row comes from the thread index (one host read when the index does not know it yet).
function fixture(ms={source:250,environment:250,providers:400,board:400}){
 const clock=installVirtualClock(),probe=createSdkProbe(clock,createLatencyTape(0x5eed));
 const source=makeThreadResponse({id:'c',projectId:'proj_queue',environmentId:'env'});
 const send=vi.fn(async(_args:unknown)=>({delivery:'sent' as const}));
 const get=vi.fn(({threadId}:{threadId:string})=>probe.run(1,'source',[ms.source,ms.source,ms.source],()=>threadId==='c'?{...source}:makeThreadResponse({id:threadId,projectId:'proj_queue',parentThreadId:'c'})));
 const environment=vi.fn(()=>probe.run(1,'environment',[ms.environment,ms.environment,ms.environment],()=>({hostId:'host'})));
 const providers=vi.fn(()=>probe.run(1,'providers',[ms.providers,ms.providers,ms.providers],()=>[]));
 const f=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{get,send,queuedMessages:{list:async()=>[]}},environments:{get:environment},providers:{list:providers}}});
 // The memoized board: `current` computes only before the first snapshot of a project.
 const current=vi.fn((_project:string)=>probe.run(1,'board',[ms.board,ms.board,ms.board],()=>({config:{},board:{version:1}})));
 const offer={blocks:[{type:'text',text:'board',visibility:'agent-only',mentions:[]}],offer:{board:1,rules:'r',epoch:0,at:0}} as PreparedBoard;
 let viewed=0;
 const board={current,prepare:vi.fn(async()=>offer),reconcilePending:vi.fn(async()=>{}),
  accepted:vi.fn(async(_id:string,value:PreparedBoard)=>{if(value.offer)viewed++;})};
 bindBoardDelivery(f.bb,board as unknown as BoardDelivery);
 const adapter=createServerAdapter(f.bb);
 cleanups.push(async()=>{await f.harness.lifecycle.dispose();clock.restore();});
 return {...f,adapter,clock,probe,source,get,environment,providers,current,board,send,viewed:()=>viewed};
}

describe('A4 real adapter preparation under explicit latency assumptions',()=>{
 it('send preparation makes no host read, however slow the host is',async()=>{
  const f=fixture({source:6400,environment:6400,providers:6400,board:6400}),start=performance.now();
  const host=await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',false),10,1);
  expect(performance.now()-start).toBe(0);
  for(const read of [f.get,f.environment,f.providers,f.current])expect(read).not.toHaveBeenCalled();
  await f.clock.settle(host.run(()=>f.adapter.forwardToChild('d','hello','c')),10,1);
  expect(f.send).toHaveBeenCalledTimes(1);expect(f.viewed()).toBe(1);expect(f.get).not.toHaveBeenCalled();
 });
 it('spawn DAG: cold max(250+250,400,400)=500; warm index max(250,400,400)=400 with no source read',async()=>{
  const f=fixture();let start=performance.now();
  await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),3000,10);
  expect(performance.now()-start).toBe(500);
  expect(f.get).toHaveBeenCalledWith({threadId:'c'});expect(f.environment).toHaveBeenCalledWith({environmentId:'env'});
  const timings=f.probe.snapshot();expect(timings.environment?.timings[0]?.startedAt).toBe(250);
  for(const name of ['source','providers','board'])expect(timings[name]?.timings[0]?.startedAt).toBe(0);
  start=performance.now();
  await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),3000,10);
  expect(performance.now()-start).toBe(400);expect(f.get).toHaveBeenCalledTimes(1);
 });
 it('joins six identical in-flight reads, then reads again after settlement (no TTL)',async()=>{
  const f=fixture();
  await f.clock.settle(Promise.all(Array.from({length:6},()=>f.adapter.prepareHostWrite!('proj_queue','c',true))),3000,10);
  for(const read of [f.get,f.environment,f.providers])expect(read).toHaveBeenCalledTimes(1);
  await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),3000,10);
  for(const read of [f.environment,f.providers])expect(read).toHaveBeenCalledTimes(2);
  expect(f.get).toHaveBeenCalledTimes(1); // The indexed row needs no second read.
 });
 it('recovers a lost provider reply after the single-flight max age',async()=>{
  const f=fixture({source:0,environment:0,providers:0,board:0});
  const lost=deferred<Awaited<ReturnType<typeof f.providers>>>();
  f.providers.mockImplementationOnce(()=>lost.promise);
  const first=f.adapter.prepareHostWrite!('proj_queue','c',true);let settled=false;void first.finally(()=>{settled=true;}).catch(()=>{});
  await f.clock.advance(6000);expect(settled).toBe(false); // No budget: the caller's deadline owns the wait.
  const recovered=await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),3000,10);
  expect(recovered).toHaveProperty('run');expect(f.providers).toHaveBeenCalledTimes(2);
  lost.resolve([]);await f.clock.settle(first,10,1);expect(f.send).not.toHaveBeenCalled();
 });
 it('waits for a slow spawn read instead of refusing on a budget',async()=>{
  const f=fixture({source:0,environment:0,providers:6400,board:0}),start=performance.now();
  const host=await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),7000,10);
  expect(host).toHaveProperty('run');expect(performance.now()-start).toBe(6400);
 });
 it.each(['error','identity'] as const)('keeps a content-free %s refusal reason',async reason=>{
  const f=fixture({source:0,environment:0,providers:0,board:0}),log=vi.spyOn(f.bb.log,'info');
  if(reason==='error')f.providers.mockRejectedValue(Error('private SDK content'));
  else f.source.environmentId='';
  const result=await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true).catch(error=>error),3000,10);
  expect(result).toMatchObject({hostPreparationRefusal:true,reason});expect(result.message).not.toContain('budget');
  const diagnostics=log.mock.calls.map(args=>String(args[0])).filter(line=>line.startsWith('wprojects-host-prepare '));
  expect(diagnostics.map(line=>JSON.parse(line.slice('wprojects-host-prepare '.length)))).toContainEqual(expect.objectContaining({outcome:'refused',reason,dependency:reason==='error'?'providers':'source'}));
  expect(diagnostics.join('')).not.toContain('private SDK content');
 });
 it('unload during the registered send claim proves not-sent and refunds its slot',async()=>{
  const protocol=await admissionFixture(true),f=fixture({source:0,environment:0,providers:0,board:0});
  const dispose=cleanups.pop()!;
  cleanups.push(async()=>{for(const clean of admissionCleanup.splice(0).reverse())await clean();await dispose();});
  protocol.a.prepareHostWrite=f.adapter.prepareHostWrite;protocol.a.forwardToChild=f.adapter.forwardToChild;
  registerTools(f.adapter,{} as Parameters<typeof registerTools>[1],protocol.p);
  const reserve=protocol.p.reserveSend.bind(protocol.p);
  vi.spyOn(protocol.p,'reserveSend').mockImplementationOnce(async config=>{
   const slot=await reserve(config);expect((await protocol.p.counters('proj_queue')).sendTimes).toHaveLength(1);
   await f.harness.lifecycle.dispose();return slot;
  });
  const raw=await f.clock.settle(f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'d',text:'no'},protocol.ctx('c')),8000,10);
  expect(JSON.parse(raw as string)).toMatchObject({ok:false,delivery:'not-sent',phase:'send'});
  expect((await protocol.p.counters('proj_queue')).sendTimes).toEqual([]);expect(f.send).not.toHaveBeenCalled();
 });
 it('cancellation cannot degrade into spawn, while another waiter finishes',async()=>{
  const f=fixture();const controller=new AbortController();
  const cancelled=withToolDeadline(TOOL_NAMES.spawn,{projectId:'proj_queue',threadId:'c',signal:controller.signal},()=>f.adapter.prepareHostWrite!('proj_queue','c',true)).catch(error=>error);
  const healthy=f.adapter.prepareHostWrite!('proj_queue','c',true);
  await f.clock.advance(100);controller.abort(Error('cancelled'));
  expect(await cancelled).toBeInstanceOf(Error);
  expect(await f.clock.settle(healthy,1000,10)).toHaveProperty('run');
 });
 it('refuses use after disposal',async()=>{
  const f=fixture({source:0,environment:0,providers:0,board:0});
  const host=await f.adapter.prepareHostWrite!('proj_queue','c',false);
  await f.harness.lifecycle.dispose();
  expect(()=>host.run(()=>f.adapter.forwardToChild('d','no','c'))).toThrow('unloading');
  await expect(f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),10,1)).rejects.toMatchObject({hostPreparationRefusal:true,reason:'unloading'});
  expect(f.send).not.toHaveBeenCalled();
 });
 it('validation reads the index without a host call and refuses an environment change the host announced',async()=>{
  const f=fixture();const host=await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true),3000,10);
  await host.validate();expect(f.get).toHaveBeenCalledTimes(1);
  await f.harness.behavior.emitThreadEvent('thread.idle',{thread:{...f.source,environmentId:'changed',updatedAt:f.source.updatedAt+1},lastAssistantText:null});
  const result=await host.validate().catch(error=>error);
  expect(result.message).toContain('environment changed');expect(f.get).toHaveBeenCalledTimes(1);
 });
 it('keeps public registered send available and preserves a fresh gate refusal',async()=>{
  const protocol=await admissionFixture(true);const f=fixture({source:0,environment:0,providers:0,board:6400});
  const dispose=cleanups.pop()!;
  cleanups.push(async()=>{for(const clean of admissionCleanup.splice(0).reverse())await clean();await dispose();});
  protocol.a.prepareHostWrite=f.adapter.prepareHostWrite;protocol.a.forwardToChild=f.adapter.forwardToChild;
  registerTools(f.adapter,{} as Parameters<typeof registerTools>[1],protocol.p);
  const start=performance.now();
  const raw=await f.clock.settle(f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'d',text:'hello'},protocol.ctx('c')),8000,10);
  expect(JSON.parse(raw as string)).toMatchObject({ok:true,delivery:'sent'});
  // One identity read at the fence; the slow board is never on the send path.
  expect(performance.now()-start).toBeLessThan(100);expect(f.viewed()).toBe(1);expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.get.mock.calls).toEqual([[{threadId:'d'}]]);expect(f.current).not.toHaveBeenCalled();
  protocol.metadata.set('d',{resolved:true});
  const refused=await f.clock.settle(f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'d',text:'no'},protocol.ctx('c')),8000,10);
  expect(JSON.parse(refused as string)).toMatchObject({ok:false,delivery:'not-sent',phase:'target'});
  const gate=await f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'d',text:'no'},protocol.ctx('outside'));
  expect(JSON.parse(gate as string)).toMatchObject({ok:false,delivery:'not-sent',phase:'gate'});
  expect(f.send).toHaveBeenCalledTimes(1);
 });
 it('refuses a send whose captured chain changed on the host; nothing is sent',async()=>{
  const protocol=await admissionFixture(true);const f=fixture({source:0,environment:0,providers:0,board:0});
  const dispose=cleanups.pop()!;
  cleanups.push(async()=>{for(const clean of admissionCleanup.splice(0).reverse())await clean();await dispose();});
  protocol.a.prepareHostWrite=f.adapter.prepareHostWrite;protocol.a.forwardToChild=f.adapter.forwardToChild;
  // The fixture claim captures its chain from the real adapter's index, as a claim over the real adapter does.
  authorityFence(protocol.a).chain=authorityFence(f.adapter).chain;
  registerTools(f.adapter,{} as Parameters<typeof registerTools>[1],protocol.p);
  expect(JSON.parse(await f.clock.settle(f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'d',text:'one'},protocol.ctx('c')),1000,10) as string)).toMatchObject({ok:true});
  // The host moved the thread without an event reaching the plugin yet.
  f.get.mockImplementation(async({threadId}:{threadId:string})=>makeThreadResponse({id:threadId,projectId:'proj_queue',parentThreadId:'elsewhere'}));
  const raw=await f.clock.settle(f.harness.behavior.callAgentTool(TOOL_NAMES.send,{threadId:'d',text:'two'},protocol.ctx('c')),1000,10);
  expect(JSON.parse(raw as string)).toMatchObject({ok:false,delivery:'not-sent'});
  expect(f.send).toHaveBeenCalledTimes(1);
 });
 it('returns a typed registered spawn refusal before creation or reservation',async()=>{
  const protocol=await admissionFixture(true);const f=fixture({source:0,environment:0,providers:0,board:0});
  f.source.environmentId='';
  const dispose=cleanups.pop()!;
  cleanups.push(async()=>{for(const clean of admissionCleanup.splice(0).reverse())await clean();await dispose();});
  protocol.a.prepareHostWrite=f.adapter.prepareHostWrite;registerTools(f.adapter,{} as Parameters<typeof registerTools>[1],protocol.p);
  const raw=await f.clock.settle(f.harness.behavior.callAgentTool(TOOL_NAMES.spawn,{role:'builder',profile:'general',prompt:'work'},protocol.ctx('c')),3000,10);
  expect(JSON.parse(raw as string)).toMatchObject({ok:false,refusal:'failed'});
  expect(protocol.a.spawnChild).not.toHaveBeenCalled();expect((await protocol.p.counters('proj_queue')).spawnsUsed).toBe(0);
 });
 it('rejects source failure for spawn; board failure alone does not block send',async()=>{
  const f=fixture();f.board.prepare.mockRejectedValue(Error('board unavailable'));
  const host=await f.adapter.prepareHostWrite!('proj_queue','c',false);
  await host.run(()=>f.adapter.forwardToChild('d','hello','c'));expect(f.viewed()).toBe(0);expect(f.send).toHaveBeenCalledTimes(1);
  f.get.mockRejectedValue(Error('source unavailable'));
  const result=await f.clock.settle(f.adapter.prepareHostWrite!('proj_queue','c',true).catch(error=>error),3000,10);
  expect(result).toMatchObject({hostPreparationRefusal:true,dependency:'source',reason:'error'});
  expect(f.environment).not.toHaveBeenCalled();
 });
});
