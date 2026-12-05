import {projectFacts} from "./app/project-facts";
// @vitest-environment jsdom
// The open fallback chain (pane/tab order follows activation, then native split), pure and through the real hook with the
// SDK replaced by recorders. Total failure and false returns are the cases M1 saw in the lab (Q2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {createElement,useEffect} from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";

const sdk = vi.hoisted(() => ({
  realtimeListeners: new Set<()=>void>(),
  toThread: vi.fn(), toCompose: vi.fn(), toPluginPanel: vi.fn(),
  openActionTab: vi.fn((_args?: unknown) => true),
  openTab: vi.fn((_args?: unknown) => true),
  toggleTab: vi.fn((_args?: unknown) => true),
  rpcCall: vi.fn(),
  options: vi.fn(), metadata: vi.fn(), threadActions: vi.fn(()=>[] as any[]),
  sidebar: { status: "ready", threads: [] as any[] } as any, sidebarHook: vi.fn(),
  context: {projectId:'proj_a',threadId:'thr_coord'} as any, client: {} as any, realtime: null as null | (()=>void),
}));

// Tests name experimental SDK APIs literally; the production adapter grep excludes test files.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
    useBbContext: () => sdk.context,
    useBbNavigate: () => ({ toThread: sdk.toThread, toCompose: sdk.toCompose, toPluginPanel: sdk.toPluginPanel,  }),
    useRpc: () => ({ call: sdk.rpcCall }),
    useSdk: () => sdk.client,
    experimental_useSidebarThreads: (options: unknown) => { sdk.sidebarHook(options); return {projects:[],...sdk.sidebar}; },
    experimental_useThreadActions: () => sdk.threadActions(),
    experimental_ThreadActionsContextMenu: ({children}: any) => children,
    experimental_ThreadActionsMenu: ({trigger}: any) => trigger({}),
    useRealtime: (_channel: unknown, callback: () => void) => { sdk.realtime = callback; useEffect(()=>{sdk.realtimeListeners.add(callback);return()=>{sdk.realtimeListeners.delete(callback);};},[callback]); },
    useRealtimeConnectionState: () => "connected",
    experimental_useAppPanel: () => ({ toggleTab: sdk.toggleTab, openTab: (args: any) => args.tab.availability === "action" ? sdk.openActionTab(args) : sdk.openTab(args) }),
  };
});

import { ProjectIcon, ThreadRowMenu, registerResolveCommand, appAdapter, resetChatMarksMemory, resetMarksStore, resetSidebarPresentation, useCurrentEndings, useShellData, useChatMarks, useRootChats, useListThreads, useProjectSignalState, useShellRpc, useSidebarChats, CoordinatorNotifications, registerReportAction, useThreadsHeader, useOverviewCoordinator } from "./bb-adapter-app";
import * as agentsFocus from "./app/agents-focus";
import { Overview } from "./app/Overview";
import { ThreadCard } from "./app/ThreadCard";
import { ThreadCards } from "./app/ThreadCards";
import { makeAdapter, makeThread, makeWorld, withAdapter } from "./app/test-utils";
import { uiStore } from "./app/store";

// Vitest globals are off, so Testing Library cannot auto-register afterEach.
// Unmount consumers before resetting shared stores; otherwise earlier headers
// keep write subscriptions/timers and call the next test's RPC mock.
afterEach(()=>{cleanup();resetMarksStore();projectFacts.clear();resetSidebarPresentation();sessionStorage.clear();});

describe('report message action', () => {
  it('opens the referenced child and exact turn and ignores malformed messages', () => {
    const alert=vi.spyOn(window,'alert').mockImplementation(()=>{});
    const register=vi.fn();
    registerReportAction({slots:{messageAction:register}} as any);
    const action=register.mock.calls[0]![0];
    expect(action).toMatchObject({id:'report',title:'Open report'});
    const openTab=vi.fn();
    const run=(text:string)=>action.run({threadId:'thr_coord',message:{text},panel:{openTab}});
    run('[Project child report: thr_child; turn 42]');
    expect(openTab).toHaveBeenCalledExactlyOnceWith({tab:{id:'child',context:{kind:'thread'},availability:'action'},params:{threadId:'thr_child',turn:42},title:'Report'});
    run('[Project child report: thr_child; turn 43] Report truncated. Use wprojects_report.');
    expect(openTab).toHaveBeenLastCalledWith({tab:{id:'child',context:{kind:'thread'},availability:'action'},params:{threadId:'thr_child',turn:43},title:'Report'});
    run('[Project child report: thr_other; turn 42]');
    expect(openTab).toHaveBeenLastCalledWith({tab:{id:'child',context:{kind:'thread'},availability:'action'},params:{threadId:'thr_other',turn:42},title:'Report'});
    for(const text of ['ordinary','[Project child report: thr_child; turn 0]','[Project child report: thr_child; turn 99999999999999999]']) run(text);
    expect(openTab).toHaveBeenCalledTimes(3);
    expect(alert).toHaveBeenCalledTimes(3);
    alert.mockRestore();
  });
});

