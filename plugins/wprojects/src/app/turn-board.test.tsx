// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {Overview} from './Overview';
import {makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
import type {JudgedEnding} from '../thread-turn';

afterEach(()=>{cleanup();uiStore.reset();vi.useRealTimers();});

it('keeps plans in details and closes only a current confirmed finish with complete progress and landed git',async()=>{
  const ids=['landed','hold','changed','unfinished','unknown','explicit'];
  const threads=ids.map(id=>makeThread({id,title:id,parentId:null,latestAttentionAt:22,environmentId:id==='unknown'?undefined:null}));
  const outcome={outcomeId:'o',threadId:'explicit',kind:'result' as const,summary:'Done',createdAt:20};
  const helper=root('Check',{parentId:'landed'});
  const world=makeWorld({threads:[...threads,helper],state:makeState({turnOutcomes:{explicit:{state:'outcome',running:false,hasAnyOutcome:true,latestWorkTurn:'turn',outcome}}})});
  const {adapter,calls}=makeAdapter(world);
  const verdicts:Record<string,JudgedEnding>=Object.fromEntries(ids.filter(id=>id!=='explicit').map(id=>[id,{kind:id==='hold'?'onHold':'finished',messageAt:20,attentionAt:id==='changed'?21:22,...(id==='unfinished'?{}:{completedPlan:proof(id)})}]));
  adapter.useJudgedEndings=()=>({status:'ready',data:verdicts});
  adapter.useThreadPlans=requested=>planRead(requested,id=>id===helper.id?'completed':'none');
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const finished=screen.getByRole('region',{name:'Finished'});
  expect(within(finished).getByRole('button',{name:'explicit'})).toBeTruthy();
  expect(within(finished).queryByRole('button',{name:'changed'})).toBeNull();
  const card=within(finished).getByRole('button',{name:'landed'}).closest('article')!;
  const details=card.querySelector<HTMLElement>('.wp-turn-disclosure')!;
  expect(within(details).getByRole('button',{name:'Details'}).getAttribute('aria-expanded')).toBe('false');fireEvent.click(within(details).getByText('Details'));
  expect(within(details).getByRole('button',{name:'Details'}).getAttribute('aria-expanded')).toBe('true');expect(details.querySelector('.wp-row-progress')).toBeTruthy();
  fireEvent.click(within(finished).getByRole('button',{name:'Resolve landed'}));
  await waitFor(()=>expect(calls.setResolved).toHaveBeenCalledWith('landed',true,world.state?.projectId));
  expect(calls.setResolved).toHaveBeenCalledTimes(1);
});

it('opens each question at its asking helper',()=>{
  const parent=makeThread({id:'p',title:'Task'});
  const a=makeThread({id:'a',parentId:'p',title:'Contrast review',hasPendingInteraction:true});
  const b=makeThread({id:'b',parentId:'p',title:'Layout review',hasPendingInteraction:true});
  const world=makeWorld({threads:[parent,a,b],state:makeState({questions:{a:{kind:'user_question',text:'Keep the lighter outline?'},b:{kind:'approval'}}})});
  const {adapter,calls}=makeAdapter(world);
  const show=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  render(show());
  const section=screen.getByRole('region',{name:'Your turn'});
  expect(within(section).getAllByTestId('thread-card')).toHaveLength(1);
  fireEvent.click(within(section).getByRole('button',{name:'Answer'}));expect(calls.open).toHaveBeenLastCalledWith('a',expect.anything());
  fireEvent.click(within(section).getByRole('button',{name:'Review request'}));expect(calls.open).toHaveBeenLastCalledWith('b',expect.anything());
});

const finishedAt=22;
const root=(id:string,props:Partial<ReturnType<typeof makeThread>>={})=>makeThread({id,title:id,parentId:null,environmentId:null,latestAttentionAt:finishedAt,...props});
const proof=(id:string)=>({runId:id,messageId:'after-plan',messageRevision:4,planRevision:3,steps:['Verify '+id]});
const finished=(threads:ReturnType<typeof makeThread>[])=>Object.fromEntries(threads.map(({id})=>[id,{kind:'finished' as const,messageAt:20,attentionAt:finishedAt,completedPlan:proof(id)}]));
const planRead=(ids:readonly string[],pick:(id:string)=>'completed'|'pending'|'none'=()=> 'none',status:'ready'|'loading'='ready')=>({
 status,requestedThreadIds:ids,loadedThreadIds:status==='ready'?ids:[],errors:{},refresh:async()=>{},
 plans:Object.fromEntries(ids.map(threadId=>[threadId,{threadId,revision:1,ownAttention:'none' as const,attentionInteractionIds:[],unboundInteractionIds:[],historyTruncated:false,previousPlans:[],
   current:pick(threadId)==='none'?null:{sourceSeq:1,updatedAt:1,items:[{id:'step',text:'Verify '+threadId,status:pick(threadId) as 'completed'|'pending',interactionIds:[]}]}}])),
});

it.each([false,true])('a completed helper never substitutes for the root own plan (helper first: %s)',helperFirst=>{
  const a=root('root'),b=root('helper',{parentId:a.id});
  const world=makeWorld({threads:helperFirst?[b,a]:[a,b]});
  const {adapter}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:{[a.id]:{kind:'finished',messageAt:20,attentionAt:finishedAt}}});
  adapter.useThreadPlans=ids=>planRead(ids,id=>id===a.id?'none':'completed');
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const {rerender}=render(content());
  expect(screen.queryByRole('button',{name:'Resolve landed'})).toBeNull();
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([a])});
  rerender(content());
  const details=within(screen.getByRole('region',{name:'Finished'})).getByText('Details').closest('details')!;
  expect(within(details).getByText('2/2')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Resolve landed'})).toBeTruthy();
});

