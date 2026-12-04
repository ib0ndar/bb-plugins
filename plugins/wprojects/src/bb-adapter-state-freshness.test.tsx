// @vitest-environment jsdom
import {useEffect} from 'react';
import {act,cleanup,renderHook} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
const sdk=vi.hoisted(()=>({calls:vi.fn(),events:new Set<()=>void>(),connection:'connected'}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>({threadId:'coord',projectId:'proj_test'}),useRpc:()=>({call:sdk.calls}),
 useRealtime:(_channel:unknown,callback:()=>void)=>{useEffect(()=>{sdk.events.add(callback);return()=>{sdk.events.delete(callback);};},[callback]);},
 useRealtimeConnectionState:()=>sdk.connection,
}));
import {appAdapter,useProjectSignalState,useShellData,useShellRpc} from './bb-adapter-app';
import {aggregateStatusLabel,projectFacts} from './app/project-facts';
import {createCoalescer} from './coalesce';
import {taskRpc} from './server/rpc-tasks';
import type {ProjectState} from './types';

const gate=()=>{let open!:()=>void;const wait=new Promise<void>(r=>{open=r;});return {wait,open};};
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
afterEach(()=>{cleanup();projectFacts.clear();sdk.events.clear();sdk.calls.mockReset();sdk.connection='connected';Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});vi.useRealTimers();});

it('shares state and projectState demand across five projects, without recurring builds in multiple contexts',async()=>{
 vi.useFakeTimers();sdk.calls.mockImplementation(async(_method:string,input:any)=>({enabled:false,projectId:input.projectId??'proj_test',next:'enable'}));
 const views=Array.from({length:5},(_,i)=>renderHook(()=>({
  row:useProjectSignalState('coord'+i,'proj_'+i),shell:useShellData('projectState',{projectId:'proj_'+i}),
 })));
 await act(flush);expect(sdk.calls).toHaveBeenCalledTimes(5);
 await act(async()=>{await vi.advanceTimersByTimeAsync(90000);});expect(sdk.calls).toHaveBeenCalledTimes(5);
 views.forEach(v=>v.unmount());
});

it('arms exactly one recovery read from the RPC deadline through the shared hook owner',async()=>{
 vi.useFakeTimers();sdk.calls.mockResolvedValue({enabled:false,projectId:'proj_test',next:'enable',nextChangeInMs:100,nextChangeKey:'wake'});
 const view=renderHook(()=>useProjectSignalState('coord','proj_test'));await act(flush);
 expect(sdk.calls).toHaveBeenCalledTimes(1);
 await act(async()=>{await vi.advanceTimersByTimeAsync(99);});expect(sdk.calls).toHaveBeenCalledTimes(1);
 await act(async()=>{await vi.advanceTimersByTimeAsync(1);});expect(sdk.calls).toHaveBeenCalledTimes(2);
 expect(sdk.calls).toHaveBeenLastCalledWith('state',expect.objectContaining({fresh:true,recovery:'deadline'}));
 expect(view.result.current.state).not.toHaveProperty('nextChangeInMs');
 expect(view.result.current.state).not.toHaveProperty('nextChangeKey');
 await act(async()=>{await vi.advanceTimersByTimeAsync(90000);});expect(sdk.calls).toHaveBeenCalledTimes(2);
 view.unmount();
});