describe('batched native thread actions', () => {
  const row = (id:string, parentThreadId:string|null, status='idle', hasPendingInteraction=false) =>
    ({id,projectId:'proj_a',parentThreadId,hasPendingInteraction,displayTitle:id,status,activity:{backgroundCommands:[]}});
  const gate = (id:string,resolved=false) => ({threadId:id,projectId:'proj_a',coordinatorId:'thr_root',resolved,pending:false});
  const state = {id:'proj_a',name:'A',enabled:true,coordinatorId:'thr_root',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'one'};
  let menu:any;
  let metadata:any;
  let probe:any;
  beforeEach(() => {
    sdk.sidebar={status:'ready',threads:[row('thr_root',null),row('thr_child','thr_root'),row('thr_pending','thr_root'),row('thr_attention','thr_root','idle',true),row('thr_plain',null)]};
    metadata=vi.fn(async()=>({threads:[{threadId:'thr_root',metadata:{coordinator:true}},{threadId:'thr_plain',metadata:{}}]}));
    probe=vi.fn();
    sdk.client={threads:{experimental_listPluginMetadata:metadata,getPluginMetadata:probe}};
    sdk.rpcCall.mockReset();
    sdk.rpcCall.mockImplementation(async (method:string) => method==='project' ? state : method==='taskGates' ? {gates:{thr_child:gate('thr_child'),thr_pending:{...gate('thr_pending',true),pending:true}},errors:[]} : gate('thr_child',true));
    const register=vi.fn();
    appAdapter.registerThreadAction({slots:{experimental_threadHeaderAction:vi.fn(),experimental_threadAction:register}} as any,{id:'needs-you'});
    expect(register).toHaveBeenCalledTimes(2); menu=register.mock.calls[0]![0];
  });
  afterEach(()=>{cleanup();sdk.sidebar={status:'ready',threads:[]};sdk.client={};sdk.realtime=null;});
  const menuItem=(id:string,data:any,archivedAt:number|null=null)=>menu.item({thread:{id,archivedAt},data});
  it('shows only confirmed project membership while the SDK updates a move', () => {
    const member = row('thr_moved', null);
    sdk.sidebar = {status:'ready', threads:[member]};
    const view = renderHook(() => ({
      a:appAdapter.useBoardMembers!('proj_a'), b:appAdapter.useBoardMembers!('proj_b'),
      sidebar:useListThreads(),
    }));
    const moved = {...member, projectId:'proj_b'};
    sdk.sidebar = {status:'loading', threads:[moved]};
    view.rerender();
    expect(view.result.current.a).toMatchObject({updating:true, threads:[{id:member.id}]});
    expect(view.result.current.b.threads).toEqual([]);
    expect(view.result.current.sidebar.rows).toMatchObject([{projectId:'proj_a'}]);
    sdk.sidebar = {status:'ready', threads:[moved]};
    view.rerender();
    expect(view.result.current.a.threads).toEqual([]);
    expect(view.result.current.b).toMatchObject({updating:false, threads:[{id:member.id}]});
    expect(view.result.current.sidebar.rows).toMatchObject([{projectId:'proj_b'}]);
  });
  it('holds a visible judged request on read failure until a successful read clears it', async () => {
    const id='thr_held_request';
    const threads=[makeThread({id,parentId:null})];
    const fact={kind:'request',messageAt:12,attentionAt:12,summary:'Confirm access'};
    sdk.rpcCall.mockResolvedValue({facts:{[id]:fact},unavailable:[]});
    const view=renderHook(()=>useCurrentEndings(threads));
    await waitFor(()=>expect(view.result.current.data[id]).toEqual(fact));
    sdk.rpcCall.mockResolvedValue({facts:{},unavailable:[id]});
    await act(()=>view.result.current.refresh());
    expect(view.result.current).toMatchObject({status:'error',data:{[id]:{...fact,lastKnown:true}}});
    sdk.rpcCall.mockRejectedValue(new Error('offline'));
    await act(()=>view.result.current.refresh());
    expect(view.result.current.data[id]).toEqual({...fact,lastKnown:true});
    sdk.rpcCall.mockResolvedValue({facts:{},unavailable:[]});
    await act(()=>view.result.current.refresh());
    expect(view.result.current).toMatchObject({status:'ready',data:{}});
    expect(view.result.current.data[id]).toBeUndefined();
  });
  it('holds the finished verdict while coordinator recovery parks reads until confirmed absence', async () => {
    const id='thr_confirmed_finished';
    const threads=[makeThread({id,parentId:null,latestAttentionAt:12})];
    const fact={kind:'finished',messageAt:12,attentionAt:12,summary:'Done'};
    sdk.rpcCall.mockResolvedValue({facts:{[id]:fact},unavailable:[]});
    const view=renderHook(({active})=>useCurrentEndings(threads,active),{initialProps:{active:true}});
    await waitFor(()=>expect(view.result.current.data[id]).toEqual(fact));
    sdk.rpcCall.mockClear();
    view.rerender({active:false});
    await act(()=>view.result.current.refresh());
    expect(view.result.current.data[id]).toEqual({...fact,lastKnown:true});
    expect(sdk.rpcCall).not.toHaveBeenCalled();
    sdk.rpcCall.mockResolvedValue({facts:{},unavailable:[]});
    view.rerender({active:true});
    await waitFor(()=>expect(view.result.current.data[id]).toBeUndefined());
  });
  it('retains a request through the row clock changing, delayed and failed reads, then a fresh omission',async()=>{
    const id='thr_clocked',other='thr_other_clocked';
    const threads=[makeThread({id,parentId:null,latestAttentionAt:12}),makeThread({id:other,parentId:null,latestAttentionAt:10})];
    const fact={kind:'request',messageAt:11,attentionAt:12,summary:'Confirm access'};
    const ready={kind:'finished',messageAt:9,attentionAt:10,summary:'Done'};
    sdk.rpcCall.mockResolvedValue({facts:{[id]:fact,[other]:ready},unavailable:[]});
    const view=renderHook(({rows})=>useCurrentEndings(rows),{initialProps:{rows:threads}});
    await waitFor(()=>expect(view.result.current.data[id]).toEqual(fact));
    let fail!:(error:Error)=>void;
    sdk.rpcCall.mockImplementation(()=>new Promise((_resolve,reject)=>{fail=reject;}));
    sdk.rpcCall.mockClear();
    view.rerender({rows:[{...threads[0]!,latestAttentionAt:13},threads[1]!]});
    await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledTimes(1));
    expect(view.result.current).toMatchObject({status:'loading',data:{[id]:{...fact,lastKnown:true}}});
    await act(async()=>fail(new Error('history temporarily unavailable')));
    expect(view.result.current).toMatchObject({status:'error',data:{[id]:{...fact,lastKnown:true}}});
    sdk.rpcCall.mockResolvedValue({facts:{[id]:fact,[other]:ready},unavailable:[]});
    await act(()=>view.result.current.refresh());
    expect(view.result.current).toMatchObject({status:'loading',data:{[id]:{...fact,lastKnown:true},[other]:ready}});
    expect(view.result.current.data[other]?.lastKnown).toBeUndefined();
    sdk.rpcCall.mockResolvedValue({facts:{[other]:ready},unavailable:[]});
    await act(()=>view.result.current.refresh());
    expect(view.result.current).toMatchObject({status:'ready',data:{[other]:ready}});
    expect(view.result.current.data[id]).toBeUndefined();
  });
  it.each(['success','error'])('fix5 independent project %s settles while B stays pending',async outcome=>{
    const {useShellData}=await import('./bb-adapter-app');
    let finishA!:(value:unknown)=>void,failA!:(error:Error)=>void,finishB!:(value:unknown)=>void;
    const a=new Promise((resolve,reject)=>{finishA=resolve;failA=reject;});
    const b=new Promise(resolve=>{finishB=resolve;});
    sdk.rpcCall.mockImplementation((_method:string,input:any)=>input.projectId==='proj_a' ? a : b);
    const view=renderHook(()=>({a:useShellData('project',{projectId:'proj_a'}),overlap:useShellData('project',{projectId:'proj_a'}),b:useShellData('project',{projectId:'proj_b'})}));
    try {
      await act(async()=>{await Promise.resolve();});
      expect(sdk.rpcCall.mock.calls.filter(([,input])=>input.projectId==='proj_a')).toHaveLength(1);
      await act(async()=>{if(outcome==='success')finishA(state);else failA(Error('A unavailable'));});
      if(outcome==='success') {
        expect(view.result.current.a.data?.id).toBe('proj_a');
        expect(view.result.current.overlap.data?.id).toBe('proj_a');
      } else {
        expect(view.result.current.a.error).toBe('A unavailable');
        expect(view.result.current.overlap.error).toBe('A unavailable');
      }
      expect(view.result.current.b.data).toBeUndefined();
    } finally {await act(async()=>{finishB({...state,id:'proj_b'});});view.unmount();}
  });
  it('fix5 independent gates start and settle while an unrelated project stays pending',async()=>{
    const {useShellData}=await import('./bb-adapter-app');
    let finishProject!:(value:unknown)=>void;
    const project=new Promise(resolve=>{finishProject=resolve;});
    sdk.rpcCall.mockImplementation((method:string)=>method==='project' ? project : {gates:{thr_child:gate('thr_child')},errors:[]});
    const view=renderHook(()=>({project:useShellData('project',{projectId:'proj_b'}),marks:appAdapter.useResolved(['thr_child'],true)}));
    try {
      await act(async()=>{await Promise.resolve();});
      expect(sdk.rpcCall.mock.calls.some(([method])=>method==='taskGates')).toBe(true);
      expect(view.result.current.marks.verified?.thr_child).toBe(true);
      expect(view.result.current.project.data).toBeUndefined();
    } finally {await act(async()=>{finishProject({...state,id:'proj_b'});});view.unmount();}
  });
  it('keeps the retired header slot with its rich component when the host has it, and registers no plain Tasks action',()=>{
    const slot=vi.fn(),register=vi.fn();
    appAdapter.registerThreadAction({slots:{experimental_threadHeaderAction:slot,experimental_threadAction:register}} as any,{id:'needs-you'});
    expect(slot).toHaveBeenCalledExactlyOnceWith({id:'threads',title:'Tasks',component:expect.any(Function)});
    expect(register.mock.calls.map(([r])=>r.id)).not.toContain('threads');
  });
  it('registers Resolve without the retired header slot, and no second Tasks entry point',()=>{
    const register=vi.fn();
    appAdapter.registerThreadAction({slots:{experimental_threadAction:register}} as any,{id:'needs-you'});
    expect(register.mock.calls.map(([r])=>({id:r.id,placement:r.placement}))).toEqual([
      {id:'needs-you-chat',placement:'menu'},
      {id:'appearance',placement:'menu'},
    ]);
  });
  it('fix5 shares concurrent mounted menu/list reads and publishes equal results once',async()=>{
    const threadMenu=renderHook(()=>menu.useData({threadIds:['thr_child','thr_pending']}));
    const context=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    const list=renderHook(()=>appAdapter.useResolved(['thr_child','thr_pending']));
    await waitFor(()=>expect(threadMenu.result.current.thr_child?.resolved).toBe(false));
    await waitFor(()=>expect(context.result.current.thr_child?.resolved).toBe(false));
    await waitFor(()=>expect(list.result.current.marks.thr_child).toBe(false));
    expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='project')).toHaveLength(1);
    expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='taskGates')).toHaveLength(1);
    const before=threadMenu.result.current;
    await act(async()=>{for(const listener of sdk.realtimeListeners)listener();});
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='project')).toHaveLength(2));
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='taskGates')).toHaveLength(2));
    expect(threadMenu.result.current).toBe(before);
    threadMenu.unmount();context.unmount();list.unmount();
    const count=sdk.rpcCall.mock.calls.length;
    await act(async()=>{for(const listener of sdk.realtimeListeners)listener();});
    expect(sdk.rpcCall.mock.calls).toHaveLength(count);
  });
  it('fix5 shares shell project and header reads, including simultaneous signal refreshes',async()=>{
    const {useShellData}=await import('./bb-adapter-app');
    const view=renderHook(()=>({shell:useShellData('project',{projectId:'proj_a'}),header:useThreadsHeader('thr_root','proj_a')}));
    await waitFor(()=>expect(view.result.current.shell.data?.id).toBe('proj_a'));
    await act(async()=>{await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));});
    expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='project')).toHaveLength(1);
    await act(async()=>{for(const listener of sdk.realtimeListeners)listener();});
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='project')).toHaveLength(2));
  });
  it('fix5 refreshes the other mounted menu after a successful write without a signal',async()=>{
    let resolved=false;
    sdk.rpcCall.mockImplementation(async(method:string,input:any)=>{
      if(method==='project')return state;
      if(method==='setResolved'){resolved=input.resolved;return gate('thr_child',resolved);}
      return {gates:{thr_child:gate('thr_child',resolved)},errors:[]};
    });
    const threadMenu=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    const context=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(context.result.current.thr_child?.resolved).toBe(false));
    act(()=>threadMenu.result.current.thr_child.run());
    await waitFor(()=>expect(context.result.current.thr_child?.resolved).toBe(true));
    expect(sdk.rpcCall.mock.calls.filter(([m])=>m==='setResolved')).toHaveLength(1);
    act(()=>context.result.current.thr_child.run());
    await waitFor(()=>expect(threadMenu.result.current.thr_child?.resolved).toBe(false));
    expect(sdk.rpcCall).toHaveBeenCalledWith('setResolved',{threadId:'thr_child',resolved:false,projectId:'proj_a'});
  });
  it('fix5 batches an overlapping mounted union at the 200-id RPC boundary',async()=>{
    const ids=Array.from({length:205},(_,i)=>`thr_test${i}`);
    sdk.sidebar={status:'ready',threads:[row('thr_root',null),...ids.map(id=>row(id,'thr_root'))]};
    sdk.rpcCall.mockImplementation(async(method:string,input:any)=>method==='project' ? state : {gates:Object.fromEntries(input.threadIds.map((id:string)=>[id,gate(id)])),errors:[]});
    const threadMenu=renderHook(()=>menu.useData({threadIds:ids}));
    const context=renderHook(()=>menu.useData({threadIds:ids.slice(100)}));
    await waitFor(()=>expect(Object.keys(threadMenu.result.current)).toHaveLength(205));
    await waitFor(()=>expect(Object.keys(context.result.current)).toHaveLength(105));
    const calls=sdk.rpcCall.mock.calls.filter(([m])=>m==='taskGates');
    expect(calls.map(([,input])=>input.threadIds.length)).toEqual([200,5]);
  });
  it('dispatches an old host callback through the latest blocked and resolved gates',async()=>{
    // Gate reads start after two animation frames (afterPaint). Frames are faked and stepped here, so the test
    // waits on steps of work, never on a wall-clock waitFor ceiling that a loaded host can outrun.
    vi.useFakeTimers({toFake:['requestAnimationFrame','cancelAnimationFrame']});
    const settle=async(check:()=>void)=>{
      for(let frame=0;;frame++){
        try{check();return;}catch(error){if(frame>=20)throw error;}
        await act(async()=>{await vi.advanceTimersByTimeAsync(20);});
      }
    };
    try {
    let resolved=false;
    sdk.rpcCall.mockImplementation(async(method:string,input:any)=>{
      if(method==='project')return state;
      if(method==='setResolved'){resolved=input.resolved;return gate('thr_child',resolved);}
      return {gates:{thr_child:gate('thr_child',resolved)},errors:[]};
    });
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await settle(()=>expect(view.result.current.thr_child?.resolved).toBe(false));
    const oldRun=view.result.current.thr_child.run;
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>r.id==='thr_child'?{...r,status:'active'}:r)};
    view.rerender();
    await settle(()=>expect(view.result.current.thr_child?.blocked).toBe('running'));
    act(()=>oldRun());
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='setResolved')).toHaveLength(0);
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>({...r,status:'idle'}))};
    view.rerender();
    await settle(()=>expect(view.result.current.thr_child?.blocked).toBeNull());
    act(()=>oldRun());
    await settle(()=>expect(view.result.current.thr_child?.resolved).toBe(true));
    // The write settles the mark before its gate re-read lands; "latest gates" means after that read, so the
    // test orders it explicitly instead of hoping a waitFor tick is slower than two frames.
    const gateReadsAfterWrite=()=>{const methods=sdk.rpcCall.mock.calls.map(([method])=>method as string);return methods.slice(methods.lastIndexOf('setResolved')+1).filter(method=>method==='taskGates').length;};
    await settle(()=>expect(gateReadsAfterWrite()).toBeGreaterThan(0));
    await act(async()=>{await vi.advanceTimersByTimeAsync(20);});
    act(()=>oldRun());
    await settle(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('setResolved',{threadId:'thr_child',resolved:false,projectId:'proj_a'}));
    } finally {vi.useRealTimers();}
  });
  it('toggles an old host callback from the written mark before the gate re-read lands',async()=>{
    // Race: the write settles and the entry shows resolved, but the gate re-read that rebuilds the run is still
    // in flight. A click in that window must toggle from the written mark, not re-send the captured target.
    let resolved=false;let holdGates=false;const held:Array<()=>void>=[];
    sdk.rpcCall.mockImplementation(async(method:string,input:any)=>{
      if(method==='project')return state;
      if(method==='setResolved'){resolved=input.resolved;holdGates=true;return gate('thr_child',resolved);}
      if(holdGates)await new Promise<void>(resolve=>held.push(resolve));
      return {gates:{thr_child:gate('thr_child',resolved)},errors:[]};
    });
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(view.result.current.thr_child?.resolved).toBe(false));
    const oldRun=view.result.current.thr_child.run;
    act(()=>oldRun());
    await waitFor(()=>expect(view.result.current.thr_child?.resolved).toBe(true));
    await waitFor(()=>expect(view.result.current.thr_child?.saving).toBe(false));
    act(()=>oldRun());
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='setResolved')).toHaveLength(2));
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='setResolved').map(([,input])=>input.resolved)).toEqual([true,false]);
    holdGates=false;held.splice(0).forEach(resolve=>resolve());
  });
  it('toggles from the second write when a gate re-read lands while it is in flight',async()=>{
    // A re-read requested before the second write confirms rebuilds the run from the older mark; the second
    // write's completion must still win, or the next click re-sends the same target.
    let resolved=false;let holdGates=false;let holdWrite=false;const heldGates:Array<()=>void>=[];const heldWrites:Array<()=>void>=[];
    sdk.rpcCall.mockImplementation(async(method:string,input:any)=>{
      if(method==='project')return state;
      if(method==='setResolved'){
        if(holdWrite)await new Promise<void>(resolve=>heldWrites.push(resolve));
        resolved=input.resolved;holdGates=true;return gate('thr_child',resolved);
      }
      const seen=resolved;
      if(holdGates)await new Promise<void>(resolve=>heldGates.push(resolve));
      return {gates:{thr_child:gate('thr_child',seen)},errors:[]};
    });
    const targets=()=>sdk.rpcCall.mock.calls.filter(([method])=>method==='setResolved').map(([,input])=>input.resolved);
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(view.result.current.thr_child?.resolved).toBe(false));
    act(()=>view.result.current.thr_child.run());
    await waitFor(()=>expect(view.result.current.thr_child?.resolved).toBe(true));
    await waitFor(()=>expect(view.result.current.thr_child?.saving).toBe(false));
    await waitFor(()=>expect(heldGates.length).toBeGreaterThan(0));
    holdWrite=true;
    act(()=>view.result.current.thr_child.run());
    await waitFor(()=>expect(heldWrites).toHaveLength(1));
    holdGates=false;
    await act(async()=>{heldGates.splice(0).forEach(resolve=>resolve());await new Promise(resolve=>setTimeout(resolve,30));});
    holdWrite=false;
    await act(async()=>{heldWrites.splice(0).forEach(resolve=>resolve());await new Promise(resolve=>setTimeout(resolve,0));});
    await waitFor(()=>expect(view.result.current.thr_child?.resolved).toBe(false));
    await waitFor(()=>expect(view.result.current.thr_child?.saving).toBe(false));
    act(()=>view.result.current.thr_child.run());
    await waitFor(()=>expect(targets()).toHaveLength(3));
    expect(targets()).toEqual([true,false,true]);
    holdGates=false;heldGates.splice(0).forEach(resolve=>resolve());
  });
  it('releases old sidebar snapshots while the host retains the latest Resolve callback',async()=>{
    const {setFlagsFromString}=await import('node:v8');
    const {runInNewContext}=await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc=runInNewContext('gc') as ()=>void;
    let previous:WeakRef<object> | undefined;
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(view.result.current.thr_child?.blocked).toBeNull());
    // Leave several React alternates behind; only the final callback is host-owned.
    for(let i=0;i<8;i++) {
      const pending=i%2===0;
      sdk.sidebar={...sdk.sidebar,threads:[row('thr_root',null),row('thr_child','thr_root','idle',pending)]};
      if(i===2) previous=new WeakRef(sdk.sidebar.threads);
      view.rerender();
      await waitFor(()=>expect(view.result.current.thr_child?.blocked).toBe(pending?'pending':null));
      await act(async()=>{await new Promise(resolve=>setTimeout(resolve,30));});
    }
    const retainedRun=view.result.current.thr_child.run;
    // End the WeakRef keep-alive job before collecting.
    await new Promise(resolve=>setTimeout(resolve,0));
    gc();gc();
    expect(previous!.deref()).toBeUndefined();
    act(()=>retainedRun());
    await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('setResolved',{threadId:'thr_child',resolved:true,projectId:'proj_a'}));
  });
  it('opens the coordinator tab and measures two header reads',async()=>{
    const view=renderHook(()=>useThreadsHeader('thr_root','proj_a'));
    await waitFor(()=>expect(view.result.current.visible).toBe(true));
    expect(view.result.current.count).toBe(1);
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.map(([method])=>method)).toEqual(['project']));
    sdk.openTab.mockClear(); sdk.toggleTab.mockClear();
    act(()=>view.result.current.open());act(()=>view.result.current.open());expect(sdk.openTab).toHaveBeenCalledTimes(2);expect(sdk.openTab).toHaveBeenLastCalledWith({tab:{id:'overview',context:{kind:'thread'},availability:'fixed'}}); expect(sdk.toggleTab).not.toHaveBeenCalled();
  });
  it.each(['thr_root','thr_child'])('requests focus only after accepted open: %s',async id=>{
    const focus=vi.spyOn(agentsFocus,'requestAgentsFocus');
    try {
      sdk.openTab.mockClear();sdk.openTab.mockReturnValue(true);
      const view=renderHook(()=>useThreadsHeader(id,'proj_a'));
      await waitFor(()=>expect(view.result.current.visible).toBe(true));
      act(()=>view.result.current.open());
      if(id==='thr_child'){
        await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_root',{split:false}));
        view.unmount();sdk.context={...sdk.context,threadId:'thr_root'};
        renderHook(()=>useThreadsHeader('thr_root','proj_a'));
      }
      await waitFor(()=>expect(focus).toHaveBeenCalledWith('thr_root'));
    } finally {focus.mockRestore();sdk.context={...sdk.context,threadId:'thr_coord'};}
  });
  it('does not request focus on refusal; retries only on the coordinator surface',async()=>{
    const focus=vi.spyOn(agentsFocus,'requestAgentsFocus');
    try {
      sdk.openTab.mockReturnValue(false);
      const child=renderHook(()=>useThreadsHeader('thr_child','proj_a'));
      await waitFor(()=>expect(child.result.current.visible).toBe(true));
      act(()=>child.result.current.open());
      await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_root',{split:false}));
      expect(focus).not.toHaveBeenCalled(); child.unmount();
      sdk.context={...sdk.context,threadId:'thr_root'};sdk.openTab.mockClear();sdk.openTab.mockReturnValue(true);
      renderHook(()=>useThreadsHeader('thr_root','proj_a'));
      await waitFor(()=>expect(focus).toHaveBeenCalledWith('thr_root'));
      expect(sdk.openTab).toHaveBeenCalledTimes(1);
    } finally {focus.mockRestore();sdk.openTab.mockReturnValue(true);sdk.context={...sdk.context,threadId:'thr_coord'};}
  });
  it('does not request focus for a refused coordinator open',async()=>{
    const focus=vi.spyOn(agentsFocus,'requestAgentsFocus');
    try {
      sdk.openTab.mockReturnValue(false);
      const view=renderHook(()=>useThreadsHeader('thr_root','proj_a'));
      await waitFor(()=>expect(view.result.current.visible).toBe(true));act(()=>view.result.current.open());
      expect(focus).not.toHaveBeenCalled();
    } finally {focus.mockRestore();sdk.openTab.mockReturnValue(true);}
  });
  it('keeps the actual aggregate failure and refreshes it without navigating',async()=>{
    let reads=0;let fail=true;
    sdk.rpcCall.mockImplementation(async(method:string)=>{
      if(method==='project')return state;
      if(method==='state'){reads++;if(fail)throw Error('Aggregate service timeout');return {enabled:true,projectId:'proj_a',agents:{needsYou:0,failed:0,working:0,ready:0,waiting:0,resolved:0}};}
      return {gates:{},errors:[]};
    });
    const view=renderHook(()=>useThreadsHeader('thr_root','proj_a'));
    await waitFor(()=>expect(view.result.current.error).toBe('Aggregate service timeout'));
    const before=reads;sdk.toThread.mockClear();fail=false;
    await act(async()=>{view.result.current.retry();});
    await waitFor(()=>expect(view.result.current.error).toBe(''));
    expect(reads).toBeGreaterThan(before);expect(sdk.toThread).not.toHaveBeenCalled();
  });
  it('retains header aggregates on pending/error, clears definitive null and disabled reads',async()=>{
    const facts={enabled:true,projectId:'proj_a',coordinatorThreadId:'thr_root',agents:{needsYou:2,working:3},running:{used:3,limit:4}};
    sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?state:method==='state'?facts:{gates:{},errors:[]});
    const view=renderHook(()=>useThreadsHeader('thr_root','proj_a'));
    await waitFor(()=>expect(view.result.current.agents).toEqual(facts.agents));
    act(()=>{projectFacts.begin('proj_a',new Promise(()=>{}),true);});
    expect(view.result.current.agents).toEqual(facts.agents);
    expect(view.result.current.running).toEqual(facts.running);
    act(()=>{projectFacts.set('proj_a',{status:'error',state:facts as any,readError:'offline'});});
    expect(view.result.current.agents).toEqual(facts.agents);expect(view.result.current.error).toBe('offline');
    for(const next of [null,{enabled:false,projectId:'proj_a',next:'enable'}]){
      act(()=>{projectFacts.set('proj_a',{status:'ready',state:next as any});});
      expect(view.result.current.agents).toBeUndefined();
      act(()=>{projectFacts.begin('proj_a',new Promise(()=>{}),true);});
      expect(view.result.current.agents).toBeUndefined();
    }
  });
  it('uses host pending-interaction rows for attention',async()=>{
    sdk.rpcCall.mockImplementation(async (method:string) => method==='project' ? {...state,attentionCount:2} : {gates:{},errors:[]});
    const view=renderHook(()=>useThreadsHeader('thr_root','proj_a'));
    await waitFor(()=>expect(view.result.current.count).toBe(1));
  });
  it.each([false,true])('guards child navigation; stale=%s',async stale=>{
    const focus=vi.spyOn(agentsFocus,'requestAgentsFocus');
    sdk.toThread.mockClear();sdk.openTab.mockClear();
    sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?{id:'proj_a',enabled:true,coordinatorStatus:'ready',coordinatorId:stale?'thr_stale':'thr_root'}:{gates:{thr_child:gate('thr_child')},errors:[]});
    const view=renderHook(()=>useThreadsHeader('thr_child','proj_a'));
    await waitFor(()=>expect(view.result.current.visible).toBe(true));
    act(()=>view.result.current.open());
    if(stale){await waitFor(()=>expect(view.result.current.error).toBe('Could not open Project chat. Try again.'));expect(sdk.toThread).not.toHaveBeenCalled();expect(sdk.openTab).not.toHaveBeenCalled();expect(focus).not.toHaveBeenCalled();}
    else {await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_root',{split:false}));expect(sdk.openTab).not.toHaveBeenCalled();expect(focus).not.toHaveBeenCalled();}
    focus.mockRestore();
  });
  it('uses configured coordinator identity instead of thread metadata for menu eligibility',async()=>{
    metadata.mockResolvedValue({threads:[{threadId:'thr_root',metadata:{}},{threadId:'thr_plain',metadata:{coordinator:true}}]});
    sdk.rpcCall.mockImplementation(async(method:string)=>method==='project' ? state : {
      gates:{thr_root:{...gate('thr_root'),coordinatorId:''},thr_plain:{...gate('thr_plain'),coordinatorId:''}},errors:[],
    });
    const view=renderHook(()=>menu.useData({threadIds:['thr_root','thr_plain']}));
    await waitFor(()=>expect(menuItem('thr_plain',view.result.current)?.label).toBe('Resolve'));
    expect(menuItem('thr_root',view.result.current)).toBeNull();
    expect(metadata).not.toHaveBeenCalled();
  });
  it.each(['missing','unavailable','failed'])("hides managed child actions when project state is %s",async status=>{
    sdk.rpcCall.mockImplementation(async method=>{
      if(method==='project') { if(status==='failed') throw Error('network'); return {...state,coordinatorStatus:status}; }
      return {gates:{thr_child:gate('thr_child'),thr_plain:{...gate('thr_plain'),coordinatorId:''}},errors:[]};
    });
    const view=renderHook(()=>menu.useData({threadIds:['thr_child','thr_plain']}));
    await waitFor(()=>expect(menuItem('thr_plain',view.result.current)?.label).toBe('Resolve'));
    expect(menuItem('thr_child',view.result.current)).toBeNull();
  });
  it('offers child verbs and hides the action for coordinators and unmanaged threads',async()=>{
    const view=renderHook(()=>menu.useData({threadIds:['thr_root','thr_child','thr_pending','thr_plain']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Resolve'));
    expect(menuItem('thr_root',view.result.current)).toBeNull();
    expect(menuItem('thr_pending',view.result.current)).toMatchObject({label:'Reopen',disabled:false});
    expect(menuItem('thr_plain',view.result.current)).toBeNull();
    act(()=>menuItem('thr_child',view.result.current).run());
    await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('setResolved',{threadId:'thr_child',resolved:true,projectId:'proj_a'}));
  });
  it('serves managed children and plain chats in the menu, with a reason while blocked',async()=>{
    sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?state:{gates:{thr_child:gate('thr_child'),thr_pending:{...gate('thr_pending'),pending:true},thr_plain:{threadId:'thr_plain',projectId:'proj_a',coordinatorId:'',resolved:false,pending:false}},errors:[]});
    const view=renderHook(()=>menu.useData({threadIds:['thr_root','thr_child','thr_pending','thr_plain']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Resolve'));
    expect(menuItem('thr_plain',view.result.current)).toMatchObject({label:'Resolve',disabled:false});
    expect(menuItem('thr_pending',view.result.current)).toMatchObject({label:'Resolve',disabled:true,detail:'Answer the pending request first'});
    expect(menuItem('thr_root',view.result.current)).toBeNull();
    expect(menuItem('thr_child',view.result.current,5)).toBeNull();
  });
  it('keeps Resolve visible but disabled while running, and Reopen available',async()=>{
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>r.id==='thr_child'?{...r,status:'active'}:r)};
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)).toMatchObject({label:'Resolve',disabled:true,detail:'Finish current work first'}));
    sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?state:{gates:{thr_child:gate('thr_child',true)},errors:[]});
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>({...r}))};
    view.rerender();
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>r.id==='thr_child'?{...r,status:'starting'}:r)};
    view.rerender();
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)).toMatchObject({label:'Reopen',disabled:false}));
    expect(menuItem('thr_child',view.result.current).detail).toBeUndefined();
  });
  it('blocks Resolve with its reason while a descendant works, as the server refuses it', async () => {
    sdk.sidebar={...sdk.sidebar,threads:[...sdk.sidebar.threads,row('thr_grand','thr_child','active')]};
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)).toMatchObject({label:'Resolve',disabled:true,detail:'Finish current work first'}));
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>r.id==='thr_grand'?{...r,status:'idle',hasPendingInteraction:true}:r)};
    view.rerender();
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)).toMatchObject({disabled:true,detail:'Answer the pending request first'}));
  });
  it('shows the refusal text of a failed write as the reason', async () => {
    sdk.rpcCall.mockImplementation(async(method:string)=>{if(method==='project')return state;if(method==='setResolved')throw Error('Finish current work or answer the request before resolving.');return {gates:{thr_child:gate('thr_child')},errors:[]};});
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Resolve'));
    act(()=>menuItem('thr_child',view.result.current).run());
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)).toMatchObject({label:'Retry',detail:'Finish current work or answer the request before resolving.'}));
  });
  it('runs the host command on the open thread only while its action is unblocked',async()=>{
    const register=vi.fn(); registerResolveCommand({commands:{register}} as any);
    const command=register.mock.calls[0]![0];
    expect(command).toMatchObject({id:'resolve-thread',title:'Resolve or reopen this task',defaultShortcut:{key:'d',mod:true,shift:true}});
    expect(command.isAvailable({threadId:'thr_child'})).toBe(false);
    const view=renderHook(()=>menu.useData({threadIds:['thr_child','thr_pending']}));
    await waitFor(()=>expect(command.isAvailable({threadId:'thr_child'})).toBe(true));
    expect(command.isAvailable({threadId:null})).toBe(false);
    act(()=>{command.run({threadId:'thr_child'});});
    await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('setResolved',{threadId:'thr_child',resolved:true,projectId:'proj_a'}));
    view.unmount();
  });
  it('does not offer the command for a running thread',async()=>{
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>r.id==='thr_child'?{...r,status:'active'}:r)};
    const register=vi.fn(); registerResolveCommand({commands:{register}} as any);
    const command=register.mock.calls[0]![0];
    renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.some(([m])=>m==='taskGates')).toBe(true));
    await act(async()=>{await Promise.resolve();});
    expect(command.isAvailable({threadId:'thr_child'})).toBe(false);
  });
  it('disables an in-flight write and shows the acknowledged state',async()=>{
    let finish:(value:any)=>void = ()=>{};
    sdk.rpcCall.mockImplementation(async(method:string)=> method==='project' ? state : method==='setResolved' ? new Promise(resolve=>{finish=resolve;}) : {gates:{thr_child:gate('thr_child')},errors:[]});
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Resolve'));
    const original=menuItem('thr_child',view.result.current);
    act(()=>{original.run();original.run();});
    expect(menuItem('thr_child',view.result.current).disabled).toBe(true);
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='setResolved')).toHaveLength(1);
    sdk.rpcCall.mockImplementation(async(method:string)=> method==='project' ? state : method==='taskGates' ? {gates:{thr_child:gate('thr_child',true)},errors:[]} : gate('thr_child',true));
    await act(async()=>finish(gate('thr_child',true)));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Reopen'));
  });
  it('counts batches on open, idle and state events without per-thread probes',async()=>{
    const view=renderHook(()=>menu.useData({threadIds:['thr_root','thr_child','thr_pending','thr_plain']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)).not.toBeNull());
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='project')).toHaveLength(1);
    expect(probe).not.toHaveBeenCalled();
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='taskGates')).toHaveLength(1);
    vi.useFakeTimers();
    await act(async()=>{await vi.advanceTimersByTimeAsync(12000);});
    vi.useRealTimers();
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='project')).toHaveLength(1);
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='taskGates')).toHaveLength(1);
    await act(async()=>{sdk.realtime?.();});
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='project')).toHaveLength(2));
    expect(probe).not.toHaveBeenCalled();
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='taskGate')).toHaveLength(0);
  });
  it('ignores equal sidebar snapshots and refreshes once for a status change',async()=>{
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Resolve'));
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>({...r}))};
    view.rerender();
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='project')).toHaveLength(1);
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='taskGates')).toHaveLength(1);
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((r:any)=>r.id==='thr_child'?{...r,status:'active'}:r)};
    view.rerender();
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.disabled).toBe(true));
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='project')).toHaveLength(2);
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='taskGates')).toHaveLength(2);
  });
  it('shows a retry for unverified marks and hides a stale project gate',async()=>{
    sdk.rpcCall.mockImplementation(async method=>method==='project' ? state : {gates:{thr_child:{...gate('thr_child'),projectId:'proj_stale'}},errors:['thr_pending']});
    const view=renderHook(()=>menu.useData({threadIds:['thr_child','thr_pending']}));
    await waitFor(()=>expect(menuItem('thr_pending',view.result.current)?.label).toBe('Retry'));
    expect(menuItem('thr_child',view.result.current)).toBeNull();
  });
  it('shows failure in the label and retries the write',async()=>{
    sdk.rpcCall.mockImplementation(async(method:string)=>{if(method==='project')return state;if(method==='setResolved')throw Error('failed');return {gates:{thr_child:gate('thr_child')},errors:[]};});
    const view=renderHook(()=>menu.useData({threadIds:['thr_child']}));
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Resolve'));
    act(()=>menuItem('thr_child',view.result.current).run());
    await waitFor(()=>expect(menuItem('thr_child',view.result.current)?.label).toBe('Retry'));
    act(()=>menuItem('thr_child',view.result.current).run());
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='setResolved')).toHaveLength(2));
  });
});

