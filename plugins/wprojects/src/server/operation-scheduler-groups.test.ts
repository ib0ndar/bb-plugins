import {expect,it,vi} from 'vitest';
import {OperationScheduler} from './operation-scheduler';

type Group<C,R>={label:string;signal?:AbortSignal;claim:{keys:readonly string[];run:()=>Promise<C|undefined>};effect:(claim:C)=>Promise<R>;finalize:{keys:readonly string[];run:(claim:C,result:PromiseSettledResult<R>)=>Promise<void>}};
// This contract compiles against the pre-implementation scheduler. Absence of
// group() fails an explicit assertion, rather than an import or TypeScript error.
function group<C,R>(s:OperationScheduler,input:Group<C,R>):Promise<R|undefined>{
 expect(s,'D1 group API').toHaveProperty('group');
 return (Reflect.get(s,'group') as (input:Group<C,R>)=>Promise<R|undefined>).call(s,input);
}
const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>{release=r;});return {promise,release};};
const turns=async()=>{for(let n=0;n<20;n++)await Promise.resolve();};
it('D1: effect follows claim settlement without owning its keys; finalize reacquires them',async()=>{
 const s=new OperationScheduler(),seen:string[]=[];
 expect(await group(s,{label:'delivery',claim:{keys:['project:p'],run:async()=>{seen.push('claim');return 3;}},
  effect:async value=>{expect(s.owners(['project:p'])).toEqual([]);seen.push('effect');return value*2;},
  finalize:{keys:['project:p'],run:async(value,result)=>{expect(value).toBe(3);expect(result).toEqual({status:'fulfilled',value:6});expect(s.owners(['project:p'])).toHaveLength(1);seen.push('final');}}})).toBe(6);
 expect(seen).toEqual(['claim','effect','final']);await s.dispose();
});
it('D1: an empty claim closes without effect or finalize',async()=>{
 const s=new OperationScheduler(),effect=vi.fn(),final=vi.fn();
 expect(await group(s,{label:'empty',claim:{keys:['p'],run:async()=>undefined},effect,finalize:{keys:['p'],run:final}})).toBeUndefined();
 expect(effect).not.toHaveBeenCalled();expect(final).not.toHaveBeenCalled();await s.dispose();
});
it('D1: a throwing claim closes its group without an effect',async()=>{
 const s=new OperationScheduler(),effect=vi.fn(),final=vi.fn();
 const result=group(s,{label:'throw-claim',claim:{keys:['p'],run:async()=>{throw Error('claim failed');}},effect,finalize:{keys:['p'],run:final}});
 await expect(result).rejects.toThrow('claim failed');await s.dispose();expect(effect).not.toHaveBeenCalled();expect(final).not.toHaveBeenCalled();
});
it('D1: a throwing effect finalizes before propagating its error and closes the group',async()=>{
 const s=new OperationScheduler(),final=vi.fn();const error=Error('effect failed');
 await expect(group(s,{label:'throw-effect',claim:{keys:['p'],run:async()=>1},effect:async()=>{throw error;},
  finalize:{keys:['p'],run:async(value,result)=>{expect(value).toBe(1);expect(result).toEqual({status:'rejected',reason:error});final();}}})).rejects.toBe(error);
 expect(final).toHaveBeenCalledOnce();await s.dispose();
});
it('D1: dispose waits for an open effect and admits its final while rejecting foreign work',async()=>{
 const s=new OperationScheduler(),effect=latch(),entered=latch(),final=vi.fn();
 const work=group(s,{label:'delivery',claim:{keys:['p'],run:async()=>1},effect:async()=>{entered.release();await effect.promise;return 2;},finalize:{keys:['p'],run:async()=>{final();}}});
 await entered.promise;let closed=false;const disposing=s.dispose().then(()=>{closed=true;});await turns();expect(closed).toBe(false);
 await expect(s.run(['q'],async()=>{}, {label:'foreign'})).rejects.toThrow('unloading');
 effect.release();expect(await work).toBe(2);await disposing;expect(final).toHaveBeenCalledOnce();
});
it('D1: a final waiting on held keys is admitted while closed after the owner settles',async()=>{
 const s=new OperationScheduler(),effect=latch(),entered=latch(),owner=latch(),final=vi.fn();
 const work=group(s,{label:'delivery',claim:{keys:['p'],run:async()=>1},effect:async()=>{entered.release();await effect.promise;},finalize:{keys:['q'],run:async()=>{final();}}});
 await entered.promise;const held=s.run(['q'],()=>owner.promise,{label:'holder'});await turns();
 const disposing=s.dispose();effect.release();await turns();expect(final).not.toHaveBeenCalled();
 owner.release();await Promise.all([work,held,disposing]);expect(final).toHaveBeenCalledOnce();
});
it('D1: a claim rejected in the queue leaves no group for disposal to await',async()=>{
 const s=new OperationScheduler(),owner=latch(),controller=new AbortController(),effect=vi.fn(),final=vi.fn();
 const held=s.run(['p'],()=>owner.promise,{label:'holder'});
 const work=group(s,{label:'queued',signal:controller.signal,claim:{keys:['p'],run:async()=>1},effect,finalize:{keys:['p'],run:final}});
 const rejected=expect(work).rejects.toThrow('cancelled');controller.abort(Error('cancelled'));await rejected;
 const disposing=s.dispose();owner.release();await Promise.all([held,disposing]);expect(effect).not.toHaveBeenCalled();expect(final).not.toHaveBeenCalled();
});
it('D1: dispose includes the group of a claim admitted before its first continuation',async()=>{
 const s=new OperationScheduler(),claim=latch(),effect=latch(),final=vi.fn();
 const work=group(s,{label:'admitted',claim:{keys:['p'],run:async()=>{await claim.promise;return 1;}},effect:async()=>{await effect.promise;},finalize:{keys:['p'],run:async()=>{final();}}});
 let closed=false;const disposing=s.dispose().then(()=>{closed=true;});claim.release();await turns();expect(closed).toBe(false);
 effect.release();await Promise.all([work,disposing]);expect(final).toHaveBeenCalledOnce();
});
it('D1: caller cancellation during an effect cannot cancel its final admission',async()=>{
 const s=new OperationScheduler(),controller=new AbortController(),effect=latch(),entered=latch(),final=vi.fn();
 const work=group(s,{label:'cancel-after-claim',signal:controller.signal,claim:{keys:['p'],run:async()=>1},effect:async()=>{entered.release();await effect.promise;},finalize:{keys:['p'],run:async()=>{final();}}});
 await entered.promise;controller.abort(Error('caller gone'));effect.release();await work;await s.dispose();expect(final).toHaveBeenCalledOnce();
});

