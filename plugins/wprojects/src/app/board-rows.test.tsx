// @vitest-environment jsdom
// Board rows after the item-4 redesign (owner, 2026-12-05): the whole row opens the thread, progress is a bar,
// the reason line and group counts show only where they are the news, On hold starts collapsed, "+ New" sits in
// the first group header.
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {Overview} from './Overview';
import {MERGED_ENV,makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';

// onNew opens the new-task form; its own flow is covered elsewhere.
vi.mock('./NewDirection',()=>({NewDirection:()=><div data-testid="new-direction"/>}));

afterEach(()=>{cleanup();uiStore.reset();vi.useRealTimers();});

const root=(id:string,props:Partial<ReturnType<typeof makeThread>>={})=>makeThread({id,title:id,parentId:null,environmentId:MERGED_ENV,latestAttentionAt:22,...props});
const finished=(...ids:string[])=>Object.fromEntries(ids.map(id=>[id,{kind:'finished' as const,messageAt:20,attentionAt:22}]));
const group=(name:string)=>screen.getByRole('region',{name});
const head=(name:string)=>within(group(name)).getByRole('button',{name:new RegExp('^'+name)});
const segments=(row:HTMLElement)=>Array.from(within(row).getByTestId('row-progress').querySelectorAll('i')).map(i=>i.dataset.status);

/** Your turn (asking helper), Continuing (running and counting down), On hold, Finished. */
function board(){
  const threads=[root('task'),makeThread({id:'helper',title:'Helper',parentId:'task',hasPendingInteraction:true}),
    root('running',{status:'active'}),root('counting'),root('held'),root('done')];
  const world=makeWorld({threads,state:makeState({questions:{helper:{kind:'user_question',text:'Keep the outline?'}}})});
  const {adapter,calls}=makeAdapter(world);
  adapter.useJudgedEndings=()=>({status:'ready',data:{...finished('done'),held:{kind:'onHold',messageAt:20,attentionAt:22}}});
  const dueAt=Date.now()+30_000;
  adapter.useContinuations=()=>({data:{counting:{state:'countdown',dueAt:dueAt,checkIn:false}},act:async()=>{}});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  return calls;
}

it('in Your turn the whole row opens the lead entry, the asking helper; there is no Open button or fold',()=>{
  const calls=board();
  const row=within(group('Your turn')).getByTestId('row');
  expect(row.getAttribute('data-thread-id')).toBe('helper');
  fireEvent.click(row);expect(calls.open).toHaveBeenLastCalledWith('helper',expect.objectContaining({target:'auto'}));
  expect(screen.queryByTestId('row-action')).toBeNull();expect(screen.queryByTestId('row-fold')).toBeNull();
  expect(document.querySelector('.wp-tr-panel')).toBeNull();
});

it('renders progress as aria-hidden bar segments with no count or step text',()=>{
  const parent=root('task',{status:'active'});
  const {adapter}=makeAdapter(makeWorld({threads:[parent],state:makeState()}));
  const items=(['completed','completed','in_progress','pending'] as const).map((status,i)=>({id:'s'+i,text:'Step '+i,status,interactionIds:[]}));
  adapter.useThreadPlans=ids=>({status:'ready',requestedThreadIds:ids,loadedThreadIds:ids,errors:{},refresh:async()=>{},
    plans:Object.fromEntries(ids.map(threadId=>[threadId,{threadId,revision:1,ownAttention:'none' as const,attentionInteractionIds:[],unboundInteractionIds:[],historyTruncated:false,previousPlans:[],
      current:threadId==='task'?{sourceSeq:1,updatedAt:1,items}:null}]))});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  const row=within(group('Continuing without you')).getByTestId('thread-card');
  expect(within(row).getByTestId('row-progress').getAttribute('aria-hidden')).toBe('true');
  expect(segments(row)).toEqual(['completed','completed','in_progress','pending']);
  expect(row.textContent).not.toMatch(/\d+\/\d+/);expect(within(row).queryByText('Step 2')).toBeNull();
});

it('shows the reason only in Your turn and on a countdown row',()=>{
  vi.useFakeTimers();board();
  expect(within(group('Your turn')).getByTestId('row-reason').textContent).toBe('Helper asks: Keep the outline?');
  act(()=>vi.advanceTimersByTime(10_000));
  const continuing=group('Continuing without you');
  const reasons=within(continuing).getAllByTestId('row-reason');
  expect(reasons).toHaveLength(1);expect(reasons[0]!.textContent).toBe('Continues on its own in 20s');
  expect(reasons[0]!.closest('[data-testid=thread-card]')!.querySelector('[data-thread-id=counting]')).toBeTruthy();
  fireEvent.click(head('On hold'));
  expect(within(group('On hold')).queryByTestId('row-reason')).toBeNull();
  expect(within(group('Finished')).queryByTestId('row-reason')).toBeNull();
});

it('shows no count on any group header, open or collapsed (owner, 2026-12-06)',()=>{
  board();
  const names=['Your turn','Continuing without you','On hold','Finished'];
  const heads=()=>names.map(name=>head(name).textContent);
  expect(heads()).toEqual(names);
  fireEvent.click(head('On hold'));fireEvent.click(head('Continuing without you'));
  expect(heads()).toEqual(names);
  expect(document.querySelector('[data-testid=group-count]')).toBeNull();
});

it('starts On hold collapsed and the active groups expanded',()=>{
  board();
  expect(head('On hold').getAttribute('aria-expanded')).toBe('false');
  expect(within(group('On hold')).queryByTestId('thread-card')).toBeNull();
  for(const name of ['Your turn','Continuing without you','Finished'])expect(head(name).getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(head('On hold'));
  expect(within(group('On hold')).getByRole('button',{name:'held'})).toBeTruthy();
});

it('puts the New icon in the first group header only, and it starts a new task',()=>{
  board();
  const buttons=screen.getAllByTestId('new-direction-button');
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.getAttribute('aria-label')).toBe('New task');
  expect(buttons[0]!.closest('h3')).toBe(head('Your turn').closest('h3'));
  fireEvent.click(buttons[0]!);
  expect(screen.getByTestId('new-direction')).toBeTruthy();
});
