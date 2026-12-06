// @vitest-environment jsdom
// Task Board v1.2 slice 3: the git icon on line 2, its readout, the landing track and Resolve landed.
import {afterEach,describe,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import type {ReactNode} from 'react';
import {ThreadCards} from './ThreadCards';
import {Overview} from './Overview';
import {makeAdapter,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
import type {PlanStepStatus,ThreadPlanView} from './thread-plans';
import type {GitBranchFacts,GitFacts,GitPrFacts} from './git-state';
import type {ProjectThread} from '../types';
afterEach(()=>{cleanup();uiStore.reset();});
const plan=(threadId:string,statuses:PlanStepStatus[]):ThreadPlanView=>({threadId,revision:1,current:statuses.length?{sourceSeq:1,updatedAt:1,items:statuses.map((status,i)=>({id:String(i),text:`${threadId} step ${i}`,status,interactionIds:[]}))}:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]});
const branch=(over:Partial<GitBranchFacts>={}):GitBranchFacts=>({uncommitted:false,files:0,ahead:0,unmerged:false,...over});
const pr=(over:Partial<GitPrFacts>={}):GitPrFacts=>({number:479,url:'https://example.invalid/pull/479',state:'open',checks:'none',failed:0,conflicts:false,...over});
const facts=(b?:Partial<GitBranchFacts>,p?:Partial<GitPrFacts>):GitFacts=>({known:true,branch:branch(b),...(p?{pr:pr(p)}:{})});
const EDITS=facts({uncommitted:true,files:4}),BRANCH=facts({unmerged:true,ahead:2}),CLEAN=facts();
const ago=Date.now()-120000;
const root=(id:string,over:Partial<ProjectThread>={})=>makeThread({id,title:id.toUpperCase(),environmentId:'env-'+id,latestAttentionAt:ago,...over});
function board(threads:ProjectThread[],plans:Record<string,ThreadPlanView>,git:Record<string,GitFacts>,options:{marks?:Record<string,boolean>;resolve?:(id:string)=>Promise<void>;onRowClick?:()=>void}={}){
 const {adapter,calls}=makeAdapter(makeWorld({threads}));
 const requested:string[][]=[];const labels:Record<string,string|undefined>={};
 adapter.useGitFacts=ids=>{requested.push([...ids]);return git;};
 adapter.ThreadRowMenu=({threadId,resolveLabel,children}:{threadId:string;resolveLabel?:string;children:ReactNode})=>{labels[threadId]=resolveLabel;return <div onClick={options.onRowClick}>{children}</div>;};
 const loaded=['coord',...Object.keys(plans)];
 const view=(next:Record<string,GitFacts>)=>{adapter.useGitFacts=ids=>{requested.push([...ids]);return next;};return withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={threads} plans={{status:'ready',plans:{coord:plan('coord',[]),...plans},errors:{},requestedThreadIds:loaded,loadedThreadIds:loaded,refresh:async()=>{}}} marks={options.marks??{}} resolve={options.resolve}/>);};
 const r=render(view(git));
 return {calls,requested,labels,rerender:(next:Record<string,GitFacts>)=>r.rerender(view(next))};
}
const card=(title:string)=>screen.getByRole('button',{name:title}).closest<HTMLElement>('[data-testid=thread-card]')!;
const icon=(title:string)=>within(card(title)).queryByTestId('git-icon');
const toggle=(title:string)=>screen.getByRole('button',{name:'Toggle steps: '+title});
const stopped=['completed','pending'] as PlanStepStatus[];

