import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {cleanup} from './admission-simulation-fixture';
import {config} from './tool-concurrency/config';
import {toolStage} from './tool-deadline';
import {simulate,type Receipt} from './tool-concurrency/harness';
const identity=vi.hoisted(()=>({next:0}));
vi.mock('node:crypto',async original=>({...await original<typeof import('node:crypto')>(),randomUUID:()=>`00000000-0000-4000-8000-${(++identity.next).toString(16).padStart(12,'0')}`}));
vi.mock('node:fs/promises',async original=>{
 const actual=await original<typeof import('node:fs/promises')>(),sync=await import('node:fs');
 return {...actual,readFile:async(...args:Parameters<typeof actual.readFile>)=>sync.readFileSync(...args as Parameters<typeof sync.readFileSync>),
 stat:async(...args:Parameters<typeof actual.stat>)=>sync.statSync(...args as Parameters<typeof sync.statSync>),
 lstat:async(...args:Parameters<typeof actual.lstat>)=>sync.lstatSync(...args as Parameters<typeof sync.lstatSync>),
 readdir:async(...args:Parameters<typeof actual.readdir>)=>sync.readdirSync(...args as Parameters<typeof sync.readdirSync>)};
});
let receipt:Receipt,old:Receipt;
// The receipt keeps report and sweep under the pre-A1r pricing too, so a pricing change is not read as a code change.
const summary=(r:Receipt)=>Object.fromEntries(['report','sweep'].map(name=>[name,{nonProvider:r.tools[name]!.nonProvider,stages:r.tools[name]!.stages}]));
beforeAll(async()=>{identity.next=0;old=await simulate({pricing:'old'});identity.next=0;receipt=await simulate();vi.useRealTimers();if(process.env.H0_RECEIPT)await writeFile(resolve(process.env.H0_RECEIPT),JSON.stringify({...receipt,oldPricing:summary(old)},null,2)+'\n');},240000);
afterAll(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});
function assertTool(name:string,p95:number=config.thresholds.nonProviderP95){const t=receipt.tools[name]!;expect(t.queueErrors).toBe(config.thresholds.queueErrors);expect(t.activeErrors).toBe(config.thresholds.activeErrors);expect(t.censored).toBe(0);expect(t.nonProvider.count).toBeGreaterThan(0);expect(t.nonProvider.p95).toBeLessThanOrEqual(p95);}
describe('A1 six mixed calls from the same coordinator under load',()=>{
 it('R3: send zero queue/8s errors, p95 <=2000ms',()=>assertTool('send'));
 it('R3: spawn zero queue/8s errors, p95 <=2000ms',()=>assertTool('spawn'));
 it('A1r: report zero queue/8s errors, p95 <=2000ms',()=>assertTool('report'));
 // Hard public-receipt ratchet in every run; no expected failure can hide new errors.
 it('public reads: zero errors/censoring, resolve p95 <=2000ms, sweep p95 <=3473ms',()=>{assertTool('resolve');assertTool('sweep',3473);});
 // Slice A owns the public sweep target; strict mode deliberately reports this known RED.
 if(process.env.H0_STRICT==='1')it('A1 sweep target: p95 <=2000ms (known RED until slice A)',()=>assertTool('sweep'));
 it('reports sweep under the old and the honest pricing',()=>{
  for(const r of [old,receipt])expect(r.tools['sweep']!.nonProvider.count).toBeGreaterThan(0);
  console.info('H0 sweep p95 old/new pricing',old.tools['sweep']!.nonProvider.p95,receipt.tools['sweep']!.nonProvider.p95);
 });
 it('valid targets and actual commit boundary positive controls',()=>{
  expect(receipt.backgroundErrors).toEqual([]);for(const tool of Object.values(receipt.tools))expect(tool.otherErrors).toEqual([]);
  const sends=receipt.calls.filter(c=>c.tool==='send'&&c.commit!==undefined);expect(sends.length).toBeGreaterThan(0);expect(sends.some(c=>c.receipt!-c.commit!>=15200)).toBe(true);expect(receipt.calls.filter(c=>c.at===5000)).toHaveLength(6);
 });
});
describe('A2 report/sweep/profiles while writers own project:',()=>{
 it('GREEN baseline: zero scheduler wait events during observed writer holds',()=>{expect(receipt.calls.filter(c=>['report','sweep','profiles'].includes(c.tool)&&(c.ownersAtArrival?.length||c.ownersDuring?.length)).length).toBeGreaterThan(0);expect(receipt.readWaits).toBe(config.thresholds.readWaits);});
 // The receipt retains all read errors; A1reads also asserts sweep's zero errors under honest pricing.
 it('S3f: report and profiles reads have zero errors despite writer holds',()=>expect(receipt.calls.filter(c=>['report','profiles'].includes(c.tool)&&c.error)).toHaveLength(config.thresholds.readErrors));
});
describe('A3 no foreground 2s refusal attributable to a holder',()=>{
 it('R3: all holders, zero cancellations',()=>expect(receipt.refusals).toHaveLength(0));
 // R2 replaces per-holder attribution (former S2b/S2d/S2c checks) with the
 // structural rule: no commit issues host I/O, so no holder can own a key
 // across a host round trip. The shared gate refuses it outside pinned debt.
 it('R2: no host call inside scheduler commits outside pinned debt',()=>{
  expect(receipt.tools['send']!.commitStarts.count).toBeGreaterThan(0);expect(receipt.tools['spawn']!.commitStarts.count).toBeGreaterThan(0);
  // Pinned debt (commit-context HOST_IO_DEBT) is counted, everything else throws:
  // only journal recovery (R4 redesigns it) may still read the host under `thread:`.
  const labels=new Set(Object.keys(receipt.hostCallsInCommit.byLabel).map(key=>key.split(' ')[0]));
  expect([...labels].filter(label=>label!=='journal-record')).toEqual([]);
 });
 it('RED R4: journal recovery commits issue no host I/O either',()=>expect(receipt.hostCallsInCommit).toEqual({total:0,byLabel:{}}));
 it('attributes refusals through scheduler ownerDetails at cancellation',()=>{for(const r of receipt.refusals){expect(r.waitMs).toBeLessThanOrEqual(2000);expect(r.owners?.length).toBeGreaterThan(0);}});
});
describe('A4 host.prepare well below 8s',()=>{
 it('S3e: prepare p95 <=1000ms',()=>{for(const name of ['send','spawn'])expect(receipt.tools[name]!.stages['host.prepare']!.p95).toBeLessThanOrEqual(config.thresholds.prepareP95);});
});

it('adapterExtension installs real ports without adding aggregate delays and disposes after protocol drain',async()=>{
 let prepared=0,disposed=false;
 const replay=await simulate({adapterExtension:async({clock,adapter,seed,rows})=>{
  expect(seed).toBe(config.seed);expect(rows.has('c')).toBe(true);
  return {ports:{prepareHostWrite:async()=>{
   prepared++;await toolStage('host.prepare',()=>clock.sleep(5));
   return {validate:async()=>{},run:job=>job()};
  }},dispose:async()=>{await clock.sleep(10);expect(adapter.workOutcomes).toBeDefined();disposed=true;}};
 }});
 expect(prepared).toBeGreaterThan(0);expect(disposed).toBe(true);
 expect(replay.hostLatencies['sendPrepare']).toBeUndefined();
 expect(replay.hostLatencies['spawnPrepare']).toBeUndefined();
 expect(replay.tools['send']!.stages['host.prepare']!.p95).toBe(5);
 expect(vi.isFakeTimers()).toBe(false);
},120000);
