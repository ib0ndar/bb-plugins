// @vitest-environment jsdom
// P8: display reads refresh on the state signal; the timers only back it up, all on BACKSTOP_POLL_MS.
import {useEffect} from 'react';
import {act,cleanup,renderHook} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const sdk=vi.hoisted(()=>({calls:vi.fn(),events:new Set<(value:unknown)=>void>(),rows:[] as unknown[],context:{threadId:'coord',projectId:'proj_p'}}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>sdk.context,useRpc:()=>({call:sdk.calls}),
 experimental_useSidebarThreads:()=>({status:'ready',threads:sdk.rows,projects:[]}),
 useRealtime:(_channel:unknown,callback:(value:unknown)=>void)=>{useEffect(()=>{sdk.events.add(callback);return()=>{sdk.events.delete(callback);};},[callback]);},
 useRealtimeConnectionState:()=>'connected',
}));
import {appAdapter,useChatMarks,useOverviewCoordinator,resetMarksStore,resetChatMarksMemory,resetSidebarPresentation} from './bb-adapter-app';
import {BACKSTOP_POLL_MS} from './app/poll';

const project={id:'proj_p',name:'P',enabled:true,coordinatorId:'coord',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'one'};
const row=(id:string,parentThreadId:string|null)=>({id,projectId:'proj_p',parentThreadId,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
const answer=async(method:string,input:{threadIds?:string[]})=>{
 if(method==='project')return project;
 if(method==='coordinatorIdentity')return {isCoordinator:true};
 if(method==='taskGates')return {gates:Object.fromEntries((input.threadIds??[]).map(id=>[id,{threadId:id,projectId:'proj_p',coordinatorId:'coord',resolved:false,pending:false}])),errors:[]};
 if(method==='threadDetails')return {details:{}};
 if(method==='chatMarks')return {resolved:{}};
 return null;
};
const count=(method?:string)=>sdk.calls.mock.calls.filter(([name])=>method===undefined||name===method).length;
const settle=async(ms=100)=>{await act(async()=>{await vi.advanceTimersByTimeAsync(ms);});};
const emit=async(projectId:string)=>{await act(async()=>{for(const callback of sdk.events)callback({projectId});await Promise.resolve();});await settle();};
beforeEach(()=>{vi.useFakeTimers();localStorage.clear();sdk.calls.mockImplementation(answer);sdk.rows=[row('coord',null),row('child_a','coord'),row('child_b','coord'),row('chat_1',null),row('chat_2',null)];});
afterEach(()=>{cleanup();resetMarksStore();resetChatMarksMemory();resetSidebarPresentation();sdk.events.clear();sdk.calls.mockReset();vi.useRealTimers();});

it('one idle visible hour costs at most one backstop read per consumer kind and no identity polls',async()=>{
 renderHook(()=>{
  useOverviewCoordinator('coord');
  for(const id of ['coord','child_a','child_b'])appAdapter.useIsCoordinatorThread(id);
  appAdapter.useResolved(['child_a','child_b']);
  appAdapter.useThreadDetails(['child_a','child_b']);
  useChatMarks(['chat_1','chat_2']);useChatMarks(['chat_1'],'proj_p');useChatMarks(['chat_2']);
 });
 await settle(1000);
 sdk.calls.mockClear();
 for(let minute=0;minute<60;minute++)await settle(60_000);
 const perHour=Object.fromEntries(['taskGates','coordinatorIdentity','project','chatMarks','threadDetails'].map(method=>[method,count(method)]));
 // The measured receipt of this fixture (same mounts on main fce321ac: taskGates 900, coordinatorIdentity 2160, project 720, chatMarks 360, threadDetails 60).
 console.info(`wprojects-p8-idle-rpc-per-hour ${JSON.stringify({...perHour,total:count()})}`);
 const ticks=3600_000/BACKSTOP_POLL_MS;
 expect(perHour).toEqual({taskGates:ticks,coordinatorIdentity:0,project:ticks,chatMarks:ticks,threadDetails:ticks});
 expect(count()).toBe(4*ticks);
});

it('the state signal refreshes gates, overview identity, details and chat marks before any backstop tick',async()=>{
 renderHook(()=>{useOverviewCoordinator('coord');appAdapter.useResolved(['child_a']);appAdapter.useThreadDetails(['child_a']);useChatMarks(['chat_1'],'proj_p');});
 await settle(1000);sdk.calls.mockClear();
 await emit('proj_other');
 expect(sdk.calls.mock.calls).toEqual([]);
 await emit('proj_p');
 expect({taskGates:count('taskGates'),project:count('project'),threadDetails:count('threadDetails'),chatMarks:count('chatMarks')}).toEqual({taskGates:1,project:1,threadDetails:1,chatMarks:1});
});

it('mounted chat-mark lists share one request on mount, signal and backstop',async()=>{
 const view=renderHook(()=>({a:useChatMarks(['chat_1','chat_2']),b:useChatMarks(['chat_2'],'proj_p'),c:useChatMarks(['chat_3'])}));
 sdk.calls.mockImplementation(async(method:string,input:{threadIds:string[]})=>method==='chatMarks'?{resolved:Object.fromEntries(input.threadIds.filter(id=>id!=='chat_1').map(id=>[id,7]))}:null);
 await settle();
 expect(sdk.calls.mock.calls.filter(([m])=>m==='chatMarks').map(([,input])=>input)).toEqual([{threadIds:['chat_1','chat_2','chat_3']}]);
 expect(view.result.current.a.marks).toEqual({chat_2:7,chat_3:7});
 expect(view.result.current.a.ready&&view.result.current.b.ready&&view.result.current.c.ready).toBe(true);
 sdk.calls.mockClear();await emit('proj_p');
 expect(count('chatMarks')).toBe(1);
 sdk.calls.mockClear();await settle(BACKSTOP_POLL_MS);
 expect(count('chatMarks')).toBe(1);
});

it('a failed shared chat-mark read fails every list that asked, and the next read recovers',async()=>{
 sdk.calls.mockRejectedValue(new Error('offline'));
 const view=renderHook(()=>({a:useChatMarks(['chat_1']),b:useChatMarks(['chat_2'])}));
 await settle();
 expect(view.result.current.a.error&&view.result.current.b.error).toBe(true);
 sdk.calls.mockImplementation(answer);
 await act(async()=>{await view.result.current.a.refresh();});
 expect(view.result.current.a.error).toBe(false);
});

it('coordinator identity reads only while the project presentation is unknown',async()=>{
 // proj_unknown has no snapshot and its project read fails, so the thread keeps the identity fallback.
 sdk.rows=[...sdk.rows,{...row('coord_u',null),projectId:'proj_unknown'}];
 sdk.calls.mockImplementation(async(method:string,input:{projectId?:string;threadIds?:string[]})=>method==='project'&&input.projectId==='proj_unknown'?Promise.reject(new Error('not a WProjects project')):answer(method,input));
 const unknown=renderHook(()=>appAdapter.useIsCoordinatorThread('coord_u'));
 await settle();
 expect(count('coordinatorIdentity')).toBe(1);
 expect(unknown.result.current).toBe(true);
 await emit('proj_unknown');
 expect(count('coordinatorIdentity')).toBe(2);
 unknown.unmount();
 sdk.calls.mockImplementation(answer);sdk.calls.mockClear();
 const known=renderHook(()=>{useOverviewCoordinator('coord');return appAdapter.useIsCoordinatorThread('coord');});
 await settle();
 expect(known.result.current).toBe(true);
 sdk.calls.mockClear();
 await emit('proj_p');await settle(BACKSTOP_POLL_MS);
 expect(count('coordinatorIdentity')).toBe(0);
});

// A tab's coordinator check may be the only consumer of a cached snapshot (the overview already unmounted).
const coordinatorChange=async(projectId:string,deliver:boolean)=>{
 let coordinatorId='coord_a';
 sdk.rows=[{...row('coord_a',null),projectId},{...row('coord_b',null),projectId}];
 sdk.calls.mockImplementation(async(method:string,input:{projectId?:string})=>method==='project'?{...project,id:input.projectId,coordinatorId}:answer(method,{}));
 const view=renderHook(()=>({a:appAdapter.useIsCoordinatorThread('coord_a'),b:appAdapter.useIsCoordinatorThread('coord_b')}));
 await settle(1000);
 expect(view.result.current).toEqual({a:true,b:false});
 sdk.calls.mockClear();coordinatorId='coord_b';
 if(deliver)await emit(projectId);
 else{await settle(BACKSTOP_POLL_MS-2000);expect(view.result.current).toEqual({a:true,b:false});await settle(2000);}
 expect(view.result.current).toEqual({a:false,b:true});
 expect(count('coordinatorIdentity')).toBe(0);
 expect(count('project')).toBe(1);
};
it('a single coordinator-check consumer follows a coordinator change on the state signal',()=>coordinatorChange('proj_signal',true));
it('a single coordinator-check consumer follows a coordinator change on the backstop when the signal is lost',()=>coordinatorChange('proj_lost',false));

it('a backstop tick joins a chat-mark read in flight; a signal queues one re-read after it',async()=>{
 const view=renderHook(()=>useChatMarks(['chat_1'],'proj_p'));
 await settle();
 let release=()=>{};
 sdk.calls.mockImplementation((method:string,input:{threadIds?:string[]})=>method==='chatMarks'?new Promise(resolve=>{release=()=>resolve({resolved:{}});}):answer(method,input));
 sdk.calls.mockClear();
 let pending!:Promise<void>;
 act(()=>{pending=view.result.current.refresh();});
 await settle(BACKSTOP_POLL_MS);
 expect(count('chatMarks')).toBe(1);
 await act(async()=>{release();await pending;});await settle();
 expect(count('chatMarks')).toBe(1);
 act(()=>{pending=view.result.current.refresh();});
 await emit('proj_p');
 await act(async()=>{release();await pending;});await settle();
 expect(count('chatMarks')).toBe(3);
 await act(async()=>{release();});await settle();
});

it('chat-mark lists share one request per 200 IDs of their union',async()=>{
 const many=Array.from({length:200},(_,i)=>`chat_${String(i).padStart(3,'0')}`);
 renderHook(()=>{useChatMarks(many);useChatMarks(['chat_extra']);});
 await settle();
 const sizes=sdk.calls.mock.calls.filter(([m])=>m==='chatMarks').map(([,input])=>(input as {threadIds:string[]}).threadIds.length);
 expect(sizes).toEqual([200,1]);
});