describe('git icon on line 2',()=>{
 it('draws one Octicon per stage with its corner badge and no text, at the right end of line 2',()=>{
  const cases:[string,GitFacts,string,string|null][]=[
   ['a',EDITS,'edits',null],['b',BRANCH,'branch',null],['c',facts({unmerged:true,ahead:1,uncommitted:true,files:1}),'branch','uncommitted'],
   ['d',facts({},{state:'draft'}),'draft',null],['e',facts({},{checks:'passing'}),'open','checksPassed'],['f',facts({},{checks:'failing',failed:2}),'open','ciFailed'],
   ['g',facts({},{checks:'pending'}),'open','ciRunning'],['h',facts({},{conflicts:true,checks:'failing'}),'open','conflict'],['i',facts({},{state:'merged'}),'merged',null],['j',facts({},{state:'closed'}),'closed',null],
  ];
  board(cases.map(([id])=>root(id)),Object.fromEntries(cases.map(([id])=>[id,plan(id,stopped)])),Object.fromEntries(cases.map(([id,f])=>['env-'+id,f])));
  for(const [id,,shape,badge] of cases){
   const el=icon(id.toUpperCase())!;
   expect(el.dataset.shape).toBe(shape);expect(el.getAttribute('data-badge')).toBe(badge);
   expect(el.textContent).toBe('');expect(el.querySelectorAll('svg').length).toBe(badge?(badge==='uncommitted'||badge==='ciRunning'?1:2):1);
   expect(el.parentElement!.classList.contains('wp-thread-line2')).toBe(true);expect(el.parentElement!.lastElementChild).toBe(el);
  }
  expect(icon('F')!.getAttribute('aria-label')).toBe('PR #479 · CI failed, 2 checks');
  expect(icon('C')!.getAttribute('aria-label')).toBe('Branch · 1 commit and uncommitted edits, no PR');
  // Never the branch or worktree name.
  expect(icon('B')!.getAttribute('aria-label')).toBe('Branch · 2 commits, no PR');
 });
 it('is absent while Working for Edits and Branch, and drops the Uncommitted badge on a Working PR',()=>{
  const threads=[root('a',{status:'active'}),root('b',{status:'active'}),root('c',{status:'active'})];
  board(threads,{a:plan('a',['in_progress']),b:plan('b',['in_progress']),c:plan('c',['in_progress'])},{'env-a':EDITS,'env-b':BRANCH,'env-c':facts({unmerged:true,uncommitted:true,files:1},{checks:'none'})});
  expect(icon('A')).toBeNull();expect(icon('B')).toBeNull();
  expect(icon('C')!.dataset.shape).toBe('open');expect(icon('C')!.hasAttribute('data-badge')).toBe(false);
 });
 it('shows nothing for unknown facts, an unanswered id, a row with no known environment, or nothing to land',()=>{
  const threads=[root('a'),root('b'),root('c',{environmentId:undefined}),root('d',{environmentId:null}),root('e')];
  board(threads,Object.fromEntries(threads.map(t=>[t.id,plan(t.id,stopped)])),{'env-a':{known:false},'env-e':CLEAN});
  for(const title of ['A','B','C','D','E'])expect(icon(title)).toBeNull();
 });
 it('is placed before the time on a one-line Finished row and carries its readout as a title there',()=>{
  board([root('a')],{a:plan('a',['completed'])},{'env-a':BRANCH});
  const row=card('A'),el=icon('A')!;
  expect(el.nextElementSibling!.classList.contains('wp-finished-meta')).toBe(true);
  expect(el.getAttribute('title')).toBe('Branch · 2 commits, no PR');expect(row.querySelector('.wp-thread-line2')).toBeNull();
 });
});