it('offers only visible root chats from the selected project to the sidebar', () => {
  const row=(id:string,projectId:string,parentThreadId:string|null,isHidden=false)=>({id,projectId,parentThreadId,isHidden,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
  sdk.sidebar={status:'ready',threads:[row('root','proj_a',null),row('child','proj_a','root'),row('hidden','proj_a',null,true),row('other','proj_b',null)]};
  const {result,unmount}=renderHook(()=>useRootChats('proj_a'));
  expect(result.current.threads.map(t=>t.id)).toEqual(['root']);
  unmount();
  sdk.sidebar={status:'ready',threads:[]};
});
it('shows coordinator tabs from configured identity without a metadata label', async()=>{
  sdk.sidebar={status:'ready',threads:[]};
  sdk.rpcCall.mockImplementation(async method=>method==='coordinatorIdentity'?{isCoordinator:true}:null);
  const view=renderHook(()=>appAdapter.useIsCoordinatorThread('thr_current'));
  try {await waitFor(()=>expect(view.result.current).toBe(true));}
  finally {view.unmount();sdk.sidebar={status:'ready',threads:[]};}
});
it('shares identity requests and keeps the tab on a transient failure, but hides it when disabled or missing', async()=>{
  sdk.sidebar={status:'ready',threads:[{id:'thr_shared',projectId:'proj_shared',parentThreadId:null}]};
  sdk.rpcCall.mockReset().mockImplementation(async method=>method==='coordinatorIdentity'?{isCoordinator:true}:null);
  const first=renderHook(()=>appAdapter.useIsCoordinatorThread('thr_shared'));
  const second=renderHook(()=>appAdapter.useIsCoordinatorThread('thr_shared'));
  try {
    await waitFor(()=>expect(first.result.current && second.result.current).toBe(true));
    expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='coordinatorIdentity')).toHaveLength(1);
    sdk.rpcCall.mockRejectedValue(new Error('temporary'));
    await act(async()=>{sdk.realtime?.();});
    expect(first.result.current).toBe(true);
    sdk.rpcCall.mockResolvedValue({isCoordinator:false});
    await act(async()=>{sdk.realtime?.();});
    await waitFor(()=>expect(first.result.current).toBe(false));
    sdk.rpcCall.mockResolvedValue({isCoordinator:true});
    await act(async()=>{sdk.realtime?.();});
    await waitFor(()=>expect(first.result.current).toBe(true));
    sdk.rpcCall.mockResolvedValue({isCoordinator:false});
    await act(async()=>{sdk.realtime?.();});
    expect(second.result.current).toBe(false);
  } finally {first.unmount();second.unmount();sdk.sidebar={status:'ready',threads:[]};sdk.realtime=null;}
});
it('classifies Chats from the project identity despite stale labels', async()=>{
  sdk.sidebar={status:'ready',threads:['current','former','plain'].map(id=>({id,projectId:'proj_a',parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}}))};
  sdk.rpcCall.mockImplementation(async method=>method==='project'?{id:'proj_a',enabled:true,coordinatorId:'current',coordinatorStatus:'ready'}:null);
  sdk.client={threads:{experimental_listPluginMetadata:async()=>({threads:[{threadId:'former',metadata:{coordinator:true}}]})}};
  const view=renderHook(()=>useSidebarChats());
  try {await waitFor(()=>expect(view.result.current.coordinatorIds).toEqual(['current'])); expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['former','plain']);}
  finally {view.unmount();sdk.sidebar={status:'ready',threads:[]};sdk.client={};}
});
it('withholds unknown root chats until project identity is loaded', async()=>{
  const before=sdk.client;
  const row=(id:string)=>({id,projectId:'proj_a',parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
  sdk.sidebar={status:'ready',threads:[row('old-coordinator'),row('plain')]};
  let release:(value:any)=>void=()=>{};
  sdk.rpcCall.mockImplementation(async method=>method==='project'?new Promise(resolve=>{release=resolve;}):null);
  const view=renderHook(()=>useSidebarChats());
  try {
    expect(view.result.current.rows).toEqual([]);
    await act(async()=>release({id:'proj_a',enabled:true,coordinatorId:'old-coordinator',coordinatorStatus:'ready'}));
    expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['plain']);
  } finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});
it('classifies Chats from the roster projects without asking each project',async()=>{
  const before=sdk.client;
  const row=(id:string,projectId:string|null)=>({id,projectId,parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
  sdk.sidebar={status:'ready',threads:[row('coord','proj_a'),row('plain','proj_a'),row('loose',null)]};
  sdk.rpcCall.mockReset().mockImplementation(async()=>{throw new Error('unexpected RPC');});
  const known=[{id:'proj_a',coordinatorId:'coord',coordinatorStatus:'ready' as const}];
  const view=renderHook(()=>useSidebarChats(known));
  try {
    expect(view.result.current.checking).toBe(false);
    expect(view.result.current.coordinatorIds).toEqual(['coord']);
    expect(view.result.current.rows.map(r=>r.thread.id).sort()).toEqual(['loose','plain']);
    expect(sdk.rpcCall).not.toHaveBeenCalled();
  } finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});
it('asks only for projects the roster does not know yet',async()=>{
  const before=sdk.client;
  const row=(id:string,projectId:string)=>({id,projectId,parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
  sdk.sidebar={status:'ready',threads:[row('a-plain','proj_a'),row('b-plain','proj_b'),row('b-coord','proj_b')]};
  sdk.rpcCall.mockReset().mockImplementation(async(method:string,input:any)=>method==='project'&&input.projectId==='proj_b'?{id:'proj_b',enabled:true,coordinatorId:'b-coord',coordinatorStatus:'ready'}:Promise.reject(new Error('unexpected RPC')));
  const known=[{id:'proj_a',coordinatorId:null,coordinatorStatus:'none' as const}];
  const view=renderHook(()=>useSidebarChats(known));
  try {
    await waitFor(()=>expect(view.result.current.checking).toBe(false));
    expect(view.result.current.rows.map(r=>r.thread.id).sort()).toEqual(['a-plain','b-plain']);
    expect(sdk.rpcCall.mock.calls.map(c=>[c[0],c[1]])).toEqual([['project',{projectId:'proj_b'}]]);
  } finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});
it('asks no project while the roster is loading, and falls back to asking when the roster failed',async()=>{
  const before=sdk.client;
  sdk.sidebar={status:'ready',threads:[{id:'plain',projectId:'proj_a',parentThreadId:null,isHidden:false,isArchived:false,displayTitle:'plain',status:'idle',activity:{backgroundCommands:[]}}]};
  sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_a',enabled:false,coordinatorId:null,coordinatorStatus:'none'});
  const view=renderHook(({enabled})=>useSidebarChats(undefined,enabled),{initialProps:{enabled:false}});
  try {
    await act(async()=>{await Promise.resolve();});
    expect(sdk.rpcCall).not.toHaveBeenCalled();
    expect(view.result.current.checking).toBe(true);
    view.rerender({enabled:true});
    await waitFor(()=>expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['plain']));
    expect(sdk.rpcCall).toHaveBeenCalledTimes(1);
  } finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});
it('asks again for a project the roster lists as unavailable',async()=>{
  const before=sdk.client;
  sdk.sidebar={status:'ready',threads:[{id:'plain',projectId:'proj_a',parentThreadId:null,isHidden:false,isArchived:false,displayTitle:'plain',status:'idle',activity:{backgroundCommands:[]}}]};
  sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_a',enabled:true,coordinatorId:'coord',coordinatorStatus:'ready'});
  const known=[{id:'proj_a',coordinatorId:null,coordinatorStatus:'unavailable' as const}];
  const view=renderHook(()=>useSidebarChats(known));
  try {
    await waitFor(()=>expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['plain']));
    expect(sdk.rpcCall).toHaveBeenCalledWith('project',{projectId:'proj_a'});
  } finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});
it('shows plain chats for a project with no coordinator',async()=>{
  const before=sdk.client;
  sdk.sidebar={status:'ready',threads:[{id:'plain',projectId:'proj_a',parentThreadId:null,isHidden:false,isArchived:false,displayTitle:'plain',status:'idle',activity:{backgroundCommands:[]}}]};
  sdk.rpcCall.mockResolvedValue({id:'proj_a',enabled:false,coordinatorId:null,coordinatorStatus:'none'});
  const view=renderHook(()=>useSidebarChats());
  try {await waitFor(()=>expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['plain']));expect(view.result.current.error).toBe(false);}
  finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});
it('uses notification choices when the host action is available',async()=>{
  const run=vi.fn(async()=>{});
  sdk.sidebar={status:'ready',threads:[{id:'coordinator',projectId:'proj_a',parentThreadId:null,archivedAt:null,pinnedAt:null,sectionId:null,isUnread:false,status:'idle',environment:null}]};
  sdk.threadActions.mockReturnValue([{key:'push-notifications/notifications',action:{label:'Notifications',choices:{items:[{id:'muted',label:'Muted',selected:false}]},run}}]);
  const view=render(createElement(CoordinatorNotifications,{threadId:'coordinator'}));
  try {fireEvent.click(screen.getByText('Notifications ›'));fireEvent.click(screen.getByRole('button',{name:'Muted'}));await waitFor(()=>expect(run).toHaveBeenCalledWith('muted'));}
  finally {view.unmount();sdk.threadActions.mockReturnValue([]);sdk.sidebar={status:'ready',threads:[]};}
});

describe("useOpenThread", () => {
  beforeEach(() => {
    sdk.toThread.mockReset(); sdk.openActionTab.mockReset().mockReturnValue(true); sdk.openTab.mockReset().mockReturnValue(true); uiStore.reset();
    sdk.rpcCall.mockReset().mockImplementation(async (method:string)=>method==='state'?{projectId:'proj_one'}:method==='project'?{id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:method==='cardTarget'?'ready':Promise.reject(new Error('unexpected')));
  });
  afterEach(cleanup);
  it('opens the waiting coordinator in Project chat even when the row requests a panel',async()=>{
    const hook=renderHook(()=>appAdapter.useOpenThread('thr_coord','proj_one'));
    act(()=>hook.result.current('thr_coord',{target:'panel'}));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_coord',{split:false}));
    expect(sdk.openActionTab).not.toHaveBeenCalled();
    hook.unmount();
  });
  it('routes legacy panel conversation targets to the native center',async()=>{
    const hook=renderHook(()=>appAdapter.useOpenThread('thr_coord'));
    try {
      act(()=>hook.result.current('thr_child',{target:'panel',title:'Child title'}));
      await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_child',{split:false}));
      expect(sdk.openActionTab).not.toHaveBeenCalled();
    } finally {hook.unmount();}
  });
  it('opens native main and modified split through navigation',async()=>{
    const hook=renderHook(()=>appAdapter.useOpenThread('thr_coord'));
    act(()=>hook.result.current('thr_child',{target:'auto'}));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_child',{split:false}));
    act(()=>hook.result.current('thr_child',{target:'tab'}));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_child',{split:true}));
    expect(sdk.openTab).not.toHaveBeenCalled();expect(sdk.openActionTab).not.toHaveBeenCalled();
  });

  it.each(['auto','panel','split','tab'] as const)('opens %s on click before returning or starting RPC',target=>{
    sdk.rpcCall.mockReturnValue(new Promise(()=>{}));
    let openedBeforeReturn=false;
    function Click(){const open=appAdapter.useOpenThread('thr_coord','proj_one');return createElement('button',{onClick:()=>{open('thr_child',{target});openedBeforeReturn=sdk.toThread.mock.calls.length===1;}},'Open task');}
    const view=render(createElement(Click));
    try {
      fireEvent.click(screen.getByRole('button',{name:'Open task'}));
      expect(openedBeforeReturn).toBe(true);
      expect(sdk.toThread).toHaveBeenCalledExactlyOnceWith('thr_child',{split:target==='split'||target==='tab'});
      expect(sdk.rpcCall).not.toHaveBeenCalled();
    } finally {view.unmount();}
  });

  it('keeps the draft guard before native navigation without starting RPC',async()=>{
    const {setNavigationDirty,keepEditing,discardAndNavigate}=await import('./app/navigation-guard');
    sdk.rpcCall.mockReturnValue(new Promise(()=>{}));
    const hook=renderHook(()=>appAdapter.useOpenThread('thr_coord','proj_one'));
    try {
      setNavigationDirty(true);act(()=>hook.result.current('thr_child'));
      expect(sdk.toThread).not.toHaveBeenCalled();expect(sdk.rpcCall).not.toHaveBeenCalled();
      act(()=>keepEditing());expect(sdk.toThread).not.toHaveBeenCalled();
      act(()=>hook.result.current('thr_child'));act(()=>discardAndNavigate());
      expect(sdk.toThread).toHaveBeenCalledExactlyOnceWith('thr_child',{split:false});
      expect(sdk.rpcCall).not.toHaveBeenCalled();
    } finally {setNavigationDirty(false);hook.unmount();}
  });

  it('refuses saved and draft-delayed actions after the Board becomes inactive',async()=>{
    const {TasksReadProvider}=await import('./app/tasks-read-policy');
    const {setNavigationDirty,discardAndNavigate}=await import('./app/navigation-guard');
    let active=true;
    const wrapper=({children}:{children:React.ReactNode})=>createElement(TasksReadProvider,{active,threadId:'thr_source',projectId:'proj_one',children});
    const error=vi.fn(),hook=renderHook(()=>appAdapter.useOpenThread('thr_coord','proj_one'),{wrapper});
    const open=hook.result.current;
    try {
      setNavigationDirty(true);act(()=>open('thr_child',{onError:error}));
      active=false;hook.rerender();act(()=>discardAndNavigate());
      expect(sdk.toThread).not.toHaveBeenCalled();expect(error).toHaveBeenCalledOnce();
      act(()=>open('thr_child',{onError:error}));
      expect(sdk.toThread).not.toHaveBeenCalled();expect(error).toHaveBeenCalledTimes(2);
      expect(sdk.rpcCall).not.toHaveBeenCalled();
    } finally {setNavigationDirty(false);hook.unmount();}
  });

  it.each(['../thr_child','', 'https://outside.example'])('refuses malformed native target %s',id=>{
    const error=vi.fn(),hook=renderHook(()=>appAdapter.useOpenThread('thr_coord','proj_one'));
    try {act(()=>hook.result.current(id,{onError:error}));expect(sdk.toThread).not.toHaveBeenCalled();expect(error).toHaveBeenCalledOnce();expect(sdk.rpcCall).not.toHaveBeenCalled();}
    finally {hook.unmount();}
  });

  it.each([false,true])('keeps a synchronous host refusal visible in inline recovery=%s and clears it on retry',recover=>{
    sdk.toThread.mockImplementationOnce(()=>{throw Error('Native pane unavailable');});
    const {adapter}=makeAdapter(makeWorld({threads:[makeThread({id:'thr_child',title:'Child'})]}));
    adapter.useOpenThread=appAdapter.useOpenThread;
    const view=render(withAdapter(adapter,createElement(ThreadCard,{coordinatorId:'thr_coord',attributes:{id:recover?'thr_missing':'thr_child'}})));
    try {
      if(recover)fireEvent.click(screen.getByRole('button',{name:'Find task'}));
      const button=recover?screen.getByText('Child').closest('button')!:screen.getByTestId('card-open');
      fireEvent.click(button);
      expect(screen.getByRole('alert').textContent).toContain("Couldn't open the task");
      fireEvent.click(button);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(sdk.toThread).toHaveBeenCalledTimes(2);expect(sdk.rpcCall).not.toHaveBeenCalled();
    } finally {view.unmount();}
  });

  it('reports a synchronous host refusal without requesting the Board',()=>{
    sdk.toThread.mockImplementationOnce(()=>{throw Error('Native pane unavailable');});
    const panel=vi.spyOn(agentsFocus,'requestAgentsPanel');
    const error=vi.fn(),hook=renderHook(()=>appAdapter.useOpenThread('thr_coord','proj_one'));
    try {act(()=>hook.result.current('thr_child',{onError:error}));expect(error).toHaveBeenCalledOnce();expect(panel).not.toHaveBeenCalled();expect(sdk.rpcCall).not.toHaveBeenCalled();}
    finally {hook.unmount();panel.mockRestore();}
  });

});

describe("useProjectState", () => {
  beforeEach(() => {
    sdk.rpcCall.mockReset();
  });
  afterEach(cleanup);

  const state = (projectId: string) => ({ projectId, coordinatorThreadId: null, paused: false, spawnsUsed: 0, brainPath: "/b", claudeAcceptEditsInPlay: false });

  it("drops a late answer for the previous coordinator after switching", async () => {
    const pending: Record<string, (value: unknown) => void> = {};
    sdk.rpcCall.mockImplementation((_m: string, input: { threadId: string }) => new Promise((resolve) => (pending[input.threadId] = resolve)));
    const view = renderHook(({ id }) => appAdapter.useProjectState(id), { initialProps: { id: "A" } });
    view.rerender({ id: "B" });
    expect(view.result.current.status).toBe("loading");
    await act(async () => pending.B?.(state("B")));
    await act(async () => pending.A?.(state("A")));
    expect(view.result.current.state?.projectId).toBe("B");
    expect(view.result.current.status).toBe("ready");
  });

  it("exposes a readable RPC configuration error and clears it after repair", async () => {
    sdk.rpcCall.mockRejectedValueOnce(new Error("project.json: caps.maxSpawns: Invalid input"));
    const view = renderHook(() => appAdapter.useProjectState("A"));
    await act(async () => { await Promise.resolve(); });
    expect(view.result.current.error).toBe("project.json: caps.maxSpawns: Invalid input");
    expect(view.result.current.state).toBeNull();
    sdk.rpcCall.mockResolvedValue(state("A"));
    await act(async () => { await view.result.current.refresh(); });
    expect(view.result.current.error).toBeUndefined();
    expect(view.result.current.status).toBe("ready");
  });

  it("preserves transport failure details without turning them into configuration errors", async () => {
    sdk.rpcCall.mockRejectedValueOnce(new Error('Aggregate transport failed'));
    const view=renderHook(()=>appAdapter.useProjectState('A'));
    await act(async()=>{await Promise.resolve();});
    expect(view.result.current.readError).toBe('Aggregate transport failed');expect(view.result.current.error).toBeUndefined();
    sdk.rpcCall.mockResolvedValue(state('A'));await act(async()=>{await view.result.current.refresh();});
    expect(view.result.current.readError).toBeUndefined();
  });
  it("retains the previous state and Overview banners after a transport failure", async () => {
    const good = { ...state("A"), paused: true, spawnsUsed: 1 };
    sdk.rpcCall.mockResolvedValue(good);
    let refresh = async () => {};
    const { adapter } = makeAdapter(makeWorld());
    adapter.useProjectState = id => {
      const result = appAdapter.useProjectState(id); refresh = result.refresh; return result;
    };
    render(withAdapter(adapter, <Overview coordinatorId="A" />));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId("banner-paused")).toBeTruthy(); expect(screen.queryByTestId("banner-limit")).toBeNull();
    sdk.rpcCall.mockRejectedValueOnce(new Error("Transport disconnected"));
    await act(async () => { await refresh(); });
    expect(screen.getByTestId("banner-paused")).toBeTruthy(); expect(screen.queryByTestId("banner-limit")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Resume task creation" }).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("banner-config")).toBeNull(); expect(screen.queryByText("Transport disconnected")).toBeNull();
  });

  it("does not carry the previous coordinator state into a failed new coordinator read", async () => {
    sdk.rpcCall.mockResolvedValueOnce(state("A")).mockRejectedValueOnce(new Error("Transport disconnected"));
    const view = renderHook(({ id }) => appAdapter.useProjectState(id), { initialProps: { id: "A" } });
    await act(async () => { await Promise.resolve(); });
    expect(view.result.current.state?.projectId).toBe("A"); view.rerender({ id: "B" });
    await act(async () => { await Promise.resolve(); });
    expect(view.result.current.state).toBeNull(); expect(view.result.current.error).toBeUndefined();
  });

  it("lets only the newest of two overlapping requests write", async () => {
    const answers: Array<(value: unknown) => void> = [];
    sdk.rpcCall.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const view = renderHook(() => appAdapter.useProjectState("A"));
    const second = view.result.current.refresh();
    // The second read queues behind the first, so the first answer is superseded and never written.
    await act(async () => answers[0]?.(state("old")));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(view.result.current.state).toBeNull();
    await act(async () => answers[1]?.(state("new")));
    await second;
    expect(view.result.current.state?.projectId).toBe("new");
  });

  it("does not let a poll tick discard an explicit refresh that is still in flight", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const answers: Array<(value: unknown) => void> = [];
      sdk.rpcCall.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
      const view = renderHook(() => appAdapter.useProjectState("A"));
      await act(async () => answers[0]?.(state("first")));
      expect(view.result.current.state?.projectId).toBe("first");
      void view.result.current.refresh(); // a state event starts an explicit read
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      await act(async () => { vi.advanceTimersByTime(5000); }); // the poll tick must neither supersede nor duplicate it
      expect(answers).toHaveLength(2);
      await act(async () => answers[1]?.(state("fresh")));
      expect(view.result.current.state?.projectId).toBe("fresh");
    } finally { vi.useRealTimers(); }
  });
});


describe("current execution labels", () => {
  afterEach(cleanup);
  it.each([false, true])("reads current execution options without inventing profile provenance (old metadata=%s)", async (oldMetadata) => {
    sdk.client = { threads: { defaultExecutionOptions: sdk.options, getPluginMetadata: sdk.metadata } };
    sdk.sidebar = { status: "ready", threads: [{ id: "old-m2-with-options", displayTitle: "M2 child", parentThreadId: "coord", status: "idle", hasPendingInteraction: false,
      isUnread: false, activity: { backgroundCommands: 0 }, indicator: "none", indicatorLabel: null,
      providerId: "codex", updatedAt: 1, createdAt: 1, isHidden: false }] };
    // M2 persists child/role metadata but no profileId; bb still reports current execution options.
    sdk.rpcCall.mockResolvedValue({details:{"old-m2-with-options":{model:"gpt-5.6-luna",effort:"low"}}});
    sdk.options.mockResolvedValue({ model: "gpt-5.6-luna", reasoningLevel: "low", permissionMode: "accept-edits", serviceTier: "default", source: "client/thread/start" });
    const view = renderHook(() => appAdapter.useProjectThreads("coord"));
    await act(async () => { await Promise.resolve(); });
    await waitFor(()=>expect(view.result.current.threads[0]?.model).toBe("gpt-5.6-luna"));
    const child = view.result.current.threads[0]!;
    expect(child).toMatchObject({ model: "gpt-5.6-luna", effort: "low" }); expect(child.profileId).toBeUndefined();
  });
  it("prefers bb picker values to spawn metadata; unavailable options fall back to metadata", async () => {
    sdk.client = { threads: { defaultExecutionOptions: sdk.options, getPluginMetadata: sdk.metadata } };
    const thread = (id: string) => ({ id, displayTitle: id, parentThreadId: "coord", status: "idle", hasPendingInteraction: false,
      isUnread: false, activity: { backgroundCommands: 0 }, indicator: "none", indicatorLabel: null,
      providerId: "codex", updatedAt: 1, createdAt: 1, isHidden: false });
    sdk.sidebar = { status: "ready", threads: [thread("picker-current"), thread("picker-unavailable")] };
    sdk.rpcCall.mockResolvedValue({details:{"picker-current":{model:"picker-model",effort:"picker-effort",fallbackFrom:"a"},"picker-unavailable":{model:"spawn-model",effort:"spawn-effort",profileId:"b"}}});
    sdk.options.mockImplementation(async ({ threadId }: { threadId: string }) => {
      if (threadId === "picker-unavailable") throw new Error("unavailable");
      return { model: "picker-model", reasoningLevel: "picker-effort" };
    });
    const view = renderHook(() => appAdapter.useProjectThreads("coord"));
    await act(async () => { await Promise.resolve(); });
    await waitFor(()=>expect(view.result.current.threads[0]).toMatchObject({ model: "picker-model", effort: "picker-effort", fallbackFrom: "a" }));
    expect(view.result.current.threads[1]).toMatchObject({ model: "spawn-model", effort: "spawn-effort", profileId: "b" });
  });
});


describe('Projects native boundaries',()=>{
  afterEach(cleanup);
  it('New chat calls projectless compose with exactly zero arguments and no RPC',async()=>{
    const {useShellNavigation}=await import('./bb-adapter-app');sdk.toCompose.mockClear();sdk.rpcCall.mockClear();
    const hook=renderHook(()=>useShellNavigation());hook.result.current.newChat();
    expect(sdk.toCompose.mock.calls).toEqual([[]]);expect(sdk.rpcCall).not.toHaveBeenCalled();
  });
  it('unverified opening exhaustion cannot fall back to a native composer',()=>{
    sdk.openActionTab.mockReturnValue(false);sdk.openTab.mockReturnValue(false);sdk.toThread.mockClear();
    const hook=renderHook(()=>appAdapter.useOpenThread());
    expect(hook.result.current('thr_unknown')).toEqual({opened:false,via:'none'});expect(sdk.toThread).not.toHaveBeenCalled();
  });
});

it('keeps shell RPC callback stable across host hook object identities',()=>{
  const {result,rerender,unmount}=renderHook(()=>useShellRpc());const first=result.current;
  rerender();expect(result.current).toBe(first);unmount();
});

it('identity save retains its opening version after a background project refresh',async()=>{
  vi.stubGlobal('ResizeObserver',class {observe(){} unobserve(){} disconnect(){}});
  const {IdentityEditor}=await import('./app/ShellForms');const {fireEvent}=await import('@testing-library/react');
  const proto=HTMLElement.prototype as any;const show=proto.showPopover,hide=proto.hidePopover;proto.showPopover=()=>{};proto.hidePopover=()=>{};
  sdk.rpcCall.mockClear();sdk.rpcCall.mockImplementation(async(method:string,input:any)=>method==='appearanceRead'?{records:{'project:proj_one':{version:2,revision:'opening',visual:{kind:'icon',icon:'Folder'},color:'stone'}},errors:[]}:method==='appearanceSave'?{version:3,revision:'next',visual:input.value.visual,color:input.value.color}:{});
  const project={id:'proj_one',name:'One',presentation:{version:1,icon:'Folder',color:'stone'},presentationVersion:'opening'} as any;
  const props={project,onClose:vi.fn(),onSaved:vi.fn(async()=>{})};
  const view=render(createElement(IdentityEditor,props));try{await act(async()=>{await Promise.resolve();});view.rerender(createElement(IdentityEditor,{...props,project:{...project,presentationVersion:'changed-on-disk',presentation:{...project.presentation,color:'rose'}}}));
  fireEvent.click(screen.getByRole('button',{name:'rose'}));
  await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('appearanceSave',expect.objectContaining({baseVersion:'opening',value:{visual:{kind:'icon',icon:'Folder'},color:'rose'}})));
  }finally{view.unmount();proto.showPopover=show;proto.hidePopover=hide;}
});