it('D1: final admission exits tool budget while effect retains its caller context',async()=>{
 const {withToolDeadline,toolSignal}=await import('./tool-deadline');
 const s=new OperationScheduler();let finalized=false;
 await withToolDeadline('wprojects_send',{projectId:'p',threadId:'c'},async ctx=>{
  await group(s,{label:'budget',signal:ctx.signal,claim:{keys:['p'],run:async()=>1},effect:async()=>{expect(toolSignal()).toBe(ctx.signal);},
   finalize:{keys:['p'],run:async()=>{expect(toolSignal()).toBeUndefined();finalized=true;}}});
 });await s.dispose();expect(finalized).toBe(true);
});

it('D7: aggregate wait and hold values by key family and label, excluding self from owners',async()=>{
 let now=0;const events:import('./operation-scheduler').SchedulingEvent[]=[],s=new OperationScheduler(e=>events.push(e),()=>now),gate=latch();
 const first=s.run(['project:a'],()=>gate.promise,{label:'delivery-unit'});await turns();
 const next=s.run(['project:a'],async()=>{now+=20;},{label:'resolve'});
 now=10;gate.release();await Promise.all([first,next]);
 expect(events.filter(e=>e.phase==='admit').every(e=>!e.owners.includes(e.jobId))).toBe(true);
 expect(s).toHaveProperty('diagnostics');
 const rows=(Reflect.get(s,'diagnostics') as ()=>unknown).call(s);
 expect(rows).toMatchObject({'project/delivery-unit':{wait:{count:1,p50:0,p95:0,max:0},hold:{count:1,p50:10,p95:10,max:10}},'project/resolve':{wait:{count:1,p50:10,p95:10,max:10},hold:{count:1,p50:20,p95:20,max:20}}});
});
it('D7: cancellation attributes owner key families and hold age without resource ids',async()=>{
 let now=0;const events:unknown[]=[],s=new OperationScheduler(e=>events.push(e),()=>now),gate=latch(),controller=new AbortController();
 const held=s.run(['project:private-id'],()=>gate.promise,{label:'delivery-unit'});await turns();
 const next=s.run(['project:private-id'],async()=>{},{label:'resolve',signal:controller.signal});const refused=expect(next).rejects.toThrow('queue wait');
 now=2050;controller.abort(Error('queue wait'));await refused;
 const cancel=events.find(e=>(e as {phase:string}).phase==='cancel') as {ownerDetails?:unknown};
 expect(cancel.ownerDetails).toEqual([{label:'delivery-unit',keys:['project'],holdMs:2050}]);
 expect(JSON.stringify(cancel.ownerDetails)).not.toContain('private-id');gate.release();await held;
});
