// @vitest-environment jsdom
// Public read semantics must not present coordination Failed 0 as a Tasks board count.
import {expect,it} from 'vitest';
import {render,screen,cleanup,fireEvent} from '@testing-library/react';
import {Overview} from './Overview';
import {makeAdapter,makeWorld,makeThread,withAdapter} from './test-utils';
import {createFakePluginHost,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {createServerAdapter,serverRuntime,rpcContract} from '../bb-adapter-server';
import {createProjectReads} from '../server/project-reads';
import {Router} from '../server/router';
import type {BrainStore} from '../server/brain';
import type {Protocol} from '../server/protocol';
import type {ProjectConfig} from '../types';
import type {ThreadPlanView} from './thread-plans';
it.each([
 {name:'idle own failed plan',status:'idle',attention:'failed',step:'failed',closed:false,stale:false,group:'failed',coordinationFailed:0},
 {name:'same-thread active resume with stale prior plan',status:'active',attention:'none',step:'failed',closed:false,stale:true,group:'working',coordinationFailed:0},
 {name:'completed unresolved plan',status:'idle',attention:'none',step:'completed',closed:false,stale:false,group:'finished',coordinationFailed:0},
 {name:'resolved original with failed history',status:'idle',attention:'failed',step:'failed',closed:true,stale:false,group:'resolved',coordinationFailed:0},
 {name:'native runtime error',status:'error',attention:'none',step:'in_progress',closed:false,stale:false,group:'failed',coordinationFailed:1},
] as const)('distinguishes public coordination and Tasks counts: $name',async scenario=>{
 const threads=[makeThread({id:'original',title:'Original',status:scenario.status}),makeThread({id:'continuation',title:'Continuation',status:'active'})];
 const rows=[makeThreadResponse({id:'coord',projectId:'proj_test'}),...threads.map(t=>makeThreadResponse({id:t.id,title:t.title,projectId:'proj_test',parentThreadId:'coord',status:t.status}))];
 const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{get:async({threadId})=>rows.find(t=>t.id===threadId)!,list:async()=>rows,defaultExecutionOptions:async()=>({model:'m',permissionMode:'full'} as any),events:{list:async()=>[]},getPluginMetadata:async({threadId})=>({projectChild:true,coordinatorThreadId:'coord',resolved:threadId==='original'&&scenario.closed})}}});
 const server=createServerAdapter(host.bb);
 const config={projectId:'proj_test',coordinatorThreadId:'coord',caps:{},paused:false} as ProjectConfig;
 const brain={isEnabled:()=>true,read:async()=>config,path:()=>'/synthetic'} as unknown as BrainStore;
 const router=new Router(server,brain,()=>30,()=>{},(_projectId,job)=>job());
 try {
 const protocol={observe:<T,>(read:()=>Promise<T>)=>server.displayObservation!(read),queues:{view:async()=>undefined},counters:async()=>({spawnsUsed:0}),models:{read:async()=>({implicit:false,excluded:[]})},router,rotation:{state:async()=>undefined}} as unknown as Protocol;
 const reads=createProjectReads({adapter:server,runtime:serverRuntime(host.bb),brain,protocol,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
 const state=await reads.projectState('proj_test');
 if(!state.enabled)throw Error('enabled');
 expect(state.rows?.failed).toBe(scenario.coordinationFailed);
 // Assert through the actual RPC output schema too: metadata must survive parsing.
 const publicState=rpcContract.projectState.output.parse(state);
 expect(publicState).toMatchObject({readSemantics:{scope:'coordination',fields:expect.arrayContaining(['rows','outcomes.taskStatus'])},tasksBoard:{status:'unavailable',counts:null,reason:'tasks-board-not-read-in-this-view'}});
 const world=makeWorld({threads,state,marks:scenario.closed?{original:true}:{}});
 const {adapter}=makeAdapter(world);
 const plans:Record<string,ThreadPlanView>=Object.fromEntries(['coord','original','continuation'].map(threadId=>[threadId,{threadId,revision:2540,current:{sourceSeq:2513,updatedAt:20,...(threadId==='original'&&scenario.stale?{staleSince:21}:{}),items:[{id:'verify',text:'Verify',status:threadId==='original'?scenario.step:'in_progress',interactionIds:[]}]},previousPlans:[],historyTruncated:false,ownAttention:threadId==='original'?scenario.attention:'none',attentionInteractionIds:[],unboundInteractionIds:[]}]));
 adapter.useThreadPlans=ids=>({status:'ready',requestedThreadIds:ids,loadedThreadIds:ids,plans,errors:{},refresh:async()=>{}});
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 // This host exposes no native plan endpoint, so the server Board counts are not canonical: rows keep local placement and a heading counts only its own rows.
 expect(state.agents).toBeUndefined();
 const group=scenario.closed?'resolved':scenario.status==='error'?'Your turn':scenario.status==='active'?'Continuing without you':'On hold';
 const section=screen.getByTestId('group-'+group);
 if(!scenario.closed){
  // Rows read expanded; the count shows on Your turn and on a collapsed group (On hold starts collapsed).
  const head=section.querySelector<HTMLButtonElement>('[data-group-heading]')!;
  if(head.getAttribute('aria-expanded')==='false')fireEvent.click(head);
  const rows=section.querySelectorAll('[data-testid=thread-card]').length;
  expect(section.textContent).toContain('Original');
  if(group!=='Your turn')fireEvent.click(head);
  // No count on the header (owner, 2026-12-06); the open group's cards are its membership.
  expect(head.textContent).toBe(group);expect(rows).toBeGreaterThan(0);
  if(group!=='Your turn')fireEvent.click(head);
 }
 expect(screen.getByRole('region',{name:'Continuing without you'}).textContent).toContain('Continuation');
 }finally{cleanup();router.dispose();await host.harness.lifecycle.dispose();}
});
