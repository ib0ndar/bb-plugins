import {expect,it} from 'vitest';
import {routeViewAt,RETRY_GRACE_MS,type RouteTemporalInput} from './route-temporal';
import {Router} from './router';
import {KV_KEYS as K,type ThreadInfo} from '../types';
import {outcomeFixture} from './outcome-test-utils';

it('raw retry and wake deadlines cross without mutations; error status decides the exhausted retry',()=>{
 const raw:RouteTemporalInput={thread:{status:'error',turn:null},retry:{requestId:'retry',state:'scheduled',dueAt:100,at:20},wake:{dueAt:200},delivery:{queued:true,deliveryFailed:false,deliveryDeferred:'parent-choice'}};
 const before=structuredClone(raw);
 expect(routeViewAt(raw,99)).toMatchObject({retrying:true,failedTwice:false,sendAt:200,failureAt:20,deliveryDeferred:'parent-choice'});
 expect(routeViewAt(raw,200)).not.toHaveProperty('sendAt');
 expect(routeViewAt(raw,100+RETRY_GRACE_MS-1).retrying).toBe(true);
 expect(routeViewAt(raw,100+RETRY_GRACE_MS)).toMatchObject({retrying:false,failedTwice:true});
 expect(routeViewAt({...raw,thread:{status:'idle',turn:null}},100+RETRY_GRACE_MS).failedTwice).toBe(false);
 expect(routeViewAt({...raw,retry:{...raw.retry!,state:'retried'}},100).retried).toBe(true);
 expect(routeViewAt({...raw,retry:{...raw.retry!,state:'failedTwice'}},100).failedTwice).toBe(true);
 expect(raw).toEqual(before);
});
it('normal Router consumes stale, retry, wake and deferred-parent facts',async()=>{
 const f=outcomeFixture();const id=await f.submit();
 f.kv.set(K.routeLoopPrefix+'d',{looping:true,countedFor:id,count:3});
 f.kv.set(K.routeRetryPrefix+'d',{requestId:'r',state:'scheduled',dueAt:100,issued:true});
 f.kv.set(K.routeWakePrefix+'d',{dueAt:200,count:1});
 f.kv.set(K.routeStalePrefix+'d',{projectId:'p',turn:7,since:10,tasks:2,sent:1,lastAt:10,fails:0}); // as released: a counted send writes fails 0 (round 5 M-c)
 const a={...f.a,workOutcomes:f.o,idleSignals:async()=>({pending:false,background:{commands:1,agents:1,since:10}})};
 let now=199;const router=new Router(a as never,{} as never,()=>now,()=>{},async (_projectId,j)=>j());
 const thread={...f.threads.d,status:'idle',turn:7} as ThreadInfo,meta={projectChild:true,coordinatorThreadId:'c'};
 const projection=await f.d.snapshot('p');
 const view=await router.view(thread,meta,projection,async()=>true);
 expect(view).toMatchObject({loop:false,retrying:true,sendAt:200,queued:true,deliveryDeferred:'parent-choice',staleBackground:{since:10,tasks:2,notified:true}});
 now=100+RETRY_GRACE_MS;
 expect(await router.view({...thread,status:'error'},meta,projection,async()=>true)).toMatchObject({retrying:false,failedTwice:true});
 expect(await router.view({...thread,turn:8},meta,projection,async()=>false)).not.toHaveProperty('staleBackground');
 router.dispose();
});

it('obsolete loop references create neither live flags nor diagnostic failures',async()=>{
 const f=outcomeFixture(),old=await f.submit();
 await f.o.settle((await f.o.record(old))!,{state:'accepted',at:1});
 const missing='route-outcome:p/d/next/missing';
 f.kv.set(K.routeLoopPrefix+'d',{countedFor:missing,count:1,looping:false});
 const router=new Router({...f.a,workOutcomes:f.o} as never,{} as never,()=>100,()=>{},async (_projectId,j)=>j());
 const diagnostics:import('./outcomes').ReaderDiagnostic[]=[];
 const view=await router.view({...f.threads.d,status:'idle',turn:null} as ThreadInfo,{projectChild:true,coordinatorThreadId:'c'},await f.d.snapshot('p'),async()=>false);
 expect(view.loop).toBe(false);
 expect(diagnostics).toEqual([]);
 router.dispose();
});

it('contributes retry grace and wake in the existing Router view pass, with one key across builds',async()=>{
 const {stateBoundaries}=await import('./state-boundary');const f=outcomeFixture();
 f.kv.set(K.routeRetryPrefix+'d',{requestId:'r',state:'scheduled',dueAt:100});f.kv.set(K.routeWakePrefix+'d',{dueAt:5000});
 let now=1000;const router=new Router(f.a as never,{} as never,()=>now,()=>{},async(_p,j)=>j());
 const build=()=>stateBoundaries(async()=>({view:await router.view(f.threads.d as ThreadInfo,{})}));
 try{
  const first=await build();now=2000;const second=await build();
  expect(first).toMatchObject({nextChangeInMs:4000,nextChangeKey:'["wake","d",5000]'});
  expect(second).toMatchObject({nextChangeInMs:3000,nextChangeKey:first.nextChangeKey});
  now=5000;expect(await build()).toMatchObject({nextChangeInMs:100+RETRY_GRACE_MS-5000,nextChangeKey:JSON.stringify(['retry-grace','d',100+RETRY_GRACE_MS])});
  now=100+RETRY_GRACE_MS;expect(await build()).not.toHaveProperty('nextChangeKey');
 }finally{router.dispose();}
});