describe('git readout and click',()=>{
 const setup=()=>board([root('a')],{a:plan('a',['completed','in_progress','pending'])},{'env-a':facts({},{checks:'failing',failed:2})});
 it('reads lead · detail on line 2 on hover and on focus, and restores on leave and blur',()=>{
  setup();
  const el=icon('A')!,line=toggle('A');
  fireEvent.pointerEnter(el);
  expect(Array.from(screen.getByTestId('scrub-readout').children).map(c=>c.textContent)).toEqual(['PR #479','· CI failed, 2 checks']);
  expect(line.querySelector('.wp-progress-count')).toBeNull();expect(line.querySelector('.wp-thread-age')).toBeNull();expect(el.hasAttribute('data-scrub')).toBe(true);
  fireEvent.pointerLeave(el);
  expect(screen.queryByTestId('scrub-readout')).toBeNull();expect(within(line).getByText('1/3')).toBeTruthy();expect(within(line).getByText('stopped 2m ago')).toBeTruthy();
  act(()=>el.focus());
  expect(screen.getByTestId('scrub-readout').textContent).toBe('PR #479· CI failed, 2 checks');
  act(()=>el.blur());
  expect(screen.queryByTestId('scrub-readout')).toBeNull();
  // One readout state: a segment replaces the git readout.
  fireEvent.pointerEnter(el);fireEvent.pointerEnter(line.querySelectorAll('.wp-progress-segments i')[0]!);
  expect(screen.getAllByTestId('scrub-readout')).toHaveLength(1);expect(el.hasAttribute('data-scrub')).toBe(false);
 });
 it('reads in place of the age on a row without plan steps',()=>{
  board([root('a',{status:'active'})],{a:plan('a',[])},{'env-a':facts({},{state:'draft'})});
  const metrics=card('A').querySelector('.wp-thread-metrics')!;
  expect(metrics.tagName).toBe('DIV');
  fireEvent.pointerEnter(icon('A')!);
  expect(metrics.textContent).toBe('Draft PR #479· draft');
  fireEvent.pointerLeave(icon('A')!);
  expect(metrics.textContent).toBe('2m ago');
 });
 it('a click on the icon never toggles the plan or opens the chat, and it is not inside the toggle',()=>{
  const outer=vi.fn(),{calls}=board([root('a')],{a:plan('a',['completed','in_progress','pending'])},{'env-a':facts({},{checks:'failing',failed:2})},{onRowClick:outer});
  const el=icon('A')!,line=toggle('A');
  expect(line.contains(el)).toBe(false);expect(el.querySelector('button,a')).toBeNull();
  // jsdom cannot navigate; the host link owns that, so the test cancels the default (the icon stops propagation itself).
  el.addEventListener('click',event=>event.preventDefault());
  fireEvent.click(el);
  expect(line.getAttribute('aria-expanded')).toBe('false');expect(screen.queryByTestId('landing-track')).toBeNull();
  expect(calls.open).not.toHaveBeenCalled();expect(outer).not.toHaveBeenCalled();
 });
 it('is a link to the PR only when there is one; otherwise focusable and not a link',()=>{
  board([root('a'),root('b')],{a:plan('a',stopped),b:plan('b',stopped)},{'env-a':facts({},{checks:'passing'}),'env-b':BRANCH});
  const link=icon('A')!,plain=icon('B')!;
  expect(link.tagName).toBe('A');expect(link.getAttribute('href')).toBe('https://example.invalid/pull/479');
  expect(plain.tagName).toBe('SPAN');expect(plain.getAttribute('href')).toBeNull();expect(plain.getAttribute('tabindex')).toBe('0');expect(plain.getAttribute('role')).toBe('img');
 });
});