it.each([true,false])('shows Cancel recovery only when shared service permits it: %s',async(canCancelTransition)=>{
  const {ProjectsPage}=await import('./app/Shell');sdk.rpcCall.mockResolvedValue({id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_current',coordinatorStatus:'ready',transition:true,canCancelTransition,presentation:{version:1,icon:'Folder',color:'stone'},presentationVersion:'absent'});
  const view=render(createElement(ProjectsPage,{subPath:'p/proj_one/chat'}));
  try{await act(async()=>{await Promise.resolve();});expect(screen.getByRole('button',{name:'Recover replacement'})).toBeTruthy();expect(!!screen.queryByRole('button',{name:'Cancel recovery'})).toBe(canCancelTransition);}
  finally{view.unmount();}
});

it('does not offer Threads in the Projects header',async()=>{
  const {ProjectsHeader}=await import('./app/Shell');
  sdk.rpcCall.mockResolvedValue({id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_current',coordinatorStatus:'ready',transition:false,presentation:{version:1,icon:'Folder',color:'stone'},presentationVersion:'absent'});
  const {adapter}=makeAdapter(makeWorld({threads:[makeThread({hasPendingInteraction:true})]}));
  const view=render(withAdapter(adapter,createElement(ProjectsHeader,{subPath:'p/proj_one/chat'})));
  try { await act(async()=>{await Promise.resolve();}); expect(screen.queryByRole('button',{name:'Threads'})).toBeNull(); } finally {view.unmount();}
});

describe('native task opening', () => {
  beforeEach(()=>{sdk.toPluginPanel.mockReset();sdk.toThread.mockClear();sdk.rpcCall.mockReset().mockImplementation(async(method:string)=>method==='project'?{id:'proj_two',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:method==='cardTarget'?'ready':null);});
  it('validates the project and task and opens directly without a legacy route',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');const hook=renderHook(()=>useNativeChatOpen());
    try{act(()=>hook.result.current.task('proj_two','thr_coord','thr_task',false,vi.fn()));await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_task',{split:false}));expect(sdk.rpcCall).toHaveBeenCalledWith('cardTarget',{threadId:'thr_coord',targetId:'thr_task'});expect(sdk.toPluginPanel).not.toHaveBeenCalled();}finally{hook.unmount();}
  });
  it('starts both fresh guard reads before either settles and skips state for a known project',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');
    const replies=new Map<string,(value:unknown)=>void>();
    sdk.rpcCall.mockImplementation((method:string)=>new Promise(resolve=>replies.set(method,resolve)));
    const hook=renderHook(()=>useNativeChatOpen());
    try {
      act(()=>hook.result.current.task('proj_two','thr_coord','thr_task'));
      expect([...replies.keys()]).toEqual(['project','cardTarget']);
      await act(async()=>{replies.get('cardTarget')!('ready');});
      expect(sdk.toThread).not.toHaveBeenCalled();
      await act(async()=>{replies.get('project')!({id:'proj_two',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord'});});
      expect(sdk.toThread).toHaveBeenCalledWith('thr_task',{split:false});
    } finally {hook.unmount();}
  });
  it('retries a failed pending project warm freshly before navigating',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');let fail!:(reason:Error)=>void;
    const project={id:'proj_two',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord'};
    sdk.rpcCall.mockImplementationOnce(()=>new Promise((_,reject)=>{fail=reject;})).mockResolvedValueOnce(project);
    const error=vi.fn();const hook=renderHook(()=>useNativeChatOpen());
    try {
      act(()=>hook.result.current.warmProject('proj_two','thr_coord'));
      act(()=>hook.result.current.project('proj_two','thr_coord',false,error));
      expect(sdk.toThread).not.toHaveBeenCalled();
      await act(async()=>fail(Error('warm failed')));
      await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_coord',{split:false}));
      expect(sdk.rpcCall.mock.calls.map(([method])=>method)).toEqual(['project','project']);
      expect(error).not.toHaveBeenCalled();
    } finally {hook.unmount();}
  });
  it('reports an unavailable task without navigation',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?{id:'proj_two',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:'missing');const error=vi.fn();const hook=renderHook(()=>useNativeChatOpen());
    try{act(()=>hook.result.current.task('proj_two','thr_coord','thr_task',false,error));await waitFor(()=>expect(error).toHaveBeenCalledOnce());expect(sdk.toThread).not.toHaveBeenCalled();}finally{hook.unmount();}
  });
  it('does not open after the consumer unmounts',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');let finish!:(x:unknown)=>void;sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));const hook=renderHook(()=>useNativeChatOpen());
    act(()=>hook.result.current.task('proj_two','thr_coord','thr_task',false,vi.fn()));hook.unmount();await act(async()=>finish({id:'proj_two',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}));expect(sdk.toThread).not.toHaveBeenCalled();
  });
  it('opens only the latest overlapping activation',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');const replies:((x:unknown)=>void)[]=[];sdk.rpcCall.mockImplementation((method:string)=>method==='project'?new Promise(resolve=>replies.push(resolve)):Promise.resolve('ready'));const hook=renderHook(()=>useNativeChatOpen());
    try{act(()=>{hook.result.current.task('proj_two','thr_coord','thr_first',false,vi.fn());hook.result.current.task('proj_two','thr_coord','thr_second',false,vi.fn());});const project={id:'proj_two',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false};await act(async()=>{replies[1]!(project);replies[0]!(project);});await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledTimes(1));expect(sdk.toThread).toHaveBeenCalledWith('thr_second',{split:false});}finally{hook.unmount();}
  });
  it('reports a navigation failure',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');sdk.toThread.mockImplementationOnce(()=>{throw Error('navigation failed');});const error=vi.fn();const hook=renderHook(()=>useNativeChatOpen());
    try{act(()=>hook.result.current.task('proj_two','thr_coord','thr_task',false,error));await waitFor(()=>expect(error).toHaveBeenCalledOnce());}finally{hook.unmount();}
  });
  it('uses native split for modified activation',async()=>{
    const {useNativeChatOpen}=await import('./bb-adapter-app');const hook=renderHook(()=>useNativeChatOpen());
    try{act(()=>hook.result.current.task('proj_two','thr_coord','thr_task',true,vi.fn()));await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_task',{split:true}));}finally{hook.unmount();}
  });
});

it('keeps an instruction draft after the server rejects a stale save',async()=>{
  const {ProjectsPage}=await import('./app/Shell');const {fireEvent}=await import('@testing-library/react');
  sdk.rpcCall.mockImplementation(async(method:string,input:any)=>{
    if(method==='project')return {id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_current',coordinatorStatus:'ready',transition:false,presentation:{version:1,icon:'Folder',color:'stone'},presentationVersion:'absent'};
    if(method==='brainContext')return {text:input.kind==='goal'?'A goal':'Original',version:'first'};
    if(method==='brainSave')throw new Error('Instructions changed on disk. Reload saved version before saving.');
    throw new Error(`Unexpected ${method}`);
  });
  const {adapter}=makeAdapter(makeWorld());
  const view=render(withAdapter(adapter,createElement(ProjectsPage,{subPath:'p/proj_one/context/instructions'})));
  try{
    await screen.findByText('Original');
      fireEvent.change(screen.getByRole('textbox',{name:'Instructions'}),{target:{value:'Draft'}});
    fireEvent.click(screen.getByRole('button',{name:'Save'}));
    await screen.findByText(/changed on disk/i);
    expect((screen.getByRole('textbox',{name:'Instructions'}) as HTMLTextAreaElement).value).toBe('Draft');
    sdk.rpcCall.mockImplementation(async(method:string)=>{if(method==='brainContext')throw new Error('Read unavailable');throw new Error('Unexpected call');});
    fireEvent.click(screen.getByRole('button',{name:'Reload'}));
    await screen.findByText('Could not read instructions.md.');
    expect((screen.getByRole('textbox',{name:'Instructions'}) as HTMLTextAreaElement).value).toBe('Draft');
  }finally{view.unmount();}
});

it('does not navigate or discard a creation receipt when the response arrives after leaving the form',async()=>{
  const {NewProject}=await import('./app/ShellForms');const {fireEvent}=await import('@testing-library/react');
  sessionStorage.removeItem('wprojects-creation-draft');sessionStorage.removeItem('wprojects-creation-request');
  const before=sdk.client;sdk.client={hosts:{list:async()=>[{id:'host_test',name:'Test'}]}};sdk.toPluginPanel.mockClear();
  let finish!:(value:any)=>void;sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const view=render(createElement(NewProject));
  try{await act(async()=>{await Promise.resolve();});fireEvent.change(screen.getByLabelText('Name'),{target:{value:'One'}});fireEvent.change(screen.getByLabelText('Machine'),{target:{value:'host_test'}});fireEvent.change(screen.getByLabelText('Local source'),{target:{value:'/source'}});fireEvent.submit(screen.getByRole('button',{name:'Create project'}).closest('form')!);
    const receipt=sessionStorage.getItem('wprojects-creation-request');view.unmount();await act(async()=>{finish({id:'proj_created'});});
    expect(sdk.toPluginPanel).not.toHaveBeenCalled();expect(sessionStorage.getItem('wprojects-creation-request')).toBe(receipt);
  }finally{view.unmount();sdk.client=before;sessionStorage.removeItem('wprojects-creation-draft');sessionStorage.removeItem('wprojects-creation-request');}
});
it('does not navigate after leaving an existing-project setup request',async()=>{
  const {ProjectsPage}=await import('./app/Shell');const {fireEvent}=await import('@testing-library/react');sdk.toPluginPanel.mockClear();
  let finish!:(value:any)=>void;sdk.rpcCall.mockImplementation((method:string)=>method==='roster'?Promise.resolve({projects:[{id:'proj_one',name:'One',enabled:false,coordinatorStatus:'none',presentation:{version:1,icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:[]}}):new Promise(resolve=>{finish=resolve;}));
  const view=render(createElement(ProjectsPage,{subPath:''}));try{await act(async()=>{await Promise.resolve();});fireEvent.click(screen.getByRole('button',{name:'Use existing project'}));fireEvent.click(screen.getByRole('button',{name:/One/}));fireEvent.click(screen.getByRole('button',{name:'Use this project'}));view.unmount();await act(async()=>{finish({id:'proj_one'});});expect(sdk.toPluginPanel).not.toHaveBeenCalled();}finally{view.unmount();}
});
it('does not steal focus or run identity callbacks when Save completes after dismissal',async()=>{
  vi.stubGlobal('ResizeObserver',class {observe(){} unobserve(){} disconnect(){}});
  const {IdentityEditor}=await import('./app/ShellForms');const {fireEvent}=await import('@testing-library/react');const proto=HTMLElement.prototype as any;const show=proto.showPopover,hide=proto.hidePopover;proto.showPopover=()=>{};proto.hidePopover=()=>{};
  const invoker=document.createElement('button');document.body.append(invoker);invoker.focus();let finish!:(value:any)=>void;sdk.rpcCall.mockImplementation((method:string)=>method==='appearanceRead'?Promise.resolve({records:{'project:proj_one':{version:2,revision:'absent',visual:{kind:'default'},color:'stone'}},errors:[]}):new Promise(resolve=>{finish=resolve;}));const saved=vi.fn(async()=>{}),closed=vi.fn();
  const view=render(createElement(IdentityEditor,{project:{id:'proj_one',name:'One',presentation:{version:1,icon:'Folder',color:'stone'},presentationVersion:'absent'} as any,onSaved:saved,onClose:closed}));const typing=document.createElement('input');document.body.append(typing);
  try{await act(async()=>{await Promise.resolve();});fireEvent.click(screen.getByRole('button',{name:'rose'}));await act(async()=>{await new Promise(r=>setTimeout(r,320));});view.unmount();typing.focus();await act(async()=>{finish({});});expect(saved).not.toHaveBeenCalled();expect(closed).not.toHaveBeenCalled();expect(document.activeElement).toBe(typing);}finally{view.unmount();invoker.remove();typing.remove();proto.showPopover=show;proto.hidePopover=hide;}
});
it('ignores refresh callbacks from an earlier project key',async()=>{
  const {useShellData}=await import('./bb-adapter-app');sdk.rpcCall.mockClear();sdk.rpcCall.mockImplementation(async(_method:string,input:any)=>({id:input.projectId}));
  const view=renderHook(({projectId})=>useShellData('project',{projectId}),{initialProps:{projectId:'proj_one'}});
  try{await act(async()=>{await Promise.resolve();});const old=view.result.current.refresh;view.rerender({projectId:'proj_two'});await act(async()=>{await Promise.resolve();});const count=sdk.rpcCall.mock.calls.length;await act(async()=>{await old();});expect(sdk.rpcCall).toHaveBeenCalledTimes(count);expect(view.result.current.data?.id).toBe('proj_two');}finally{view.unmount();}
});

it('requests archived lifecycle and retains its archived timestamp',()=>{
  sdk.sidebarHook.mockClear();
  sdk.sidebar={status:'ready',threads:[{id:'thr_arch',projectId:'proj_one',parentThreadId:'thr_coord',displayTitle:'Archived',status:'idle',activity:{backgroundCommands:0},isArchived:true,archivedAt:123}],experimental_archived:{status:'ready',hasNextPage:false,isFetchingNextPage:false,isFetchNextPageError:false,fetchNextPage:vi.fn()}};
  sdk.client={threads:{defaultExecutionOptions:vi.fn(async()=>null),getPluginMetadata:vi.fn(async()=>({}))}};
  const {result,unmount}=renderHook(()=>appAdapter.useProjectThreads('thr_coord',true));
  expect(sdk.sidebarHook).toHaveBeenCalledWith({experimental_lifecycles:['active','archived']});
  expect(result.current.threads[0]?.archivedAt).toBe(123);
  unmount();sdk.sidebar={status:'ready',threads:[]};
});

it('loads additional archive pages while preserving active results',async()=>{
  const fetchNextPage=vi.fn(async()=>undefined);
  const archive={status:'ready',hasNextPage:true,isFetchingNextPage:false,isFetchNextPageError:false,fetchNextPage};
  sdk.sidebar={status:'ready',threads:[{id:'thr_live',projectId:'proj_one',parentThreadId:'thr_coord',displayTitle:'Live',status:'idle',activity:{backgroundCommands:0},archivedAt:null}],experimental_archived:archive};
  sdk.client={threads:{defaultExecutionOptions:vi.fn(async()=>null),getPluginMetadata:vi.fn(async()=>({}))}};
  const {result,rerender,unmount}=renderHook(()=>appAdapter.useProjectThreads('thr_coord',true));
  await waitFor(()=>expect(fetchNextPage).toHaveBeenCalledTimes(1));
  expect(result.current.threads[0]?.id).toBe('thr_live');expect(result.current.archive?.status).toBe('loading');
  archive.hasNextPage=false;rerender();expect(result.current.archive?.status).toBe('ready');
  unmount();sdk.sidebar={status:'ready',threads:[]};
});

it('guards project chat before validating and ignores a stale async target', async () => {
  const {useNativeChatOpen} = await import('./bb-adapter-app');
  const {setNavigationDirty, keepEditing, discardAndNavigate, guardNavigation} = await import('./app/navigation-guard');
  let finish!:(value:any)=>void;
  sdk.rpcCall.mockReset().mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  sdk.toThread.mockClear();
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    setNavigationDirty(true);
    act(()=>hook.result.current.project('proj_one','thr_coord'));
    expect(sdk.rpcCall).not.toHaveBeenCalled();
    act(()=>keepEditing());
    expect(sdk.toThread).not.toHaveBeenCalled();
    act(()=>hook.result.current.project('proj_one','thr_coord'));
    act(()=>discardAndNavigate());
    expect(sdk.rpcCall).toHaveBeenCalledWith('project',{projectId:'proj_one'});
    act(()=>guardNavigation(()=>{}));
    await act(async()=>finish({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}));
    expect(sdk.toThread).not.toHaveBeenCalled();
  } finally {setNavigationDirty(false);hook.unmount();}
});

it('opens a plain chat without managed authority checks', async () => {
  const {useNativeChatOpen} = await import('./bb-adapter-app');
  sdk.rpcCall.mockReset();sdk.toThread.mockClear();
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>hook.result.current.plain('thr_plain',true));
    expect(sdk.rpcCall).not.toHaveBeenCalled();
    expect(sdk.toThread).toHaveBeenCalledWith('thr_plain',{split:true});
  } finally {hook.unmount();}
});

it('opens only the current enabled coordinator and reports stale identity', async () => {
  const {useNativeChatOpen} = await import('./bb-adapter-app');
  const onError=vi.fn();sdk.toThread.mockClear();sdk.rpcCall.mockReset();
  sdk.rpcCall.mockResolvedValueOnce({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_replaced',transition:false});
  sdk.rpcCall.mockResolvedValueOnce({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false});
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>hook.result.current.project('proj_one','thr_coord',false,onError));
    await waitFor(()=>expect(onError).toHaveBeenCalledOnce());
    expect(sdk.toThread).not.toHaveBeenCalled();
    act(()=>hook.result.current.project('proj_one','thr_coord',true,onError));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_coord',{split:true}));
  } finally {hook.unmount();}
});

it('does not navigate when a new draft is edited during coordinator validation', async () => {
  const {useNativeChatOpen} = await import('./bb-adapter-app');
  const {setNavigationDirty} = await import('./app/navigation-guard');
  let finish!:(value:any)=>void;
  sdk.rpcCall.mockReset().mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));sdk.toThread.mockClear();
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>hook.result.current.project('proj_one','thr_coord'));
    act(()=>setNavigationDirty(true));
    await act(async()=>finish({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}));
    expect(sdk.toThread).not.toHaveBeenCalled();
  } finally {setNavigationDirty(false);hook.unmount();}
});

