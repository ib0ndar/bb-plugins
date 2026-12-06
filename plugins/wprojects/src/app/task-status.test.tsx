// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Overview } from './Overview';
import { taskSnapshots } from './task-snapshot';
import { ThreadCard } from './ThreadCard';
import { buildOverview } from './classify';
import { createUiStore, isCollapsed, overviewStore, uiStore } from './store';
import { makeAdapter, makeState, makeThread, makeWorld, withAdapter } from './test-utils';
import type { OutcomeView, TaskStatus } from '../types';
vi.mock('./navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
const outcome=(taskStatus:TaskStatus, patch:Partial<OutcomeView>={}):OutcomeView=>({since:1,taskManaged:true,taskStatus,nextActor:'coordinator',...patch});
const fresh=(id:string,patch:Record<string,unknown>={})=>makeThread({id,title:id,updatedAt:Date.now(),...patch});
const statuses:TaskStatus[]=['needs-you','working','needs-attention','blocked','done'];
function setup() {
 const threads=[fresh('needs-you',{hasPendingInteraction:true,status:'active'}),fresh('working',{status:'active'}),fresh('ready'),fresh('done')];
 const outcomes={...Object.fromEntries(['needs-you','working','ready','done'].map(id=>[id,outcome('working')]))};
 const world=makeWorld({threads,state:makeState({outcomes})});const {adapter,calls}=makeAdapter(world);
 const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);const view=render(content());
 return {world,adapter,calls,view,content,rerender:()=>view.rerender(content())};
}
beforeEach(()=>{localStorage.clear();uiStore.reset();});afterEach(cleanup);
it('uses only authoritative task statuses and keeps missing fields neutral',()=>{
 const threads=[...statuses.map(id=>makeThread({id,status:id==='working'?'active':'error',isUnread:true})),makeThread({id:'exempt'}),makeThread({id:'unknown'}),makeThread({id:'root',parentId:null})];
 const outcomes=Object.fromEntries(statuses.map(s=>[s,outcome(s)]));outcomes.exempt=outcome('working');
 const model=buildOverview(threads,{},outcomes);
 expect(model.groups.map(g=>g.group)).toEqual(['taskNeedsYou','working','needsAttention','blocked','error','idle']);
 expect(model.groups.find(g=>g.group==='error')?.rows.map(r=>r.thread.id)).toEqual(['done','needs-attention']);
 expect(model.groups.find(g=>g.group==='idle')?.rows.map(r=>r.thread.id)).toEqual(expect.arrayContaining(['root']));
 expect(model.unknown.map(t=>t.id)).toEqual(['unknown']);
});
it('starts Done collapsed, including legacy groups',()=>{
 const store=createUiStore();
 for(const group of ['resolved','idle','blocked','needsAttention'] as const)expect(isCollapsed(store.get(),group)).toBe(group==='resolved');
});

it('keeps project disclosure sessions separate',()=>{
 const a=createUiStore(),b=createUiStore();a.toggleGroup('working');expect(a.get().collapsed.working).toBe(true);expect(b.get().collapsed.working).toBeUndefined();
});
it('keeps coordinator disclosures independent',()=>{
 const a=overviewStore('coord_A'),b=overviewStore('coord_B');a.toggleGroup('resolved');expect(isCollapsed(a.get(),'resolved')).toBe(false);expect(isCollapsed(b.get(),'resolved')).toBe(true);
});
it('uses explicit native-child exemption and keeps finished history in the full list',()=>{
 const threads=[makeThread({id:'native',status:'active'}),makeThread({id:'closed'})];
 const outcomes={native:outcome('working',{taskManaged:false}),closed:outcome('done')};
 const model=buildOverview(threads,{closed:true},outcomes);
 expect(model.unknown).toEqual([]);expect(model.groups.map(g=>g.group)).toEqual(['working','resolved']);
});
it('does not let a delayed In progress read override idle runtime on either surface',()=>{
 const thread=makeThread({id:'silent',status:'idle'});
 const model=buildOverview([thread],{},{silent:outcome('working')});
 expect(model.groups.map(g=>g.group)).toEqual(['needsAttention']);
 expect(model.groups[0]?.rows[0]?.outcome).toMatchObject({taskStatus:'needs-attention',nextActor:'coordinator'});
});

it.each([
 [{hasPendingInteraction:true},'needs-you'],
 [{queuedWork:'waiting'},'queued'],
 [{queuedWork:'failed'},'error'],
 [{backgroundCommands:1},'working'],
 [{backgroundAgents:1},'working'],
 [{indicator:'background-agent'},'needs-attention'],
 [{indicator:'background-command'},'needs-attention'],
] as const)('keeps host precedence for %j',(patch,status)=>{
 const thread=makeThread({updatedAt:Date.now(),...patch});
 const row=buildOverview([thread],{},{[thread.id]:{...outcome('working'),taskReason:'finished, not closed'}}).groups[0]?.rows[0];
 expect(row?.outcome?.taskStatus).toBe(status);
});

