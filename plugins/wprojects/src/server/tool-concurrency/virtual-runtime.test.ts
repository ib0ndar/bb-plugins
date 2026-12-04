import {AsyncLocalStorage} from 'node:async_hooks';
import {afterEach,expect,it,vi} from 'vitest';
import {installVirtualClock,createLatencyTape,createSdkProbe,deferred,type VirtualClock} from './virtual-runtime';
import {withToolDeadline,beginToolCommit} from '../tool-deadline';
import {TOOL_NAMES} from '../../types';
let clock:VirtualClock|undefined;
afterEach(()=>{clock?.restore();clock=undefined;});
it('preserves async context and production active deadline across virtual timers',async()=>{
 clock=installVirtualClock();const scope=new AsyncLocalStorage<string>();
 const work=scope.run('arrival-7',()=>withToolDeadline(TOOL_NAMES.send,{threadId:'c',projectId:'p'},async()=>{
  await clock!.sleep(100);expect(scope.getStore()).toBe('arrival-7');
  beginToolCommit(TOOL_NAMES.send);await clock!.sleep(15_200);return 'receipt';
 }));
 expect(await clock.settle(work,16000,100)).toBe('receipt');
 const expired=withToolDeadline(TOOL_NAMES.report,{threadId:'c',projectId:'p'},async()=>{await clock!.sleep(9000);return 'late';});
 await expect(clock.settle(expired,8000,1000)).rejects.toThrow('timed out after 8000');
 await clock.advance(1000); // Drain the real in-flight callback before restoring time.
});
it('bounds unresolved SDK work, observes rejection and permits a later drain',async()=>{
 clock=installVirtualClock();const held=deferred<string>();
 await expect(clock.settle(held.promise,50,10)).rejects.toThrow('did not settle within 50');
 held.resolve('released');expect(await clock.settle(held.promise,0)).toBe('released');
 const rejected=deferred<void>();rejected.reject(Error('SDK refused'));
 await expect(clock.settle(rejected.promise,0)).rejects.toThrow('SDK refused');
});
it('keeps each arrival/SDK port stream independent of unrelated call ordering',()=>{
 const a=createLatencyTape(),b=createLatencyTape();const anchors=[35,150,250] as const;
 const expected=Array.from({length:20},()=>a.sample(7,'threads.get',anchors));
 b.sample(8,'threads.get',anchors);b.sample(7,'metadata.get',anchors);
 expect(Array.from({length:20},()=>b.sample(7,'threads.get',anchors))).toEqual(expected);
 expect(new Set(expected).size).toBeGreaterThan(1);
});
it('records actual SDK overlap, pending work and failed settlement without mutating snapshots',async()=>{
 clock=installVirtualClock();const sdk=createSdkProbe(clock),held=deferred<number>();
 const a=sdk.run(1,'threads.get',[250,250,250],()=>held.promise);
 const b=sdk.run(2,'threads.get',[400,400,400],()=>2);
 await clock.advance(400);
 expect(sdk.snapshot()['threads.get']).toMatchObject({started:2,completed:1,active:1,maxActive:2});
 const snapshot=sdk.snapshot();snapshot['threads.get']!.started=99;
 held.resolve(1);expect(await clock.settle(Promise.all([a,b]),0)).toEqual([1,2]);
 expect(sdk.snapshot()['threads.get']).toMatchObject({started:2,completed:2,active:0,maxActive:2});
 const refused=sdk.run(3,'threads.get',[10,10,10],()=>{throw Error('failed read');});
 await expect(clock.settle(refused,10)).rejects.toThrow('failed read');
 expect(sdk.snapshot()['threads.get']).toMatchObject({started:3,completed:2,failed:1,active:0});
 expect(sdk.snapshot()['threads.get']!.timings.map(t=>t.ms)).toEqual([400,400,10]);
});