it('does not redirect a host navigation that occurs while a project read is pending', async () => {
  const {useNativeChatOpen} = await import('./bb-adapter-app');
  let finish!:(value:any)=>void;
  sdk.rpcCall.mockReset().mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));sdk.toThread.mockClear();
  const before=window.location.href;
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>hook.result.current.project('proj_one','thr_coord'));
    history.pushState({},'', '/another-host-view');
    await act(async()=>finish({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}));
    expect(sdk.toThread).not.toHaveBeenCalled();
  } finally {history.replaceState({},'',before);hook.unmount();}
});

it('closes the phone drawer only after a guarded native chat opens', async () => {
  const {useNativeChatOpen} = await import('./bb-adapter-app');
  const {setNavigationDirty, keepEditing, discardAndNavigate} = await import('./app/navigation-guard');
  const onNavigate=vi.fn();sdk.toThread.mockClear();sdk.rpcCall.mockResolvedValue({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false});
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    setNavigationDirty(true);act(()=>hook.result.current.project('proj_one','thr_coord',false,undefined,onNavigate));
    act(()=>keepEditing());expect(onNavigate).not.toHaveBeenCalled();expect(sdk.toThread).not.toHaveBeenCalled();
    act(()=>hook.result.current.project('proj_one','thr_coord',false,undefined,onNavigate));act(()=>discardAndNavigate());
    await waitFor(()=>expect(onNavigate).toHaveBeenCalledOnce());expect(sdk.toThread).toHaveBeenCalledWith('thr_coord',{split:false});
    onNavigate.mockClear();act(()=>hook.result.current.plain('thr_plain',false,onNavigate));expect(onNavigate).toHaveBeenCalledOnce();
  } finally {setNavigationDirty(false);hook.unmount();}
});

it('exposes known coordinator IDs without hiding ordinary chats when metadata is unavailable',async()=>{
  const before=sdk.client;
  const row=(id:string)=>({id,projectId:'proj_a',parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
  sdk.sidebar={status:'ready',threads:[row('old-coordinator'),row('ordinary')]};
  sdk.rpcCall.mockResolvedValue({id:'proj_a',enabled:false,coordinatorId:'old-coordinator',coordinatorStatus:'none'});
  const view=renderHook(()=>useSidebarChats());
  try {await waitFor(()=>expect(view.result.current.coordinatorIds).toEqual(['old-coordinator']));}
  finally {view.unmount();sdk.client=before;sdk.sidebar={status:'ready',threads:[]};}
});

it('validates a managed task against the current project and ancestry before native opening', async () => {
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const onError=vi.fn(); sdk.toThread.mockClear(); sdk.rpcCall.mockReset();
  sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'
    ? {id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}
    : method==='cardTarget' ? 'ready' : Promise.reject(new Error('unexpected RPC')));
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',true,onError));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_child',{split:true}));
    expect(sdk.rpcCall).toHaveBeenCalledWith('cardTarget',{threadId:'thr_coord',targetId:'thr_child'});
    expect(onError).not.toHaveBeenCalled();
  } finally {hook.unmount();}
});

it.each(['foreign','missing','malformed'])('refuses %s membership without opening a native task',async membership=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const onError=vi.fn();sdk.toThread.mockClear();sdk.rpcCall.mockReset().mockImplementation(async(method:string)=>method==='project'?{id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:membership);
  const hook=renderHook(()=>useNativeChatOpen());
  try {act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,onError));await waitFor(()=>expect(onError).toHaveBeenCalledOnce());expect(sdk.toThread).not.toHaveBeenCalled();} finally {hook.unmount();}
});

it('guards task navigation before any read and ignores a stale membership result',async()=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const {setNavigationDirty,keepEditing,discardAndNavigate,guardNavigation}=await import('./app/navigation-guard');
  let finish!:(value:unknown)=>void;
  sdk.toThread.mockClear();sdk.rpcCall.mockReset().mockImplementation((method:string)=>method==='project'?Promise.resolve({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}):new Promise(resolve=>{finish=resolve;}));
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    setNavigationDirty(true);act(()=>hook.result.current.task('proj_one','thr_coord','thr_child'));expect(sdk.rpcCall).not.toHaveBeenCalled();act(()=>keepEditing());expect(sdk.toThread).not.toHaveBeenCalled();
    act(()=>hook.result.current.task('proj_one','thr_coord','thr_child'));act(()=>discardAndNavigate());
    await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('cardTarget',{threadId:'thr_coord',targetId:'thr_child'}));
    act(()=>guardNavigation(()=>{}));await act(async()=>finish('ready'));expect(sdk.toThread).not.toHaveBeenCalled();
  } finally {setNavigationDirty(false);hook.unmount();}
});

it('rejects a replaced coordinator even when membership is checked concurrently',async()=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');const onError=vi.fn();
  sdk.toThread.mockClear();sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_new',transition:false});
  const hook=renderHook(()=>useNativeChatOpen());
  try {act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,onError));await waitFor(()=>expect(onError).toHaveBeenCalledOnce());expect(sdk.rpcCall.mock.calls.map(([method])=>method)).toEqual(['project','cardTarget']);expect(sdk.toThread).not.toHaveBeenCalled();} finally {hook.unmount();}
});

it('opens a native conversation without replacing the Board or waiting for membership',()=>{
  sdk.toThread.mockClear();sdk.openActionTab.mockReset().mockReturnValue(true);sdk.rpcCall.mockReset().mockReturnValue(new Promise(()=>{}));
  const hook=renderHook(()=>appAdapter.useOpenThread('thr_coord'));
  try {
    act(()=>{hook.result.current('thr_child',{target:'panel'});hook.result.current('thr_child',{target:'panel'});});
    expect(sdk.openActionTab).not.toHaveBeenCalled();
    expect(sdk.rpcCall).not.toHaveBeenCalled();
    expect(sdk.toThread).toHaveBeenCalledTimes(2);
  } finally {hook.unmount();}
});
it('Back selects the fixed Threads tab synchronously without navigating or fetching',async()=>{
  const {useBackToThreads}=await import('./bb-adapter-app');
  sdk.openTab.mockClear();sdk.toThread.mockClear();sdk.rpcCall.mockClear();
  const hook=renderHook(()=>useBackToThreads());
  try {act(()=>hook.result.current());expect(sdk.openTab).toHaveBeenCalledWith({tab:{id:'overview',context:{kind:'thread'},availability:'fixed'}});expect(sdk.toThread).not.toHaveBeenCalled();expect(sdk.rpcCall).not.toHaveBeenCalled();}finally{hook.unmount();}
});
it('keeps a verified chat mounted while refreshing access',async()=>{
  const {useChildAccess}=await import('./bb-adapter-app');
  let finish!:(v:string)=>void;
  sdk.rpcCall.mockReset().mockResolvedValueOnce('ready').mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const hook=renderHook(()=>useChildAccess('thr_coord','thr_child'));
  try {
    await waitFor(()=>expect(hook.result.current.status).toBe('ready'));
    act(()=>{void hook.result.current.refresh();});expect(hook.result.current.status).toBe('ready');
    await act(async()=>finish('foreign'));expect(hook.result.current.status).toBe('foreign');
  }finally{hook.unmount();}
});
it('uses only the narrow access read and rejects stale access replies',async()=>{
  const {useChildAccess}=await import('./bb-adapter-app');
  const replies:((v:string)=>void)[]=[];sdk.rpcCall.mockReset().mockImplementation(()=>new Promise(resolve=>replies.push(resolve)));
  const hook=renderHook(({id})=>useChildAccess('thr_coord',id),{initialProps:{id:'thr_child'}});
  try {
    expect(hook.result.current.status).toBe('loading');hook.rerender({id:'thr_other'});
    await act(async()=>replies[0]!('ready'));expect(hook.result.current.status).toBe('loading');
    await act(async()=>replies[1]!('foreign'));expect(hook.result.current.status).toBe('foreign');
    expect(sdk.rpcCall.mock.calls.map(c=>c[0])).toEqual(['childAccess','childAccess']);
  }finally{hook.unmount();}
});

it.each([
  ['mismatched project', {id:'proj_other'}],
  ['disabled project', {enabled:false}],
  ['not-ready coordinator', {coordinatorStatus:'loading'}],
  ['transitioning project', {transition:true}],
])('refuses a managed task for %s with concurrent membership', async (_label, override) => {
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const onError=vi.fn();sdk.toThread.mockClear();sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false,...override});
  const hook=renderHook(()=>useNativeChatOpen());
  try {act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,onError));await waitFor(()=>expect(onError).toHaveBeenCalledOnce());expect(sdk.rpcCall.mock.calls.map(([method])=>method)).toEqual(['project','cardTarget']);expect(sdk.toThread).not.toHaveBeenCalled();} finally {hook.unmount();}
});

it('keeps task open callbacks stable across rerenders', () => {
  const hook=renderHook(()=>appAdapter.useOpenThread('thr_coord'));
  try { const previous=hook.result.current; hook.rerender(); expect(hook.result.current).toBe(previous); } finally { hook.unmount(); }
});

it('opens a validated child in the panel without navigating and reports a refused open', async () => {
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  sdk.toThread.mockClear(); sdk.openActionTab.mockReset().mockReturnValue(false);
  sdk.rpcCall.mockReset().mockImplementation(async(method:string)=>method==='project'?{id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:'ready');
  const onError=vi.fn(); const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,onError,undefined,{mode:'panel'}));
    await waitFor(()=>expect(onError).toHaveBeenCalledOnce());
    expect(sdk.openActionTab).toHaveBeenCalledOnce();
    expect(sdk.openActionTab).toHaveBeenCalledWith(expect.objectContaining({tab:expect.objectContaining({id:'child'}),params:{threadId:'thr_child'}}));
    expect(sdk.toThread).not.toHaveBeenCalled();
  } finally {hook.unmount();}
});

it('keys panel tabs by full params and never navigates',async()=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  sdk.toThread.mockClear(); sdk.openActionTab.mockReset().mockReturnValue(true);
  sdk.rpcCall.mockReset().mockImplementation(async(method:string)=>method==='project'?{id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:'ready');
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    for (const [id,turn] of [['thr_child',undefined],['thr_child',4],['thr_child',4],['thr_other',undefined]] as const) {
      act(()=>hook.result.current.task('proj_one','thr_coord',id,false,undefined,undefined,{mode:'panel',turn}));
      await waitFor(()=>expect(sdk.openActionTab.mock.calls.length).toBeGreaterThan(0));
      await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
    }
    const params=sdk.openActionTab.mock.calls.map((call:any[])=>call[0].params);
    expect(params).toEqual([{threadId:'thr_child'},{threadId:'thr_child',turn:4},{threadId:'thr_child',turn:4},{threadId:'thr_other'}]);
    expect(sdk.toThread).not.toHaveBeenCalled();
  } finally {hook.unmount();}
});

