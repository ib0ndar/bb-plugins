import {expect,it,vi} from 'vitest';
import {projectStateSpans} from './project-state-stages';
import {STATE_READ_CALLERS} from '../state-read-caller';
import {toolStage} from './tool-deadline';

const record=(line:string)=>JSON.parse(line.slice('wprojects-tool-stage '.length));
it('emits one content-free settlement with complete inclusive stages on success',async()=>{
 const logs:string[]=[];let clock=0;
 const now=vi.spyOn(performance,'now').mockImplementation(()=>clock);
 try{
  const result=await projectStateSpans(async()=>{
   await toolStage('projectState.router',async()=>{
    clock+=2;
    await toolStage('readState.helperProgress',async()=>{clock+=3.2;});
   });
   await toolStage('listChildren.index',async()=>{clock+=.6;});
   await toolStage('listChildren.index',async()=>{clock+=.6;});
   await toolStage('private/thread/prompt',async()=>{clock+=1;});
   return 7;
  },line=>logs.push(line));
  expect(result).toBe(7);expect(logs).toHaveLength(1);
  expect(record(logs[0]!)).toEqual({invocationId:expect.any(String),tool:'projectState',stage:'projectState.total',phase:'end',ms:7,status:'ok',projectId:'',caller:'other',joiners:{},stages:{'readState.helperProgress':3,'projectState.router':5,'listChildren.index':1}});
  expect(logs[0]).not.toContain('private');
 }finally{now.mockRestore();}
});

it('settles once on error with every completed or failed stage and preserves the error',async()=>{
 const logs:string[]=[];const failure=Error('private failure');
 await expect(projectStateSpans(async()=>{
  await toolStage('readState.helperProgress',async()=>{});
  return toolStage('projectState.plans',async()=>{throw failure;});
 },line=>logs.push(line))).rejects.toBe(failure);
 expect(logs).toHaveLength(1);
 expect(record(logs[0]!)).toMatchObject({phase:'end',status:'error',ms:expect.any(Number),stages:{'readState.helperProgress':expect.any(Number),'projectState.plans':expect.any(Number)}});
 expect(logs.join('')).not.toContain('private');
});

it('gives concurrent reads different ids and isolates sink failures on success and error',async()=>{
 const logs:string[]=[];
 await Promise.all([projectStateSpans(async()=>1,l=>logs.push(l)),projectStateSpans(async()=>2,l=>logs.push(l))]);
 expect(logs).toHaveLength(2);expect(new Set(logs.map(l=>record(l).invocationId)).size).toBe(2);
 await expect(projectStateSpans(async()=>3,()=>{throw Error('sink');})).resolves.toBe(3);
 const failure=Error('read');
 await expect(projectStateSpans(async()=>{throw failure;},()=>{throw Error('sink');})).rejects.toBe(failure);
});

it('keeps a complete daily-shape settlement near 1 KiB including the native log envelope',async()=>{
 // Content-free stage durations retained from the S1 lab, replayed sequentially for a byte-size fixture.
 const fixture:[string,number][]= [
  ["projectState.config",0.802],
  ["projectState.counters",0.927],
  ["projectState.coordinator",58.599],
  ["listChildren.pages",414.455],
  ["listChildren.enrich",1052.326],
  ["projectState.children",1468.848],
  ["rows.read",122.23],
  ["projectState.profiles",13.149],
  ["projectState.metadata",6.458],
  ["readState.idleSignals",5.045],
  ["readState.snapshot",2.405],
  ["readState.outcomes",468.776],
  ["readState.nodes",4.498],
  ["readState.outbox",0.242],
  ["readState.workOutcomes",957.254],
  ["projectState.plans",1534.152],
  ["readState.helperProgress",2883.351],
  ["projectState.router",4354.841],
  ["projectState.rotation",0.41],
  ["tasksBoard.threads",0.702],
  ["tasksBoard.plans",11.702],
  ["tasksBoard.metadata",1.541],
  ["projectState.tasksBoard",19.151],
  ["projectState.queues",1.276],
  ["projectState.board",35.106],
  ["projectState.rows",4565.079],
 ];
 const logs:string[]=[];let clock=0;
 const now=vi.spyOn(performance,'now').mockImplementation(()=>clock);
 try{
  await projectStateSpans(async()=>{
   for(const [stage,ms] of fixture)await toolStage(stage,async()=>{clock+=ms;});
  },line=>logs.push(line),{projectId:'proj_zgdgmfsujt',caller:'mutation',joiners:{poll:3,roster:1}});
  expect(logs).toHaveLength(1);expect(Object.keys(record(logs[0]!).stages)).toHaveLength(26);
  const nativeLine=JSON.stringify({level:30,time:1794529325000,component:'server',msg:'[plugin:wprojects] '+logs[0]})+'\n';
  const bytes=Buffer.byteLength(nativeLine);expect(bytes).toBeLessThanOrEqual(1152);
 }finally{now.mockRestore();}
});

