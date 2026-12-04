// @vitest-environment jsdom
// Task Board v1.2 slice 1: line-2 toggle, scrub readout, folded plan and the Idle presentation split.
import {afterEach,describe,expect,it} from 'vitest';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {ThreadCards} from './ThreadCards';
import {makeAdapter,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
import {expansionParts,idleSection,progressBuckets,progressSegments,rowProgress,type RowStep} from './thread-row-model';
import type {PlanStepStatus,ThreadPlanView} from './thread-plans';
import type {GroupTotals} from './group-totals';
import type {ProjectThread} from '../types';
afterEach(()=>{cleanup();uiStore.reset();});
const steps=(statuses:RowStep['status'][]):RowStep[]=>statuses.map((status,i)=>({id:'s'+i,threadId:'t',helper:false,text:'Step '+i,status,interactionIds:[]}));
const plan=(threadId:string,statuses:PlanStepStatus[]):ThreadPlanView=>({threadId,revision:1,current:statuses.length?{sourceSeq:1,updatedAt:1,items:statuses.map((status,i)=>({id:String(i),text:`${threadId} step ${i}`,status,interactionIds:[]}))}:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]});
function board(threads:ProjectThread[],plans:Record<string,ThreadPlanView>,opts:{totals?:GroupTotals}={}){
 const {adapter,calls}=makeAdapter(makeWorld({threads}));
 const loaded=Object.keys(plans);
 const view=render(withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={threads} totals={opts.totals} plans={{status:'ready',plans,errors:{},requestedThreadIds:loaded,loadedThreadIds:loaded,refresh:async()=>{}}} marks={{}}/>));
 return {calls,view};
}
const card=(title:string)=>screen.getByRole('button',{name:title}).closest<HTMLElement>('[data-testid=thread-card]')!;
const heading=(group:string)=>screen.getByTestId('group-'+group).querySelector('[data-group-heading]')!.textContent!.replace(/\s+/g,' ').trim();
const ago=Date.now()-120000;

describe('presentation helpers',()=>{
 it('returns one bucket per step up to ten, unchanged, and derives the bar from the same buckets',()=>{
  const small=steps(['completed','failed','in_progress','needs_input','pending']);
  expect(progressBuckets(small)).toEqual(small.map((step,i)=>({step,from:i,to:i})));
  expect(progressSegments(small)).toEqual(small);
 });
 it('covers every step of a long plan with inclusive ranges and keeps the attention representative',()=>{
  const rows=rowProgress(steps([...Array(9).fill('completed'),'needs_input','pending','pending'])).segments;
  const buckets=progressBuckets(rows);
  expect(buckets).toHaveLength(10);
  expect(buckets.map(b=>[b.from,b.to])).toEqual([[0,0],[1,1],[2,2],[3,3],[4,5],[6,6],[7,7],[8,8],[9,9],[10,11]]);
  expect(buckets[9]!.step.status).toBe('pending');expect(buckets[4]!.step.id).toBe('s4');
  expect(buckets.flatMap(b=>rows.slice(b.from,b.to+1))).toEqual(rows);
  expect(progressSegments(rows)).toEqual(buckets.map(b=>b.step));
  const mixed=progressBuckets(rowProgress(steps([...Array(19).fill('completed'),'failed'])).segments);
  expect(mixed[9]).toMatchObject({from:18,to:19,step:{status:'failed'}});
 });
 it('partitions the open plan around live work in native order',()=>{
  const items=steps(['completed','pending','in_progress','skipped','pending','failed','pending','needs_input','pending']);
  const parts=expansionParts(items);
  expect(parts.done.map(s=>s.id)).toEqual(['s0','s3']);
  expect(parts.shown.map(s=>s.id)).toEqual(['s2','s5','s7','s1','s4']);
  expect(parts.more.map(s=>s.id)).toEqual(['s6','s8']);
  expect(expansionParts(steps(['completed','skipped','completed']))).toEqual({done:[],shown:steps(['completed','skipped','completed']),more:[]});
 });
 it('splits Idle by known incomplete progress; unknown progress and no plan are Finished',()=>{
  expect(idleSection({steps:steps(['completed','pending']),progressKnown:true})).toBe('stoppedEarly');
  expect(idleSection({steps:steps(['completed','pending']),progressKnown:false})).toBe('finished');
  expect(idleSection({steps:steps(['completed','completed']),progressKnown:true})).toBe('finished');
  expect(idleSection({steps:[],progressKnown:true})).toBe('finished');
  expect(idleSection({steps:steps(['skipped']),progressKnown:true})).toBe('finished');
 });
});

