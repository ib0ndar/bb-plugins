import {expect,it,vi} from 'vitest';
import {createFakePluginHost,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {createServerAdapter} from '../bb-adapter-server';

it('counts raw publish/interaction inputs and coalesced realtime output, then stops diagnostics on dispose',async()=>{
 vi.useFakeTimers();const thread=makeThreadResponse({id:'child',projectId:'proj_test'});
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{get:async()=>thread}}});
 try{
  const info=vi.spyOn(host.bb.log,'info'),adapter=createServerAdapter(host.bb);
  const records=()=>info.mock.calls.flatMap(([line])=>line.startsWith('wprojects-state-dirty ')?[JSON.parse(line.slice('wprojects-state-dirty '.length))]:[]);
  adapter.publishStateChanged('proj_test');adapter.publishStateChanged('proj_test');
  await host.harness.behavior.emitThreadEvent('interaction.pending',{thread,interaction:{threadId:'child'}} as never);
  expect(records()).toEqual([]);await vi.advanceTimersByTimeAsync(60000);
  expect(records()).toEqual([{projectId:'proj_test',windowMs:60000,counts:{publish:2,interaction:1,realtime:2},kinds:{interaction:1}}]);
  await vi.advanceTimersByTimeAsync(60000);expect(records()).toHaveLength(1);
  await host.harness.lifecycle.dispose();expect(vi.getTimerCount()).toBe(0);
 }finally{await host.harness.lifecycle.dispose();vi.useRealTimers();}
});

it('bridges lifecycle and queue events only for enabled projects; ignores appended events before lookup',async()=>{
 vi.useFakeTimers();let callback:(event:any)=>void=()=>{};
 const thread=makeThreadResponse({id:'child',projectId:'proj_test'}),get=vi.fn(async()=>thread);
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:(args:any)=>{if(args.event==='thread:changed')callback=args.callback;return()=>{};},threads:{get}}});
 const info=vi.spyOn(host.bb.log,'info');createServerAdapter(host.bb,id=>id==='proj_test');
 try{
  for(const event of ['thread.created','thread.active','thread.idle','thread.failed','thread.archived','thread.unarchived','experimental_thread.parentChanged']){
   await host.harness.behavior.emitThreadEvent(event as any,{thread} as never);
   await vi.advanceTimersByTimeAsync(251);
  }
  const before=get.mock.calls.length;callback({id:'child',changes:['events-appended']});expect(get.mock.calls.length).toBe(before);
  callback({id:'child',changes:['interactions-changed']});await vi.advanceTimersByTimeAsync(251);
  for(const event of ['message.queued','message.dispatched','message.cancelled']){
   await host.harness.behavior.emitThreadEvent(event as any,{entry:{threadId:'child',id:'q'}} as never);await vi.advanceTimersByTimeAsync(251);
  }
  await host.harness.behavior.emitThreadEvent('thread.deleted',{thread} as never);
  await host.harness.behavior.emitThreadEvent('thread.created',{thread:{...thread,projectId:'proj_off'}} as never);
  await vi.advanceTimersByTimeAsync(60000);
  const rows=info.mock.calls.flatMap(([line])=>line.startsWith('wprojects-state-dirty ')?[JSON.parse(line.slice('wprojects-state-dirty '.length))]:[]);
  expect(rows).toHaveLength(1);expect(rows[0].projectId).toBe('proj_test');
  expect(rows[0].kinds).toEqual({created:1,active:1,idle:1,failed:1,archived:1,unarchived:1,deleted:1,parent:1,interaction:1,queued:1,dispatched:1,cancelled:1});
 }finally{await host.harness.lifecycle.dispose();vi.useRealTimers();}
});
it('ignores repeated non-semantic queue-changed hints without lookup or publish; message.queued still publishes',async()=>{
 vi.useFakeTimers();let callback:(event:any)=>void=()=>{};
 const thread=makeThreadResponse({id:'child',projectId:'proj_test'}),get=vi.fn(async()=>thread);
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:(args:any)=>{if(args.event==='thread:changed')callback=args.callback;return()=>{};},threads:{get}}});
 const publish=vi.spyOn(host.bb.realtime,'publish'),info=vi.spyOn(host.bb.log,'info');createServerAdapter(host.bb,id=>id==='proj_test');
 try{
  for(let i=0;i<24;i++){callback({id:'child',changes:['queue-changed']});await vi.advanceTimersByTimeAsync(2500);}
  expect(get).not.toHaveBeenCalled();expect(publish).not.toHaveBeenCalled();
  expect(info.mock.calls.some(([line])=>line.startsWith('wprojects-state-dirty '))).toBe(false);
  await host.harness.behavior.emitThreadEvent('message.queued',{entry:{threadId:'child',id:'q'}} as never);
  await vi.advanceTimersByTimeAsync(60000);
  expect(publish).toHaveBeenCalledExactlyOnceWith('state',{projectId:'proj_test'});
  expect(info.mock.calls.some(([line])=>line.includes('"queued":1'))).toBe(true);
 }finally{await host.harness.lifecycle.dispose();vi.useRealTimers();}
});

