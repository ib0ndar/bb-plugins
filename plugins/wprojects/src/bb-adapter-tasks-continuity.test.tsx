// @vitest-environment jsdom
import {createElement, useEffect, useState} from 'react';
import {act, cleanup, fireEvent, render, renderHook, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {projectPresentation} from './app/project-presentation';
import {useTasksReadPolicy} from './app/tasks-read-policy';
import {projectFacts} from './app/project-facts';
const sdk=vi.hoisted(()=>({visible:true,connection:'connected',calls:vi.fn(),listeners:new Set<()=>void>(),context:{threadId:'host',projectId:'tasks-project'},sidebar:{} as any,sidebarHook:undefined as undefined|((options:any)=>any),plans:undefined as any,steps:undefined as any}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
  useSdk:()=>({plugins:{callRpc:vi.fn()}}),useBbContext:()=>sdk.context,useRpc:()=>({call:sdk.calls}),experimental_useTabVisible:()=>sdk.visible,experimental_useSidebarThreads:(options:any)=>sdk.sidebarHook?sdk.sidebarHook(options):sdk.sidebar,
  useRealtime:(_channel:unknown,callback:()=>void)=>useEffect(()=>{sdk.listeners.add(callback);return()=>{sdk.listeners.delete(callback);};},[callback]),
  useRealtimeConnectionState:()=>sdk.connection,
}));
import {appAdapter, resetMarksStore, useOverviewCoordinator} from './bb-adapter-app';
const project={id:'tasks-project',name:'Tasks',enabled:true,coordinatorId:'coordinator',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'one'} as const;
function setup() {
  sdk.visible=true;sdk.connection='connected';sdk.context={threadId:'host',projectId:project.id};
  const row=(id:string,parentThreadId:string|null)=>({id,projectId:project.id,parentThreadId,displayTitle:id,status:'idle',activity:{backgroundCommands:[]}});
  sdk.sidebar={status:'ready',threads:[row('coordinator',null),row('host','coordinator')],experimental_archived:{status:'ready',hasNextPage:false,isFetchingNextPage:false,isFetchNextPageError:false,fetchNextPage:vi.fn(async()=>{sdk.sidebar.experimental_archived.hasNextPage=false;})}};
  sdk.calls.mockReset().mockImplementation(async(method:string)=>method==='project'?project:method==='state'?{projectId:project.id,coordinatorId:'coordinator',tasks:[]}:method==='taskGates'?{gates:{host:{threadId:'host',projectId:project.id,coordinatorId:'coordinator',resolved:false}},errors:[]}:method==='threadDetails'?{details:{host:{model:'model'}}}:method==='agentActivity'?{activity:{}}:{});
  projectPresentation.seed(project);
}
function register(component:()=>React.ReactNode) {
  let registration:any;
  appAdapter.registerPaneTab({slots:{experimental_tab:(value:any)=>{registration=value;}}} as any,{id:'overview',title:'Tasks',icon:'List',useVisible:()=>true,component});
  return registration;
}
function Probe() {
  const state=appAdapter.useProjectState('coordinator');
  appAdapter.useProjectThreads('coordinator',true,false,true);appAdapter.useResolved(['host'],false,false);appAdapter.useAgentActivity?.(['host']);appAdapter.useThreadPlans?.(['host']);
  return createElement('output',null,state.status);
}
const count=(method:string)=>sdk.calls.mock.calls.filter(([name])=>name===method).length;
const heavy=()=>sdk.calls.mock.calls.filter(([name])=>name!=='project');
async function advance(ms:number) {await act(async()=>{await vi.advanceTimersByTimeAsync(ms);});}
afterEach(()=>{cleanup();vi.useRealTimers();resetMarksStore();projectFacts.clear();sdk.listeners.clear();sdk.plans=undefined;sdk.steps=undefined;sdk.sidebarHook=undefined;sdk.visible=true;});
it('admits no hidden Board reads across polls, archive demand, events or reconnect, while another consumer stays live',async()=>{
  vi.useFakeTimers();setup();const registration=register(Probe);
  const view=render(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);expect(count('state')).toBeGreaterThan(0);
  sdk.visible=false;view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);sdk.calls.mockClear();
  sdk.sidebar.experimental_archived.hasNextPage=true;sdk.connection='disconnected';view.rerender(createElement(registration.component,{threadId:'host',environment:null}));
  await act(async()=>{sdk.listeners.forEach(callback=>callback());});sdk.connection='connected';view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(125000);
  expect(heavy()).toEqual([]);expect(sdk.sidebar.experimental_archived.fetchNextPage).not.toHaveBeenCalled();
  const outside=renderHook(()=>appAdapter.useProjectState('coordinator'));await advance(1);sdk.calls.mockClear();await advance(5100);
  expect(count('state')).toBe(0);
  await act(async()=>{sdk.listeners.forEach(callback=>callback());});await advance(1);
  expect(count('state')).toBe(1);expect(outside.result.current.status).toBe('ready');expect(count('threadDetails')).toBe(0);expect(count('agentActivity')).toBe(0);expect(count('taskGates')).toBe(0);
  outside.unmount();sdk.calls.mockClear();sdk.visible=true;view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);
  expect(count('state')).toBe(1);expect(sdk.sidebar.experimental_archived.fetchNextPage).toHaveBeenCalledTimes(1);
});
it('keeps archived presentation nodes and coverage when native archive demand is released',async()=>{
 vi.useFakeTimers();setup();const native=sdk.sidebar;const archived={...native.threads[1],id:'archived',displayTitle:'Archived task',archivedAt:123};
 sdk.sidebarHook=options=>options?.experimental_lifecycles?.includes('archived')?{...native,threads:[...native.threads,archived]}:{...native,experimental_archived:null};
 const registration=register(()=>{const value=appAdapter.useProjectThreads('coordinator',true,true,true);return createElement('div',null,createElement('output',{'data-testid':'archive-status'},value.archive?.status),...value.threads.map(row=>createElement('button',{key:row.id,'data-testid':row.id},row.title)));});
 const view=render(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);const node=screen.getByTestId('archived');expect(screen.getByTestId('archive-status').textContent).toBe('ready');
 sdk.visible=false;view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);expect(screen.getByTestId('archived')).toBe(node);expect(screen.getByTestId('archive-status').textContent).toBe('ready');
 sdk.calls.mockClear();await advance(125000);expect(heavy()).toEqual([]);
 sdk.visible=true;view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);expect(screen.getByTestId('archived')).toBe(node);
 // A completed native refresh can remove history; retained display is not authority.
 sdk.sidebarHook=()=>native;view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(1);expect(screen.queryByTestId('archived')).toBeNull();
});