describe('row line 2',()=>{
 it('toggles the plan from the whole second line while the title still opens the chat',()=>{
  const {calls}=board([makeThread({id:'a',title:'Alpha',status:'active',latestAttentionAt:ago})],{coord:plan('coord',[]),a:plan('a',['completed','in_progress','pending'])});
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'});
  expect(toggle.classList.contains('wp-thread-metrics')).toBe(true);expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(within(toggle).getByText('1/3')).toBeTruthy();expect(within(toggle).getByText('2m ago')).toBeTruthy();
  fireEvent.click(toggle);expect(toggle.getAttribute('aria-expanded')).toBe('true');expect(screen.getByRole('list')).toBeTruthy();expect(calls.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Alpha'}));expect(calls.open).toHaveBeenCalledOnce();expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(toggle);expect(screen.queryByRole('list')).toBeNull();
 });
 it('shows only the age without a toggle when a row has no steps',()=>{
  board([makeThread({id:'a',title:'Alpha',status:'active',latestAttentionAt:ago})],{coord:plan('coord',[]),a:plan('a',[])});
  expect(screen.queryByRole('button',{name:/Toggle steps/})).toBeNull();expect(card('Alpha').querySelector('.wp-thread-metrics')!.textContent).toBe('2m ago');
 });
 it('replaces count and age with the scrubbed step and restores them on leave',()=>{
  board([makeThread({id:'a',title:'Alpha',status:'active',latestAttentionAt:ago})],{coord:plan('coord',[]),a:plan('a',['completed','in_progress','pending'])});
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'});
  const segments=toggle.querySelectorAll('.wp-progress-segments i');
  fireEvent.pointerEnter(segments[1]!);
  expect(screen.getByTestId('scrub-readout').textContent).toBe('▸ 2/3a step 1');
  expect(toggle.querySelector('.wp-progress-count')).toBeNull();expect(toggle.querySelector('.wp-thread-age')).toBeNull();
  fireEvent.pointerEnter(segments[0]!);expect(screen.getByTestId('scrub-readout').textContent).toBe('✓ 1/3a step 0');
  fireEvent.pointerLeave(toggle);
  expect(screen.queryByTestId('scrub-readout')).toBeNull();expect(within(toggle).getByText('1/3')).toBeTruthy();expect(within(toggle).getByText('2m ago')).toBeTruthy();
 });
 it('reads a bucket by its representative and range, and highlights covered steps or their fold in the open plan',()=>{
  const statuses:PlanStepStatus[]=[...Array(9).fill('completed'),'in_progress','pending','pending'];
  board([makeThread({id:'a',title:'Alpha',status:'active'})],{coord:plan('coord',[]),a:plan('a',statuses)});
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'});fireEvent.click(toggle);
  const segments=toggle.querySelectorAll('.wp-progress-segments i');expect(segments).toHaveLength(10);
  fireEvent.pointerEnter(segments[4]!);
  const readout=screen.getByTestId('scrub-readout');expect(readout.querySelector('.wp-scrub-mark')!.textContent).toBe('✓ 5–6/12');expect(readout.textContent).toBe('✓ 5–6/12a step 4+1');
  expect(screen.getByRole('button',{name:'9 done'}).closest('li')!.hasAttribute('data-scrub')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'9 done'}));
  expect(Array.from(document.querySelectorAll('li[data-scrub]')).map(li=>li.textContent)).toEqual(['a step 4','a step 5']);
  fireEvent.pointerEnter(segments[8]!);expect(screen.getByTestId('scrub-readout').textContent).toBe('▸ 10/12a step 9');
 });
});

describe('folded plan',()=>{
 it('shows done and more folds around live work and keeps them open while the row is open',()=>{
  const statuses:PlanStepStatus[]=['completed','completed','in_progress','pending','pending','pending','pending'];
  board([makeThread({id:'a',title:'Alpha',status:'active'})],{coord:plan('coord',[]),a:plan('a',statuses)});
  const toggle=screen.getByRole('button',{name:'Toggle steps: Alpha'});fireEvent.click(toggle);
  const list=screen.getByRole('list');
  expect(Array.from(list.children).map(li=>li.textContent)).toEqual(['2 done','a step 2','a step 3','a step 4','+2 more']);
  expect(list.querySelector('li[data-status=in_progress]')).toBeTruthy();expect(list.querySelector('[style*=overflow]')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'+2 more'}));fireEvent.click(screen.getByRole('button',{name:'2 done'}));
  expect(screen.getByRole('button',{name:'2 done'}).getAttribute('aria-expanded')).toBe('true');
  expect(Array.from(list.children).map(li=>li.textContent)).toEqual(['2 done','a step 0','a step 1','a step 2','a step 3','a step 4','+2 more','a step 5','a step 6']);
  fireEvent.click(toggle);fireEvent.click(toggle);
  expect(screen.getByRole('button',{name:'2 done'}).getAttribute('aria-expanded')).toBe('false');
 });
 it('places helper references by their status',()=>{
  const threads=[makeThread({id:'a',title:'Alpha',status:'active'}),makeThread({id:'h',title:'Helper',parentId:'a',status:'error'})];
  board(threads,{coord:plan('coord',[]),a:plan('a',['completed','pending','pending','pending']),h:{...plan('h',['failed']),ownAttention:'failed'}});
  fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Alpha'}));
  expect(Array.from(screen.getByRole('list').children).map(li=>li.textContent)).toEqual(['1 done','Helper','a step 1','a step 2','+1 more']);
  expect(screen.getByRole('button',{name:'Helper'}).closest('li')!.getAttribute('data-status')).toBe('failed');
 });
});