it('metadata observations do not publish; a committed patch outside them does',async()=>{
 vi.useFakeTimers();const thread=makeThreadResponse({id:'child',projectId:'proj_test'});
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:()=>()=>{},threads:{get:async()=>thread,updatePluginMetadata:async({set})=>set??{}}}});
 const info=vi.spyOn(host.bb.log,'info'),adapter=createServerAdapter(host.bb);
 try{
  await adapter.displayObservation!(()=>adapter.patchMetadata('child',{resolved:true}));
  await adapter.archiveObservation!(()=>adapter.patchMetadata('child',{resolved:true}));
  await vi.advanceTimersByTimeAsync(60000);expect(info.mock.calls.some(([line])=>line.startsWith('wprojects-state-dirty '))).toBe(false);
  await adapter.displayObservation!(()=>adapter.commitScope!(()=>adapter.patchMetadata('child',{resolved:false})));
  await adapter.patchMetadata('child',{resolved:false});await vi.advanceTimersByTimeAsync(60000);
  expect(info.mock.calls.some(([line])=>line.includes('"metadata":1'))).toBe(true);
 }finally{await host.harness.lifecycle.dispose();vi.useRealTimers();}
});

it('catalog/config hints publish enabled project scopes only, and dispose unsubscribes',async()=>{
 const callbacks=new Map<string,(value:any)=>void>(),stop=vi.fn();
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:(args:any)=>{callbacks.set(args.event,args.callback);return stop;}}});
 const publish=vi.spyOn(host.bb.realtime,'publish');createServerAdapter(host.bb,id=>id==='p',()=>['p','off']);
 try{
  callbacks.get('host:changed')!({changes:['provider-commands-changed']});expect(publish).not.toHaveBeenCalled();
  callbacks.get('host:changed')!({changes:['provider-model-catalog-changed']});expect(publish).toHaveBeenCalledWith('state',{projectId:'p'});
  await new Promise(resolve=>setTimeout(resolve,300));publish.mockClear();callbacks.get('host:changed')!({changes:['host-connected']});expect(publish).toHaveBeenCalledWith('state',{projectId:'p'});expect(publish).not.toHaveBeenCalledWith('state',{projectId:'off'});
  callbacks.get('system:config-changed')!({changes:['config-changed']});
  await host.harness.lifecycle.dispose();expect(stop).toHaveBeenCalledTimes(3);
  publish.mockClear();callbacks.get('system:config-changed')!({});expect(publish).not.toHaveBeenCalled();
 }finally{await host.harness.lifecycle.dispose();}
});