it('stops issuing resolves when completed coverage becomes held, even before the fresh pending plan arrives',async()=>{
  const a=root('first'),b=root('second');
  const world=makeWorld({threads:[a,b]});
  const {adapter,calls}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([a,b])});
  adapter.useThreadPlans=ids=>planRead(ids);
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const {rerender}=render(content());
  let finish!:()=>void;
  calls.setResolved.mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve(undefined);}));
  fireEvent.click(screen.getByRole('button',{name:'Resolve landed'}));
  expect(calls.setResolved).toHaveBeenCalledWith('first',true,world.state?.projectId);
  adapter.useThreadPlans=ids=>planRead(ids,undefined,'loading');
  rerender(content());
  await act(async()=>finish());
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Resolve landed'})).toBeNull());
  adapter.useThreadPlans=ids=>planRead(ids,id=>id===b.id?'pending':'none');
  world.marks.first=true;
  rerender(content());
  expect(calls.setResolved.mock.calls).toEqual([['first',true,world.state?.projectId]]);
  expect(screen.queryByRole('button',{name:'Resolve landed'})).toBeNull();
});

it('renders the result-delivery failure in Details when a helper question controls the row',()=>{
  const a=root('result'),b=root('review',{parentId:a.id,hasPendingInteraction:true});
  const world=makeWorld({threads:[a,b],state:makeState({outcomes:{result:{since:0,taskManaged:true,route:{loop:false,retrying:false,retried:false,failedTwice:false,deliveryFailed:true}}}})});
  const {adapter}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([a])});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByText('Result not delivered').closest('details')).not.toBeNull();
});

it('retains an idle background agent in Details without treating the row as Working',()=>{
  const member=root('waiting',{backgroundAgents:1});
  const {adapter}=makeAdapter(makeWorld({threads:[member]}));
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'On hold'})).getByTestId('thread-card');
  expect(within(card).getByText('Background task still open').closest('details')).not.toBeNull();
});

it('keeps a same-thread failure reason and skipped continuation in Details next to an owner question',()=>{
  const member=root('blocked',{hasPendingInteraction:true,indicator:'unread-error',indicatorLabel:'Provider rate limit'});
  const world=makeWorld({threads:[member],state:makeState({questions:{blocked:{kind:'user_question',text:'Choose a provider'}}})});
  const {adapter}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:{blocked:{kind:'off',messageAt:20,attentionAt:finishedAt,details:['A newer turn replaced the scheduled continuation']}}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByText('Choose a provider')).toBeTruthy();
  expect(within(card).getByText('Failed · Provider rate limit').closest('details')).not.toBeNull();
  expect(within(card).getByText('A newer turn replaced the scheduled continuation').closest('details')).not.toBeNull();
});

