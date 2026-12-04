import {expect,it} from 'vitest';
import {createFakePluginHost,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {createServerAdapter} from '../bb-adapter-server';
it('copies native unread and read-cleared rows without changing activity time',async()=>{
 let thread=makeThreadResponse({id:'task',projectId:'proj_test',latestAttentionAt:100,lastReadAt:null});
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:()=>()=>{},threads:{get:async()=>thread,defaultExecutionOptions:async()=>null,events:{list:async()=>[]}}}});
 const adapter=createServerAdapter(host.bb);
 try{
  expect(await adapter.getThread('task')).toMatchObject({isUnread:true,latestAttentionAt:100});
  thread={...thread,lastReadAt:100};
  expect(await adapter.getThread('task')).toMatchObject({isUnread:false,latestAttentionAt:100});
 }finally{await host.harness.lifecycle.dispose();}
});
it('aggregate project-list facts carry the same native unread comparison',async()=>{
 const root=makeThreadResponse({id:'root',projectId:'proj_test'}),task=makeThreadResponse({id:'task',projectId:'proj_test',parentThreadId:'root',latestAttentionAt:100,lastReadAt:null});
 const list=async()=>[root,task];
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{subscribe:()=>()=>{},threads:{get:async()=>root,list,getPluginMetadata:async()=>({}),experimental_listPluginMetadata:async()=>({threads:[]})}}});
 const a=createServerAdapter(host.bb);
 try{expect(await a.listChildFacts!('root','proj_test')).toMatchObject([{id:'task',isUnread:true,latestAttentionAt:100}]);}
 finally{await host.harness.lifecycle.dispose();}
});