it('updates the index before lifecycle publication and keeps deleted tombstones',async()=>{
 const thread=makeThreadResponse({id:'child',projectId:'proj_test',status:'active',updatedAt:100});
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:()=>()=>{},threads:{get:async()=>{throw Error('unexpected host lookup');}}}});
 const adapter=createServerAdapter(host.bb),seen:Array<Promise<unknown>>=[];
 vi.spyOn(host.bb.realtime,'publish').mockImplementation((channel)=>{if(channel==='state')seen.push(adapter.threadRow!('child'));});
 try{
  await host.harness.behavior.emitThreadEvent('thread.created',{thread} as never);
  expect(await seen[0]).toMatchObject({status:'active',projectId:'proj_test'});
  await host.harness.behavior.emitThreadEvent('thread.deleted',{thread} as never);
  expect(await adapter.threadRow!('child')).toBeNull();
 }finally{await host.harness.lifecycle.dispose();}
});

it('a specific title/environment hint heals the indexed row before publishing',async()=>{
 let callback:(value:any)=>void=()=>{};
 let thread=makeThreadResponse({id:'child',projectId:'proj_test',title:'Old',updatedAt:100});
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:(args:any)=>{if(args.event==='thread:changed')callback=args.callback;return()=>{};},threads:{get:async()=>thread}}});
 const a=createServerAdapter(host.bb);await a.threadRow!('child');
 try{
  thread={...thread,title:'New',environmentId:'env_new',updatedAt:200};callback({id:'child',changes:['title-changed','environment-changed']});
  await vi.waitFor(async()=>expect(await a.threadRow!('child')).toMatchObject({title:'New',environmentId:'env_new'}));
 }finally{await host.harness.lifecycle.dispose();}
});

it.each(['lookup','publish'])('keeps a committed metadata write successful after notification %s failure',async failure=>{
 const thread=makeThreadResponse({id:'child',projectId:'proj_test'});
 const update=vi.fn(async()=>({resolved:true}));
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:()=>()=>{},threads:{get:async()=>{if(failure==='lookup')throw Error('private host error');return thread;},updatePluginMetadata:update}}});
 const warn=vi.spyOn(host.bb.log,'warn');
 const adapter=createServerAdapter(host.bb);
 const timer=failure==='publish'?vi.spyOn(globalThis,'setTimeout').mockImplementationOnce(()=>{throw Error('private publish error');}):undefined;
 try{
  await expect(adapter.patchMetadata('child',{resolved:true})).resolves.toBeUndefined();
  expect(update).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledExactlyOnceWith('WProjects metadata state notification unavailable');
 }finally{timer?.mockRestore();await host.harness.lifecycle.dispose();}
});

it.each([['read-state-changed'],['read-state-changed','interactions-changed','title-changed']])('settles the named read-state row before one semantic publication (%j)',async(...changes)=>{
 let callback:(value:any)=>void=()=>{};
 let thread=makeThreadResponse({id:'child',projectId:'proj_test',latestAttentionAt:100,lastReadAt:null,updatedAt:100});
 const get=vi.fn(async()=>thread);
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:(args:any)=>{if(args.event==='thread:changed')callback=args.callback;return()=>{};},threads:{get,defaultExecutionOptions:async()=>null,events:{list:async()=>[]}}}});
 const a=createServerAdapter(host.bb),seen:Array<Promise<unknown>>=[];
 try{
  expect(await a.getThread('child')).toMatchObject({isUnread:true});
  const publish=vi.spyOn(host.bb.realtime,'publish').mockImplementation(channel=>{if(channel==='state')seen.push(a.threadRow!('child'));});
  get.mockClear();thread={...thread,lastReadAt:100};callback({id:'child',changes});
  await vi.waitFor(()=>expect(publish).toHaveBeenCalledExactlyOnceWith('state',{projectId:'proj_test'}));
  expect(await seen[0]).toMatchObject({isUnread:false,latestAttentionAt:100});
  expect(await a.threadRow!('child')).toMatchObject({isUnread:false});
  expect(get).toHaveBeenCalledTimes(1);
 }finally{await host.harness.lifecycle.dispose();}
});
