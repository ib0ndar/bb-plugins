// @vitest-environment jsdom
import {createElement,useEffect} from 'react';
import {act,cleanup,renderHook} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
const sdk=vi.hoisted(()=>({client:{threads:{list:vi.fn()},subscribe:()=>()=>{}},calls:vi.fn(),events:new Set<(value:any)=>void>(),rows:[] as any[],context:{threadId:'current',projectId:'proj_context'}}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>sdk.context,useSdk:()=>sdk.client,useRpc:()=>({call:sdk.calls}),
 experimental_useSidebarThreads:()=>({status:'ready',threads:sdk.rows,projects:[]}),
 useRealtime:(_channel:unknown,callback:(value:any)=>void)=>{useEffect(()=>{sdk.events.add(callback);return()=>{sdk.events.delete(callback);};},[callback]);},
 useRealtimeConnectionState:()=>'connected',
}));
import {appAdapter,useEventProjects,useChildAccess,useChatMarks,resetMarksStore,resetChatMarksMemory,resetSidebarPresentation} from './bb-adapter-app';
import {TasksReadProvider} from './app/tasks-read-policy';
const policy=({children}:{children:React.ReactNode})=>createElement(TasksReadProvider,{active:true,threadId:'coordinator',projectId:'proj_scope',children});
const emit=async(projectId:string)=>{await act(async()=>{for(const callback of sdk.events)callback({projectId});await Promise.resolve();});};
const flush=async()=>{await act(async()=>{await vi.advanceTimersByTimeAsync(100);});};
afterEach(()=>{cleanup();resetMarksStore();resetChatMarksMemory();resetSidebarPresentation();sdk.events.clear();sdk.calls.mockReset();sdk.rows=[];vi.useRealTimers();});
it('derives policy scope before rows and context without RPCs',()=>{
 const view=renderHook(()=>useEventProjects(['current'],[{id:'current',projectId:'proj_row'}]),{wrapper:policy});
 expect(view.result.current).toEqual(['proj_scope']);expect(sdk.calls).not.toHaveBeenCalled();
});
it('derives a de-duplicated project union from already read rows',()=>{
 const view=renderHook(()=>useEventProjects(['a','b','c'],[{id:'a',projectId:'proj_a'},{id:'b',projectId:'proj_b'},{id:'c',projectId:'proj_a'}]));
 expect(view.result.current).toEqual(['proj_a','proj_b']);expect(sdk.calls).not.toHaveBeenCalled();
});
it('uses matching context but preserves global recovery for any unknown target',()=>{
 const view=renderHook(({ids})=>useEventProjects(ids),{initialProps:{ids:['current']}});
 expect(view.result.current).toEqual(['proj_context']);view.rerender({ids:['current','unknown']});expect(view.result.current).toBeUndefined();
 view.rerender({ids:[]});expect(view.result.current).toBeUndefined();expect(sdk.calls).not.toHaveBeenCalled();
});
const menuRegistration=vi.fn();
appAdapter.registerThreadAction({slots:{experimental_threadHeaderAction:()=>{},experimental_threadAction:menuRegistration}} as any,{id:'scope-test'});
const menu=menuRegistration.mock.calls[0]![0];
const consumers=[
 ['details',()=>appAdapter.useThreadDetails(['target']),'threadDetails'],
 ['resolved',()=>appAdapter.useResolved(['target'],true),'taskGates'],
 ['identity',()=>appAdapter.useIsCoordinatorThread('target'),'coordinatorIdentity'],
 ['resolve menu',()=>menu.useData({threadIds:['target']}),'taskGates'],
 ['chat marks',()=>useChatMarks(['target']),'chatMarks'],
 ['child access',()=>useChildAccess('unknown-coordinator','target'),'childAccess'],
] as const;
it.each(consumers)('%s consumer filters unrelated events and retains broadcasts',async(_name,hook,method)=>{
 vi.useFakeTimers();sdk.calls.mockImplementation(async(method:string,input:any)=>method==='taskGates'?{gates:Object.fromEntries(input.threadIds.map((id:string)=>[id,{threadId:id,projectId:'proj_scope',coordinatorId:'',resolved:false,pending:false}])),errors:[]}:method==='threadDetails'?{details:{target:{model:'m'}}}:method==='chatMarks'?{resolved:{}}:method==='coordinatorIdentity'?{isCoordinator:false}:method==='childAccess'?'ready':{});
 sdk.rows=[{id:'target',projectId:'proj_scope',parentThreadId:null,status:'idle',activity:{backgroundCommands:[]}}];
 renderHook(hook,{wrapper:policy});await flush();
 const count=()=>sdk.calls.mock.calls.filter(([name])=>name===method).length;
 const initial=count();expect(initial).toBeGreaterThan(0);
 await emit('proj_foreign');await flush();expect(count()).toBe(initial);
 await emit('proj_scope');await flush();expect(count()).toBeGreaterThan(initial);
 const matching=count();await emit('');await flush();expect(count()).toBeGreaterThan(matching);
});
it('unknown child access remains global without an identity lookup',async()=>{
 sdk.calls.mockResolvedValue('ready');renderHook(()=>useChildAccess('unknown-coordinator','target'));
 await act(async()=>{await Promise.resolve();});sdk.calls.mockClear();await emit('proj_foreign');
 expect(sdk.calls).toHaveBeenCalledExactlyOnceWith('childAccess',{threadId:'unknown-coordinator',targetId:'target'});
});
it('uses a previously read marks project on the next render',async()=>{
 vi.useFakeTimers();sdk.calls.mockResolvedValue({gates:{marks_target:{threadId:'marks_target',projectId:'proj_marks',resolved:false,pending:false}},errors:[]});
 const view=renderHook(()=>{appAdapter.useResolved(['marks_target'],true);return useEventProjects(['marks_target']);});await flush();view.rerender();
 expect(view.result.current).toEqual(['proj_marks']);
});
