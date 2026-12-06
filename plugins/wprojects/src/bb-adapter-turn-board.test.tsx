// @vitest-environment jsdom
import type {ReactNode} from 'react';
import type {PluginAppBuilder,PluginSidebarThread,PluginThreadActionTarget} from '@get-bb/plugin-sdk/app';
import {act,cleanup,fireEvent,render,renderHook,screen,waitFor,within} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {Overview} from './app/Overview';
import {overviewStore,uiStore} from './app/store';
import {MERGED_ENV,makeAdapter,makeState,makeWorld,withAdapter} from './app/test-utils';
import {todoPlanView,type ThreadPlansResult} from './app/thread-plans';
import {threadHref} from './thread-href';

import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {attentionRuntime,createServerAdapter} from './bb-adapter-server';
import {createSdkHost,type EventRow} from './server/attention/host';
import {emptyRecord,RECORD_PREFIX,type ThreadRecord} from './server/attention/store';
import {taskRpc} from './server/rpc-tasks';
import type {ServerCtx} from './server/server-context';
import stockPlan from './server/attention/fixtures/stock-echo-plan.json';

type ResolveRegistration={id:string;useData?(input:{threadIds:readonly string[]}):unknown;item(input:{thread:PluginThreadActionTarget;data:unknown}):unknown};
const sdk=vi.hoisted(()=>({
  list:{status:'ready',threads:[] as PluginSidebarThread[],projects:[]},
  call:vi.fn(),
  action:undefined as ResolveRegistration|undefined,
  authority:undefined as PluginSidebarThread[]|undefined,
  membership:vi.fn(),
  listeners:new Map<string,Set<(value:unknown)=>void>>(),
  client:{} as object,
}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
  useBbContext:()=>({threadId:'board-coord',projectId:'board-project'}),
  useRpc:()=>({call:sdk.call}),useSdk:()=>sdk.client,
  useRealtime:()=>{},useRealtimeConnectionState:()=> 'connected',experimental_useSidebarThreads:()=>sdk.list,
  experimental_ThreadActionsContextMenu:({children}:{children:ReactNode})=>children,
  experimental_ThreadActionsMenu:()=>null,
  experimental_useThreadActions:(thread:PluginThreadActionTarget)=>{
    const data=sdk.action?.useData?.({threadIds:[thread.id]});
    const action=sdk.action?.item({thread,data});
    return action?[{key:'wprojects/needs-you-chat',action}]:[];
  },
}));
import {appAdapter,resetMarksStore,toProjectThread,useListThreads} from './bb-adapter-app';

