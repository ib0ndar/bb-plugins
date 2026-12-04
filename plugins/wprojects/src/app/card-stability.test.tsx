// @vitest-environment jsdom
import {afterEach,it,expect,vi} from 'vitest';
import {render,screen,cleanup,fireEvent} from '@testing-library/react';
import {ThreadCard} from './ThreadCard';
import {makeAdapter,makeThread,makeWorld,withAdapter} from './test-utils';
import {boardCardView} from './card-state';
import {createProjectFacts} from './project-facts';
afterEach(cleanup);
it('retains its covered status while aggregate state is pending, and announces a retryable local error',()=>{
 const world=makeWorld({state:null,stateStatus:'loading',threads:[makeThread({id:'task',status:'active'})]});
 const {adapter}=makeAdapter(world);const aggregate=vi.spyOn(adapter,'useProjectState');const refresh=vi.fn(async()=>{});
 let status:'ready'|'error'='ready';adapter.useCardState=()=>({status,view:{dot:'working',wordKey:'panel.group.working'},refresh});
 const content=()=>withAdapter(adapter,<ThreadCard coordinatorId="coord" attributes={{id:'task'}}/>);
 const view=render(content());expect(screen.getByTestId('card').dataset.state).toBe('working');expect(aggregate).not.toHaveBeenCalled();
 status='error';view.rerender(content());expect(screen.getByTestId('card').dataset.state).toBe('working');expect(screen.getByText('Status unavailable')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Retry'}));expect(refresh).toHaveBeenCalledOnce();
});
it('matches the containing Board group including descendant attention',()=>{
 const root=makeThread({id:'task',parentId:'coord',status:'idle'}),helper=makeThread({id:'helper',parentId:'task',status:'active'});
 const plan={threadId:'helper',revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:'needs_input' as const,attentionInteractionIds:[],unboundInteractionIds:[]};
 const plans={plans:{helper:plan},errors:{}};
 expect(boardCardView('coord','task',[root,helper],plans,{})?.dot).toBe('needsYou');
 expect(boardCardView('coord','helper',[root,helper],plans,{})?.dot).toBe('needsYou');
 expect(boardCardView('coord','task',[root],{plans:{},errors:{}},{})?.wordKey).toBe('rows.idle');
});
it('shares unknown and failures without inventing zero counts or crossing coordinators',()=>{
 const store=createProjectFacts(),listener=vi.fn();store.subscribe(listener);
 expect(store.get('a').state).toBeNull();store.set('a',{status:'error',state:null,readError:'offline'});
 expect(store.get('a').status).toBe('error');expect(store.get('b').status).toBe('loading');expect(listener).toHaveBeenCalledOnce();
});
it('shares a pending receipt and rejects older count snapshots',()=>{
 const store=createProjectFacts(),older=new Promise(()=>{}),newer=new Promise(()=>{});
 const first=store.begin('a',older);expect(store.begin('a',older)).toBe(first);
 const latest=store.begin('a',newer);store.set('a',{status:'error',state:null,readError:'new'},latest);
 store.set('a',{status:'ready',state:null},first);expect(store.get('a').readError).toBe('new');
});

it('keeps the known Board status visible while the shared roster refreshes',()=>{
 const world=makeWorld({threads:[makeThread({id:'task',status:'active'})]});
 const {adapter}=makeAdapter(world);
 adapter.useProjectThreads=()=>({status:'ready',stale:true,threads:world.threads});
 adapter.useCardState=()=>({status:'ready',view:{dot:'working',wordKey:'rows.working'},refresh:async()=>{}});
 render(withAdapter(adapter,<ThreadCard coordinatorId="coord" attributes={{id:'task'}}/>));
 expect(screen.getByTestId('card').dataset.state).toBe('working');
 expect(screen.getByTestId('card-state').textContent).toBe('Working');
});

it('settles a listed non-task card with a neutral unavailable notice and Retry',()=>{
 const world=makeWorld({threads:[makeThread({id:'chat',parentId:null})]});
 const {adapter}=makeAdapter(world);adapter.useCardState=()=>({status:'unavailable',refresh:async()=>{}});
 const marks=vi.spyOn(adapter,'useResolved');
 render(withAdapter(adapter,<ThreadCard coordinatorId="coord" attributes={{id:'chat'}}/>));
 expect(screen.queryByText('Checking task status…')).toBeNull();
 expect(screen.getByText('Status unavailable')).toBeTruthy();expect(screen.getByRole('button',{name:'Retry'})).toBeTruthy();
 expect(marks).toHaveBeenCalledWith([]);
});

it('omits an empty notice while retaining actual error and retry messages',()=>{
 const world=makeWorld({threads:[makeThread({id:'task'})]});
 const {adapter}=makeAdapter(world);
 let status:'ready'|'error'='ready';
 adapter.useCardState=()=>({status,view:{dot:'ready',wordKey:'rows.idle'},refresh:async()=>{}});
 const content=()=>withAdapter(adapter,<ThreadCard coordinatorId="coord" attributes={{id:'task'}}/>);
 const view=render(content());
 expect(view.container.querySelector('.wp-card-notice')).toBeNull();
 status='error';view.rerender(content());
 expect(screen.getByText('Status unavailable').closest('.wp-card-notice')).toBeTruthy();
 expect(screen.getByRole('button',{name:'Retry'})).toBeTruthy();
});

it('announces refresh in one persistent status region and retries without opening the task',()=>{
 const world=makeWorld({threads:[makeThread({id:'task',model:'gpt-6.1-sol',effort:'high'})]});
 const {adapter,calls}=makeAdapter(world),refresh=vi.fn(async()=>{});
 let stale=false,status:'ready'|'error'='ready';
 adapter.useProjectThreads=()=>({status:'ready',stale,threads:world.threads});
 adapter.useCardState=()=>({status,view:{dot:'working',wordKey:'rows.working'},refresh});
 const content=()=>withAdapter(adapter,<ThreadCard coordinatorId="coord" attributes={{id:'task'}}/>);
 const view=render(content()),region=screen.getByRole('status');
 expect(region.textContent).toBe('');
 stale=true;view.rerender(content());
 expect(screen.getByRole('status')).toBe(region);
 expect(region.textContent).toContain('Last known tasks; refreshing…');
 expect(screen.getByTestId('card-open').title).toBe('Last known tasks; refreshing…');
 stale=false;status='error';view.rerender(content());
 fireEvent.click(screen.getByRole('button',{name:'Retry'}));
 expect(refresh).toHaveBeenCalledOnce();expect(calls.open).not.toHaveBeenCalled();
 status='ready';view.rerender(content());
 expect(screen.getByRole('status')).toBe(region);expect(region.textContent).toBe('');
});
