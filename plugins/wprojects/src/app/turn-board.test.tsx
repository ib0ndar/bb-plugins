// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {Overview} from './Overview';
import {MERGED_ENV,makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
import type {JudgedEnding} from '../thread-turn';

afterEach(()=>{cleanup();uiStore.reset();vi.useRealTimers();});

it('shows plan progress as a bar and closes only a current confirmed finish with complete progress and landed git',async()=>{
  const ids=['landed','hold','changed','unfinished','unknown','explicit'];
  const threads=ids.map(id=>makeThread({id,title:id,parentId:null,latestAttentionAt:22,environmentId:id==='unknown'?undefined:MERGED_ENV}));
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
  // Progress is a 2px bar under the title; the steps themselves live in the thread (owner, 2026-12-05).
  expect(within(card).queryByTestId('row-fold')).toBeNull();expect(card.querySelector('.wp-tr-panel')).toBeNull();
  expect(Array.from(within(card).getByTestId('row-progress').querySelectorAll('i')).map(i=>i.dataset.status)).toEqual(['completed','completed']);
  fireEvent.click(within(finished).getByRole('button',{name:'Close merged'}));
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
  // The whole row is the action and lands on the first asking helper; the other question waits in the thread.
  expect(within(section).queryByTestId('row-action')).toBeNull();expect(within(section).queryByTestId('row-fold')).toBeNull();
  const row=within(section).getByTestId('row');expect(row.getAttribute('data-thread-id')).toBe('a');
  fireEvent.click(row);expect(calls.open).toHaveBeenLastCalledWith('a',expect.anything());
});

const finishedAt=22;
const root=(id:string,props:Partial<ReturnType<typeof makeThread>>={})=>makeThread({id,title:id,parentId:null,environmentId:MERGED_ENV,latestAttentionAt:finishedAt,...props});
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
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([a])});
  rerender(content());
  expect(Array.from(within(screen.getByRole('region',{name:'Finished'})).getByTestId('row-progress').querySelectorAll('i')).map(i=>i.dataset.status)).toEqual(['completed','completed']);
  expect(screen.getByRole('button',{name:'Close merged'})).toBeTruthy();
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
  fireEvent.click(screen.getByRole('button',{name:'Close merged'}));
  expect(calls.setResolved).toHaveBeenCalledWith('first',true,world.state?.projectId);
  adapter.useThreadPlans=ids=>planRead(ids,undefined,'loading');
  rerender(content());
  await act(async()=>finish());
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull());
  adapter.useThreadPlans=ids=>planRead(ids,id=>id===b.id?'pending':'none');
  world.marks.first=true;
  rerender(content());
  expect(calls.setResolved.mock.calls).toEqual([['first',true,world.state?.projectId]]);
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
});

it('keeps a helper question as the row reason and leaves the result-delivery failure to the thread',()=>{
  const a=root('result'),b=root('review',{parentId:a.id,hasPendingInteraction:true});
  const world=makeWorld({threads:[a,b],state:makeState({outcomes:{result:{since:0,taskManaged:true,route:{loop:false,retrying:false,retried:false,failedTwice:false,deliveryFailed:true}}}})});
  const {adapter}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([a])});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).queryByText(/Result not delivered/)).toBeNull();
  expect(within(card).getByTestId('row').getAttribute('data-thread-id')).toBe('review');
});

it('does not treat a row with an idle background agent as Working',()=>{
  const member=root('waiting',{backgroundAgents:1});
  const {adapter}=makeAdapter(makeWorld({threads:[member]}));
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const hold=screen.getByRole('region',{name:'On hold'});
  fireEvent.click(within(hold).getByRole('button',{name:/^On hold/}));
  const card=within(hold).getByTestId('thread-card');
  expect(card.querySelector('.wp-tr-glyph [data-state=working]')).toBeNull();
});

it('keeps the owner question as the reason over a same-thread failure and a skipped continuation',()=>{
  const member=root('blocked',{hasPendingInteraction:true,indicator:'unread-error',indicatorLabel:'Provider rate limit'});
  const world=makeWorld({threads:[member],state:makeState({questions:{blocked:{kind:'user_question',text:'Choose a provider'}}})});
  const {adapter}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:{blocked:{kind:'off',messageAt:20,attentionAt:finishedAt,details:['A newer turn replaced the scheduled continuation']}}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByText('Choose a provider')).toBeTruthy();
  expect(within(card).getByTestId('row-reason').textContent).toBe('Choose a provider');
  expect(within(card).queryByTestId('row-fold')).toBeNull();
});