it('guards panel opening for unsaved drafts and rejects foreign or disabled targets',async()=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const {setNavigationDirty,keepEditing,discardAndNavigate}=await import('./app/navigation-guard');
  sdk.openActionTab.mockReset().mockReturnValue(true);sdk.rpcCall.mockReset().mockImplementation(async(method:string)=>method==='project'?{id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:'ready');
  const hook=renderHook(()=>useNativeChatOpen());const error=vi.fn();
  try {
    setNavigationDirty(true);act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,error,undefined,{mode:'panel'}));expect(sdk.rpcCall).not.toHaveBeenCalled();act(()=>keepEditing());expect(sdk.openActionTab).not.toHaveBeenCalled();
    act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,error,undefined,{mode:'panel'}));act(()=>discardAndNavigate());await waitFor(()=>expect(sdk.openActionTab).toHaveBeenCalledOnce());
    sdk.openActionTab.mockClear();sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?{id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}:'foreign');
    act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,error,undefined,{mode:'panel'}));await waitFor(()=>expect(error).toHaveBeenCalledOnce());expect(sdk.openActionTab).not.toHaveBeenCalled();
    sdk.rpcCall.mockResolvedValue({id:'proj_one',enabled:false,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false});
    act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,error,undefined,{mode:'panel'}));await waitFor(()=>expect(error).toHaveBeenCalledTimes(2));expect(sdk.openActionTab).not.toHaveBeenCalled();
  } finally {setNavigationDirty(false);hook.unmount();}
});

it('does not open a panel after membership validation becomes stale',async()=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const {guardNavigation}=await import('./app/navigation-guard');
  let finish!:(value:unknown)=>void;
  sdk.openActionTab.mockReset().mockReturnValue(true);
  sdk.rpcCall.mockReset().mockImplementation((method:string)=>method==='project'?Promise.resolve({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false}):new Promise(resolve=>{finish=resolve;}));
  const hook=renderHook(()=>useNativeChatOpen());
  try {act(()=>hook.result.current.task('proj_one','thr_coord','thr_child',false,undefined,undefined,{mode:'panel'}));await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('cardTarget',{threadId:'thr_coord',targetId:'thr_child'}));act(()=>guardNavigation(()=>{}));await act(async()=>finish('ready'));expect(sdk.openActionTab).not.toHaveBeenCalled();} finally {hook.unmount();}
});

it('replaces the legacy entry only after validating a coordinator before opening it', async () => {
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  const onError=vi.fn(); sdk.toPluginPanel.mockClear();sdk.toThread.mockClear();
  sdk.rpcCall.mockReset().mockResolvedValueOnce({id:'proj_one',enabled:false,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false})
    .mockResolvedValueOnce({id:'proj_one',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',transition:false});
  const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>(hook.result.current.project as any)('proj_one','thr_coord',false,onError,undefined,{replaceLegacy:true}));
    await waitFor(()=>expect(onError).toHaveBeenCalledOnce());
    expect(sdk.toPluginPanel).not.toHaveBeenCalled();expect(sdk.toThread).not.toHaveBeenCalled();
    act(()=>(hook.result.current.project as any)('proj_one','thr_coord',false,onError,undefined,{replaceLegacy:true}));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledOnce());
    expect(sdk.toPluginPanel).toHaveBeenCalledWith('projects',{subPath:'',replace:true});
    expect(sdk.toPluginPanel.mock.invocationCallOrder[0]).toBeLessThan(sdk.toThread.mock.invocationCallOrder[0]!);
  } finally {hook.unmount();}
});

it('validates a legacy root against the current project and root list before replacing history', async () => {
  const {useNativeChatOpen}=await import('./bb-adapter-app');
  sdk.toPluginPanel.mockClear();sdk.toThread.mockClear();
  sdk.sidebar={status:'ready',threads:[{id:'thr_root',projectId:'proj_one',parentThreadId:null,isHidden:false}]};
  sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_one',enabled:true,transition:false});
  const onError=vi.fn();const hook=renderHook(()=>useNativeChatOpen());
  try {
    act(()=>(hook.result.current as any).legacyRoot('proj_one','thr_foreign',onError));
    await waitFor(()=>expect(onError).toHaveBeenCalledOnce());
    expect(sdk.toPluginPanel).not.toHaveBeenCalled();expect(sdk.toThread).not.toHaveBeenCalled();
    act(()=>(hook.result.current as any).legacyRoot('proj_one','thr_root',onError));
    await waitFor(()=>expect(sdk.toThread).toHaveBeenCalledWith('thr_root',{split:false}));
    expect(sdk.toPluginPanel).toHaveBeenCalledWith('projects',{subPath:'',replace:true});
  } finally {hook.unmount();sdk.sidebar={status:'ready',threads:[]};}
});

it.each([{coordinatorStatus:'unavailable'},{coordinatorStatus:'ready',coordinatorId:'thr_root'}])('refuses a root link when the fresh project says %o',async project=>{
  const {useNativeChatOpen}=await import('./bb-adapter-app');sdk.toPluginPanel.mockClear();sdk.toThread.mockClear();sdk.sidebar={status:'ready',threads:[{id:'thr_root',projectId:'proj_one',parentThreadId:null,isHidden:false}]};sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_one',enabled:true,transition:false,...project});const error=vi.fn();const hook=renderHook(()=>useNativeChatOpen());
  try{act(()=>hook.result.current.legacyRoot('proj_one','thr_root',error));await waitFor(()=>expect(error).toHaveBeenCalledOnce());expect(sdk.toPluginPanel).not.toHaveBeenCalled();expect(sdk.toThread).not.toHaveBeenCalled();}finally{hook.unmount();sdk.sidebar={status:'ready',threads:[]};}
});

it('exposes no retired usage adapter members', () => {
  for (const key of ['useThreadUsage','useAccountUsage','useBurnUsage','useBurnCosts','usePoolUsage','BurnHistory']) expect(appAdapter).not.toHaveProperty(key);
});

it('batches visible execution details and reuses them on reopen', async () => {
  sdk.rpcCall.mockReset();
  const ids=Array.from({length:84},(_,i)=>`thr_batch${i}`);
  sdk.rpcCall.mockResolvedValue({details:Object.fromEntries(ids.map(id=>[id,{model:'m',effort:'high'}]))});
  const first=renderHook(()=>appAdapter.useThreadDetails(ids));
  await waitFor(()=>expect(first.result.current.thr_batch0?.model).toBe('m'));
  expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='threadDetails')).toHaveLength(1);
  first.unmount();
  const second=renderHook(()=>appAdapter.useThreadDetails(ids));
  expect(second.result.current.thr_batch0?.model).toBe('m');
  await act(async()=>{await Promise.resolve();});
  expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='threadDetails')).toHaveLength(1);
  await act(async()=>{sdk.realtime?.(); await Promise.resolve();});
  expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='threadDetails')).toHaveLength(2);
  second.unmount();
});

it('shows cached marks immediately on reopen but requires strict revalidation', async () => {
  sdk.rpcCall.mockReset();
  const gate={threadId:'thr_cachemark',projectId:'proj_a',coordinatorId:'thr_root',resolved:false,pending:false};
  sdk.rpcCall.mockResolvedValue({gates:{thr_cachemark:gate},errors:[]});
  const first=renderHook(()=>appAdapter.useResolved(['thr_cachemark']));
  await waitFor(()=>expect(first.result.current.verified?.thr_cachemark).toBe(true));
  first.unmount();
  let complete!: (value:unknown)=>void;
  sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
  const normal=renderHook(()=>appAdapter.useResolved(['thr_cachemark']));
  expect(normal.result.current.verified?.thr_cachemark).toBe(true);
  const strict=renderHook(()=>appAdapter.useResolved(['thr_cachemark'],true));
  expect(strict.result.current.verified?.thr_cachemark).toBe(false);
  await waitFor(()=>expect(complete).toBeTypeOf('function'));
  await act(async()=>{complete({gates:{thr_cachemark:gate},errors:[]});});
  // Complete strict mode’s second fresh read so it cannot leak into the next test.
  await act(async()=>{complete({gates:{thr_cachemark:gate},errors:[]});});
  normal.unmount(); strict.unmount();
});

it('retains the second draft when saving both fields partially succeeds', async()=>{
  const {ProjectsPage}=await import('./app/Shell');
  let goal={text:'Old goal',version:'g1'};
  sdk.rpcCall.mockImplementation(async(method:string,input:any)=>{
    if(method==='project')return {id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_current',coordinatorStatus:'ready',transition:false,presentation:{version:1,icon:'Folder',color:'stone'},presentationVersion:'absent'};
    if(method==='brainContext')return input.kind==='goal'?goal:{text:'Old instructions',version:'i1'};
    if(method==='goalSave'){goal={text:input.text,version:'g2'};return goal;}
    if(method==='brainSave')throw new Error('changed on disk');
    throw new Error(`Unexpected ${method}`);
  });
  const {adapter}=makeAdapter(makeWorld());
  const view=render(withAdapter(adapter,createElement(ProjectsPage,{subPath:'p/proj_one/context/instructions'})));
  try {
    await screen.findByDisplayValue('Old goal');
    fireEvent.change(screen.getByRole('textbox',{name:'Goal'}),{target:{value:'New goal'}});
    fireEvent.change(screen.getByRole('textbox',{name:'Instructions'}),{target:{value:'New instructions'}});
    fireEvent.click(screen.getByRole('button',{name:'Save'}));
    await screen.findByText(/Changed on disk/);
    expect((screen.getByRole('textbox',{name:'Goal'}) as HTMLTextAreaElement).value).toBe('New goal');
    expect((screen.getByRole('textbox',{name:'Instructions'}) as HTMLTextAreaElement).value).toBe('New instructions');
    expect(screen.getByText('Unsaved changes in Instructions')).toBeTruthy();
    expect((screen.getByRole('button',{name:'Save'}) as HTMLButtonElement).disabled).toBe(true);
  } finally {view.unmount();}
});

it('seeds presentation from roster before first header paint while controls are pending', async()=>{
  const {useProjectPresentation}=await import('./bb-adapter-app');
  const {projectPresentation}=await import('./app/project-presentation');
  const project={id:'proj_paint',name:'Paint',enabled:true,coordinatorId:'thr_paint',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'one'} as const;
  sdk.sidebar.threads=[{id:'thr_paint',projectId:'proj_paint',parentThreadId:null,status:'idle',updatedAt:1,activity:{backgroundCommands:[]}}];
  sdk.rpcCall.mockImplementation(async(method:string)=>method==='roster'?{projects:[project],preferences:{version:0,pinned:[],order:[]}}:new Promise(()=>{}));
  const rpc=renderHook(()=>useShellRpc());
  await act(async()=>{await rpc.result.current('roster',{});});
  const header=renderHook(()=>({header:useThreadsHeader('thr_paint','proj_paint'),presentation:useProjectPresentation('proj_paint')}));
  expect(header.result.current.header.visible).toBe(true);
  expect(header.result.current.header.accentVisible).toBe(true);
  expect(header.result.current.presentation?.presentation.color).toBe('rose');
  act(()=>projectPresentation.seed({...project,presentation:{...project.presentation,color:'teal'},presentationVersion:'two'}));
  expect(header.result.current.presentation?.presentation.color).toBe('teal');
  const other=renderHook(()=>useProjectPresentation('proj_otherpaint'));
  expect(other.result.current).toBeUndefined();
});

it('an old project poll cannot overwrite a successful presentation update in the shared accent view',async()=>{
  const {useProjectPresentation}=await import('./bb-adapter-app');
  const project={id:'proj_racecolor',name:'Race',enabled:true,coordinatorId:null,coordinatorStatus:'none',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'old'} as const;
  let oldReply!:(value:unknown)=>void;
  sdk.rpcCall.mockImplementation(async(method:string)=>method==='project'?new Promise(resolve=>{oldReply=resolve;}):{...project,presentation:{...project.presentation,color:'teal'},presentationVersion:'new'});
  const call=renderHook(()=>useShellRpc());
  const view=renderHook(()=>useProjectPresentation(project.id));
  let pending!:Promise<unknown>;
  act(()=>{pending=call.result.current('project',{projectId:project.id});});
  await act(async()=>{await call.result.current('presentation',{projectId:project.id,baseVersion:'old',value:{...project.presentation,color:'teal'}});});
  expect(view.result.current?.presentation.color).toBe('teal');
  await act(async()=>{oldReply(project);await pending;});
  expect(view.result.current?.presentation.color).toBe('teal');
  expect(view.result.current?.presentationVersion).toBe('new');
});

it.each(['before','after'])('keeps mounted project readers fresh when an old poll settles %s the post-write read',async order=>{
  const {useShellData,useProjectPresentation}=await import('./bb-adapter-app');
  const project={id:`proj_write${order}`,name:'Race',enabled:true,coordinatorId:null,coordinatorStatus:'none',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'old'} as const;
  const updated={...project,presentation:{...project.presentation,color:'teal' as const},presentationVersion:'new'};
  const other={...project,id:`proj_other${order}`};
  const replies:Array<(value:unknown)=>void>=[];
  sdk.rpcCall.mockReset().mockImplementation((method:string,input:any)=>{
    if(method==='presentation')return Promise.resolve(updated);
    if(method==='project' && input.projectId===other.id)return Promise.resolve(other);
    if(method==='project' && input.projectId===project.id)return new Promise(resolve=>{replies.push(resolve);});
    throw new Error(`Unexpected ${method}`);
  });
  const call=renderHook(()=>useShellRpc());
  const view=renderHook(()=>({shell:useShellData('project',{projectId:project.id}),accent:useProjectPresentation(project.id),other:useShellData('project',{projectId:other.id})}));
  await waitFor(()=>expect(replies).toHaveLength(1));
  await act(async()=>{await call.result.current('presentation',{projectId:project.id,baseVersion:'old',value:updated.presentation});});
  expect(replies).toHaveLength(2); // the real successful-write subscription dispatched a fresh read
  expect(view.result.current.accent?.presentation.color).toBe('teal');
  if(order==='before'){
    await act(async()=>{replies[0]!(project);});
    expect(view.result.current.shell.data).toBeUndefined();
  }
  await act(async()=>{replies[1]!(updated);});
  if(order==='after')await act(async()=>{replies[0]!(project);});
  expect(view.result.current.shell.data?.presentationVersion).toBe('new');
  expect(view.result.current.accent?.presentation.color).toBe('teal');
  expect(view.result.current.accent?.presentationVersion).toBe('new');
  expect(view.result.current.other.data?.id).toBe(other.id);
  const reopened=renderHook(()=>useShellData('project',{projectId:project.id}));
  await waitFor(()=>expect(reopened.result.current.data?.presentationVersion).toBe('new'));
  expect(replies).toHaveLength(2); // the old completion did not replace the broker's fresh cached entry
});

it('renders persisted statuses before RPC and refreshes changed marks',async()=>{
  const id='thr_persistedstatus';
  localStorage.setItem('wprojects:status:v1:proj_persisted',JSON.stringify({[id]:true}));
  sdk.context={projectId:'proj_persisted'};
  let finish!: (value:unknown)=>void;
  sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const view=renderHook(()=>appAdapter.useResolved([id]));
  expect(view.result.current.verified?.[id]).toBe(true);
  expect(view.result.current.marks[id]).toBe(true);
  const strict=renderHook(()=>appAdapter.useResolved([id],true));
  expect(strict.result.current.verified?.[id]).toBe(false);
  await waitFor(()=>expect(finish).toBeTypeOf('function'));
  await act(async()=>{finish({gates:{[id]:{resolved:false,projectId:'proj_persisted'}},errors:[]});});
  await waitFor(()=>expect(view.result.current.marks[id]).toBe(false));
  expect(JSON.parse(localStorage.getItem('wprojects:status:v1:proj_persisted')!)[id]).toBe(false);
  await act(async()=>{finish({gates:{[id]:{resolved:false,projectId:'proj_persisted'}},errors:[]});});
  view.unmount();strict.unmount();
});

it('retains known status on failed refresh, leaves unknown unavailable, and isolates another project', async()=>{
  const known='thr_failureknown',unknown='thr_failureunknown';
  localStorage.setItem('wprojects:status:v1:proj_failure',JSON.stringify({[known]:true}));
  sdk.context={projectId:'proj_failure'};
  sdk.rpcCall.mockRejectedValue(new Error('offline'));
  const view=renderHook(()=>appAdapter.useResolved([known,unknown]));
  await waitFor(()=>expect(view.result.current.status).toBe('error'));
  expect(view.result.current.verified?.[known]).toBe(true);
  expect(view.result.current.verified?.[unknown]).toBe(false);
  expect(view.result.current.unavailable).toContain(unknown);
  expect(view.result.current.marks[known]).toBe(true);
  view.unmount();
  sdk.context={projectId:'proj_otherfailure'};
  const other=renderHook(()=>appAdapter.useResolved([known]));
  expect(other.result.current.verified?.[known]).toBe(false);
  other.unmount();
});

it('paints a snapshot header and restored rows before any read, then revalidates without resetting rows',async()=>{
  const {projectPresentation}=await import('./app/project-presentation');
  const project={id:'proj_tierzero',name:'Tier zero',enabled:true,coordinatorId:'thr_tierzero',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'teal'},presentationVersion:'one'} as const;
  projectPresentation.seed(project);
  projectPresentation.seedThreads(project.id,project.coordinatorId,[makeThread({id:'thr_cachedrow',parentId:project.coordinatorId})]);
  sdk.context={projectId:project.id,threadId:project.coordinatorId};
  sdk.sidebar={status:'loading',threads:[{id:project.coordinatorId,projectId:project.id,parentThreadId:null,status:'idle',activity:{backgroundCommands:0}}]};
  sdk.rpcCall.mockReset();sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));
  const view=renderHook(()=>({header:useThreadsHeader(project.coordinatorId,project.id),rows:appAdapter.useProjectThreads(project.coordinatorId,false,true),state:appAdapter.useProjectState(project.coordinatorId,true)}));
  expect(view.result.current.header.visible).toBe(true);
  expect(view.result.current.rows.threads[0]?.id).toBe('thr_cachedrow');
  expect(view.result.current.rows.stale).toBe(true);
  expect(sdk.rpcCall).not.toHaveBeenCalled();
  await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalledWith('project',{projectId:project.id}));
  expect(sdk.rpcCall.mock.calls.some(([m])=>m==='projectState')).toBe(false);
  expect(view.result.current.rows.threads[0]?.id).toBe('thr_cachedrow');
  view.unmount();sdk.context={projectId:'proj_a',threadId:'thr_coord'};sdk.sidebar={status:'ready',threads:[]};
});

it('preserves the host error alongside cached rows instead of masking it as ready',async()=>{
 const {projectPresentation}=await import('./app/project-presentation');
 projectPresentation.seedThreads('proj_cacheerror','thr_cacheerror',[makeThread({id:'thr_retained'})]);
 sdk.context={projectId:'proj_cacheerror'};sdk.sidebar={status:'error',threads:[]};sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));
 const view=renderHook(()=>appAdapter.useProjectThreads('thr_cacheerror',false,true));
 expect(view.result.current).toMatchObject({status:'error',stale:true});
 expect(view.result.current.threads[0]?.id).toBe('thr_retained');
 view.unmount();sdk.context={projectId:'proj_a',threadId:'thr_coord'};sdk.sidebar={status:'ready',threads:[]};
});

