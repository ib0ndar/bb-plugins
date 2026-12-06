// @vitest-environment jsdom
// Tasks over versioned answers (versioned-project-state 2.3): unchanged reads write no snapshot; the merged order paints the same cards.
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {useSyncExternalStore} from 'react';
import {Overview} from './Overview';
import {uiStore} from './store';
import {createProjectStateOwner} from './project-state-owner';
import {mergeAnswer,projectFacts} from './project-facts';
import {taskSnapshots} from './task-snapshot';
import {makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {stateAnswer} from '../server/state-versions';
import type {EnabledProjectState,KnownSections,OutcomeView,ProjectStateAnswer} from '../types';

afterEach(()=>{cleanup();uiStore.reset();projectFacts.clear();vi.restoreAllMocks();});
const flush=async()=>{await act(async()=>{for(let i=0;i<16;i++)await Promise.resolve();});};
const threads=[makeThread({id:'done1',title:'Done one',archivedAt:5}),makeThread({id:'live1',title:'Live one'}),makeThread({id:'done2',title:'Done two',archivedAt:6}),makeThread({id:'live2',title:'Live two',status:'active'})];
const o=(taskStatus:OutcomeView['taskStatus'],since:number)=>({since,taskManaged:true,taskStatus}) as OutcomeView;
// Settled and live outcomes interleaved, as the build emits them.
const state=makeState({outcomes:{done1:o('done',1),live1:o('ready',2),done2:o('done',3),live2:o('working',4)},lastResults:{done1:'Shipped'}});

it('an unchanged answer keeps the facts and writes no task snapshot',async()=>{
 const world=makeWorld({threads});const {adapter}=makeAdapter(world);
 adapter.useProjectState=(id:string)=>({...useSyncExternalStore(projectFacts.subscribe,()=>projectFacts.get(id)),refresh:async()=>{}});
 const read=vi.fn(async(_f:boolean,_c:unknown,_r?:unknown,known?:KnownSections)=>structuredClone(stateAnswer({...state},known).answer) as ProjectStateAnswer);
 const owner=createProjectStateOwner(),release=owner.retain('coord',{read,allow:()=>true,background:false});
 try{
  await flush();
  const set=vi.spyOn(taskSnapshots,'set');
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));await flush();
  const writes=set.mock.calls.length,cards=screen.getAllByTestId('thread-card'),facts=projectFacts.get('coord').state;
  expect(writes).toBeGreaterThan(0);
  for(const cause of ['visibility','deadline'] as const){owner.invalidate('coord','event',cause);await flush();}
  expect(await read.mock.results.at(-1)!.value).toHaveProperty('unchanged',true);
  expect(read).toHaveBeenCalledTimes(3);
  expect(projectFacts.get('coord').state).toBe(facts);
  expect(set).toHaveBeenCalledTimes(writes);
  expect(screen.getAllByTestId('thread-card')).toEqual(cards);
 }finally{release();}
});

it('an ordinary event or a reconnect read that answers unchanged shows loading and writes no snapshot, whatever the stored marks',async()=>{
 const world=makeWorld({threads});const {adapter}=makeAdapter(world);
 adapter.useProjectState=(id:string)=>({...useSyncExternalStore(projectFacts.subscribe,()=>projectFacts.get(id)),refresh:async()=>{}});
 // A stored snapshot whose marks and results differ from the current facts, so a reconciled display differs from the fresh one.
 taskSnapshots.set('coord',{outcomes:{live1:o('ready',2)},marks:{live1:true,live2:true},lastResults:{live1:'Stale'}});
 const read=vi.fn(async(_f:boolean,_c:unknown,_r?:unknown,known?:KnownSections)=>structuredClone(stateAnswer({...state},known).answer) as ProjectStateAnswer);
 const owner=createProjectStateOwner(),release=owner.retain('coord',{read,allow:()=>true,background:false});
 try{
  await flush();
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));await flush();
  const facts=projectFacts.get('coord').state,cards=screen.getAllByTestId('thread-card');
  const set=vi.spyOn(taskSnapshots,'set'),stored=vi.spyOn(Storage.prototype,'setItem');
  const seen:string[]=[],unsubscribe=projectFacts.subscribe(()=>seen.push(projectFacts.get('coord').status));
  for(const cause of [undefined,'reconnect'] as const){
   owner.invalidate('coord','event',cause);await flush();
   expect(await read.mock.results.at(-1)!.value).toHaveProperty('unchanged',true);
   expect(projectFacts.get('coord')).toMatchObject({status:'ready'});
   expect(projectFacts.get('coord').state).toBe(facts);
  }
  unsubscribe();
  expect(seen).toEqual(['loading','ready','loading','ready']);
  expect(set).not.toHaveBeenCalled();
  expect(stored).not.toHaveBeenCalled();
  expect(screen.getAllByTestId('thread-card')).toEqual(cards);
 }finally{release();}
});

it('paints the same cards from a merged state as from the full one',()=>{
 const merged=mergeAnswer(undefined,stateAnswer({...state},{}).answer)!.state as EnabledProjectState;
 expect(Object.keys(merged.outcomes!)).toEqual(['live1','live2','done1','done2']);
 const paint=(value:EnabledProjectState)=>{
  const world=makeWorld({threads,state:value});const {adapter}=makeAdapter(world);
  const view=render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  fireEvent.click(screen.getByRole('button',{name:/Resolved/}));
  const hold=screen.queryByRole('button',{name:/^On hold/});if(hold?.getAttribute('aria-expanded')==='false')fireEvent.click(hold);
  const html=view.container.innerHTML;view.unmount();uiStore.reset();return html;
 };
 const html=paint(state);
 expect(html).toContain('Live one');expect(html).toContain('Done two');
 expect(paint(merged)).toBe(html);
});