it('pins content-free attribution fields and the closed caller allowlist',async()=>{
 expect(STATE_READ_CALLERS).toEqual(['poll','event','mutation','explicit','roster','cli','other']);
 const logs:string[]=[];
 await projectStateSpans(async()=>1,line=>logs.push(line),{projectId:'proj_big',caller:'poll',joiners:{poll:3,roster:1}});
 expect(record(logs[0]!)).toEqual({invocationId:expect.any(String),tool:'projectState',stage:'projectState.total',phase:'end',ms:expect.any(Number),status:'ok',projectId:'proj_big',caller:'poll',joiners:{poll:3,roster:1},stages:{}});
 await projectStateSpans(async()=>1,line=>logs.push(line),{projectId:'private title',caller:'private prompt',joiners:{'private text':8,poll:-1,event:1.5,mutation:2}} as never);
 expect(record(logs[1]!)).toMatchObject({projectId:'',caller:'other',joiners:{mutation:2}});expect(logs.join('')).not.toContain('private');
});

it('settles a native tool call in one record, with late scheduler events on their own',async()=>{
 const {toolStageSettlement}=await import('./project-state-stages'),{withToolDeadline}=await import('./tool-deadline');
 const logs:string[]=[];let late:((t:import('./tool-deadline').ToolTiming)=>void)|undefined;
 const stages=toolStageSettlement(l=>logs.push(l),{invocationId:'i',tool:'wprojects_spawn',threadId:'t',projectId:'p'});
 const scheduling={jobId:1,label:'wprojects_spawn',keys:['project:p'],priority:'foreground' as const,owners:[],ms:0.4};
 await withToolDeadline('wprojects_spawn',{threadId:'t',projectId:'p'},async()=>{
  await toolStage('spawn.claim',async()=>{});await toolStage('spawn.claim',async()=>{});
  return 1;
 },8000,timing=>{stages.observe(timing);late=stages.observe;}).then(()=>stages.settle('ok'));
 stages.observe({stage:'scheduler',phase:'end',at:1,scheduling:{...scheduling,phase:'settle'},callerSettled:true});
 expect(logs).toHaveLength(2);
 const [total,after]=logs.map(record);
 expect(total).toMatchObject({invocationId:'i',tool:'wprojects_spawn',threadId:'t',projectId:'p',stage:'total',phase:'end',status:'ok',at:expect.any(Number),ms:expect.any(Number),stages:{queue:expect.any(Number),'spawn.claim':expect.any(Number)}});
 expect(total).not.toHaveProperty('failed');expect(total).not.toHaveProperty('open');expect(total).not.toHaveProperty('scheduling');
 expect(after).toMatchObject({invocationId:'i',stage:'scheduler',callerSettled:true,scheduling:{phase:'settle'}});
 expect(late).toBeDefined();
});

it('names failed stages and keeps in-call scheduler events in order',async()=>{
 const {toolStageSettlement}=await import('./project-state-stages');
 const logs:string[]=[];const stages=toolStageSettlement(l=>logs.push(l),{invocationId:'i',tool:'wprojects_send',threadId:'t',projectId:'p'});
 const event=(phase:'wait'|'admit')=>({jobId:1,label:'wprojects_send',keys:['thread:t'],priority:'foreground' as const,phase,owners:[2],ms:12.6});
 stages.observe({stage:'queue',phase:'start',at:1});
 stages.observe({stage:'scheduler',phase:'start',at:1,scheduling:event('wait')});
 stages.observe({stage:'scheduler',phase:'end',at:2,scheduling:event('admit')});
 stages.observe({stage:'queue',phase:'end',at:2,ms:12.6,status:'ok'});
 stages.observe({stage:'host.prepare',phase:'end',at:3,ms:1,status:'error'});
 stages.observe({stage:'spawn.commit',phase:'start',at:3});
 stages.settle('error');stages.settle('error');
 expect(logs).toHaveLength(1);
 expect(record(logs[0]!)).toMatchObject({status:'error',stages:{queue:13,'host.prepare':1},failed:['host.prepare'],open:['spawn.commit'],scheduling:[{phase:'wait',ms:13,owners:[2]},{phase:'admit',ms:13}]});
});

it('never lets a failing sink change a tool result',async()=>{
 const {toolStageSettlement}=await import('./project-state-stages');
 const stages=toolStageSettlement(()=>{throw Error('sink down');},{invocationId:'i',tool:'x',threadId:'t',projectId:'p'});
 expect(()=>{stages.observe({stage:'queue',phase:'end',at:1,ms:1,status:'ok'});stages.settle('ok');stages.observe({stage:'scheduler',phase:'end',at:2,callerSettled:true});}).not.toThrow();
});