it('makes the fixed Threads tab available with the cached header before identity RPC finishes',async()=>{
 const {projectPresentation}=await import('./app/project-presentation');
 projectPresentation.seed({id:'proj_fasttab',name:'Fast tab',enabled:true,coordinatorId:'thr_fasttab',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'teal'},presentationVersion:'one'});
 sdk.context={projectId:'proj_fasttab',threadId:'thr_fasttab'};sdk.sidebar={status:'ready',threads:[]};sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));
 const view=renderHook(()=>appAdapter.useIsCoordinatorThread('thr_fasttab'));
 expect(view.result.current).toBe(true);
 view.unmount();sdk.context={projectId:'proj_a',threadId:'thr_coord'};
});

describe('project icon chip',()=>{
  afterEach(cleanup);
  it.each(['green','stone'])('renders the shared outlined chip for %s',color=>{
    const {container}=render(createElement(ProjectIcon,{name:'Folder',color}));
    const chip=container.firstElementChild as HTMLElement;
    expect(chip.classList.contains('wp-accent-chip')).toBe(true);
    expect(chip.style.color).toBe(color==='stone'?'var(--ansi-8)':'color-mix(in srgb, var(--ansi-2) 80%, var(--ansi-8))');
    expect(chip.querySelector('svg')).not.toBeNull();
  });
});

describe('useChatMarks keeps resolved marks across list re-ordering (resolved-chats-stable-group)',()=>{
  const resolvedRead=(resolved:Record<string,number|null>)=>async(method:string)=>method==='chatMarks'?{resolved}:{};
  beforeEach(()=>resetChatMarksMemory());
  it('keeps a resolved mark and the sorted key when the list is re-ordered while the next read is pending (regression)',async()=>{
    sdk.rpcCall.mockImplementation(resolvedRead({thr_a:5}));
    let ids=['thr_a','thr_b'];
    const view=renderHook(()=>useChatMarks(ids));
    await waitFor(()=>expect(view.result.current.marks.thr_a).toBe(5));
    // Reading thr_b moves it to the top; its read stays pending.
    sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));
    ids=['thr_b','thr_a'];view.rerender();
    expect(view.result.current.marks.thr_a).toBe(5);
    expect(view.result.current.ready).toBe(true);
    ids=['thr_c','thr_b','thr_a'];view.rerender();
    expect(view.result.current.marks.thr_a).toBe(5);
    expect(view.result.current.ready).toBe(false);
  });
  it('asks for the newest 200 ids, not the first 200 by id, and sorts them for the key',async()=>{
    sdk.rpcCall.mockImplementation(resolvedRead({}));
    const ids=Array.from({length:250},(_,i)=>`thr_${String(249-i).padStart(3,'0')}`);   // newest first, descending ids
    renderHook(()=>useChatMarks(ids));
    await waitFor(()=>expect(sdk.rpcCall).toHaveBeenCalled());
    const asked=(sdk.rpcCall.mock.calls.find(c=>c[0]==='chatMarks') as any)[1].threadIds as string[];
    expect(asked).toHaveLength(200);
    expect(asked).toContain('thr_249');
    expect(asked).not.toContain('thr_000');
    expect(asked).toEqual([...asked].sort());
  });
  it('keeps known marks when a read fails and drops a mark the next success no longer lists',async()=>{
    sdk.rpcCall.mockImplementation(resolvedRead({thr_a:5}));
    const view=renderHook(()=>useChatMarks(['thr_a']));
    await waitFor(()=>expect(view.result.current.marks.thr_a).toBe(5));
    sdk.rpcCall.mockRejectedValue(new Error('offline'));
    await act(async()=>{await view.result.current.refresh();});
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.marks.thr_a).toBe(5);
    sdk.rpcCall.mockImplementation(resolvedRead({}));
    await act(async()=>{await view.result.current.refresh();});
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.marks.thr_a).toBeUndefined();
  });
  it('sends no new chatMarks request while one is in flight and re-reads once when it ends',async()=>{
    let release!:()=>void;
    sdk.rpcCall.mockImplementation((method:string)=>method==='chatMarks'?new Promise(done=>{release=()=>done({resolved:{thr_a:5}});}):Promise.resolve({}));
    const view=renderHook(()=>useChatMarks(['thr_a']));
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(c=>c[0]==='chatMarks')).toHaveLength(1));
    await act(async()=>{void view.result.current.refresh();void view.result.current.refresh();});
    expect(sdk.rpcCall.mock.calls.filter(c=>c[0]==='chatMarks')).toHaveLength(1);
    sdk.rpcCall.mockImplementation(resolvedRead({thr_a:5}));
    await act(async()=>{release();});
    await waitFor(()=>expect(sdk.rpcCall.mock.calls.filter(c=>c[0]==='chatMarks')).toHaveLength(2));
    await waitFor(()=>expect(view.result.current.marks.thr_a).toBe(5));
  });
  it('re-reads with the current id list when the list changed during a read',async()=>{
    const releases:Array<()=>void>=[];
    sdk.rpcCall.mockImplementation((method:string)=>method==='chatMarks'?new Promise(done=>{releases.push(()=>done({resolved:{}}));}):Promise.resolve({}));
    const asked=()=>sdk.rpcCall.mock.calls.filter(c=>c[0]==='chatMarks').map(c=>(c[1] as {threadIds:string[]}).threadIds);
    const view=renderHook(({ids}:{ids:string[]})=>useChatMarks(ids),{initialProps:{ids:['thr_a']}});
    await waitFor(()=>expect(asked()).toEqual([['thr_a']]));
    view.rerender({ids:['thr_a','thr_b']});
    await waitFor(()=>expect(asked()).toEqual([['thr_a'],['thr_a','thr_b']]));
    await act(async()=>{void view.result.current.refresh();});
    sdk.rpcCall.mockImplementation(resolvedRead({}));
    await act(async()=>{releases.forEach(r=>r());});
    await waitFor(()=>expect(asked().length).toBe(3));
    expect(asked()[2]).toEqual(['thr_a','thr_b']);
  });
  it('replaces only the marks of the ids it asked for',async()=>{
    sdk.rpcCall.mockImplementation(resolvedRead({thr_a:5,thr_b:6}));
    const both=renderHook(()=>useChatMarks(['thr_a','thr_b']));
    await waitFor(()=>expect(both.result.current.marks.thr_b).toBe(6));
    sdk.rpcCall.mockImplementation(resolvedRead({}));
    const one=renderHook(()=>useChatMarks(['thr_b']));
    await waitFor(()=>expect(one.result.current.marks.thr_b).toBeUndefined());
    expect(one.result.current.marks.thr_a).toBe(5);
  });
});

describe('row quick Resolve button', () => {
  const run=vi.fn(async()=>{});
  beforeEach(()=>{run.mockClear();sdk.sidebar={status:'ready',threads:[{id:'thr_row',projectId:'proj_a',parentThreadId:null,displayTitle:'Row',status:'idle',activity:{backgroundCommands:[]}}]};});
  afterEach(()=>{cleanup();sdk.threadActions.mockReturnValue([]);sdk.sidebar={status:'ready',threads:[]};});
  const show=()=>render(createElement(ThreadRowMenu,{threadId:'thr_row',name:'Row',children:createElement('span',null,'row')}));
  it('runs the same menu action and stops the row click',()=>{
    sdk.threadActions.mockReturnValue([{key:'wprojects/needs-you-chat',action:{label:'Resolve',icon:'Check',run}}]);
    const rowClick=vi.fn(); const view=render(createElement('div',{onClick:rowClick},createElement(ThreadRowMenu,{threadId:'thr_row',name:'Row',children:createElement('span',null,'row')})));
    fireEvent.click(view.getByTestId('row-resolve'));
    expect(run).toHaveBeenCalledOnce(); expect(rowClick).not.toHaveBeenCalled();
    expect(view.getByTestId('row-resolve').getAttribute('aria-label')).toBe('Resolve');
  });
  it('is disabled with its reason as name and tooltip, and says Reopen for a resolved row',()=>{
    sdk.threadActions.mockReturnValue([{key:'wprojects/needs-you-chat',action:{label:'Resolve',detail:'Finish current work first',disabled:true,icon:'Check',run}}]);
    const view=show(); const button=view.getByTestId('row-resolve') as HTMLButtonElement;
    expect(button.disabled).toBe(true); expect(button.title).toBe('Resolve: Finish current work first');
    cleanup();
    sdk.threadActions.mockReturnValue([{key:'wprojects/needs-you-chat',action:{label:'Reopen',icon:'Check',run}}]);
    expect(show().getByTestId('row-resolve').getAttribute('aria-label')).toBe('Reopen');
  });
  it('is absent while the action is not verified for the row',()=>{
    sdk.threadActions.mockReturnValue([]);
    expect(show().queryByTestId('row-resolve')).toBeNull();
  });
  it('is the Finished Task Board row action: same menu action, refusal kept, no chat opening',()=>{
    const {adapter,calls}=makeAdapter(makeWorld());adapter.ThreadRowMenu=ThreadRowMenu;
    const threads=[makeThread({id:'thr_row',title:'Row',parentId:'coord',latestAttentionAt:Date.now()-60000})];
    const plans={coord:{threadId:'coord',revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:'none' as const,attentionInteractionIds:[],unboundInteractionIds:[]},thr_row:{threadId:'thr_row',revision:1,current:{sourceSeq:1,updatedAt:1,items:[{id:'s',text:'Done',status:'completed' as const,interactionIds:[]}]},previousPlans:[],historyTruncated:false,ownAttention:'none' as const,attentionInteractionIds:[],unboundInteractionIds:[]}};
    const board=()=>render(withAdapter(adapter,createElement(ThreadCards,{coordinatorId:'coord',threads,marks:{},plans:{status:'ready',plans,errors:{},requestedThreadIds:['coord','thr_row'],loadedThreadIds:['coord','thr_row'],refresh:async()=>{}}})));
    sdk.threadActions.mockReturnValue([{key:'wprojects/needs-you-chat',action:{label:'Resolve',icon:'Check',run}}]);
    let view=board();const finished=view.getByTestId('group-finished');
    expect(finished.querySelector('.wp-finished-meta')!.textContent).toBe('1/1 · 1m ago');
    fireEvent.click(within(finished).getByTestId('row-resolve'));
    expect(run).toHaveBeenCalledOnce();expect(calls.open).not.toHaveBeenCalled();expect(calls.setResolved).not.toHaveBeenCalled();
    cleanup();sdk.threadActions.mockReturnValue([{key:'wprojects/needs-you-chat',action:{label:'Resolve',detail:'Finish current work first',disabled:true,icon:'Check',run}}]);
    view=board();const refused=view.getByTestId('row-resolve') as HTMLButtonElement;
    expect(refused.disabled).toBe(true);expect(refused.title).toBe('Resolve: Finish current work first');
  });
});


describe('row unread projection', () => {
  afterEach(cleanup);
  it.each(['runtime','waiting-for-input','unread-error','unread-success','none'])('retains unread independently of %s', indicator => {
    sdk.sidebar={status:'ready',threads:[{id:'thr_signal',projectId:'proj_signal',displayTitle:'Signal',parentThreadId:null,status:'idle',hasPendingInteraction:false,isUnread:true,activity:{backgroundCommands:0},indicator,providerId:'codex',updatedAt:1,createdAt:1}]};
    const view=renderHook(()=>useListThreads());
    expect(view.result.current.rows[0]?.thread.isUnread).toBe(true);
    sdk.sidebar={...sdk.sidebar,threads:[{...sdk.sidebar.threads[0],isUnread:false}]};view.rerender();
    expect(view.result.current.rows[0]?.thread.isUnread).toBe(false);
  });
});

describe('project signal state reads', () => {
 afterEach(cleanup);
 it('shares one in-flight state read with Overview and scopes cold-start events to the project', async () => {
  sdk.rpcCall.mockReset();
  let finish:(value:unknown)=>void=()=>{};
  sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const sidebar=renderHook(()=>useProjectSignalState('signal-share','project-signals'));
  const events=sdk.realtime as unknown as (payload:unknown)=>void;
  renderHook(()=>appAdapter.useProjectState('signal-share'));
  await act(async()=>{await Promise.resolve();});
  expect(sdk.rpcCall).toHaveBeenCalledTimes(1);
  act(()=>events({projectId:'foreign-project'}));
  expect(sdk.rpcCall).toHaveBeenCalledTimes(1);
  await act(async()=>finish({enabled:true,projectId:'project-signals',outcomes:{}}));
  // Mounts share the admitted read, without asking for a fresh follow-up.
  expect(sdk.rpcCall).toHaveBeenCalledTimes(1);
  expect(sidebar.result.current.state?.enabled).toBe(true);
 });
});

// jsdom has no layout observer; the browser lab owns placement verification.
vi.stubGlobal('ResizeObserver',class {observe(){} unobserve(){} disconnect(){}});

it.each(['default','icon','image','emoji'])('blocks invalid emoji edits from a saved %s visual',async(kind)=>{
 vi.stubGlobal('ResizeObserver',class {observe(){} unobserve(){} disconnect(){}});
 const {IdentityEditor}=await import('./app/IdentityEditor');const proto=HTMLElement.prototype as any;const show=proto.showPopover,hide=proto.hidePopover;proto.showPopover=()=>{};proto.hidePopover=()=>{};
 const visual=kind==='image'?{kind,data:'data:image/png;base64,a'}:kind==='icon'?{kind,icon:'Folder'}:kind==='emoji'?{kind,emoji:'🐈'}:{kind};
 const next=kind==='emoji'?'🦊':'🐈';
 sdk.rpcCall.mockReset().mockImplementation(async(method:string,input:any)=>method==='appearanceRead'?{records:{'thread:thr_emoji':{version:2,revision:'one',visual}},errors:[]}:method==='appearanceSave'?{version:3,revision:'two',visual:input.value.visual}:{});
 const view=render(createElement(IdentityEditor,{entity:{kind:'thread',id:'thr_emoji'},name:'Emoji fixture',onClose:vi.fn(),onSaved:vi.fn(async()=>{})}));
 const saves=()=>sdk.rpcCall.mock.calls.filter(([method]:any[])=>method==='appearanceSave');
 try {await waitFor(()=>expect(screen.getByRole('tab',{name:'Emoji'})).toBeTruthy());fireEvent.click(screen.getByRole('tab',{name:'Emoji'}));
 for(const invalid of ['A','🐈🐈','']){fireEvent.change(screen.getByLabelText('Search emoji',{exact:true}),{target:{value:invalid}});}
 await act(async()=>{await new Promise(r=>setTimeout(r,320));});expect(saves()).toHaveLength(0);
 fireEvent.change(screen.getByLabelText('Search emoji',{exact:true}),{target:{value:next}});
 await waitFor(()=>{const last=saves().at(-1) as any[]|undefined;expect(last?.[1]).toEqual(expect.objectContaining({value:{visual:{kind:'emoji',emoji:next}}}));});
 }finally{view.unmount();proto.showPopover=show;proto.hidePopover=hide;}
});
it('registers the appearance editor outside the conditional sidebar list',async()=>{
 const {registerShell}=await import('./bb-adapter-app');const overlay=vi.fn(),list=vi.fn();registerShell({contentScripts:{register:vi.fn()},slots:{navPanel:vi.fn(),experimental_appOverlay:overlay,experimental_threadList:list}} as any,{Page:()=>null,List:()=>null,Header:()=>null});
 expect(overlay).toHaveBeenCalledWith(expect.objectContaining({id:'appearance-editor'}));
 const view=render(createElement(overlay.mock.calls.find(([entry])=>entry.id==='appearance-editor')![0].component));
 vi.stubGlobal('ResizeObserver',class {observe(){} unobserve(){} disconnect(){}});const proto=HTMLElement.prototype as any;const show=proto.showPopover,hide=proto.hidePopover;proto.showPopover=()=>{};proto.hidePopover=()=>{};
 sdk.rpcCall.mockReset().mockResolvedValue({records:{'thread:thr_closed':{version:2,revision:'one',visual:{kind:'default'}}},errors:[]});
 try {act(()=>window.dispatchEvent(new CustomEvent('wprojects:appearance',{detail:{id:'thr_closed',name:'Closed sidebar',anchor:null}})));await screen.findByRole('dialog',{name:'Appearance'});expect(list).toHaveBeenCalledTimes(1);}
 finally{view.unmount();proto.showPopover=show;proto.hidePopover=hide;}
});

it('colours a Threads identity from its row project rather than the open chat',async()=>{
 const {projectPresentation}=await import('./app/project-presentation');
 const original=sdk.context;sdk.context={projectId:'proj_open',threadId:'thr_open'};
 for(const [id,color] of [['proj_row','teal'],['proj_open','rose']])projectPresentation.seed({id,name:id,enabled:true,coordinatorId:null,coordinatorStatus:'none',presentation:{version:1,icon:'Folder',color},presentationVersion:'one'} as any);
 sdk.rpcCall.mockReset().mockResolvedValue({records:{'thread:thr_row_colour':{version:2,revision:'one',visual:{kind:'icon',icon:'Rocket'}}},errors:[]});
 const view=render(createElement(appAdapter.ThreadAppearance!,{threadId:'thr_row_colour',projectId:'proj_row'}));
 try{await waitFor(()=>expect(view.container.querySelector('.wp-accent-chip')).toBeTruthy());const reference=document.createElement('span');const {projectAccentColor}=await import('./app/project-accent');reference.style.color=projectAccentColor('teal');expect((view.container.querySelector('.wp-accent-chip') as HTMLElement).style.color).toBe(reference.style.color);}
 finally{view.unmount();sdk.context=original;}
});

it.each(['backgroundCommands','backgroundAgents'])('maps sidebar SDK %s counts and observes count changes',async field=>{
  const now=5_000_000, clock=vi.spyOn(Date,'now').mockReturnValue(now);
  const id='background-sdk-'+field;
  sdk.sidebar={status:'ready',threads:[{id,projectId:'proj_bg',parentThreadId:'coord',displayTitle:id,status:'idle',updatedAt:now,createdAt:1,hasPendingInteraction:false,isUnread:false,activity:{backgroundCommands:0,backgroundAgents:0,[field]:1}}]};
  sdk.rpcCall.mockResolvedValue({details:{}});
  const view=renderHook(()=>appAdapter.useProjectThreads('coord'));
  try {
    expect(view.result.current.threads[0]).toMatchObject({[field]:1,backgroundActivityAt:now});
    clock.mockReturnValue(now+30*60_000);
    sdk.sidebar={...sdk.sidebar,threads:sdk.sidebar.threads.map((t:any)=>({...t,activity:{...t.activity,[field]:2}}))};
    view.rerender();
    expect(view.result.current.threads[0]).toMatchObject({[field]:2,backgroundActivityAt:now+30*60_000});
  } finally {view.unmount();clock.mockRestore();}
});