beforeEach(()=>{
  sdk.client={threads:{list:sdk.membership},subscribe:({event,callback}:{event:string;callback:(value:unknown)=>void})=>{
    const callbacks=sdk.listeners.get(event)??new Set();sdk.listeners.set(event,callbacks);callbacks.add(callback);
    return ()=>callbacks.delete(callback);
  }};
  sdk.membership.mockReset().mockImplementation(async({threadIds,limit,includeHidden,archived}:{threadIds:string[];limit:number;includeHidden:boolean;archived?:boolean})=>{
    expect(threadIds.length).toBeLessThanOrEqual(200);
    expect(limit).toBe(threadIds.length);
    expect(includeHidden).toBe(true);
    return (sdk.authority??sdk.list.threads).filter(row=>threadIds.includes(row.id)&&(archived===undefined||row.isArchived===archived))
      .map(row=>({...row,visibility:row.isHidden?'hidden':'visible'}));
  });
});
afterEach(()=>{cleanup();resetMarksStore();uiStore.reset();sdk.action=undefined;sdk.call.mockReset();sdk.authority=undefined;sdk.listeners.clear();});
function projectMembershipChanged(id:string){
  for(const callback of sdk.listeners.get('project:changed')??[])callback({type:'changed',entity:'project',id,changes:['threads-changed']});
}
function threadChanged(id:string,projectId:string,changes:string[]){
  for(const callback of sdk.listeners.get('thread:changed')??[])callback({type:'changed',entity:'thread',id,metadata:{projectId},changes});
}
const project='board-project',other='destination-project',coord='board-coord',otherCoord='destination-coord';
const thread=(id:string,over:Partial<PluginSidebarThread>={}):PluginSidebarThread=>({
  id,displayTitle:id,projectId:project,parentThreadId:null,archivedAt:null,environment:{id:MERGED_ENV},isHidden:false,isArchived:false,
  status:'idle',runtimeStatus:'idle',hasPendingInteraction:false,isUnread:false,indicator:'none',
  activity:{backgroundCommands:0,backgroundAgents:0},providerId:'codex',latestAttentionAt:22,createdAt:20,updatedAt:22,href:threadHref(project,id),...over,
} as PluginSidebarThread);
const projectAnswer=(id:string)=>({id,name:id,enabled:true,coordinatorId:id===project?coord:otherCoord,coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'v'});
function mount(projectId=project,coordinatorId=coord,archiveRows?:ReturnType<typeof toProjectThread>[]){
  const world=makeWorld({state:makeState({projectId,coordinatorThreadId:coordinatorId})});
  const {adapter,calls}=makeAdapter(world);
  if(archiveRows) adapter.useBoardArchive=()=>({rows:archiveRows,more:true,target:5,busy:false,error:false,morePage:async()=>false,reload:()=>{}});
  let plansRead:ThreadPlansResult;
  Object.assign(adapter,{useBoardMembers:appAdapter.useBoardMembers,useJudgedEndings:appAdapter.useJudgedEndings,
    useResolved:appAdapter.useResolved,ThreadRowMenu:appAdapter.ThreadRowMenu});
  adapter.useThreadPlans=ids=>(plansRead=appAdapter.useThreadPlans!(ids));
  appAdapter.registerThreadAction({slots:{experimental_threadAction:(action:ResolveRegistration)=>{
    if(action.id==='needs-you-chat')sdk.action=action;
  }}} as unknown as PluginAppBuilder,{id:'needs-you'});
  const tree=()=>withAdapter(adapter,<Overview coordinatorId={world.state!.enabled?world.state!.coordinatorThreadId!:coord}/>);
  const view=render(tree());
  return {world,calls,refresh:()=>view.rerender(tree()),plans:()=>plansRead};
}
function serve(resolved:Record<string,boolean>){
  const rows=()=>sdk.authority??sdk.list.threads;
  const gate=(id:string)=>{const row=rows().find(row=>row.id===id)!;return {threadId:id,projectId:row.projectId,
    coordinatorId:row.parentThreadId ? (row.projectId===project?coord:otherCoord) : '',resolved:!!resolved[id],pending:row.hasPendingInteraction};};
  sdk.call.mockImplementation(async(method:string,input:{projectId?:string;threadIds?:string[];threadId?:string;resolved?:boolean;expectedClocks?:Record<string,{attentionAt:number;statusChangedAt?:number}>})=>{
    if(method==='project')return projectAnswer(input.projectId!);
    if(method==='taskGates'){
      const verified=input.threadIds!.filter(id=>{
        const row=rows().find(row=>row.id===id)!;
        const parent=rows().find(parent=>parent.id===row.parentThreadId);
        return !parent || parent.projectId===row.projectId;
      });
      return {gates:Object.fromEntries(verified.map(id=>[id,gate(id)])),errors:input.threadIds!.filter(id=>!verified.includes(id))};
    }
    if(method==='threadPlans')return {plans:Object.fromEntries(input.threadIds!.map(id=>[id,todoPlanView(id,null,[])])),errors:{}};
    if(method==='judgedEndings')return {facts:Object.fromEntries(input.threadIds!.filter(id=>input.expectedClocks?.[id]?.attentionAt!==0).map(id=>[id,{kind:'finished',messageAt:22,attentionAt:input.expectedClocks?.[id]?.attentionAt??22}])),unavailable:[]};
    if(method==='setResolved'){resolved[input.threadId!]=input.resolved!;return gate(input.threadId!);}
    return {};
  });
}
/** On hold starts collapsed (owner, 2026-12-05); these tests read its rows. */
const openOnHold=()=>overviewStore(coord).toggleGroup('On hold');
const segments=()=>screen.queryAllByTestId('row-progress').map(bar=>Array.from(bar.querySelectorAll('i')).map(i=>i.dataset.status));
const openHistory=()=>{
  const section=screen.getByTestId('group-resolved');
  const heading=within(section).getByRole('button',{name:/Resolved/});
  if(heading.getAttribute('aria-expanded')==='false')fireEvent.click(heading);
  return section;
};

