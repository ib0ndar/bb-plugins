import { writeFileSync } from 'node:fs';
// Explicit synthetic benchmark; wall-clock timings are diagnostics, never pass thresholds.
import { it, expect, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter, serverRuntime } from '../bb-adapter-server';
import { createProjectReads } from './project-reads';
import { Outcomes, OUTCOME_PREFIXES, outcomeKey } from './outcomes';
import { Router } from './router';
import type { BrainStore } from './brain';
import type { Protocol } from './protocol';
import type { ProjectConfig } from '../types';

const realPort=process.env.WPROJECTS_STATUS_BENCH==='real';
it.skipIf(!realPort && process.env.WPROJECTS_STATUS_BENCH !== '1')('profiles 370 synthetic descendants with 2 ms SDK/storage service time', async () => {
  const lines: unknown[][] = [];
  const log = vi.spyOn(console, 'info').mockImplementation((...args) => { lines.push(args); });
  const delay = () => new Promise(r => setTimeout(r, 2));
  const rows = [makeThreadResponse({id:'coord',projectId:'proj_test'}), ...Array.from({length:370},(_,i)=>makeThreadResponse({id:`thr_${i}`,projectId:'proj_test',parentThreadId:'coord',status:'idle',updatedAt:100}))].map(row=>({...row,activity:{activeBackgroundCommandCount:0,activeBackgroundAgentCount:0},queuedWork:'none' as const,hasPendingInteraction:false}));
  const f = createFakePluginHost({pluginId:'wprojects', sdk:{threads:{
    get: async ({threadId}) => { await delay(); return rows.find(r=>r.id===threadId)!; },
    list: async ({offset=0,limit=200}) => { await delay(); return rows.slice(offset,offset+limit); },
    defaultExecutionOptions: async () => { await delay(); return {model:'m',permissionMode:'full'} as any; },
    events:{list:async({threadId,afterSeq='0',types,order='asc',limit=100})=>{
      await delay();if(!realPort)return[];
      const events=[
        {seq:1,createdAt:100,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'request',initiator:'user',senderThreadId:null}},
        {seq:2,createdAt:101,type:'turn/started',scope:{kind:'turn',turnId:'work'},data:{}},
        {seq:3,createdAt:102,type:'turn/input/accepted',scope:{kind:'turn',turnId:'work'},data:{clientRequestId:'request'}},
        {seq:4,createdAt:103,type:'turn/completed',scope:{kind:'turn',turnId:'work'},data:{status:'completed'}},
      ].filter(e=>e.seq>Number(afterSeq)&&(!types||types.some(type=>type===e.type)));
      return (order==='desc'?events.reverse():events).slice(0,Number(limit)).map(e=>({...e,threadId})) as any;
    }},
    queuedMessages:{list:async()=>{await delay();return[];}},
    experimental_listPluginMetadata:async({threadIds})=>{expect(threadIds.length).toBeLessThanOrEqual(200);await delay();return{threads:threadIds.map(threadId=>({threadId,metadata:{projectChild:true,coordinatorThreadId:'coord',resolved:Number(threadId.slice(4))%3===0}}))};},
    getPluginMetadata: async ({threadId}) => {await delay();return {projectChild:true,coordinatorThreadId:'coord',resolved:Number(threadId.slice(4))%3===0};},
  }}});
  const get=f.bb.storage.kv.get.bind(f.bb.storage.kv);
  vi.spyOn(f.bb.storage.kv,'get').mockImplementation(async key=>{await delay();return get(key);});
  const config = {projectId:'proj_test',coordinatorThreadId:'coord',caps:{},limits:{},paused:false} as ProjectConfig;
  const brain = {isEnabled:()=>true,read:async()=>config,path:()=>'/synthetic'} as unknown as BrainStore;
  const a=createServerAdapter(f.bb);
  let portReads=0;
  a.workOutcomes={latestWorkOutcome:async()=>{portReads++;await delay();return {latestWorkTurn:'synthetic',running:false,state:'none'};},hasAnyOutcome:async()=>{portReads++;await delay();return false;},readOutcome:async()=>undefined,latestTerminal:async()=>undefined};
  if(realPort){
    const outcomes=new Outcomes(a,()=>104);
    for(const row of rows.slice(1)){
      const record={version:1 as const,projectId:'proj_test',threadId:row.id,parentId:'coord',turnId:'work',outcomeId:outcomeKey(OUTCOME_PREFIXES.record,'proj_test',row.id,'work','benchmark'),createdAt:104,kind:'result' as const,summary:'Typed benchmark result',evidence:[{label:'Report',href:'/synthetic/report.md'}],implications:[]};
      await outcomes.insert(record);await outcomes.settle(record,{state:'accepted',at:105});
    }
    a.workOutcomes={latestWorkOutcome:async(p,t)=>{portReads++;return outcomes.latestWorkOutcome(p,t);},hasAnyOutcome:async(p,t)=>{portReads++;return outcomes.hasAnyOutcome(p,t);},readOutcome:async(p,id)=>{portReads++;return outcomes.readOutcome(p,id);},latestTerminal:(p,t)=>outcomes.latestTerminal(p,t)};
  }
  const router=new Router(a,brain,Date.now,()=>{},(_projectId,job)=>job());
  const protocol={observe:<T,>(read:()=>Promise<T>)=>a.displayObservation!(read),counters:async()=>({spawnsUsed:0}),models:{read:async()=>({implicit:false,excluded:[]})},router,rotation:{state:async()=>undefined}} as unknown as Protocol;
  const reads=createProjectReads({adapter:a,runtime:serverRuntime(f.bb),brain,protocol,reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}});
  try {
    for(const arm of ['cold','warm']) {
      const start=performance.now(); const result=await reads.projectState('proj_test');
      expect(result.enabled && Object.keys(result.outcomes ?? {})).toHaveLength(370);
      expect(result.enabled && Object.values(result.outcomes ?? {}).filter(o=>o.taskStatus==='done')).toHaveLength(124);
      if(realPort)expect(result.enabled && result.waiting?.ready).toHaveLength(246);
      console.info('SYNTHETIC_TOTAL',realPort?'real-Outcomes':'fake-port',arm,performance.now()-start,'portReads',portReads,'stateBytes',Buffer.byteLength(JSON.stringify(result)),'nativeEventReads',f.harness.inspection.sdk.callsTo('threads.events.list').length);expect(portReads).toBe((realPort?738:492)*(arm==='cold'?1:2));
    }
  } finally {if(process.env.WPROJECTS_BENCH_OUTPUT)writeFileSync(process.env.WPROJECTS_BENCH_OUTPUT,JSON.stringify(lines,null,2));log.mockRestore();router.dispose();await f.harness.lifecycle.dispose();}
});