describe('landing track',()=>{
 it('is the last line of the open plan, also while Working, and the icon highlights it',()=>{
  board([root('a',{status:'active'}),root('b')],{a:plan('a',['completed','in_progress']),b:plan('b',stopped)},{'env-a':BRANCH,'env-b':facts({},{checks:'pending'})});
  expect(icon('A')).toBeNull();
  fireEvent.click(toggle('A'));
  const track=within(card('A')).getByTestId('landing-track');
  expect(track.parentElement!.lastElementChild).toBe(track);expect(track.previousElementSibling!.tagName).toBe('OL');
  expect(Array.from(track.querySelectorAll('.wp-landing-node')).map(n=>n.getAttribute('data-tone'))).toEqual(['muted','muted','pending','pending','pending']);
  expect(track.querySelectorAll('.wp-landing-line')).toHaveLength(4);expect(track.querySelectorAll('.wp-landing-line[data-reached]')).toHaveLength(1);
  expect(track.querySelector('.wp-landing-text')!.textContent).toBe('Branch · 2 commits, no PR');
  fireEvent.click(toggle('B'));
  const other=within(card('B')).getByTestId('landing-track');
  expect(other.hasAttribute('data-scrub')).toBe(false);
  fireEvent.pointerEnter(icon('B')!);
  expect(other.hasAttribute('data-scrub')).toBe(true);
  fireEvent.pointerLeave(icon('B')!);
  expect(other.hasAttribute('data-scrub')).toBe(false);
 });
 it('is absent when there is nothing to land or the facts are unknown',()=>{
  board([root('a'),root('b')],{a:plan('a',stopped),b:plan('b',stopped)},{'env-a':CLEAN,'env-b':{known:false}});
  fireEvent.click(toggle('A'));fireEvent.click(toggle('B'));
  expect(screen.queryByTestId('landing-track')).toBeNull();
 });
});

describe('git facts reach the board',()=>{
 it('reads only open task roots, and re-renders the memoized view when facts change',()=>{
  const threads=[root('a'),root('b',{archivedAt:5}),root('c'),root('d',{environmentId:null}),makeThread({id:'h',parentId:'a',environmentId:'env-h'})];
  const view=board(threads,{a:plan('a',stopped)},{},{marks:{c:true}});
  expect(view.requested.at(-1)).toEqual(['env-a']);
  expect(icon('A')).toBeNull();
  view.rerender({'env-a':EDITS});
  expect(icon('A')!.dataset.shape).toBe('edits');
 });
});

