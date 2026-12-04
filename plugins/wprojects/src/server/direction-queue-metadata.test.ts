import { it, expect } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter, buildChildSpawn } from '../bb-adapter-server';
import type { SpawnChildArgs } from '../types';
it('retains the creation claim through the real metadata reader', async () => {
 const claim = {queueId:'queue123',itemId:'item1234',claimId:'claim123'};
 const args = {metadata:{projectChild:true,directionQueue:claim}} as unknown as SpawnChildArgs;
 const created = buildChildSpawn(args, 'host');
 const host = createFakePluginHost({pluginId:'wprojects',sdk:{threads:{getPluginMetadata:async()=>created.pluginMetadata}}});
 expect(await createServerAdapter(host.bb).getMetadata('child')).toMatchObject({directionQueue:claim});
});
it('probe shares pages, narrows by creation time and refuses incomplete listings',async()=>{
 const {makeThreadResponse}=await import('@get-bb/plugin-sdk/testing');let reads=0;
 const rows=[makeThreadResponse({id:'old',projectId:'p',parentThreadId:'c',createdAt:1}),makeThreadResponse({id:'late',projectId:'p',parentThreadId:'c',createdAt:101})];
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{list:async()=>rows,getPluginMetadata:async()=>{reads++;return {directionQueue:{queueId:'q',itemId:'i',claimId:'claim'}};}}}});
 try{const adapter=createServerAdapter(host.bb);expect(await adapter.probeQueueClaims!('p','c',100)).toEqual({matches:{claim:'late'},complete:true});expect(reads).toBe(1);
 host.harness.inspection.sdk.stub('threads.list',async()=>Array.from({length:200},(_,i)=>({...rows[0]!,id:`t${i}`})));
 expect(await adapter.probeQueueClaims!('p','c',100)).toEqual({matches:{},complete:false});
 host.harness.inspection.sdk.stub('threads.list',async()=>{throw Error('unreadable');});expect(await adapter.probeQueueClaims!('p','c',100)).toEqual({matches:{},complete:false});
 }finally{await host.harness.lifecycle.dispose();}
});

it.each(['malformed','unreadable'])('claim probe retains valid matches beside one %s metadata row',async failure=>{
 const {makeThreadResponse}=await import('@get-bb/plugin-sdk/testing');
 const rows=['bad','valid'].map(id=>makeThreadResponse({id,projectId:'p',parentThreadId:'c',createdAt:101}));
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{list:async()=>rows,getPluginMetadata:async({threadId})=>{
  if(threadId==='bad'){if(failure==='unreadable')throw Error('One thread disappeared');return {directionQueue:{queueId:'q',itemId:'i',claimId:42}};}
  return {directionQueue:{queueId:'q',itemId:'i',claimId:'claim'}};
 }}}});
 try{expect(await createServerAdapter(host.bb).probeQueueClaims!('p','c',100)).toEqual({matches:{claim:'valid'},complete:false});}
 finally{await host.harness.lifecycle.dispose();}
});
