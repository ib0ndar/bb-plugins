import {expect,it,vi} from 'vitest';
import type {Protocol} from './protocol';
import {questionScopePolicy,type QuestionScopeDecision} from './question-resolution-scope';
import {authorityFence} from './authority-fence';
import {activeCommit,hostBoundary,hostIoStrict} from './commit-context';
import {OperationScheduler} from './operation-scheduler';

function fixture(){
  const rows=new Map(['coord','direction','helper','sibling','plain'].map(id=>[id,{id,projectId:'proj_test',parentThreadId:id==='helper'?'direction':id==='coord'||id==='plain'?null:'coord',archivedAt:null as number|null}]));
  let enabled=true,coordinator='coord',live=true,pending=false;
  const meta=new Map([...rows.keys()].map(id=>[id,{projectChild:id!=='plain',coordinatorThreadId:'coord',role:id==='helper'?'reviewer':'builder'}]));
  const adapter={getThread:vi.fn(async(id:string)=>rows.get(id)??null),getMetadata:vi.fn(async(id:string)=>meta.get(id)??{}),kvGet:vi.fn(async()=>pending?{pending:true}:null)};
  const brain={isEnabled:()=>enabled,refresh:vi.fn(async()=>{}),cachedConfig:()=>({coordinatorThreadId:coordinator})};
  const beforeCommit=vi.fn(async()=>{}),verify=vi.fn(async()=>{});
  const protocol={adapter,brain,write:vi.fn(async(_keys:readonly string[],run:()=>Promise<void>)=>{await beforeCommit();await run();})};
  const scope=questionScopePolicy(protocol as unknown as Pick<Protocol,'adapter'|'brain'|'write'>,verify,()=>live);
  const accept=vi.fn((decision:QuestionScopeDecision)=>{expect(decision.isCurrent()).toBe(true);});
  const resolve=(caller:string,target:string)=>scope({caller:{threadId:caller,projectId:'proj_test'},target:{threadId:target,projectId:'proj_test'}},accept);
  return {rows,meta,adapter,brain,protocol,verify,beforeCommit,accept,resolve,disable:()=>{enabled=false;},rotate:()=>{coordinator='other';},unload:()=>{live=false;},transition:()=>{pending=true;}};
}

it('keeps question-resolution host reads outside the strict keyed gate',async()=>{
  const f=fixture(),scheduler=new OperationScheduler();
  const gated=hostBoundary({sdk:{threads:{get:f.adapter.getThread}}});
  f.adapter.getThread=gated.sdk.threads.get;
  f.verify.mockImplementation(async()=>{await f.adapter.getThread('helper');});
  f.protocol.write.mockImplementation((keys,run)=>scheduler.run(keys,async()=>run(),{label:'question-resolution'}));
  const accepted:string[]=[];
  f.accept.mockImplementation(decision=>{expect(decision.isCurrent()).toBe(true);accepted.push(activeCommit()!.label);});
  const previous=hostIoStrict(true);
  try{await f.resolve('coord','helper');expect(accepted).toEqual(['question-resolution']);}
  finally{hostIoStrict(previous);}
});

it.each([['coord','helper','coordinator'],['direction','helper','builder'],['helper','helper','reviewer']])('allows current %s to resolve %s with frozen role',async(caller,target,role)=>{
  const f=fixture();await f.resolve(caller,target);
  expect(f.accept).toHaveBeenCalledOnce();
  expect(f.accept.mock.calls[0]![0]).toMatchObject({relationship:caller===target?'self':'ancestor',role,hostChain:[{id:'helper'},{id:'direction'},{id:'coord'}]});
  expect(f.verify).toHaveBeenCalledBefore(f.protocol.write);
});
it.each([['direction','sibling'],['helper','direction'],['plain','helper'],['coord','plain']])('refuses %s resolving unrelated %s',async(caller,target)=>{
  const f=fixture();await expect(f.resolve(caller,target)).rejects.toThrow();expect(f.accept).not.toHaveBeenCalled();
});
it('keeps unmanaged and disabled self usable without granting descendants',async()=>{
  const f=fixture();await f.resolve('plain','plain');expect(f.accept.mock.calls[0]![0]).toMatchObject({relationship:'self',role:null});
  f.disable();await f.resolve('helper','helper');await expect(f.resolve('coord','helper')).rejects.toThrow(/Only self/);
});
it.each(['unload','rotation','disable','transition','reparent','resolution'] as const)('refuses %s between host verification and acceptance',async(change)=>{
  const f=fixture();f.beforeCommit.mockImplementation(async()=>{
    if(change==='unload')f.unload();
    if(change==='rotation')f.rotate();
    if(change==='disable')f.disable();
    if(change==='transition')f.transition();
    if(change==='reparent'||change==='resolution')authorityFence(f.adapter).observed('helper');
  });
  await expect(f.resolve('coord','helper')).rejects.toThrow(/changed/);expect(f.accept).not.toHaveBeenCalled();
});
it.each(['cycle','archived','foreign','old-coordinator'] as const)('refuses %s ancestry',async(change)=>{
  const f=fixture(),row=f.rows.get('direction')!;
  if(change==='cycle')row.parentThreadId='helper';
  if(change==='archived')row.archivedAt=1;
  if(change==='foreign')row.projectId='proj_else';
  if(change==='old-coordinator')f.meta.get('direction')!.coordinatorThreadId='old';
  await expect(f.resolve('coord','helper')).rejects.toThrow();expect(f.accept).not.toHaveBeenCalled();
});