describe('Resolve landed',()=>{
 const finished=()=>{
  const threads=[root('a',{environmentId:null}),root('b'),root('c'),root('d'),root('e'),root('f'),root('g'),root('h')];
  const done=plan('x',['completed','completed']);
  // a has no git: nothing shows it merged, so Close merged never claims it; d has unknown progress (no plan record); e has unknown git facts; f fails to resolve; g is Stopped early;
  // h has no plan at all (loaded, empty): Finished without a count, never resolved in bulk.
  const none=plan('h',[]);
  const plans={a:{...done,threadId:'a'},b:{...done,threadId:'b'},c:{...done,threadId:'c'},e:{...done,threadId:'e'},f:{...done,threadId:'f'},g:plan('g',stopped),h:none};
  const git={'env-b':facts({},{state:'merged'}),'env-c':BRANCH,'env-d':CLEAN,'env-e':{known:false},'env-f':CLEAN,'env-g':CLEAN,'env-h':CLEAN};
  return {threads,plans,git};
 };
 it('resolves exactly the qualifying Finished rows, survives one failure and claims nothing for it',async()=>{
  const {threads,plans,git}=finished();
  const resolve=vi.fn(async(id:string)=>{if(id==='f')throw new Error('refused');});
  board(threads,plans,git,{resolve});
  const group=screen.getByTestId('group-finished');
  expect(['A','B','C','D','E','F','H'].every(title=>group.contains(card(title)))).toBe(true);
  const action=within(group).getByRole('button',{name:'Close merged'});
  const heading=within(group).getByRole('button',{name:/Finished/});
  expect(heading.contains(action)).toBe(false);
  await act(async()=>{fireEvent.click(action);});
  expect(resolve.mock.calls.map(c=>c[0])).toEqual(['b','f']);
  expect(heading.getAttribute('aria-expanded')).toBe('true');expect(group.contains(card('A'))).toBe(true);expect(group.contains(card('C'))).toBe(true);
  expect(screen.getByTestId('resolve-landed-error').textContent).toBe('Could not resolve 1 of 2.');
  expect(screen.getByRole('alert').textContent).not.toMatch(/resolved/i);
 });
 it('is absent when no Finished row qualifies or there is no resolve path',()=>{
  const {threads,plans,git}=finished();
  board(threads,plans,git);
  expect(screen.queryByTestId('resolve-landed')).toBeNull();
  cleanup();
  board([root('c'),root('e'),root('h')],{c:plan('c',['completed']),e:plan('e',['completed']),h:plan('h',[])},{'env-c':BRANCH,'env-e':{known:false},'env-h':CLEAN},{resolve:vi.fn(async()=>{})});
  expect(screen.queryByTestId('resolve-landed')).toBeNull();
 });
 it('words the row action Resolve anyway only on a Finished row with something left to land',()=>{
  const {threads,plans,git}=finished();
  const view=board(threads,plans,{...git,'env-g':BRANCH},{resolve:vi.fn(async()=>{})});
  expect(view.labels.c).toBe('Resolve anyway');expect(card('C').hasAttribute('data-git-hold')).toBe(true);
  for(const id of ['a','b','d','e','f','g'])expect(view.labels[id]).toBeUndefined();
 });
 it('words it Resolve anyway for an open pull request even while the branch state is unknown',()=>{
  const view=board([root('a'),root('b')],{a:plan('a',['completed']),b:plan('b',['completed'])},{'env-a':{known:false,pr:pr()},'env-b':{known:false,pr:pr({state:'merged'})}},{resolve:vi.fn(async()=>{})});
  expect(icon('A')!.dataset.shape).toBe('open');expect(view.labels.a).toBe('Resolve anyway');
  expect(icon('B')!.dataset.shape).toBe('merged');expect(view.labels.b).toBeUndefined();
  expect(screen.queryByTestId('resolve-landed')).toBeNull();
 });
 it('skips a row that started working again, even when that leaves Finished empty',async()=>{
  const threads=[root('a'),root('b')],plans={a:plan('a',['completed']),b:plan('b',['completed'])},git={'env-a':CLEAN,'env-b':CLEAN};
  const {adapter}=makeAdapter(makeWorld({threads}));adapter.useGitFacts=()=>git;
  const loaded=['coord','a','b'];let marks:Record<string,boolean>={},rows=threads;
  let rerender!:(ui:ReactNode)=>void;
  const view=()=>withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={rows} plans={{status:'ready',plans:{coord:plan('coord',[]),...plans},errors:{},requestedThreadIds:loaded,loadedThreadIds:loaded,refresh:async()=>{}}} marks={marks} resolve={resolve}/>);
  // While a is being resolved it leaves the Board and b starts a new turn: Finished has no rows left.
  const resolve=vi.fn(async(id:string)=>{if(id==='a'){marks={a:true};rows=[threads[0]!,{...threads[1]!,status:'active' as const}];rerender(view());}});
  rerender=render(view()).rerender;
  await act(async()=>{fireEvent.click(screen.getByTestId('resolve-landed'));});
  expect(resolve.mock.calls.map(c=>c[0])).toEqual(['a']);
  expect(screen.queryByTestId('group-finished')).toBeNull();
 });
 it('is not offered while the Finished section is collapsed',()=>{
  const {threads,plans,git}=finished();
  board(threads,plans,git,{resolve:vi.fn(async()=>{})});
  const heading=within(screen.getByTestId('group-finished')).getByRole('button',{name:/Finished/});
  expect(screen.queryByTestId('resolve-landed')).not.toBeNull();
  fireEvent.click(heading);
  expect(heading.getAttribute('aria-expanded')).toBe('false');expect(screen.queryByTestId('resolve-landed')).toBeNull();
  fireEvent.click(heading);
  expect(screen.queryByTestId('resolve-landed')).not.toBeNull();
 });
 it('skips a row that stopped qualifying while the earlier ones were being resolved',async()=>{
  const {threads,plans,git}=finished();
  let view!:ReturnType<typeof board>;
  // While b is being resolved, f's branch turns out to carry an unmerged commit.
  const resolve=vi.fn(async(id:string)=>{if(id==='b')view.rerender({...git,'env-f':BRANCH});});
  view=board(threads,plans,git,{resolve});
  await act(async()=>{fireEvent.click(screen.getByTestId('resolve-landed'));});
  expect(resolve.mock.calls.map(c=>c[0])).toEqual(['b']);
  expect(screen.queryByTestId('resolve-landed-error')).toBeNull();
 });
});

