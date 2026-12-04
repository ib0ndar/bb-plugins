// @vitest-environment jsdom
// Task Board v1.2 slice 2a: live sub-processes as line-2 dots, their readout and their expansion lines.
import {afterEach,describe,expect,it} from 'vitest';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {ThreadCards} from './ThreadCards';
import {makeAdapter,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
import {liveSubprocesses,rowSteps} from './thread-row-model';
import type {PlanStepStatus,ThreadPlanView} from './thread-plans';
import type {OutcomeView,ProjectThread} from '../types';
afterEach(()=>{cleanup();uiStore.reset();});
const plan=(threadId:string,statuses:PlanStepStatus[]):ThreadPlanView=>({threadId,revision:1,current:statuses.length?{sourceSeq:1,updatedAt:1,items:statuses.map((status,i)=>({id:String(i),text:`${threadId} step ${i}`,status,interactionIds:[]}))}:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]});
const roles=(map:Record<string,string>)=>Object.fromEntries(Object.entries(map).map(([id,role])=>[id,{role,since:1}])) as Record<string,OutcomeView>;
function board(threads:ProjectThread[],plans:Record<string,ThreadPlanView>,outcomes:Record<string,OutcomeView>={}){
 const {adapter,calls}=makeAdapter(makeWorld({threads}));
 const loaded=Object.keys(plans);
 render(withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={threads} outcomes={outcomes} plans={{status:'ready',plans,errors:{},requestedThreadIds:loaded,loadedThreadIds:loaded,refresh:async()=>{}}} marks={{}}/>));
 return calls;
}
const card=(title:string)=>screen.getByRole('button',{name:title}).closest<HTMLElement>('[data-testid=thread-card]')!;
const fresh=()=>Date.now()-5*60000,stale=()=>Date.now()-31*60000,ago=Date.now()-120000;

describe('live sub-process definition',()=>{
 it('lists running helpers and fresh background work of open members, in member order',()=>{
  const members=[
   makeThread({id:'a',title:'Alpha',backgroundCommands:2,backgroundActivityAt:fresh()}),
   makeThread({id:'h1',title:'Review',parentId:'a',status:'active'}),
   makeThread({id:'h2',title:'Tests',parentId:'a',backgroundCommands:1,backgroundAgents:1,backgroundActivityAt:fresh()}),
   makeThread({id:'h3',title:'Old',parentId:'a',backgroundCommands:3,backgroundActivityAt:stale()}),
   makeThread({id:'h4',title:'Closed',parentId:'a',status:'active',archivedAt:5,backgroundCommands:1,backgroundActivityAt:fresh()}),
   makeThread({id:'h5',title:'Marked',parentId:'a',status:'active'}),
   makeThread({id:'h6',title:'Bare',parentId:'a',status:'active'}),
  ];
  const plans={a:plan('a',['in_progress']),h1:plan('h1',['completed','in_progress']),h4:plan('h4',['in_progress'])};
  const marks={h5:true},steps=rowSteps(members,plans,marks);
  const live=liveSubprocesses({members,steps},{plans,errors:{}},roles({h1:'reviewer',h6:''}),marks);
  expect(live).toEqual([
   {kind:'background',id:'background:a',threadId:'a',lead:'background',title:undefined,detail:['2 commands','5m']},
   {kind:'helper',id:'helper:h1',threadId:'h1',lead:'reviewer',title:'Review',detail:['1/2']},
   {kind:'background',id:'background:h2',threadId:'h2',lead:'background',title:'Tests',detail:['1 command','1 agent','5m']},
   {kind:'helper',id:'helper:h6',threadId:'h6',lead:undefined,title:'Bare',detail:[]},
  ]);
 });
 it('keeps fresh work without an activity time and drops the age; an unreadable helper plan has no count',()=>{
  const members=[makeThread({id:'a',title:'Alpha',backgroundAgents:2,updatedAt:Date.now()}),makeThread({id:'h',title:'Helper',parentId:'a',status:'active'})];
  const plans={a:plan('a',[]),h:plan('h',['completed'])},steps=rowSteps(members,plans,{});
  expect(liveSubprocesses({members,steps},{plans,errors:{h:'boom'}}).map(s=>s.detail)).toEqual([['2 agents'],[]]);
 });
});

