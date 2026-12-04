import {expect,it,vi} from 'vitest';
import {OperationScheduler,type OperationGroup} from './operation-scheduler';
import {beginToolCommit,toolSignal,withToolDeadline} from './tool-deadline';
import {TOOL_NAMES} from '../types';

const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>{release=r;});return {promise,release};};
const turns=async()=>{for(let n=0;n<100;n++)await Promise.resolve();};
// Structural extension compiles on S2b. Its scheduler ignores the opt-in, so
// failures exercise awaited settlement rather than a missing symbol/type.
type Detached<C,R>=OperationGroup<C,R>&{finalize:{detached:{onError:(error:unknown)=>void}}};

it.each([false,true])('detached group returns its effect (rejected=%s) before final; dispose retains the token after return',async reject=>{
 const s=new OperationScheduler(),effect=latch(),entered=latch(),holder=latch(),final=latch(),finalEntered=latch();
 const error=Error('effect failed'),onError=vi.fn();let result:unknown,closed=false;
 const input:Detached<number,number>={label:'detached',claim:{keys:['p'],run:async()=>1},effect:async()=>{entered.release();await effect.promise;if(reject)throw error;return 2;},
  finalize:{keys:['p'],detached:{onError},run:async()=>{expect(toolSignal()).toBeUndefined();finalEntered.release();await final.promise;}}};
 const work=s.group(input).then(value=>{result={value};},reason=>{result={reason};});
 await entered.promise;const held=s.run(['p'],()=>holder.promise,{label:'holder'});await turns();effect.release();await turns();const early=result;
 const disposing=s.dispose().then(()=>{closed=true;});await turns();holder.release();await finalEntered.promise;await held;await turns();const closedBeforeFinal=closed;
 final.release();await Promise.all([work,disposing]);
 expect(early).toEqual(reject?{reason:error}:{value:2});expect(closedBeforeFinal).toBe(false);expect(onError).not.toHaveBeenCalled();expect(closed).toBe(true);
});

it.each(['run','enqueue','diagnostics'] as const)('detached %s failure is observed once, cannot replace the result and cannot strand dispose',async failure=>{
 const s=new OperationScheduler(),observed:unknown[]=[];
 const error=Error('final failed'),input:Detached<number,string>={label:'detached-error',claim:{keys:['p'],run:async()=>1},effect:async()=> 'accepted',
  finalize:{keys:failure==='enqueue'?[]:['p'],detached:{onError:error=>{observed.push(error);if(failure==='diagnostics')throw Error('logger failed');}},run:async()=>{throw error;}}};
 const result=await s.group(input).then(value=>({value}),reason=>({reason}));await s.dispose();
 expect(result).toEqual({value:'accepted'});expect(observed).toHaveLength(1);
 if(failure==='enqueue')expect(String(observed[0])).toContain('resource');else expect(observed[0]).toBe(error);
});

it('final is synchronously enqueued before a caller continuation; native cancellation and tool budget cannot cancel it',async()=>{
 const events:string[]=[],s=new OperationScheduler(e=>{if(e.phase==='wait')events.push(e.label);}),entered=latch(),effect=latch(),holder=latch(),controller=new AbortController();
 let finalSignal:AbortSignal|undefined,returned=false,next:Promise<void>|undefined;
 const sending=withToolDeadline(TOOL_NAMES.send,{projectId:'p',threadId:'c',signal:controller.signal},async ctx=>{
  const input:Detached<number,number>={label:'send',signal:ctx.signal,claim:{keys:['p'],run:async()=>1},effect:async()=>{expect(toolSignal()).toBe(ctx.signal);beginToolCommit(TOOL_NAMES.send);entered.release();await effect.promise;return 2;},
   finalize:{keys:['p'],detached:{onError:()=>{}},run:async()=>{finalSignal=toolSignal();}}};
  return s.group(input);
 }).then(value=>{returned=true;next=s.run(['p'],async()=>{}, {label:'resend'});return value;},error=>error);
 await entered.promise;const held=s.run(['p'],()=>holder.promise,{label:'holder'});await turns();effect.release();await turns();const early=returned;
 controller.abort(Error('caller gone'));holder.release();expect(await sending).toBe(2);await Promise.all([held,next]);await s.dispose();
 expect(early).toBe(true);expect(events).toEqual(['send','holder','send:final','resend']);expect(finalSignal).toBeUndefined();
});