describe('git on the current Overview',()=>{
 function overview(){
  const roots=['a','b','c','d','e','f'].map(id=>root(id,{parentId:null,...(id==='e'?{environmentId:null}:{})}));
  const child=root('child',{parentId:'coord'});
  const world=makeWorld({threads:[...roots,child,root('archived',{archivedAt:1}),root('helper',{parentId:'a'})]});
  const {adapter,calls}=makeAdapter(world);
  const requested:string[][]=[],labels:Record<string,string|undefined>={};
  let git:Record<string,GitFacts>={'env-a':CLEAN,'env-b':facts({},{state:'merged'}),'env-c':BRANCH,
   'env-d':{known:false,pr:pr()},'env-f':CLEAN,'env-child':CLEAN};
  adapter.useGitFacts=ids=>{requested.push([...ids]);return git;};
  adapter.ThreadRowMenu=({threadId,resolveLabel,children})=>{labels[threadId]=resolveLabel;return <>{children}</>;};
  adapter.useJudgedEndings=()=>({status:'ready',data:Object.fromEntries(roots.map(({id})=>[id,{kind:'finished',messageAt:ago,attentionAt:ago,...(id==='f'?{}:{completedPlan:{runId:id,messageId:'end',messageRevision:4,planRevision:3,steps:['Verify '+id]}})}]))});
  adapter.useThreadPlans=ids=>({status:'ready',requestedThreadIds:ids,loadedThreadIds:ids,errors:{},refresh:async()=>{},
   plans:Object.fromEntries(ids.map(id=>[id,plan(id,id==='helper'?['completed']:[])]))});
  const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
  const view=render(content());
  return {calls,requested,labels,rerender:(next=git)=>{git=next;view.rerender(content());}};
 }
 it('reads only open displayed roots, shows Merged on the row and no landing track on the board, and words manual resolution independently',()=>{
  const view=overview();
  expect(view.requested.filter(ids=>ids.length).at(-1)?.sort()).toEqual(['env-a','env-b','env-c','env-child','env-d','env-f']);
  // The board row names a merge with a badge; the landing track lives in the thread, not on the board (owner, 2026-12-05).
  expect(within(card('B')).getByText('Merged')).toBeTruthy();
  expect(within(card('C')).queryByText('Merged')).toBeNull();expect(within(card('A')).queryByText('Merged')).toBeNull();
  expect(view.labels).toMatchObject({b:undefined,c:'Resolve anyway',d:'Resolve anyway'});
  expect(within(card('C')).queryByTestId('landing-track')).toBeNull();
  expect(screen.queryByRole('button',{name:'Toggle steps: C'})).toBeNull();
 });
 it('rechecks native git evidence between writes and skips unknown, unlanded, git-less and unjudged rows',async()=>{
  const view=overview();
  const section=screen.getByRole('region',{name:'Finished'});
  const heading=within(section).getByRole('button',{name:/^Finished/});
  const bulk=()=>within(section).queryByRole('button',{name:'Close merged'});
  fireEvent.click(heading);
  expect(bulk()).toBeNull();
  fireEvent.click(heading);
  let finish!:()=>void;
  view.calls.setResolved.mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve(undefined);}));
  fireEvent.click(bulk()!);
  expect(view.calls.setResolved).toHaveBeenCalledWith('a',true,'proj');
  view.rerender({'env-a':CLEAN,'env-b':BRANCH,'env-c':BRANCH,'env-d':{known:false,pr:pr()},'env-f':CLEAN,'env-child':CLEAN});
  await act(async()=>finish());
  // e has no git, so nothing shows it merged.
  expect(view.calls.setResolved.mock.calls).toEqual([['a',true,'proj']]);
 });
});