describe('line-2 dots and readout',()=>{
 const five=()=>[makeThread({id:'a',title:'Alpha',status:'active',latestAttentionAt:ago}),...[1,2,3,4,5].map(n=>makeThread({id:'h'+n,title:'Helper '+n,parentId:'a',status:'active'}))];
 it('draws one dot per live sub-process, at most three, then +N inside the toggle',()=>{
  board(five(),{coord:plan('coord',[]),a:plan('a',['in_progress'])});
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'}),dots=toggle.querySelector('.wp-live-dots')!;
  expect(dots.querySelectorAll('i')).toHaveLength(3);expect(dots.querySelector('.wp-live-more')!.textContent).toBe('+2');
  expect(dots.getAttribute('aria-hidden')).toBe('true');expect(dots.querySelector('button,[tabindex]')).toBeNull();
  expect(toggle.querySelector('.wp-progress-segments')!.nextElementSibling).toBe(dots);
 });
 it('reads a dot in place of count and age, shares one state with the scrub and restores on leave',()=>{
  const threads=[makeThread({id:'a',title:'Alpha',status:'active',latestAttentionAt:ago,backgroundCommands:1,backgroundActivityAt:fresh()}),makeThread({id:'h',title:'Review the long helper title',parentId:'a',status:'active'})];
  board(threads,{coord:plan('coord',[]),a:plan('a',['completed','in_progress']),h:plan('h',['completed','pending','pending'])},roles({h:'reviewer'}));
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'}),dots=toggle.querySelectorAll('.wp-live-dots i');
  fireEvent.pointerEnter(dots[1]!);
  const readout=screen.getByTestId('scrub-readout');
  expect(Array.from(readout.children).map(c=>c.textContent)).toEqual(['● reviewer','· Review the long helper title','· 1/3']);
  expect(readout.querySelector('.wp-scrub-text')!.textContent).toBe('· Review the long helper title');
  expect(toggle.querySelector('.wp-progress-count')).toBeNull();expect(toggle.querySelector('.wp-thread-age')).toBeNull();expect(dots[1]!.hasAttribute('data-scrub')).toBe(true);
  fireEvent.pointerEnter(dots[0]!);
  expect(Array.from(screen.getByTestId('scrub-readout').children).map(c=>c.textContent)).toEqual(['● background','· 1 command','· 5m']);
  fireEvent.pointerEnter(toggle.querySelectorAll('.wp-progress-segments i')[0]!);
  expect(screen.getAllByTestId('scrub-readout')).toHaveLength(1);expect(dots[0]!.hasAttribute('data-scrub')).toBe(false);
  fireEvent.pointerLeave(toggle);
  expect(screen.queryByTestId('scrub-readout')).toBeNull();expect(within(toggle).getByText('1/3')).toBeTruthy();expect(within(toggle).getByText('2m ago')).toBeTruthy();
 });
 it('a completed plan with fresh background work is Working with a dot; once quiet it is Finished with none',()=>{
  board([makeThread({id:'a',title:'Alpha',latestAttentionAt:ago,backgroundCommands:1,backgroundActivityAt:fresh()}),makeThread({id:'b',title:'Beta',latestAttentionAt:ago,backgroundCommands:1,backgroundActivityAt:stale()})],{coord:plan('coord',[]),a:plan('a',['completed','completed']),b:plan('b',['completed','completed'])});
  const live=card('Alpha'),quiet=card('Beta');
  expect(screen.getByTestId('group-working').contains(live)).toBe(true);expect(live.querySelectorAll('.wp-live-dots i')).toHaveLength(1);
  expect(screen.getByTestId('group-finished').contains(quiet)).toBe(true);expect(quiet.querySelector('.wp-live-dots')).toBeNull();expect(quiet.querySelector('.wp-finished-meta')!.textContent).toBe('2/2 · 2m ago');
 });
});