it('does not carry a parked archive snapshot into another coordinator',async()=>{
 vi.useFakeTimers();setup();const native=sdk.sidebar,archived={...native.threads[1],id:'archived',displayTitle:'Archived task',archivedAt:123};
 sdk.sidebarHook=options=>options?.experimental_lifecycles?.includes('archived')?{...native,threads:[...native.threads,archived]}:{...native,experimental_archived:null};
 let coordinator='coordinator';
 const registration=register(()=>{const value=appAdapter.useProjectThreads(coordinator,true,true,true);return createElement('div',null,...value.threads.map(row=>createElement('button',{key:row.id,'data-testid':row.id},row.title)));});
 const view=render(createElement(registration.component,{threadId:'host',environment:null}));await advance(1000);expect(screen.getByTestId('archived')).toBeTruthy();
 sdk.visible=false;coordinator='replacement';view.rerender(createElement(registration.component,{threadId:'host',environment:null}));await advance(1);expect(screen.queryByTestId('archived')).toBeNull();
});

it('retains loaded archive display while route and pane identity temporarily disagree',async()=>{
 vi.useFakeTimers();setup();sdk.context={threadId:'cold-one',projectId:project.id};
 const native=sdk.sidebar,archived={...native.threads[1],id:'archived',displayTitle:'Archived task',archivedAt:123};
 sdk.sidebarHook=options=>options?.experimental_lifecycles?.includes('archived')?{...native,threads:[...native.threads,archived]}:{...native,experimental_archived:null};
 const registration=register(()=>{appAdapter.useProjectState('coordinator');const value=appAdapter.useProjectThreads('coordinator',true,true,true);return createElement('div',null,createElement('output',{'data-testid':'archive-status'},value.archive?.status),...value.threads.map(row=>createElement('button',{key:row.id,'data-testid':row.id},row.title)));});
 const view=render(createElement(registration.component,{threadId:'cold-one',environment:null}));await advance(1000);const node=screen.getByTestId('archived');
 // Cold hidden rows are absent from native sidebar facts. Route changes before
 // the pane publishes its next props; only presentation may use the prior scope.
 sdk.calls.mockClear();sdk.context={threadId:'cold-two',projectId:project.id};view.rerender(createElement(registration.component,{threadId:'cold-one',environment:null}));await advance(1000);expect(heavy()).toEqual([]);
 expect(screen.getByTestId('archived')).toBe(node);expect(screen.getByTestId('archive-status').textContent).toBe('ready');
 sdk.visible=false;view.rerender(createElement(registration.component,{threadId:'cold-one',environment:null}));sdk.calls.mockClear();await advance(125000);expect(heavy()).toEqual([]);
 sdk.visible=true;view.rerender(createElement(registration.component,{threadId:'cold-two',environment:null}));await advance(1000);expect(screen.getByTestId('archived')).toBe(node);
 sdk.visible=false;sdk.context={threadId:'foreign',projectId:'foreign-project'};view.rerender(createElement(registration.component,{threadId:'foreign',environment:null}));await advance(1);expect(screen.queryByTestId('archived')).toBeNull();
});

it('keeps a previously open board recoverable when the project file also breaks identity discovery',async()=>{
  vi.useFakeTimers();setup();
  function Body(){
    const policy=useTasksReadPolicy();
    return createElement('button',{onClick:policy.retryIdentity},policy.active?'ready':'retry');
  }
  const registration=register(Body);
  function Host(){
    return useOverviewCoordinator('host')?createElement(registration.component,{threadId:'host'}):null;
  }
  render(createElement(Host));await advance(1000);
  expect(screen.getByText('ready')).toBeTruthy();
  sdk.calls.mockImplementation(async()=>({...project,coordinatorId:null,coordinatorStatus:'unavailable'}));
  await act(async()=>{sdk.listeners.forEach(callback=>callback());});await advance(1);
  const retry=screen.getByText('retry');sdk.calls.mockClear();sdk.calls.mockResolvedValue(project);
  fireEvent.click(retry);await advance(1);
  expect(screen.getByText('ready')).toBeTruthy();
  expect(sdk.calls.mock.calls.map(([method])=>method)).toEqual(['project']);
});
