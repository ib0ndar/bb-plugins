import {afterEach,expect,it} from 'vitest';
import {writeFile} from 'node:fs/promises';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {TOOL_NAMES} from '../types';
import {beginToolCommit} from './tool-deadline';
import {registeredToolDriver} from './tool-concurrency/registered-tools';
import {installVirtualClock,deferred} from './tool-concurrency/virtual-runtime';
import {config} from './tool-concurrency/config';

afterEach(async()=>{for(const job of cleanup.splice(0))await job();});

it('H0 S2b2: result settles before an unrelated project holder releases finalization',async()=>{
 const f=await admissionFixture(true),clock=installVirtualClock();
 const entered=deferred<void>(),receipt=deferred<void>(),holder=deferred<void>(),held=deferred<void>();
 let responseAt:number|undefined,effectAt:number|undefined,bookkeepingAt:number|undefined,drained=false;
 const start=Date.now();
 f.a.forwardToChild=async()=>{beginToolCommit(TOOL_NAMES.send);entered.resolve();await receipt.promise;return {delivery:'sent'};};
 f.a.patchMetadata=async()=>{bookkeepingAt=Date.now();};
 const group=f.p.scheduler.group.bind(f.p.scheduler);
 f.p.scheduler.group=input=>group({...input,effect:async value=>{const result=await input.effect(value);effectAt=Date.now();return result;}});
 try{
  const sending=registeredToolDriver(f.p).invoke(TOOL_NAMES.send,{threadId:'d',text:'H0 fixed send'},f.ctx('c')).then(result=>{responseAt=Date.now();return result;});
  await clock.settle(entered.promise,0);
  await clock.advance(config.sendFinalize.hostLatencyMs);
  const holding=f.p.mutate('proj_queue',async()=>{held.resolve();await holder.promise;},'H0-unrelated-holder');
  await clock.settle(held.promise,0);const receiptAt=Date.now();receipt.resolve();await clock.advance(0);
  const returnedWhileHeld=responseAt!==undefined,finalQueued=f.events.some(e=>e.label===TOOL_NAMES.send+':final'&&e.phase==='wait');
  const disposing=f.p.dispose().then(()=>{drained=true;});await clock.advance(0);const drainWhileHeld=drained;
  await clock.advance(config.sendFinalize.holderMs);holder.resolve();
  const [result]=await clock.settle(Promise.all([sending,holding,disposing]),0);
  const admission=f.events.find(e=>e.label===TOOL_NAMES.send+':final'&&e.phase==='admit')!,settled=f.events.find(e=>e.label===TOOL_NAMES.send+':final'&&e.phase==='settle')!;
  const sample={seed:config.seed,inputs:config.sendFinalize,responseLatencyMs:responseAt!-start,receiptToBookkeepingMs:bookkeepingAt!-receiptAt,effectToResponseMs:responseAt!-effectAt!,receiptToResponseMs:responseAt!-receiptAt,finalWaitMs:admission.ms,finalHoldMs:settled.at-admission.at,drainLatencyMs:Date.now()-receiptAt,returnedWhileHeld,finalQueued,drainWhileHeld};
  if(process.env.H0_S2B2_RECEIPT)await writeFile(process.env.H0_S2B2_RECEIPT,JSON.stringify(sample,null,2)+'\n');
  expect(result).toMatchObject({ok:true,delivery:'sent'});expect(finalQueued).toBe(true);expect(drainWhileHeld).toBe(false);
  expect(sample.receiptToResponseMs,'effect result must not wait for project final').toBe(config.thresholds.sendFinalizeResponseGap);
  expect(sample.effectToResponseMs).toBe(0);expect(returnedWhileHeld).toBe(true);expect(sample.finalWaitMs).toBe(config.sendFinalize.holderMs);
 }finally{
  receipt.resolve();holder.resolve();await clock.settle(f.stop(),1000);clock.restore();
 }
});
