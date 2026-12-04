import {afterAll,expect,it,vi} from 'vitest';
import {writeFile} from 'node:fs/promises';
import {simulate} from './tool-concurrency/harness';
import {cleanup} from './admission-simulation-fixture';
afterAll(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});

it('supplementary sweep sections and helper reports keep ten depth-2 open records',async()=>{
 const receipt=await simulate({supplementary:true});
 if(process.env.H0_SUPPLEMENTARY)await writeFile(process.env.H0_SUPPLEMENTARY,JSON.stringify(receipt,null,2));
 expect(receipt.backgroundErrors).toEqual([]);
 for(const name of ['sweep','sweep:tasksBoard','sweep:pendingVerification','report'])expect(receipt.tools[name]!.calls).toBe(20);
 expect(receipt.openRecords).toBe(10);
 // These are structural checks, independent of the assumed latency anchors.
 if(process.env.H0_BEFORE!=='1'){
  expect(receipt.tools.sweep!.hostReads.pages??0).toBe(0);
  expect(receipt.tools['sweep:tasksBoard']!.hostReads.pages??0).toBe(0);
  expect(receipt.tools.sweep!.stages['sweep.bindings']).toBeUndefined();
  expect(receipt.tools['sweep:pendingVerification']!.stages['sweep.bindings']!.count).toBeGreaterThan(0);
 }
},120000);