it('judges only a native root, moves it to Resolved and Reopens it in the project that currently owns it',async()=>{
  const standalone=thread('Standalone'),child=thread('Child',{parentThreadId:coord});
  sdk.list={status:'ready',threads:[thread(coord,{latestAttentionAt:0}),standalone,child],projects:[]};
  const marks:Record<string,boolean>={};
  serve(marks);
  openOnHold();
  const view=mount();
  const sidebar=renderHook(()=>useListThreads());
  const standaloneRow=(await screen.findByRole('button',{name:standalone.id})).closest('article')!;
  const resolve=await within(standaloneRow).findByRole('button',{name:'Resolve'});
  const childCalls=()=>sdk.call.mock.calls.filter(([method,input])=>method==='judgedEndings'&&input.threadIds.includes(child.id));
  expect(childCalls()).toEqual([]);
  fireEvent.click(resolve);
  await waitFor(()=>expect(marks).toEqual({Standalone:true}));
  const history=openHistory();
  expect(within(history).getByRole('button',{name:'Standalone'})).toBeTruthy();
  expect(screen.queryByRole('region',{name:'Finished'})).toBeNull();
  expect(within(screen.getByRole('region',{name:'On hold'})).getByRole('button',{name:'Child'})).toBeTruthy();

  // Stock keeps the active sidebar query ready with its old rows, both during
  // a background refresh and after a warm error. Only the named read can move the row.
  sdk.authority=[sdk.list.threads[0]!,{...standalone,projectId:other},child];
  let reject!:(cause:Error)=>void;
  sdk.membership.mockImplementationOnce(()=>new Promise((_resolve,fail)=>{reject=fail;}));
  const readsBefore=sdk.membership.mock.calls.length;
  await act(async()=>projectMembershipChanged(project));
  expect(sdk.membership.mock.calls.length).toBe(readsBefore+1);
  expect(sdk.listeners.get('project:changed')?.size).toBe(1);
  // A membership re-read keeps the rows in place with no loading text over them.
  expect(screen.queryByText('Updating…')).toBeNull();
  expect(sidebar.result.current.status).toBe('loading');
  expect(sidebar.result.current.rows.find(row=>row.thread.id===standalone.id)?.projectId).toBe(project);
  expect(within(history).getByRole('button',{name:'Standalone'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Reopen'})).toBeNull();
  await act(async()=>reject(Error('membership offline')));
  expect(sidebar.result.current.status).toBe('error');
  expect(sidebar.result.current.rows.find(row=>row.thread.id===standalone.id)?.projectId).toBe(project);
  expect(within(history).getByRole('button',{name:'Standalone'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Reopen'})).toBeNull();
  fireEvent.click(await screen.findByRole('button',{name:'Try again'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Standalone'})).toBeNull());
  expect(sidebar.result.current.status).toBe('ready');
  expect(sidebar.result.current.rows.find(row=>row.thread.id===standalone.id)).toMatchObject({
    projectId:other,thread:{href:threadHref(other,standalone.id)},
  });
  expect(sdk.list.threads.find(row=>row.id===standalone.id)?.projectId).toBe(project);
  expect(screen.queryByText('Updating…')).toBeNull();

  view.world.state=makeState({projectId:other,coordinatorThreadId:otherCoord});
  view.refresh();
  const destination=await screen.findByTestId('group-resolved');
  openHistory();
  fireEvent.click(await within(destination).findByRole('button',{name:'Reopen'}));
  await waitFor(()=>expect(marks).toEqual({Standalone:false}));
  expect(within(await screen.findByRole('region',{name:'Finished'})).getByRole('button',{name:'Standalone'})).toBeTruthy();
  expect(screen.queryByTestId('group-resolved')).toBeNull();
  expect(sdk.call.mock.calls.filter(([method])=>method==='setResolved').map(([,input])=>input)).toEqual([
    {threadId:standalone.id,resolved:true,projectId:project},
    {threadId:standalone.id,resolved:false,projectId:other},
  ]);
});

it('does not grant board writes when the SDK cannot independently verify membership',async()=>{
  const standalone=thread('Unverified');
  sdk.list={status:'ready',threads:[standalone],projects:[]};
  sdk.client={};
  serve({});
  const members=renderHook(()=>appAdapter.useBoardMembers!(project));
  expect(members.result.current).toMatchObject({status:'error',threads:[{id:standalone.id}]});
  mount();
  expect(await screen.findByRole('button',{name:'Unverified'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Resolve'})).toBeNull();
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  expect(sdk.call.mock.calls.some(([method])=>method==='setResolved')).toBe(false);
});

it('moves a hidden helper prompt with native membership, not by its stale parent link',async()=>{
  const parent=thread('Direction',{parentThreadId:coord,latestAttentionAt:0});
  const helper=thread('Hidden helper',{parentThreadId:parent.id,isHidden:true,hasPendingInteraction:true});
  sdk.list={status:'ready',threads:[parent,helper],projects:[]};
  serve({});
  const view=mount();
  expect(within(await screen.findByRole('region',{name:'Your turn'})).getByRole('button',{name:'Direction'})).toBeTruthy();
  sdk.authority=[parent,{...helper,projectId:other}];
  const list=sdk.membership.getMockImplementation()!;
  let release!:()=>void;
  sdk.membership.mockImplementationOnce(args=>new Promise(resolve=>{release=()=>resolve(list(args));}));
  const readsBefore=sdk.membership.mock.calls.length;
  await act(async()=>threadChanged(helper.id,project,['status-changed']));
  expect(sdk.membership.mock.calls.length).toBe(readsBefore);
  await act(async()=>threadChanged(helper.id,other,['parent-changed']));
  expect(screen.queryByText('Updating…')).toBeNull();
  expect(screen.getByRole('region',{name:'Your turn'})).toBeTruthy();
  expect(sdk.membership.mock.calls.slice(readsBefore)).toHaveLength(1);
  expect(sdk.membership.mock.lastCall?.[0]).toMatchObject({threadIds:[helper.id],includeHidden:true});
  await act(async()=>release());
  expect(screen.queryByRole('region',{name:'Your turn'})).toBeNull();
  view.world.state=makeState({projectId:other,coordinatorThreadId:otherCoord});
  view.refresh();
  expect(within(await screen.findByRole('region',{name:'Your turn'})).getByRole('button',{name:'Hidden helper'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Direction'})).toBeNull();
});

// Exercise the production reader and both RPCs. Only the stock SDK transport
// and the already-recorded verdict are substituted. Stock headState at idle
// always returns null, even when the event stream proves a completed plan.
function serveNativePlans(roots:readonly string[],recorded?:typeof stockPlan){
  const marks:Record<string,boolean>={};
  serve(marks);
  const prior=sdk.call.getMockImplementation()!;
  const rows=new Map(roots.map(id=>[id,[] as EventRow[]]));
  const records=new Map<string,ThreadRecord>();
  const fallback=thread(coord,{latestAttentionAt:0});
  const host=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{
    async get({threadId}:{threadId:string}){
      const root=sdk.list.threads.find(thread=>thread.id===threadId)??fallback;
      return {id:threadId,status:root.status,parentThreadId:null,archivedAt:null,deletedAt:null,visibility:'visible',latestAttentionAt:root.latestAttentionAt};
    },
    async list({threadIds}:{threadIds:string[]}) {
      return sdk.list.threads.filter(root=>threadIds.includes(root.id)).map(root=>({
        ...root,visibility:'visible',deletedAt:null,statusChangedAt:root.experimental_statusChangedAt,
      }));
    },
    events:{list:vi.fn(async ({threadId,afterSeq,types}:{threadId:string;afterSeq?:string;types:readonly string[]})=>
      (rows.get(threadId)??[]).filter(row=>row.seq>Number(afterSeq??0)&&types.includes(row.type)))},
    async experimental_headState({threadId}:{threadId:string}){
      const root=sdk.list.threads.find(thread=>thread.id===threadId);
      if(recorded)return root?.status==='active'?recorded.active:recorded.idle;
      return {pendingTodos:root?.status==='active'?{sourceSeq:2,updatedAt:2,items:[{id:'plan-0',text:'Verify '+threadId,status:'in_progress'}]}:null};
    },
    interactions:{async list(){return [];}},
  } as never}});
  const attentionHost=createSdkHost({threads:attentionRuntime(host.bb),send:async()=>({sent:true}),settings:{async get(){return {};}},ownPluginId:'wprojects',log:()=>{},
    kv:{async get<T>(key:string){return records.get(key) as T;},async list(){return [...records.keys()];},async set(){},async delete(){}}});
  const rpc=taskRpc({bb:host.bb,adapter:createServerAdapter(host.bb),attentionHost} as ServerCtx);
  sdk.call.mockImplementation((method,input)=>{
    if(method==='threadPlans')return rpc.threadPlans(input);
    if(method==='judgedEndings')return rpc.judgedEndings(input);
    return prior(method,input);
  });
  const event=(id:string,seq:number,type:string,data:Record<string,unknown>):EventRow=>({seq,createdAt:seq,type,data,scope:{kind:'turn',turnId:'run-'+id}});
  const plan=(id:string,seq:number,status:'active'|'completed'|'failed')=>event(id,seq,'item/completed',{
    item:{type:'planSteps',id:'plan',status:'completed',steps:[{step:(seq===2?'Verify ':'Archive ')+id,status}]},
  });
  const activeClock=recorded?.active.pendingTodos.updatedAt??2;
  const idleClock=recorded?.rows.at(-1)?.createdAt??5;
  sdk.list={status:'ready',threads:roots.map(id=>thread(id,{status:'active',runtimeStatus:'active',latestAttentionAt:activeClock,experimental_statusChangedAt:activeClock})),projects:[]};
  for(const id of roots)rows.set(id,recorded
    ?recorded.rows.filter(row=>row.seq<=recorded.active.pendingTodos.sourceSeq)
    :[event(id,1,'turn/started',{}),plan(id,2,'active')]);
  return {rpc,marks,finish(failed:readonly string[]=[]){
    for(const id of roots){
      if(recorded)rows.set(id,recorded.rows);
      else rows.get(id)!.push(plan(id,3,failed.includes(id)?'failed':'completed'),
        event(id,4,'item/completed',{item:{type:'agentMessage',id:'report',status:'completed',text:'Verified result.'}}),
        event(id,5,'turn/completed',{status:'completed'}));
      const ending=recorded?.rows.find(row=>row.seq===30);
      records.set(RECORD_PREFIX+id,{...emptyRecord(id),
        lastEnding:{runId:ending?.scope.turnId??'run-'+id,messageId:ending?.data.item?.id??'report',messageRevision:ending?.seq??4},
        lastState:'withheld',lastGate:'finished',
        lastVerdict:{classification:'finished',ending:'report',boundary:'finished',confidence:1,action:'report',gate:'finished',at:idleClock}});
    }
    sdk.list={...sdk.list,threads:roots.map(id=>thread(id,{latestAttentionAt:idleClock,experimental_statusChangedAt:idleClock}))};
  }};
}

it('keeps the active stock plan visible during a same-key refresh without granting bulk resolution',async()=>{
  serveNativePlans(['Same-key root']);
  const view=mount();
  await waitFor(()=>expect(segments()).toHaveLength(1));
  const bar=segments();expect(bar[0]).toHaveLength(1);
  const prior=sdk.call.getMockImplementation()!;
  let release!:()=>void;
  sdk.call.mockImplementation((method,input)=>method==='threadPlans'?new Promise(resolve=>{release=()=>resolve(prior(method,input));}):prior(method,input));
  await act(async()=>{void view.plans().refresh();});
  expect(view.plans().status).toBe('loading');
  expect(segments()).toEqual(bar);
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  await act(async()=>release());
  expect(segments()).toEqual(bar);
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
});

it.each([[[]],[['Second root']],[['First root','Second root']]] as [string[]][])('resolves only native roots with a completed plan after active → idle (failed: %j)',async(failed)=>{
  const roots=['First root','Second root'];
  const native=serveNativePlans(roots);
  const view=mount();
  // A working row shows its progress as a bar; the step text lives in the thread's Plan chip.
  await waitFor(()=>expect(segments().map(bar=>bar.length)).toEqual([1,1]));
  expect(screen.queryByText('Verify First root')).toBeNull();
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  expect((await native.rpc.judgedEndings({threadIds:roots})).facts).toEqual({});
  native.finish(failed);
  view.refresh();
  await act(async()=>{await view.plans().refresh();});
  expect(view.plans().plans['First root']?.current).toBeNull();
  const judgments=await native.rpc.judgedEndings({threadIds:roots});
  const eligible=roots.filter(id=>!failed.includes(id));
  for(const id of roots){
    expect(judgments.facts[id]).toMatchObject({kind:'finished'});
    expect(judgments.facts[id]?.completedPlan).toEqual(failed.includes(id)?undefined:{
      runId:'run-'+id,messageId:'report',messageRevision:4,planRevision:3,steps:['Archive '+id],
    });
  }
  const finished=await screen.findByRole('region',{name:'Finished'});
  await waitFor(()=>expect(within(finished).getAllByTestId('thread-card')).toHaveLength(2));
  if(!eligible.length){
    expect(within(finished).queryByRole('button',{name:'Close merged'})).toBeNull();
    expect(native.marks).toEqual({});
    return;
  }
  const first=within(finished).getByRole('button',{name:eligible[0]}).closest('article')!;
  expect(within(first).queryByText('Archive '+eligible[0])).toBeNull();
  expect(Array.from(within(first).getByTestId('row-progress').querySelectorAll('i')).map(i=>i.dataset.status)).toEqual(['completed']);
  fireEvent.click(await within(finished).findByRole('button',{name:'Close merged'}));
  await waitFor(()=>expect(native.marks).toEqual(Object.fromEntries(eligible.map(id=>[id,true]))));
  expect(within(openHistory()).getAllByTestId('thread-card')).toHaveLength(eligible.length);
});


it('replays the recorded stock canary through the server reader and shows the same plan after idle',async()=>{
  const id='Echo canary';
  const native=serveNativePlans([id],stockPlan);
  const view=mount();
  await waitFor(()=>expect(segments()).toHaveLength(1));
  expect(segments()[0]).toHaveLength(3);
  expect(view.plans().plans[id]?.current?.sourceSeq).toBe(20);
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  native.finish();
  view.refresh();
  await act(async()=>{await view.plans().refresh();});
  expect(view.plans().plans[id]?.current).toBeNull();
  const {facts}=await native.rpc.judgedEndings({threadIds:[id]});
  expect(facts[id]?.completedPlan).toMatchObject({planRevision:20,messageRevision:30,
    steps:['Hear the prompt','Echo "hello canary"','Write the receipt']});
  const finished=await screen.findByRole('region',{name:'Finished'});
  expect(within(finished).queryByText('Write the receipt')).toBeNull();
  expect(Array.from(within(finished).getByTestId('row-progress').querySelectorAll('i')).map(i=>i.dataset.status)).toEqual(['completed','completed','completed']);
  fireEvent.click(within(finished).getByRole('button',{name:'Close merged'}));
  await waitFor(()=>expect(native.marks).toEqual({[id]:true}));
});

async function serveResolution(resolved:string[]=[],graph=async()=>sdk.list.threads){
  const rows=sdk.list.threads;
  const adapter={
    getThread:async(id:string)=>rows.find(row=>row.id===id),
    metadataBatch:async(ids:string[])=>Object.fromEntries(ids.map(id=>[id,{resolved:resolved.includes(id)}])),
    pendingRequests:async()=>[],kvGet:async()=>undefined,threadGraph:graph,
  };
  const {ResolutionService}=await import('./server/resolution');
  const resolution=new ResolutionService(adapter as never,{isEnabled:()=>true,read:async()=>({coordinatorThreadId:coord})} as never);
  const prior=sdk.call.getMockImplementation()!;
  sdk.call.mockImplementation((method,input)=>method==='taskGates'?resolution.batch(input.threadIds):prior(method,input));
  return resolution;
}

it('shows a retryable board error when the shared project graph returns 503',async()=>{
  const task=thread('Managed task',{parentThreadId:coord});
  sdk.list={status:'ready',threads:[thread(coord),task],projects:[]};
  serve({});
  let offline=true;
  await serveResolution([],async()=>{
    if(offline)throw Object.assign(Error('Service unavailable'),{status:503});
    return sdk.list.threads;
  });
  openOnHold();
  mount();
  expect(await screen.findByText("Couldn’t refresh. Showing the last known state.")).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Resolve'})).toBeNull();
  offline=false;
  fireEvent.click(screen.getByRole('button',{name:'Try again'}));
  expect(await screen.findByRole('button',{name:'Resolve'})).toBeTruthy();
  expect(screen.queryByText("Couldn’t refresh. Showing the last known state.")).toBeNull();
});

it('withholds Reopen only in the history family with a refused helper gate',async()=>{
  const root=thread('Resolved root'),child=thread('Independent helper',{parentThreadId:root.id}),peer=thread('Resolved neighbour');
  sdk.list={status:'ready',threads:[thread(coord),root,child,peer],projects:[]};
  serve({});
  await serveResolution([root.id,peer.id]);
  mount();
  await screen.findByTestId('group-resolved');
  const history=within(openHistory());
  const card=(id:string)=>within(history.getByRole('button',{name:id}).closest('[data-testid="thread-card"]') as HTMLElement);
  expect(await card(peer.id).findByRole('button',{name:'Reopen'})).toBeTruthy();
  expect(card(root.id).queryByRole('button',{name:'Reopen'})).toBeNull();
  expect(screen.queryByText("Couldn’t refresh. Showing the last known state.")).toBeNull();
  expect(screen.queryByRole('button',{name:'Try again'})).toBeNull();
});

it('isolates a standalone helper gate from its request and a finished neighbour',async()=>{
  const parent='Independent parent',child='Review helper',finished='Completed neighbour';
  const native=serveNativePlans([finished],stockPlan);
  native.finish();
  sdk.list.threads.push(thread(parent),thread(child,{parentThreadId:parent,hasPendingInteraction:true}));
  const resolution=await serveResolution();
  const gates=await resolution.batch([parent,child,finished]);
  expect(gates.errors).toEqual([child]);
  expect(await resolution.chatMarks([child])).toEqual({resolved:{}});
  expect(await native.rpc.judgedEndings({threadIds:[child]})).toEqual({facts:{},unavailable:[]});
  mount();
  const request=(await screen.findByText((_,node)=>node?.getAttribute('data-testid')==='row-reason'&&node.textContent==='Review helper · Your decision is needed')).closest('article')!;
  const bulk=await screen.findByRole('button',{name:'Close merged'});
  expect(screen.queryByText("Couldn’t refresh. Showing the last known state.")).toBeNull();
  // The whole row is the action and lands on the asking helper.
  expect(within(request).queryByTestId('row-action')).toBeNull();
  expect(within(request).getByTestId('row').dataset.threadId).toBe(child);
  expect(within(request).queryByRole('button',{name:/^(Resolve|Reopen)$/})).toBeNull();
  fireEvent.click(bulk);
  await waitFor(()=>expect(native.marks).toEqual({[finished]:true}));
});

it.each(['row','transport'])('keeps a single %s gate failure scoped to its source',async failure=>{
  const id='Only member';
  serveNativePlans([id],stockPlan).finish();
  const prior=sdk.call.getMockImplementation()!;
  sdk.call.mockImplementation((method,input)=>{
    if(method!=='taskGates')return prior(method,input);
    if(failure==='transport')throw Error('Gate service offline');
    return {gates:{},errors:input.threadIds};
  });
  mount();
  const card=(await screen.findByRole('button',{name:id})).closest('article')!;
  expect(within(card).getByRole('button',{name:id})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  expect(within(card).queryByRole('button',{name:'Resolve'})).toBeNull();
  expect(!!screen.queryByText("Couldn’t refresh. Showing the last known state.")).toBe(failure==='transport');
  expect(!!screen.queryByRole('button',{name:'Try again'})).toBe(failure==='transport');
});
it('isolates a former coordinator 403 while a verified neighbour retains Resolve landed',async()=>{
  const healthy='Review verified root',bad='Review orphan',former='Former coordinator';
  const native=serveNativePlans([healthy],stockPlan); native.finish();
  sdk.list.threads.push(thread(bad,{parentThreadId:former}));
  const {ResolutionService}=await import('./server/resolution');
  const adapter={
    getThread:async(id:string)=>{if(id===former)throw Object.assign(Error('HTTP 403: thread access denied'),{status:403});return sdk.list.threads.find(row=>row.id===id);},
    metadataBatch:async(ids:string[])=>Object.fromEntries(ids.map(id=>[id,id===bad?{coordinatorThreadId:former}:{}])),
    pendingRequests:async()=>[],kvGet:async()=>undefined,threadGraph:async()=>sdk.list.threads,
  };
  const service=new ResolutionService(adapter as never,{isEnabled:()=>true,read:async()=>({coordinatorThreadId:coord})} as never);
  expect((await service.batch([healthy])).gates[healthy]?.threadId).toBe(healthy);
  expect((await service.batch([healthy,bad])).errors).toEqual([bad]);
  const prior=sdk.call.getMockImplementation()!;
  sdk.call.mockImplementation((method,input)=>method==='taskGates'?service.batch(input.threadIds):prior(method,input));
  mount();
  expect(await screen.findByRole('button',{name:'Close merged'})).toBeTruthy();
  expect(screen.queryByText("Couldn’t refresh. Showing the last known state.")).toBeNull();
  expect(screen.queryByRole('button',{name:'Try again'})).toBeNull();
});

it('reports unreadable shared configuration for two standalone roots',async()=>{
  const ids=['Review plain one','Review plain two'];
  sdk.list={status:'ready',threads:ids.map(id=>thread(id)),projects:[]};
  serve({});
  const {ResolutionService}=await import('./server/resolution');
  const read=vi.fn(async(_projectId:string)=>{throw Error('EIO reading project.json');});
  const service=new ResolutionService({
    getThread:async(id:string)=>sdk.list.threads.find(row=>row.id===id),
    metadataBatch:async()=>({}),pendingRequests:async()=>[],
  } as never,{isEnabled:()=>true,read} as never);
  await expect(service.batch(ids)).rejects.toThrow(/project.json/);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls.every(args=>args[0]===project)).toBe(true);
  const prior=sdk.call.getMockImplementation()!;
  sdk.call.mockImplementation((method,input)=>method==='taskGates'?service.batch(input.threadIds):prior(method,input));
  mount();
  await screen.findByRole('button',{name:ids[0]});
  expect(await screen.findByText("Couldn’t refresh. Showing the last known state.")).toBeTruthy();
  expect(screen.getByRole('button',{name:'Try again'})).toBeTruthy();
});

it('keeps the live root fenced across an archived parent before and after pagination',async()=>{
  const root='Review completed root',middle='Review archived bridge',leaf='Review live grandchild';
  const native=serveNativePlans([root],stockPlan);native.finish();
  const bridge=thread(middle,{parentThreadId:root,isArchived:true,archivedAt:99});
  sdk.list.threads.push(bridge,thread(leaf,{parentThreadId:middle}));
  const service=await serveResolution();
  expect((await service.batch([root,leaf])).errors).toEqual([leaf]);
  const archiveRows:ReturnType<typeof toProjectThread>[]=[];
  const view=mount(project,coord,archiveRows);
  await screen.findByRole('region',{name:'Finished'});
  await waitFor(()=>expect(document.querySelector('.wp-turn-board')?.getAttribute('data-stale')).toBe(null));
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  archiveRows.push(toProjectThread(bridge));view.refresh();
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  expect(native.marks).toEqual({});
});

it('withholds history Reopen across the same archived parent on both sides of pagination',async()=>{
  const root='Review resolved root',middle='Review archived parent',leaf='Review refused leaf',peer='Review resolved peer';
  const bridge=thread(middle,{parentThreadId:root,isArchived:true,archivedAt:99});
  sdk.list={status:'ready',threads:[thread(root),bridge,thread(leaf,{parentThreadId:middle}),thread(peer)],projects:[]};
  serve({});
  const service=await serveResolution([root,peer]);
  expect((await service.batch([root,leaf,peer])).errors).toEqual([leaf]);
  const archiveRows:ReturnType<typeof toProjectThread>[]=[];
  const view=mount(project,coord,archiveRows);
  await screen.findByTestId('group-resolved');
  const card=(id:string)=>within(within(openHistory()).getByRole('button',{name:id}).closest('[data-testid="thread-card"]') as HTMLElement);
  expect(await card(peer).findByRole('button',{name:'Reopen'})).toBeTruthy();
  expect(card(root).queryByRole('button',{name:'Reopen'})).toBeNull();
  archiveRows.push(toProjectThread(bridge));view.refresh();
  await waitFor(()=>expect(card(root).queryByRole('button',{name:'Reopen'})).toBeNull());
  expect(card(peer).getByRole('button',{name:'Reopen'})).toBeTruthy();
});

// Verify finding F1 (thr_gzw87hscaj): a fully archived family is absent from the server's family map.
it('keeps an archived helper inside its archived root in history',async()=>{
  const live=thread('Live direction',{parentThreadId:coord});
  const root=thread('Archived root',{parentThreadId:coord,isArchived:true,archivedAt:90});
  const helper=thread('Archived helper',{parentThreadId:root.id,isArchived:true,archivedAt:91});
  sdk.list={status:'ready',threads:[thread(coord,{latestAttentionAt:0}),live,root,helper],projects:[]};
  serve({});
  await serveResolution([]);
  mount(project,coord,[toProjectThread(root),toProjectThread(helper)]);
  await screen.findByTestId('group-resolved');
  const history=within(openHistory());
  await waitFor(()=>expect(history.getByRole('button',{name:root.id})).toBeTruthy());
  const rootCard=history.getByRole('button',{name:root.id}).closest('[data-testid="thread-card"]');
  const helperButton=history.queryByRole('button',{name:helper.id});
  expect(helperButton===null||helperButton.closest('[data-testid="thread-card"]')===rootCard).toBe(true);
});
