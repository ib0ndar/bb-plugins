// @vitest-environment jsdom
// The adapter's Nudger hook: reads countdowns for the board, acts on them, and degrades to nothing.
import {createElement,useEffect} from 'react';
import {act,cleanup,renderHook,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {projectPresentation} from './app/project-presentation';
import type {ContinuationsResult} from './app/continuations';
const host=vi.hoisted(()=>({projectId:'p',visible:true,connection:'connected',call:vi.fn(),listeners:new Map<string,Set<(payload:unknown)=>void>>()}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>({projectId:host.projectId,threadId:'host'}),useRpc:()=>({call:()=>new Promise(()=>{})}),useSdk:()=>({plugins:{callRpc:host.call}}),useRealtimeConnectionState:()=>host.connection,experimental_useTabVisible:()=>host.visible,
 experimental_useSidebarThreads:()=>({status:'ready',threads:[{id:'host',projectId:host.projectId,parentThreadId:'c'}]}),
 useRealtime:(channel:string,callback:(payload:unknown)=>void)=>useEffect(()=>{const listeners=host.listeners.get(channel)??new Set();listeners.add(callback);host.listeners.set(channel,listeners);return()=>{listeners.delete(callback);};},[channel,callback]),
}));
import {appAdapter} from './bb-adapter-app';

const status=(state:string,sendAt:number|null=null)=>({state,sendAt,totalMs:sendAt===null?null:60_000,checkIn:false,updatedAt:Date.now()});
function surface(ids:readonly string[]){
 let registration:any;let value:ContinuationsResult|undefined;
 const Probe=()=>{value=appAdapter.useContinuations!(ids,'r1');return null;};
 appAdapter.registerPaneTab({slots:{experimental_tab:(r:unknown)=>registration=r}} as any,{id:'overview',title:'Tasks',icon:'List',useVisible:()=>true,component:Probe});
 const wrapper=({children}:any)=>createElement(registration.component,{threadId:'host'},children);
 renderHook(()=>null,{wrapper});
 return ()=>value!;
}
const nudger=()=>host.call.mock.calls.filter(([request])=>request.pluginId==='nudger').map(([request])=>[request.method,request.input]);
beforeEach(()=>{host.visible=true;projectPresentation.seed({id:'p',name:'P',enabled:true,coordinatorId:'c',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'v'});});
afterEach(()=>{cleanup();host.listeners.clear();host.call.mockReset();});

it('reads Nudger countdowns for the board roots and sends Continue now and Stop to Nudger',async()=>{
 host.call.mockImplementation(async({pluginId,method,input})=>pluginId!=='nudger'?new Promise(()=>{})
  :method==='nudger_continuations_v1'?{statuses:{a:status('countdown',Date.now()+60_000),b:status('idle')}}:status('idle'));
 const read=surface(['b','a']);
 await waitFor(()=>expect(read().act).toBeDefined());
 expect(nudger()[0]).toEqual(['nudger_continuations_v1',{threadIds:['a','b']}]);
 expect(Object.keys(read().data)).toEqual(['a']);expect(read().data.a!.state).toBe('countdown');
 await act(async()=>{await read().act!('a','now');});
 await act(async()=>{await read().act!('a','stop');});
 const calls=nudger();
 expect(calls.filter(([method])=>method!=='nudger_continuations_v1')).toEqual([['nudger_continuation_send_now_v1',{threadId:'a'}],['nudger_continuation_cancel_v1',{threadId:'a'}]]);
 await waitFor(()=>expect(nudger().filter(([method])=>method==='nudger_continuations_v1').length).toBeGreaterThanOrEqual(3));
});

it('offers nothing to act on when Nudger is missing or fails',async()=>{
 host.call.mockImplementation(async({pluginId})=>{if(pluginId==='nudger')throw new Error('plugin nudger is not installed');return new Promise(()=>{});});
 const read=surface(['a']);
 await waitFor(()=>expect(nudger()).toHaveLength(1));
 await act(async()=>{});
 expect(read()).toEqual({data:{}});
});
