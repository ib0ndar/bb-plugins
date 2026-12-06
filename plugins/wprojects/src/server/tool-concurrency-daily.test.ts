import {afterAll,expect,it,vi} from 'vitest';
import {writeFile} from 'node:fs/promises';
import {simulate} from './tool-concurrency/harness';
import {stats} from './tool-concurrency/config';
import {cleanup} from './admission-simulation-fixture';
afterAll(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});
it.each([4,1000])('daily-shape public sweep, direction report and board retain their observation and read scope (%s workspace queue rows)',async globalQueueRows=>{
 const receipt=await simulate({dailyScale:true,globalQueueRows});
 if(process.env.H0_DAILY)await writeFile(process.env.H0_DAILY+(globalQueueRows===4?'':'.large.json'),JSON.stringify(receipt,null,2));
 expect(receipt.backgroundErrors).toEqual([]);
 for(const name of ['sweep','report','sweep:tasksBoard'])expect(receipt.tools[name]!.calls).toBe(10);
 expect(receipt.calls.every(c=>c.observation&&c.settled!==undefined)).toBe(true);
 const sweep=receipt.calls.filter(c=>c.tool==='sweep'&&!c.section),reports=receipt.calls.filter(c=>c.tool==='report');
 for(const call of sweep){
  expect(call.boardGraphReads??0).toBe(0);
  expect(new Set(call.namedRowIds).size).toBeLessThan(594);
  expect(call.namedRowIds).not.toContain('h0'); // archived helper never requested by default sweep
 }
 for(const call of reports){
  expect([...new Set(call.namedRowIds)].sort()).toEqual(['c','d0','h0','h178','h356'].sort());
 }
 const boards=receipt.calls.filter(c=>c.section==='tasksBoard');
 // Corrected A pricing: combined Q ratchets warm reads below the deadline;
 // the cold board still times out. An arbitrary pinned baseline records its
 // actual errors; read-replay compares them rather than assuming pre-A errors.
 if(process.env.H0_BEFORE!=='1')expect(receipt.tools['sweep:tasksBoard']!.activeErrors).toBe(1);
 if(process.env.H0_BEFORE!=='1')expect(boards.slice(1).every(c=>(c.outcomeReplays??0)===0)).toBe(true);
 // Once a board completes, its 328 archived helpers keep their marks: later boards read the 79 live idle ones (+2 roots).
 if(process.env.H0_BEFORE!=='1')expect(boards.slice(2).map(c=>c.helperCosts?.receipt?.calls)).toEqual(Array(boards.length-2).fill(81));
 if(process.env.H0_BEFORE!=='1'){
  expect(boards[0]!.error).toContain('Open stages: tasksBoard.read, tasksBoard.helperProgress');
  expect(boards.slice(1).every(c=>!c.error)).toBe(true);
  expect(receipt.tools['sweep:tasksBoard']!.nonProvider.p95).toBeLessThan(8000);
  expect(boards.every(c=>c.globalQueueReads===1&&(c.globalQueueBytes??0)>globalQueueRows*1024)).toBe(true);
  expect(sweep.every(c=>!c.globalQueueReads)).toBe(true);
  expect(reports.every(c=>!c.globalQueueReads)).toBe(true);
  for(const call of boards){
   expect(call.namedRowChunks).toEqual([200,200,194]);
   expect(new Set(call.namedRowIds).size).toBe(594);
  }
  // Combined A+Q public mixed receipt; tighten only the changed stages.
  // Retain A's existing 100ms tolerance. The queue stage uses the corrected
  // journal-KV tape position (Q-on-P's old 36/201ms pricing is not comparable).
  // Only board ids: reports also emit helperProgress, and must not dilute p95.
  // Stock plans (L7): one per-thread plan read instead of fifteen 40-id batches. The board is faster (cold 28564 -> 28130),
  // and the fourteen fewer 'read' samples shift the seeded tape of this arrival's later stages (helperProgress, queue).
  const stages={'tasksBoard.read':{cold:28130,warm:globalQueueRows===4?3835:4000},'tasksBoard.helperProgress':{cold:26085,warm:globalQueueRows===4?3535:3700},'tasksBoard.plans':{cold:150,warm:150},'rows.read':{cold:250,warm:150},'tasksBoard.queue':{cold:globalQueueRows===4?251:416,warm:globalQueueRows===4?251:416}};
  for(const [stage,limits] of Object.entries(stages))for(const phase of ['cold','warm'] as const){
   const calls=phase==='cold'?boards.slice(0,1):boards.slice(1),ids=new Set(calls.map(c=>c.id));
   const measured=stats(receipt.diagnosticCalls.filter(d=>d.stage===stage&&ids.has(d.id)).map(d=>d.ms));
   expect(measured.count,`${stage} ${phase} coverage`).toBe(calls.length);
   expect(measured.p95,`${stage} ${phase} p95`).toBeLessThanOrEqual(limits[phase]+(stage==='tasksBoard.queue'?0:100));
  }
 }
},120000);