describe('dots follow the Board\'s open members',()=>{
 it('draws no dot for work under a closed helper, on a resolved row, or on a Finished row',()=>{
  const bg={backgroundCommands:1,backgroundActivityAt:fresh()};
  const threads=[
   makeThread({id:'a',title:'Alpha',latestAttentionAt:ago}),makeThread({id:'ah',title:'Closed helper',parentId:'a',archivedAt:5}),makeThread({id:'ad',title:'Deep',parentId:'ah',...bg}),
   makeThread({id:'b',title:'Beta',latestAttentionAt:ago,archivedAt:5}),makeThread({id:'bh',title:'Open helper',parentId:'b',...bg}),
   makeThread({id:'c',title:'Gamma',latestAttentionAt:ago}),makeThread({id:'ch',title:'Errored helper',parentId:'c',status:'error',...bg}),
  ];
  board(threads,{coord:plan('coord',[]),a:plan('a',['completed','pending']),ah:plan('ah',[]),ad:plan('ad',[]),b:plan('b',['completed']),bh:plan('bh',[]),c:plan('c',['completed'])});
  // Gamma's errored helper has no loaded plan: progress is unknown, so the row is one-line Finished.
  expect(screen.getByTestId('group-stoppedEarly').contains(card('Alpha'))).toBe(true);
  expect(screen.getByTestId('group-finished').contains(card('Gamma'))).toBe(true);
  expect(document.querySelectorAll('.wp-live-dots')).toHaveLength(0);
 });
});

describe('live sub-process lines',()=>{
 const threads=()=>[
  makeThread({id:'a',title:'Alpha',status:'active',backgroundCommands:2,backgroundActivityAt:fresh()}),
  makeThread({id:'h',title:'Review',parentId:'a',status:'active'}),
  makeThread({id:'f',title:'Broken',parentId:'a',status:'error'}),
  makeThread({id:'q',title:'Later',parentId:'a',status:'idle',backgroundCommands:1,backgroundActivityAt:fresh()}),
 ];
 const plans=()=>({coord:plan('coord',[]),a:plan('a',['completed','in_progress','pending','pending','pending']),h:plan('h',['pending']),f:{...plan('f',['failed']),ownAttention:'failed' as const},q:plan('q',['pending'])});
 it('follow the root current step with chips, before other live helpers and pending items',()=>{
  board(threads(),plans(),roles({h:'reviewer',f:'builder'}));
  fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Alpha'}));
  const list=screen.getByRole('list');
  expect(Array.from(list.children).map(li=>[li.getAttribute('data-kind'),li.textContent])).toEqual([
   [null,'1 done'],['step','a step 1'],['background','2 commands · 5mbackground'],['helper','Reviewreviewer'],
   ['background','Later · 1 command · 5mbackground'],['helper','Broken'],['step','a step 2'],['step','a step 3'],[null,'+2 more'],
  ]);
  expect(within(list).getByRole('button',{name:'Review'}).querySelector('.wp-helper-role')!.textContent).toBe('reviewer');
  expect(within(list).getByRole('button',{name:'Broken'}).querySelector('.wp-helper-role')).toBeNull();
  expect(card('Alpha').querySelector('.wp-thread-line .wp-helper-role')).toBeNull();
 });
 it('opens the member chat from a background line and highlights a line from its dot',()=>{
  const calls=board(threads(),plans());
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'});fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button',{name:'background · Later · 1 command · 5m'}));
  expect(calls.open).toHaveBeenCalledOnce();expect(calls.open.mock.calls[0]![0]).toBe('q');
  fireEvent.pointerEnter(toggle.querySelectorAll('.wp-live-dots i')[2]!);
  expect(Array.from(document.querySelectorAll('li[data-scrub]')).map(li=>li.getAttribute('data-kind')+':'+li.textContent)).toEqual(['background:Later · 1 command · 5mbackground']);
  fireEvent.pointerEnter(toggle.querySelectorAll('.wp-live-dots i')[1]!);
  expect(Array.from(document.querySelectorAll('li[data-scrub]')).map(li=>li.textContent)).toEqual(['Review']);
 });
 it('gives a row without a plan a toggle when it has live background work',()=>{
  board([makeThread({id:'a',title:'Alpha',status:'active',latestAttentionAt:ago,backgroundAgents:1,backgroundActivityAt:fresh()})],{coord:plan('coord',[]),a:plan('a',[])});
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'});
  expect(toggle.querySelectorAll('.wp-live-dots i')).toHaveLength(1);expect(toggle.querySelector('.wp-row-progress')).toBeNull();
  fireEvent.click(toggle);
  expect(Array.from(screen.getByRole('list').children).map(li=>li.textContent)).toEqual(['1 agent · 5mbackground']);
 });
});