describe('Idle sections',()=>{
 const threads=()=>[
  makeThread({id:'stop',title:'Stopped task',latestAttentionAt:ago}),
  makeThread({id:'done',title:'Done task',latestAttentionAt:ago}),
  makeThread({id:'bare',title:'No plan task',latestAttentionAt:ago}),
  makeThread({id:'wait',title:'Queued task',status:'pending'}),
 ];
 const plans=()=>({coord:plan('coord',[]),stop:plan('stop',['completed','pending','pending']),done:plan('done',['completed','completed']),bare:plan('bare',[]),wait:plan('wait',[])});
 it('renders Stopped early and Finished between Waiting and Resolved with their own rules',()=>{
  board(threads(),plans(),{totals:{idle:3,waiting:1}});
  expect(Array.from(document.querySelectorAll('section')).map(s=>s.dataset.testid)).toEqual(['group-waiting','group-stoppedEarly','group-finished']);
  expect(heading('stoppedEarly')).toBe('Stopped early • 1 ⌄');expect(heading('finished')).toBe('Finished • 2 ⌄');
  const stopped=card('Stopped task');
  expect(stopped.querySelector('.wp-thread-open [data-state=stopped]')!.getAttribute('aria-label')).toBe('Stopped early');
  expect(Array.from(stopped.querySelectorAll('.wp-progress-segments i')).map(i=>i.hasAttribute('data-stopped'))).toEqual([false,true,false]);
  expect(within(stopped).getByText('stopped 2m ago')).toBeTruthy();expect(screen.getByRole('button',{name:'Toggle steps: Stopped task'})).toBeTruthy();
  const done=card('Done task');
  expect(done.querySelector('.wp-finished-meta')!.textContent).toBe('2/2 · 2m ago');expect(done.querySelector('.wp-thread-metrics')).toBeNull();
  expect(screen.queryByRole('button',{name:'Toggle steps: Done task'})).toBeNull();
  expect(card('No plan task').querySelector('.wp-finished-meta')!.textContent).toBe('2m ago');
 });
 it('treats unknown progress as Finished and withholds section counts unless canonical Idle covers the rows',()=>{
  board([...threads(),makeThread({id:'helper',title:'Helper',parentId:'stop'})],plans(),{totals:{idle:4}});
  expect(screen.getByTestId('group-finished').contains(card('Stopped task'))).toBe(true);
  expect(card('Stopped task').querySelector('.wp-finished-meta')!.textContent).toBe('2m ago');
  expect(heading('finished')).toBe('Finished ⌄');
 });
 it('collapses each section with its own remembered key',()=>{
  board(threads(),plans());
  fireEvent.click(screen.getByRole('button',{name:/^Finished/}));
  expect(screen.queryByRole('button',{name:'Done task'})).toBeNull();expect(screen.getByRole('button',{name:'Stopped task'})).toBeTruthy();
  cleanup();board(threads(),plans());
  expect(screen.getByRole('button',{name:/^Finished/}).getAttribute('aria-expanded')).toBe('false');expect(screen.getByRole('button',{name:/^Stopped early/}).getAttribute('aria-expanded')).toBe('true');
 });
 it('keeps pinned Idle rows in the normal two-line form',()=>{
  board([makeThread({id:'done',title:'Done task',pinnedAt:5,latestAttentionAt:ago})],{coord:plan('coord',[]),done:plan('done',['completed','completed'])});
  const row=card('Done task');
  expect(screen.getByTestId('group-pinned').contains(row)).toBe(true);expect(row.querySelector('.wp-finished-meta')).toBeNull();
  expect(screen.getByRole('button',{name:'Toggle steps: Done task'})).toBeTruthy();expect(within(row).getByText('2m ago')).toBeTruthy();
 });
});