it.each((['thread','project'] as const).flatMap(kind=>(['explicit','event','mutation'] as const).map(trigger=>[kind,trigger] as const)))('%s %s refresh returns a build started after its call',async(kind,trigger)=>{
 let version='initial',block=false,builds=0;const pending=gate(),run=createCoalescer<ProjectState>();
 const build=async()=>{builds++;const snapshot=version;if(block)await pending.wait;return {enabled:false,projectId:'proj_test',next:snapshot} as ProjectState;};
 const handlers=taskRpc({bb:{},state:(_id:string,mode:any)=>run('p',build,mode),projectState:(_id:string,mode:any)=>run('p',build,mode)} as never);
 sdk.calls.mockImplementation((method:string,input:any)=>method==='state'||method==='projectState'?handlers[method](input):Promise.resolve({ok:true}));
 const view=renderHook(()=>{
  const result=kind==='thread'?appAdapter.useProjectState('coord'):useShellData('projectState',{projectId:'proj_test'},{poll:false});
  return {state:'state' in result?result.state:result.data,refresh:result.refresh,call:useShellRpc()};
 });await act(flush);
 version='before-change';block=true;const external=run('p',build,'display');version='after-change';
 await act(async()=>{
  if(trigger==='explicit')void view.result.current.refresh();
  else if(trigger==='event')for(const event of sdk.events)event();
  else await view.result.current.call('restart',{threadId:'coord'});
  await flush();
 });
 await act(async()=>{pending.open();await external;await flush();});
 expect(view.result.current.state).toMatchObject({next:'after-change'});expect(builds).toBe(3);
 expect(sdk.calls).toHaveBeenLastCalledWith(kind==='thread'?'state':'projectState',kind==='thread'?expect.objectContaining({threadId:'coord',fresh:true,caller:trigger}):expect.objectContaining({projectId:'proj_test',fresh:true,caller:trigger}));
 view.unmount();projectFacts.clear();sdk.calls.mockReset();
});

it('public shell refresh ignores a Promise.then value and retains explicit caller intent',async()=>{
 sdk.calls.mockResolvedValue({enabled:false,projectId:'proj_test',next:'enable'});
 const view=renderHook(()=>useShellData('projectState',{projectId:'proj_test'},{poll:false}));await act(flush);
 await act(async()=>{await Promise.resolve({ok:true,operation:'default'}).then(view.result.current.refresh);});
 expect(sdk.calls).toHaveBeenLastCalledWith('projectState',{projectId:'proj_test',fresh:true,caller:'explicit',recovery:'retry',known:{}});
});

it('known project and project-union state listeners skip unrelated projects but retain broadcasts',async()=>{
 const {useStateEvents}=await import('./bb-adapter-app');const single=vi.fn(),union=vi.fn();
 renderHook(()=>{useStateEvents(single,'proj_test');useStateEvents(union,['proj_test','proj_other']);});
 const emit=(projectId:string)=>{for(const event of sdk.events)(event as (input:any)=>void)({projectId});};
 await act(async()=>{emit('proj_unrelated');});expect(single).not.toHaveBeenCalled();expect(union).not.toHaveBeenCalled();
 await act(async()=>{emit('proj_other');});expect(single).not.toHaveBeenCalled();expect(union).toHaveBeenCalledTimes(1);
 await act(async()=>{emit('');});expect(single).toHaveBeenCalledTimes(1);expect(union).toHaveBeenCalledTimes(2);
});

it('recovers the shared shell/row owner and Landing roster once on reconnect and unconditional visibility, including hidden event debt',async()=>{
 sdk.calls.mockImplementation(async(method:string)=>method==='roster'?{projects:[],preferences:{}}:{enabled:false,projectId:'proj_test',next:'enable'});
 const view=renderHook(()=>({row:useProjectSignalState('coord','proj_test'),shell:useShellData('projectState',{projectId:'proj_test'}),landing:useShellData('roster',{})}));
 await act(flush);expect(sdk.calls).toHaveBeenCalledTimes(2);
 sdk.connection='disconnected';view.rerender();sdk.connection='connected';view.rerender();await act(flush);
 expect(sdk.calls).toHaveBeenCalledTimes(4);
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
 await act(async()=>{for(const event of sdk.events)event();await flush();});expect(sdk.calls).toHaveBeenCalledTimes(4);
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
 await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));await flush();});expect(sdk.calls).toHaveBeenCalledTimes(6);
 expect(sdk.calls.mock.calls.slice(-2).map(([,input])=>input.recovery)).toEqual(['visibility','visibility']);
 await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));await flush();});expect(sdk.calls).toHaveBeenCalledTimes(8);
});
it('builds neither count-bearing roster nor state while hidden, and recovers on return with no event',async()=>{
 vi.useFakeTimers();Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
 sdk.calls.mockResolvedValue({enabled:false,projectId:'proj_test',next:'enable'});
 renderHook(()=>({state:useProjectSignalState('coord','proj_test'),landing:useShellData('roster',{})}));
 await act(async()=>{await vi.advanceTimersByTimeAsync(90000);});expect(sdk.calls).not.toHaveBeenCalled();
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
 await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));await flush();});expect(sdk.calls).toHaveBeenCalledTimes(2);
});