it('keeps the last countdown still and disables bulk resolution when marks are not verified',()=>{
  vi.useFakeTimers();
  const a=root('countdown'),b=root('completed');
  const world=makeWorld({threads:[a,b]});
  const {adapter}=makeAdapter(world);
  const dueAt=Date.now()+30_000;
  adapter.useJudgedEndings=()=>({status:'ready',data:{...finished([b]),countdown:{kind:'scheduled',messageAt:20,attentionAt:finishedAt,dueAt}}});
  adapter.useThreadPlans=ids=>planRead(ids);
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const view=render(content());
  expect(screen.getByRole('button',{name:'Resolve landed'})).toBeTruthy();
  act(()=>vi.advanceTimersByTime(10_000));
  expect(screen.getByText('I’ll continue in 20s')).toBeTruthy();
  world.marksStatus='loading';
  view.rerender(content());
  expect(screen.queryByRole('button',{name:'Resolve landed'})).toBeNull();
  act(()=>vi.advanceTimersByTime(30_000));
  expect(screen.getByText('I’ll continue in 20s')).toBeTruthy();
  world.marksStatus='ready';
  view.rerender(content());
  expect(screen.getByText('Checking whether the thread continued')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Resolve landed'})).toBeTruthy();
});

it('withholds Resolve landed during disconnect and recovery even with ready cached data',()=>{
  const thread=root('standalone');
  const {adapter}=makeAdapter(makeWorld({threads:[thread]}));
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([thread])});
  adapter.useThreadPlans=ids=>planRead(ids);
  const read=adapter.useProjectState;
  let freshness:'disconnected'|'recovering'|undefined;
  adapter.useProjectState=(...args)=>({...read(...args),displayFreshness:freshness});
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const view=render(content());
  expect(screen.getByRole('button',{name:'Resolve landed'})).toBeTruthy();
  freshness='disconnected';view.rerender(content());
  expect(screen.getByText("Couldn't refresh threads")).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Resolve landed'})).toBeNull();
  freshness='recovering';view.rerender(content());
  expect(screen.queryByRole('button',{name:'Resolve landed'})).toBeNull();
  freshness=undefined;view.rerender(content());
  expect(screen.getByRole('button',{name:'Resolve landed'})).toBeTruthy();
});

it.each([
  ['unconfirmed','Continuation unconfirmed after restart','Check thread'],
  ['exhausted','Paused after repeated attempts','Review thread'],
] as const)('keeps the %s check and its chat action in Details when failure is primary',(kind,reason,action)=>{
  const thread=root('collision',{status:'error'});
  const {adapter,calls}=makeAdapter(makeWorld({threads:[thread]}));
  adapter.useJudgedEndings=()=>({status:'ready',data:{[thread.id]:{kind,attentionAt:finishedAt,messageAt:20}}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByText('Failed').closest('details')).toBeNull();
  const details=within(card).getByText('Details').closest('details')!;
  fireEvent.click(within(details).getByText('Details'));
  expect(within(details).getByText(reason)).toBeTruthy();
  fireEvent.click(within(details).getByRole('button',{name:action}));
  expect(calls.open).toHaveBeenCalledWith(thread.id,expect.anything());
});

it('keeps a helper request primary and exposes the parent restart check through Details',()=>{
  const parent=root('parent'), helper=root('helper',{parentId:'parent',hasPendingInteraction:true});
  const world=makeWorld({threads:[parent,helper],state:makeState({questions:{helper:{kind:'user_question',text:'Approve this follow-up?'}}})});
  const {adapter,calls}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:{parent:{kind:'unconfirmed',messageAt:20,attentionAt:finishedAt}}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByText(/Approve this follow-up/).closest('details')).toBeNull();
  const details=within(card).getByRole('button',{name:'Details',expanded:false});
  fireEvent.click(details);
  expect(within(card).getByText('Continuation unconfirmed after restart').closest('details')?.open).toBe(true);
  fireEvent.click(within(card).getByRole('button',{name:'Check thread'}));
  expect(calls.open).toHaveBeenLastCalledWith('parent',expect.anything());
});
