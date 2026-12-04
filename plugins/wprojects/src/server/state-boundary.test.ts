import {expect,it,vi} from 'vitest';
import {stateBoundaries,collectStateBoundary} from './state-boundary';
import {rpcContract} from '../bb-adapter-server';

it('preserves optional deadline fields and accepts closed recovery attribution through the actual SDK RPC schema',async()=>{
 const value={enabled:false as const,projectId:'proj_test',next:'enable',nextChangeInMs:500,nextChangeKey:'opaque'};
 const output=await rpcContract.projectState.output['~standard'].validate(value);
 expect(output).toEqual({value});
 const input={projectId:'proj_test',recovery:'visibility'};
 expect(await rpcContract.projectState.input['~standard'].validate(input)).toEqual({value:input});
 expect(await rpcContract.projectState.input['~standard'].validate({...input,recovery:'arbitrary'})).toHaveProperty('issues');
});

it('keeps one stable fact identity across evaluations one second apart',async()=>{
 const build=(now:number)=>stateBoundaries(async()=>{collectStateBoundary('wake','thread',3000,now);return {};});
 const a=await build(1000),b=await build(2000);
 expect(a).toEqual({nextChangeInMs:2000,nextChangeKey:JSON.stringify(['wake','thread',3000])});
 expect(b).toEqual({...a,nextChangeInMs:1000});
 expect(await build(3000)).toEqual({});
});
it.each([3000,4000])('retains the fact-read delay when a pending build settles at %s',async settlement=>{
 vi.useFakeTimers({toFake:['Date']});
 try{
  vi.setSystemTime(1000);let finish!:()=>void,settled=false;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const build=stateBoundaries(async()=>{
   collectStateBoundary('wake','thread',3000,Date.now());
   await gate;return {settledAt:Date.now()};
  });
  void build.then(()=>{settled=true;});await Promise.resolve();expect(settled).toBe(false);
  vi.setSystemTime(settlement);finish();
  expect(await build).toEqual({settledAt:settlement,nextChangeInMs:2000,nextChangeKey:JSON.stringify(['wake','thread',3000])});
 }finally{vi.useRealTimers();}
});
it('selects the earliest future boundary and deterministic tie, ignores past and non-finite facts',async()=>{
 expect(await stateBoundaries(async()=>{
  collectStateBoundary('wake','a',5,5);collectStateBoundary('wake','a',NaN,1);
  collectStateBoundary('wake','a',30,10);collectStateBoundary('retry-grace','z',20,1);
  collectStateBoundary('background-quiet','b',20,9);collectStateBoundary('background-quiet','a',20,8);return {};
 })).toEqual({nextChangeInMs:12,nextChangeKey:'["background-quiet","a",20]'});
});
it('isolates concurrent build collectors and retires asynchronous descendants after settlement',async()=>{
 let later!:()=>void;
 const a=stateBoundaries(async()=>{later=()=>collectStateBoundary('wake','late',1,0);collectStateBoundary('wake','a',10,0);return {};});
 const b=stateBoundaries(async()=>{collectStateBoundary('wake','b',20,1);return {};});
 expect((await a).nextChangeInMs).toBe(10);later();expect((await b).nextChangeInMs).toBe(19);
});