it('fences a coordinator replacement on the same project owner and retires its deadline',async()=>{
 const answers:Array<(x:ProjectState)=>void>=[];sdk.calls.mockImplementation(()=>new Promise(r=>answers.push(r)));
 const view=renderHook(({id})=>useProjectSignalState(id,'proj_test'),{initialProps:{id:'old'}});
 view.rerender({id:'new'});await act(flush);expect(sdk.calls).toHaveBeenCalledTimes(1);
 await act(async()=>{answers[0]!({enabled:false,projectId:'proj_test',next:'old'});await flush();});
 expect(view.result.current.state).toBeNull();expect(sdk.calls).toHaveBeenLastCalledWith('state',expect.objectContaining({threadId:'new',fresh:true}));
 await act(async()=>{answers[1]!({enabled:false,projectId:'proj_test',next:'new'});await flush();});expect(view.result.current.state).toMatchObject({next:'new'});
});

it('masks covered counts from a replaced coordinator through refresh failure and scope changes',async()=>{
 sdk.calls.mockResolvedValue({enabled:true,projectId:'proj_test',coordinatorThreadId:'old',agents:{working:3}});
 const view=renderHook(({id,project})=>useProjectSignalState(id,project),{initialProps:{id:'old',project:'proj_test'}});
 await act(flush);expect(view.result.current.state).toMatchObject({agents:{working:3}});
 sdk.calls.mockRejectedValue(Error('offline'));
 view.rerender({id:'new',project:'proj_test'});await act(flush);
 expect(view.result.current.status).toBe('error');expect(view.result.current.state).toBeNull();
 view.rerender({id:'new',project:'proj_other'});await act(flush);expect(view.result.current.state).toBeNull();
});

it.each(['disconnected','connecting'])('labels prolonged %s without changing read status and recovers on the existing reconnect event',async connection=>{
 vi.useFakeTimers();const facts={enabled:true,projectId:'proj_test',coordinatorThreadId:'coord',agents:{working:3}};
 sdk.calls.mockResolvedValue(facts);const view=renderHook(()=>useProjectSignalState('coord','proj_test'));await act(flush);
 const calls=sdk.calls.mock.calls.length;sdk.connection=connection;view.rerender();
 await act(async()=>{await vi.advanceTimersByTimeAsync(90000);});
 expect(sdk.calls).toHaveBeenCalledTimes(calls);expect(view.result.current.status).toBe('ready');
 expect(aggregateStatusLabel(view.result.current)).toBe('Task counts may be stale; live updates disconnected.');
 let resolve!:(x:unknown)=>void;sdk.calls.mockImplementation(()=>new Promise(r=>{resolve=r;}));
 sdk.connection='connected';view.rerender();await act(flush);
 expect(view.result.current.status).toBe('loading');expect(aggregateStatusLabel(view.result.current)).toContain('Updating');
 await act(async()=>{resolve(facts);await flush();});
 expect(view.result.current.status).toBe('ready');expect(aggregateStatusLabel(view.result.current)).toBe('');
});
it('does not lend a null-coordinator payload to a newly selected coordinator',async()=>{
 projectFacts.set('proj_test',{status:'ready',state:{enabled:true,projectId:'proj_test',coordinatorThreadId:null,agents:{working:3}} as any});
 sdk.calls.mockImplementation(()=>new Promise(()=>{}));
 const view=renderHook(()=>useProjectSignalState('new','proj_test'));await act(flush);
 expect(view.result.current.state).toBeNull();
});