it.each([{status:'idle'},{status:'error'},{status:'idle',isUnread:true}] as const)('keeps native %j open with coordinator rather than inferring completion',patch=>{
 const native=makeThread({id:'native',...patch});
 const model=buildOverview([native],{},{native:outcome('working',{taskManaged:false})});
 expect(model.groups.map(g=>g.group)).toEqual([patch.status==='error'?'error':'needsAttention']);
 expect(model.groups[0]?.rows[0]?.classification.statusKey).toBe(patch.status==='error'?'error':'needsAttention');
});

it('keeps closed exempt and managed finished threads accessible',()=>{
 const threads=[makeThread({id:'closed'}),makeThread({id:'archived',archivedAt:1}),makeThread({id:'managed'})];
 const model=buildOverview(threads,{closed:true},{closed:outcome('working'),archived:outcome('working',{taskManaged:false}),managed:outcome('done')});
 expect(model.groups.map(g=>g.group)).toEqual(['needsAttention','resolved']);
 expect(model.groups.flatMap(g=>g.rows.map(r=>r.thread.id)).sort()).toEqual(['archived','closed','managed']);
});
it('keeps a known task snapshot while Back revalidates server state',()=>{
 const world=makeWorld({threads:[fresh('thr_back',{status:'active',parentId:'coord_back'})],state:makeState({outcomes:{thr_back:outcome('working')}})});const {adapter}=makeAdapter(world);
 const content=()=>withAdapter(adapter,<Overview coordinatorId="coord_back"/>);const view=render(content());expect(screen.getByTestId('row')).toBeTruthy();view.unmount();
 const confirmed=world.state;
 world.state=null;world.stateStatus='loading';const back=render(content());
 const held=screen.getByTestId('row');
 // The held rows are the answer while Back revalidates; the board shows no loading text over them.
 expect(screen.queryByText('Last known tasks; refreshing…')).toBeNull();
 world.state=confirmed;world.stateStatus='ready';back.rerender(content());
 expect(screen.getByTestId('row')).toBe(held);
 expect(screen.queryByText('Last known tasks; refreshing…')).toBeNull();
});
it('discards the saved snapshot when the authoritative project state is disabled',()=>{
 taskSnapshots.set('coord_disabledsnapshot',{outcomes:{thr_disabled:{since:1,taskManaged:true}},marks:{thr_disabled:false},lastResults:{}});
 const world=makeWorld({threads:[fresh('thr_disabled',{parentId:'coord_disabledsnapshot'})],state:{enabled:false,projectId:'proj_disabledsnapshot',next:'Enable'}});
 const {adapter}=makeAdapter(world);render(withAdapter(adapter,<Overview coordinatorId="coord_disabledsnapshot"/>));
 expect(screen.getByTestId('banner-disabled')).toBeTruthy();expect(screen.queryByTestId('row')).toBeNull();expect(taskSnapshots.get('coord_disabledsnapshot')).toBeUndefined();
});
it('persists freshly learned closure even while the aggregate refresh remains pending',()=>{
 const world=makeWorld({threads:[fresh('thr_closepersist',{parentId:'coord_closepersist'})],state:makeState({outcomes:{thr_closepersist:outcome('ready')}})});
 const {adapter}=makeAdapter(world);const content=()=>withAdapter(adapter,<Overview coordinatorId="coord_closepersist"/>);const view=render(content());
 world.state=null;world.stateStatus='loading';world.marks={thr_closepersist:true};view.rerender(content());
 expect(taskSnapshots.get('coord_closepersist')?.marks.thr_closepersist).toBe(true);
});
it('persists loading and error snapshots only when their facts change',()=>{
 const id='coord_persistguard';taskSnapshots.set(id,{outcomes:{thr_persistguard:outcome('ready')},marks:{thr_persistguard:false},lastResults:{}});
 const world=makeWorld({threads:[fresh('thr_persistguard',{parentId:id})],state:null,stateStatus:'loading'});
 const {adapter}=makeAdapter(world);const save=vi.spyOn(taskSnapshots,'set');
 try {
  const content=()=>withAdapter(adapter,<Overview coordinatorId={id}/>);const view=render(content());save.mockClear();
  view.rerender(content());world.stateStatus='error';view.rerender(content());view.rerender(content());
  expect(save).not.toHaveBeenCalled();
  world.marks={thr_persistguard:true};view.rerender(content());expect(save).toHaveBeenCalledTimes(1);
 } finally {save.mockRestore();}
});