it('keeps the last countdown still and disables bulk resolution when marks are not verified',()=>{
  vi.useFakeTimers();
  const a=root('countdown'),b=root('completed');
  const world=makeWorld({threads:[a,b]});
  const {adapter}=makeAdapter(world);
  const dueAt=Date.now()+30_000;
  // A Nudger countdown with Now/Stop keeps its seconds on the row; without them the glyph alone says it.
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([b])});
  adapter.useContinuations=()=>({data:{countdown:{state:'countdown',dueAt,checkIn:false}},act:async()=>{}});
  adapter.useThreadPlans=ids=>planRead(ids);
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const view=render(content());
  expect(screen.getByRole('button',{name:'Close merged'})).toBeTruthy();
  act(()=>vi.advanceTimersByTime(10_000));
  expect(screen.getByText('Continues on its own in 20s')).toBeTruthy();
  world.marksStatus='loading';
  view.rerender(content());
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  act(()=>vi.advanceTimersByTime(30_000));
  expect(screen.getByText('Continues on its own in 20s')).toBeTruthy();
  world.marksStatus='ready';
  view.rerender(content());
  expect(screen.getByText('Checking whether it continued')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Close merged'})).toBeTruthy();
});

it('withholds Close merged during disconnect and recovery even with ready cached data',()=>{
  const thread=root('standalone');
  const {adapter}=makeAdapter(makeWorld({threads:[thread]}));
  adapter.useJudgedEndings=()=>({status:'ready',data:finished([thread])});
  adapter.useThreadPlans=ids=>planRead(ids);
  const read=adapter.useProjectState;
  let freshness:'disconnected'|'recovering'|undefined;
  adapter.useProjectState=(...args)=>({...read(...args),displayFreshness:freshness});
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const view=render(content());
  expect(screen.getByRole('button',{name:'Close merged'})).toBeTruthy();
  freshness='disconnected';view.rerender(content());
  expect(screen.getByText("Couldn’t refresh. Showing the last known state.")).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  freshness='recovering';view.rerender(content());
  expect(screen.queryByRole('button',{name:'Close merged'})).toBeNull();
  freshness=undefined;view.rerender(content());
  expect(screen.getByRole('button',{name:'Close merged'})).toBeTruthy();
});

it.each([
  ['unconfirmed','Continuation unconfirmed after restart'],
  ['exhausted','Paused after repeated attempts'],
] as const)('keeps failure primary over the %s check and opens the thread from the row',(kind,reason)=>{
  const thread=root('collision',{status:'error'});
  const {adapter,calls}=makeAdapter(makeWorld({threads:[thread]}));
  adapter.useJudgedEndings=()=>({status:'ready',data:{[thread.id]:{kind,attentionAt:finishedAt,messageAt:20}}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByTestId('row-reason').textContent).toBe('Stopped with an error');
  expect(within(card).queryByText(reason)).toBeNull();
  fireEvent.click(within(card).getByTestId('row'));
  expect(calls.open).toHaveBeenCalledWith(thread.id,expect.anything());
});

it('keeps a helper request primary and opens the asking helper from the row',()=>{
  const parent=root('parent'), helper=root('helper',{parentId:'parent',hasPendingInteraction:true});
  const world=makeWorld({threads:[parent,helper],state:makeState({questions:{helper:{kind:'user_question',text:'Approve this follow-up?'}}})});
  const {adapter,calls}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:{parent:{kind:'unconfirmed',messageAt:20,attentionAt:finishedAt}}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const card=within(screen.getByRole('region',{name:'Your turn'})).getByTestId('thread-card');
  expect(within(card).getByTestId('row-reason').textContent).toContain('Approve this follow-up');
  expect(within(card).getByTestId('row').getAttribute('data-thread-id')).toBe('helper');
  expect(within(card).queryByText('Continuation unconfirmed after restart')).toBeNull();
  fireEvent.click(within(card).getByTestId('row'));
  expect(calls.open).toHaveBeenLastCalledWith('helper',expect.anything());
});