it('keeps the Project chat id past the 24-hour snapshot expiry and across page loads',async()=>{
  const {createProjectPresentation}=await import('./app/project-presentation');
  const data=new Map<string,string>(); const storage={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);}};
  const project={id:'proj_old',name:'Old',enabled:true,coordinatorId:'thr_old',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'one'} as const;
  const now=vi.spyOn(Date,'now');
  try {
    now.mockReturnValue(1_000_000);
    createProjectPresentation(()=>storage).seed(project);
    now.mockReturnValue(1_000_000+25*60*60*1000);
    const reloaded=createProjectPresentation(()=>storage);
    expect(reloaded.get('proj_old')).toBeUndefined();
    expect(reloaded.displayCoordinator('proj_old')).toBe('thr_old');
    expect(reloaded.displayCoordinator('proj_never')).toBeUndefined();
    reloaded.seed({...project,enabled:false});
    expect(createProjectPresentation(()=>storage).displayCoordinator('proj_old')).toBeNull();
  } finally {now.mockRestore();}
});

describe('agent tree review regressions',()=>{
 afterEach(()=>{cleanup();vi.useRealTimers();sdk.rpcCall.mockReset();sdk.client={};});
 it('retains the last activity when a later batch omits one failed id',async()=>{
  vi.useFakeTimers();
  const first={a:{activity:'Reading',turnStartedAt:1},b:{activity:'Building',turnStartedAt:2}};
  sdk.rpcCall.mockResolvedValueOnce({activity:first}).mockResolvedValue({activity:{a:{activity:'Testing',turnStartedAt:1}}});
  const view=renderHook(()=>appAdapter.useAgentActivity!(['a','b']));
  await act(async()=>{});
  expect(view.result.current).toEqual(first);
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});
  expect(view.result.current).toEqual({a:{activity:'Testing',turnStartedAt:1},b:first.b});
 });
 it('reads plan views through the plugin RPC for all requested IDs',async()=>{
  const own=(id:string)=>({threadId:id,revision:0,current:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]});
  sdk.rpcCall.mockImplementation(async(method:string,input:any)=>method==='threadPlans'?{plans:Object.fromEntries(input.threadIds.map((id:string)=>[id,own(id)])),errors:{}}:{});
  const view=renderHook(({ids})=>appAdapter.useThreadPlans!(ids),{initialProps:{ids:['coord','hidden']}});
  expect(view.result.current.status).toBe('loading');
  await waitFor(()=>expect(view.result.current.status).toBe('ready'));
  expect(view.result.current.loadedThreadIds).toEqual(['coord','hidden']);
  expect(sdk.rpcCall).toHaveBeenCalledWith('threadPlans',{threadIds:['coord','hidden']});
  view.rerender({ids:['coord','hidden','new']});expect(view.result.current.status).toBe('loading');
  await waitFor(()=>expect(view.result.current.loadedThreadIds).toEqual(['coord','hidden','new']));
 });
});

it('keeps the project board scoped to its coordinator while the native task route changes',async()=>{
 sdk.context={projectId:'proj_board',threadId:'thr_task'};
 sdk.rpcCall.mockImplementation(async()=>({id:'proj_board',enabled:true,coordinatorId:'thr_board',coordinatorStatus:'ready',transition:false,presentation:{version:1,icon:'Folder',color:'rose'}}));
 const view=renderHook(({id})=>useOverviewCoordinator(id),{initialProps:{id:'thr_task'}});
 await waitFor(()=>expect(view.result.current).toBe('thr_board'));
 sdk.context={projectId:'proj_board',threadId:'thr_helper'};view.rerender({id:'thr_helper'});expect(view.result.current).toBe('thr_board');
 sdk.context={projectId:'proj_else',threadId:'thr_other'};sdk.rpcCall.mockImplementation(async()=>({id:'proj_else',enabled:false,coordinatorId:null,coordinatorStatus:'missing'}));
 view.rerender({id:'thr_other'});expect(view.result.current).toBeNull();await act(async()=>{await Promise.resolve();});expect(view.result.current).toBeNull();view.unmount();
});

it.each(['ready','disabled','transition'])('does not restore an old board after a newer %s response',async state=>{
 const projectId=`proj_board_order_${state}`;
 sdk.context={projectId,threadId:'thr_task'};
 const project={id:projectId,enabled:true,coordinatorId:'thr_old',coordinatorStatus:'ready',transition:false,presentation:{version:1,icon:'Folder',color:'rose'}};
 let finishOld!:(value:unknown)=>void;
 const old=new Promise(resolve=>{finishOld=resolve;});
 const next={...project,coordinatorId:'thr_new',enabled:state!=='disabled',transition:state==='transition'};
 let reads=0;
 sdk.rpcCall.mockImplementation(async(method:string)=>method==='project' ? ++reads===1 ? old : next : next);
 const view=renderHook(()=>({coordinator:useOverviewCoordinator('thr_task'),call:useShellRpc()}));
 await waitFor(()=>expect(reads).toBe(1));
 await act(async()=>{await view.result.current.call('coordinator',{projectId} as any);});
 await waitFor(()=>expect(reads).toBe(2));
 const expected=state==='ready' ? 'thr_new' : null;
 expect(view.result.current.coordinator).toBe(expected);
 await act(async()=>{finishOld(project);});
 expect(view.result.current.coordinator).toBe(expected);
 view.unmount();
});

it('defers archive demand until explicitly requested, preserving active rows',async()=>{
 const fetchNextPage=vi.fn(async()=>{});
 sdk.sidebar={status:'ready',threads:[{id:'live',projectId:'proj_one',parentThreadId:'coord',displayTitle:'Live',status:'idle',activity:{backgroundCommands:0},archivedAt:null}],experimental_archived:{status:'ready',hasNextPage:true,isFetchingNextPage:false,isFetchNextPageError:false,fetchNextPage}};
 const view=renderHook(({load})=>appAdapter.useProjectThreads('coord',true,true,load),{initialProps:{load:false}});
 expect(sdk.sidebarHook).toHaveBeenLastCalledWith(undefined);
 expect(view.result.current.archive).toMatchObject({status:'loading',deferred:true});
 expect(view.result.current.threads.map(t=>t.id)).toEqual(['live']);
 expect(fetchNextPage).not.toHaveBeenCalled();
 view.rerender({load:true});
 await waitFor(()=>expect(sdk.sidebarHook).toHaveBeenLastCalledWith({experimental_lifecycles:['active','archived']}));
 await waitFor(()=>expect(fetchNextPage).toHaveBeenCalled());view.unmount();
});

describe('O2 display recovery polling',()=>{
  it('keeps identity-only roster recovery while project attention has no recurring read',async()=>{
    const {useShellData}=await import('./bb-adapter-app');
    sdk.rpcCall.mockReset(); sdk.rpcCall.mockImplementation(async(method:string)=>method==='state'?{enabled:true,projectId:'o2-attention',attentionCount:2}:{projects:[]});
    vi.useFakeTimers({toFake:['setInterval','clearInterval','Date']});
    try {
      renderHook(()=>({shell:useShellData('roster',{counts:false}),state:useProjectSignalState('o2-timers','o2-attention')}));
      await act(async()=>{await Promise.resolve();});
      const calls=(method:string)=>sdk.rpcCall.mock.calls.filter(([m])=>m===method).length;
      expect(calls('roster')).toBe(1);expect(calls('state')).toBe(1);
      await act(async()=>{vi.advanceTimersByTime(5000);});
      expect(calls('roster')).toBe(1);expect(calls('state')).toBe(1);
      await act(async()=>{vi.advanceTimersByTime(25000);});
      expect(calls('roster')).toBe(2);
    } finally {vi.useRealTimers();}
  });
  it('does not reread project chat marks on another project signal, but keeps fresh local signals and retry',async()=>{
    sdk.rpcCall.mockReset();sdk.rpcCall.mockResolvedValue({resolved:{}});resetChatMarksMemory();
    const view=renderHook(()=>useChatMarks(['o2-chat'],'o2-project'));
    await act(async()=>{await Promise.resolve();});
    expect(sdk.rpcCall).toHaveBeenCalledTimes(1);
    await act(async()=>{for(const listener of sdk.realtimeListeners)(listener as (payload:unknown)=>void)({projectId:'unrelated'});});
    expect(sdk.rpcCall).toHaveBeenCalledTimes(1);
    await act(async()=>{for(const listener of sdk.realtimeListeners)(listener as (payload:unknown)=>void)({projectId:'o2-project'});});
    expect(sdk.rpcCall).toHaveBeenCalledTimes(2);
    await act(async()=>{await view.result.current.refresh();});
    expect(sdk.rpcCall).toHaveBeenCalledTimes(3);
  });
});

it('waits for Board plan coverage, retains its covered view on failure, and scopes demand to the tree',async()=>{
 const thread=makeThread({id:'card-native',status:'idle'}),chat=makeThread({id:'chat',parentId:null});
 const own=(id:string,attention='none')=>({threadId:id,revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:attention,attentionInteractionIds:[],unboundInteractionIds:[]});
 let status='loading',target=thread;const refresh=vi.fn(async()=>{});
 const realPlans=appAdapter.useThreadPlans;const plansHook=vi.fn((threadIds:readonly string[])=>({status,requestedThreadIds:threadIds,loadedThreadIds:status==='ready'?threadIds:[],plans:status==='loading'?{}:{coord:own('coord'),[thread.id]:own(thread.id,'needs_input')},errors:{},refresh}));appAdapter.useThreadPlans=plansHook as never;sdk.rpcCall.mockClear();
 try{
  const view=renderHook(()=>appAdapter.useCardState('coord',target,{status:'ready',marks:{[thread.id]:false},setResolved:async()=>{},refresh:async()=>{}},[chat,thread]));
  expect(view.result.current.status).toBe('loading');expect(view.result.current.view).toBeUndefined();
  expect(plansHook).toHaveBeenCalledWith(['coord',thread.id]);expect(sdk.rpcCall).not.toHaveBeenCalled();
  status='ready';view.rerender();expect(view.result.current.status).toBe('ready');expect(view.result.current.view?.dot).toBe('needsYou');
  status='error';view.rerender();expect(view.result.current.status).toBe('error');expect(view.result.current.view?.dot).toBe('needsYou');
  await act(async()=>view.result.current.refresh());expect(refresh).toHaveBeenCalledOnce();
  status='loading';view.rerender();expect(view.result.current.status).toBe('loading');expect(view.result.current.view?.dot).toBe('needsYou');
  target=chat;view.rerender();expect(view.result.current.status).toBe('unavailable');expect(view.result.current.view).toBeUndefined();
 }finally{appAdapter.useThreadPlans=realPlans;}
});
it('settles non-Board cards and leaves uncovered error/unavailable plans neutral',()=>{
 const task=makeThread({id:'task'}),chat=makeThread({id:'chat',parentId:null});
 let status='error',target=task;
 const realPlans=appAdapter.useThreadPlans;const plansHook=vi.fn((threadIds:readonly string[])=>({status,requestedThreadIds:threadIds,loadedThreadIds:[],plans:{},errors:{},refresh:async()=>{}}));appAdapter.useThreadPlans=plansHook as never;
 try{
  const view=renderHook(()=>appAdapter.useCardState('coord',target,{status:'ready',marks:{task:false},setResolved:async()=>{},refresh:async()=>{}},[task,chat]));
  expect(view.result.current.status).toBe('error');expect(view.result.current.view).toBeUndefined();
  status='unavailable';view.rerender();expect(view.result.current.status).toBe('unavailable');expect(view.result.current.view).toBeUndefined();
  target=chat;status='loading';view.rerender();expect(view.result.current.status).toBe('unavailable');expect(view.result.current.view).toBeUndefined();
 }finally{appAdapter.useThreadPlans=realPlans;}
});

it('settles the shared snapshot after the newest reader unmounts',async()=>{
 const answers:Array<(value:unknown)=>void>=[];
 sdk.rpcCall.mockReset();sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>answers.push(resolve)));
 const first=renderHook(()=>appAdapter.useProjectState('shared-unmount'));
 const second=renderHook(()=>appAdapter.useProjectState('shared-unmount'));
 void second.result.current.refresh(); // fresh explicit demand, rather than duplicate mount work
 second.unmount();await act(async()=>answers[0]?.({enabled:true,projectId:'old'}));
 await waitFor(()=>expect(answers).toHaveLength(2));
 await act(async()=>answers[1]?.({enabled:true,projectId:'fresh'}));
 expect(first.result.current.state?.projectId).toBe('fresh');expect(first.result.current.status).toBe('ready');
});

// Visual stability: a pending identity read must not revoke unrelated known rows.
it('retains classified chats during refresh and withholds only a new project',async()=>{
 const row=(id:string,projectId:string)=>({id,projectId,parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
 sdk.sidebar={status:'ready',threads:[row('stable','proj_stable')]};
 sdk.rpcCall.mockReset().mockResolvedValue({id:'proj_stable',coordinatorId:null,coordinatorStatus:'none'});
 const view=renderHook(()=>useSidebarChats());
 try {
  await waitFor(()=>expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['stable']));
  let finish:(x:any)=>void=()=>{};
  sdk.rpcCall.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  sdk.sidebar={...sdk.sidebar,threads:[row('stable','proj_stable'),row('unknown','proj_new')]};view.rerender();
  expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['stable']);
  await act(async()=>{sdk.realtime?.();});
  expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['stable']);
  await act(async()=>finish({id:'proj_new',coordinatorId:'unknown',coordinatorStatus:'ready'}));
 }finally{view.unmount();sdk.sidebar={status:'ready',threads:[]};}
});
it('does not carry classification when a host row moves to another project',async()=>{
 const row=(projectId:string)=>({id:'moving',projectId,parentThreadId:null,isHidden:false,isArchived:false,displayTitle:'moving',status:'idle',activity:{backgroundCommands:[]}});
 sdk.sidebar={status:'ready',threads:[row('proj_before')]};sdk.rpcCall.mockReset().mockResolvedValue({coordinatorId:null,coordinatorStatus:'none'});
 const view=renderHook(()=>useSidebarChats());
 try {await waitFor(()=>expect(view.result.current.rows).toHaveLength(1));sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));sdk.sidebar={...sdk.sidebar,threads:[row('proj_after')]};view.rerender();expect(view.result.current.rows).toEqual([]);}
 finally{view.unmount();sdk.sidebar={status:'ready',threads:[]};}
});

it('restores the roster display snapshot on remount while a fresh read is pending',async()=>{
 const roster={projects:[],preferences:{pinned:[],order:[]}};
 sdk.rpcCall.mockReset().mockResolvedValue(roster);
 const first=renderHook(()=>useShellData('roster',{counts:false}));
 await waitFor(()=>expect(first.result.current.data).toEqual(roster));first.unmount();
 sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));
 const second=renderHook(()=>useShellData('roster',{counts:false}));
 try{expect(second.result.current.data).toEqual(roster);}finally{second.unmount();}
});

it('restores same-project classified chats across a sidebar remount without exposing new unknown rows',async()=>{
 const row=(id:string,projectId:string)=>({id,projectId,parentThreadId:null,isHidden:false,isArchived:false,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
 sdk.sidebar={status:'ready',threads:[row('retained','proj_a')]};sdk.rpcCall.mockReset().mockResolvedValue({coordinatorId:null,coordinatorStatus:'none'});
 const first=renderHook(()=>useSidebarChats());await waitFor(()=>expect(first.result.current.rows).toHaveLength(1));first.unmount();
 sdk.sidebar={status:'ready',threads:[row('retained','proj_a'),row('new','proj_unknown')]};sdk.rpcCall.mockImplementation(()=>new Promise(()=>{}));
 const second=renderHook(()=>useSidebarChats());
 try{expect(second.result.current.rows.map(r=>r.thread.id)).toEqual(['retained']);}finally{second.unmount();sdk.sidebar={status:'ready',threads:[]};}
});


it('classifies personal chats from host identity and keeps native pin changes visible without project RPC',async()=>{
 const {useListThreads}=await import('./bb-adapter-app');
 const personal={id:'proj_personal',isPersonal:true};
 const chat={id:'personal-chat',projectId:personal.id,parentThreadId:null,isHidden:false,isArchived:false,displayTitle:'Personal chat',status:'idle',activity:{backgroundCommands:[]},pinnedAt:123};
 sdk.sidebar={status:'ready',projects:[personal],threads:[chat]};
 sdk.rpcCall.mockReset().mockRejectedValue(new Error('Project unavailable'));
 const view=renderHook(()=>({chats:useSidebarChats([]),list:useListThreads()}));
 expect(view.result.current.chats.rows.map(r=>r.thread.id)).toEqual([chat.id]);
 expect(view.result.current.chats.rows[0]?.pinned).toBe(true);
 expect(view.result.current.chats.checking).toBe(false);
 expect(sdk.rpcCall).not.toHaveBeenCalled();
 sdk.sidebar={...sdk.sidebar,threads:[{...chat,pinnedAt:null}]};view.rerender();
 expect(view.result.current.chats.rows[0]?.pinned).toBe(false);
 sdk.sidebar={...sdk.sidebar,threads:[{...chat,pinnedAt:456}]};view.rerender();
 expect(view.result.current.chats.rows[0]?.pinned).toBe(true);
 view.unmount();sdk.sidebar={status:'ready',threads:[]};
});

describe('shared project-state display ownership',()=>{
 it('ten same-coordinator consumers share one initial read and replay to a late consumer',async()=>{
  let finish!:(value:unknown)=>void;
  sdk.rpcCall.mockReset().mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const views=Array.from({length:10},()=>renderHook(()=>appAdapter.useProjectState('shared-owner')));
  await act(async()=>finish({enabled:true,projectId:'shared-project'}));
  expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='state')).toHaveLength(1);
  expect(views.every(view=>view.result.current.state?.projectId==='shared-project')).toBe(true);
  const late=renderHook(()=>appAdapter.useProjectState('shared-owner'));
  expect(late.result.current.state?.projectId).toBe('shared-project');
  await act(async()=>{await Promise.resolve();});
  expect(sdk.rpcCall.mock.calls.filter(([method])=>method==='state')).toHaveLength(1);
 });
 it('one event burst while a read runs queues one fresh read and never publishes the superseded result',async()=>{
  const answers:Array<(value:unknown)=>void>=[];
  sdk.rpcCall.mockReset().mockImplementation(()=>new Promise(resolve=>answers.push(resolve)));
  const views=Array.from({length:8},()=>renderHook(()=>appAdapter.useProjectState('event-owner')));
  await act(async()=>{sdk.realtimeListeners.forEach(fn=>fn());});
  expect(answers).toHaveLength(1);
  await act(async()=>answers[0]!({enabled:true,projectId:'obsolete'}));
  expect(views[0]!.result.current.state).toBeNull();
  expect(answers).toHaveLength(2);
  await act(async()=>answers[1]!({enabled:true,projectId:'current'}));
  expect(views.every(view=>view.result.current.state?.projectId==='current')).toBe(true);
  expect(answers).toHaveLength(2);
 });
 it('owns no recurring state timer, including multiple consumers',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});
  try{
   sdk.rpcCall.mockReset().mockResolvedValue({enabled:true,projectId:'timer-project'});
   const before=vi.getTimerCount();
   const first=renderHook(()=>appAdapter.useProjectState('timer-owner'));
   const second=renderHook(()=>appAdapter.useProjectState('timer-owner'));
   await act(async()=>{await Promise.resolve();});
   expect(vi.getTimerCount()-before).toBe(0);
   first.unmount();expect(vi.getTimerCount()-before).toBe(0);
   second.unmount();expect(vi.getTimerCount()).toBe(before);
   const calls=sdk.rpcCall.mock.calls.length;
   await act(async()=>vi.advanceTimersByTime(10000));expect(sdk.rpcCall).toHaveBeenCalledTimes(calls);
  }finally{vi.useRealTimers();}
 });
});
