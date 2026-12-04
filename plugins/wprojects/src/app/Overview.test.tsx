// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {Overview} from './Overview';
import {uiStore} from './store';
import {makeAdapter,makeWorld,makeThread,makeState,withAdapter} from './test-utils';
import type {ThreadPlanView} from './thread-plans';
afterEach(()=>{cleanup();uiStore.reset();vi.unstubAllGlobals();});
function setup(){
 const world=makeWorld({threads:[makeThread({id:'parent',title:'Parent'}),makeThread({id:'helper',title:'Helper',parentId:'parent'}),makeThread({id:'archived',title:'Archived',archivedAt:1})],state:makeState({outcomes:{helper:{since:1,taskManaged:true,role:'reviewer'}}})});
 const {adapter,calls}=makeAdapter(world);
 const renders=vi.fn(({children}:{children:import('react').ReactNode})=><>{children}</>);adapter.ThreadRowMenu=renders;
 const plans:Record<string,ThreadPlanView>=Object.fromEntries(['coord','parent','helper','archived'].map(threadId=>[threadId,{threadId,revision:1,current:{sourceSeq:1,updatedAt:1,items:[{id:'s',text:'Current step '+threadId,status:'in_progress',interactionIds:[]}]},previousPlans:[],historyTruncated:false,ownAttention:threadId==='helper'?'needs_input':'none',attentionInteractionIds:threadId==='helper'?['q']:[],unboundInteractionIds:[]}]));
 adapter.useThreadPlans=(ids)=>({status:'ready',plans,requestedThreadIds:ids,loadedThreadIds:ids,errors:{},refresh:async()=>{}});
 const content=(coordinatorId="coord")=>withAdapter(adapter,<Overview coordinatorId={coordinatorId}/>);let view=render(content());
 return {world,adapter,calls,plans,renders,rerender:(coordinatorId="coord")=>view.rerender(content(coordinatorId)),remount:()=>{view.unmount();view=render(content());}};
}

it('paints cold rows together with their banner and keeps them mounted during refresh',()=>{
 const world=makeWorld({threads:[makeThread({id:'cold',title:'Cold task'})],state:null,stateStatus:'loading'});
 const {adapter}=makeAdapter(world);
 const plans:Record<string,ThreadPlanView>=Object.fromEntries(['coord','cold'].map(threadId=>[threadId,{threadId,revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]}]));
 adapter.useThreadPlans=ids=>({status:'ready',plans,requestedThreadIds:ids,loadedThreadIds:ids,errors:{},refresh:async()=>{}});
 const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
 const view=render(content());
 expect(screen.getByTestId('overview-loading')).toBeTruthy();
 expect(screen.queryByTestId('thread-card')).toBeNull();
 expect(screen.getByTestId('new-direction-button').hasAttribute('disabled')).toBe(true);
 world.state=makeState({paused:true});world.stateStatus='ready';view.rerender(content());
 const row=screen.getByTestId('thread-card');
 expect(screen.getByTestId('banner-paused')).toBeTruthy();
 expect(screen.queryByTestId('overview-loading')).toBeNull();
 world.stateStatus='loading';view.rerender(content());
 expect(screen.getByTestId('thread-card')).toBe(row);
 expect(screen.getByTestId('banner-paused')).toBeTruthy();
});

it('shows the canonical total while deferred history still gates global Next',()=>{
 const s=setup();const demand=vi.fn();
 s.world.state=makeState({agents:{needsYou:1,failed:0,working:0,waiting:0,ready:0,resolved:1}});
 s.adapter.useProjectThreads=(_id,_history,_details,load)=>{demand(load);return {activeComplete:true,status:'ready',threads:s.world.threads.filter(t=>!t.archivedAt),archive:{status:'loading',deferred:!load,retry:vi.fn()}};};
 s.rerender();expect(demand).toHaveBeenLastCalledWith(false);
 expect(screen.queryByTestId('history-coverage')).toBeNull();
 expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();
 expect(screen.getByRole('button',{name:/Needs you/}).textContent).toContain('Needs you • 1');
 fireEvent.click(screen.getByRole('button',{name:'Load history'}));expect(demand).toHaveBeenLastCalledWith(true);
});

it('groups rows and surfaces helper input on its parent without nested cards or native editors',()=>{
 setup();expect(screen.getByTestId('group-needsYou').textContent).toContain('Needs you');
 expect(screen.getAllByTestId('thread-card')).toHaveLength(1);
 expect(screen.queryByText(/reviewer asks/)).toBeNull();expect(screen.queryByText('Info')).toBeNull();expect(screen.queryByText('Subthreads')).toBeNull();expect(screen.queryByRole('textbox')).toBeNull();
 expect(screen.queryByRole('heading',{name:'Threads'})).toBeNull();
});
it('B2 opens the parent chat without a separate Answer action',()=>{
 const s=setup();fireEvent.click(screen.getByRole('button',{name:'Parent'}));
 expect(s.calls.open).toHaveBeenCalledWith('parent',expect.objectContaining({target:'auto'}));expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();
 expect(s.calls.open).toHaveBeenCalledOnce();
});
it('Resolved is collapsed; opening history never writes resolve or unarchive',()=>{
 const s=setup();expect(screen.queryByText('Archived')).toBeNull();fireEvent.click(screen.getByRole('button',{name:/Resolved/}));fireEvent.click(screen.getByRole('button',{name:'Archived'}));expect(s.calls.open).toHaveBeenCalledWith('archived',expect.objectContaining({target:'auto'}));expect(s.calls.setResolved).not.toHaveBeenCalled();
});
it('keeps direct task access on incomplete graph without an attention shortcut',()=>{
 const s=setup();s.adapter.useThreadPlans=()=>({status:'error',plans:{},requestedThreadIds:[],loadedThreadIds:[],errors:{},refresh:async()=>{}});s.rerender();expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Parent'}));expect(s.calls.open).toHaveBeenCalled();
});
it('keeps long flat steps, completed text, model tooltip and last result without Info',()=>{
 const s=setup();s.plans.parent!.ownAttention='failed';s.plans.helper!.ownAttention='none';s.plans.parent!.current!.items=[{id:'long',text:'Long step '.repeat(40),note:'Failure reason '.repeat(20),status:'failed',interactionIds:[]},{id:'done',text:'Completed text',status:'completed',interactionIds:[]}];s.world.threads[0]!.model='Model';s.world.state=makeState({lastResults:{parent:'Verified report'}});s.rerender();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.getByText('Long step '.repeat(40).trim())).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'1 done'}));expect(screen.getByText('Completed text')).toBeTruthy();expect(screen.queryByText('Verified report')).toBeNull();expect(screen.getByRole('button',{name:'Parent'}).title).toBe('Parent');
});
it('restores focus/scroll and reports opening refusal',()=>{
 const s=setup();const row=screen.getByRole('button',{name:'Parent'});row.focus();s.rerender();expect(document.activeElement).toBe(row);s.world.openOutcome={opened:false,reason:'unavailable'} as never;fireEvent.click(row);expect(screen.getByRole('alert')).toBeTruthy();
});
it('keeps loading, errors and disabled state',()=>{
 const s=setup();s.world.threadsStatus='loading';s.rerender();expect(screen.getByTestId('overview-loading')).toBeTruthy();s.world.threadsStatus='error';s.rerender();expect(screen.getByTestId('overview-error')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Retry'}));expect(s.calls.refreshState).toHaveBeenCalled();s.world.state={enabled:false,projectId:'proj',next:'Enable'};s.rerender();expect(screen.getByTestId('banner-disabled')).toBeTruthy();
});
it('regroups and opens Resolved without stealing external focus or repeating Answer',()=>{
 const s=setup();fireEvent.click(screen.getByRole('button',{name:'Parent'}));const count=s.calls.open.mock.calls.length;
 const outside=document.createElement('textarea');document.body.append(outside);outside.focus();
 s.plans.helper!.ownAttention='none';s.world.threads[0]!.status='active';s.rerender();expect(s.calls.open).toHaveBeenCalledTimes(count);expect(document.activeElement).toBe(outside);
 s.world.marks={parent:true};s.rerender();fireEvent.click(screen.getByRole('button',{name:/Resolved/}));fireEvent.click(screen.getByRole('button',{name:/Resolved/}));fireEvent.click(screen.getByRole('button',{name:/Resolved/}));expect(s.calls.open).toHaveBeenCalledTimes(count);outside.remove();
});
it.each(['idle','error'] as const)('does not label %s as Working',status=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.world.threads[0]!.status=status;s.rerender();expect(screen.queryByTestId('group-working')).toBeNull();
});
it('B2 retains progress and toggles the shared nine-step plan window',()=>{
 const s=setup();s.plans.parent!.current!.items=Array.from({length:9},(_,i)=>({id:String(i),text:'Step '+i,status:i<5?'completed':i===5?'in_progress':'pending',interactionIds:[]}));s.rerender();
 expect(screen.getByText('5/10')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.getByText('Step 5')).toBeTruthy();expect(screen.getByText('Step 5').closest('ol')?.className).toContain('flat-steps');
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.queryByText('Step 0')).toBeNull();
});
it('ready plans retain helper signals while archive loading is reported separately',()=>{
 const s=setup();s.adapter.useProjectThreads=()=>({status:'ready',threads:s.world.threads,archive:{status:'loading',retry:vi.fn()}});s.rerender();expect(screen.getByText('Loading archived threads...')).toBeTruthy();expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();
});
it('earlier and loop facts never invent Answer or Next after native input settles',()=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.world.state=makeState({outcomes:{parent:{since:1,taskManaged:false,route:{loop:true,retrying:false,retried:false,failedTwice:false}}}});s.rerender();expect(screen.getByRole('button',{name:'Parent'}).title).toBe('Parent');expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();expect(screen.queryByTestId('group-needsYou')).toBeNull();
});
it('closed errors stay in Resolved and helper-only asking rows have a keyboard expansion button',()=>{
 const s=setup();s.world.threads[2]!.status='error';s.plans.archived!.ownAttention='failed';s.plans.parent!.current=null;s.rerender();expect(screen.queryByTestId('group-failed')).toBeNull();
 const expand=screen.getByRole('button',{name:'Toggle steps: Parent'});expect(expand.getAttribute('aria-expanded')).toBe('false');fireEvent.click(expand);expect(screen.getByRole('button',{name:'Helper'})).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:/Resolved/}));expect(screen.getByRole('button',{name:'Archived'})).toBeTruthy();
});

it('Progress disclosure closes failed lists, completed plans stay visible in Stopped early',()=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.plans.parent!.ownAttention='failed';s.rerender();expect(screen.queryByRole('list')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.getByRole('list')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.queryByRole('list')).toBeNull();
 s.plans.parent!.ownAttention='none';s.plans.parent!.current!.items[0]!.status='completed';s.rerender();expect(screen.getByRole('button',{name:'Parent'})).toBeTruthy();expect(screen.getByRole('button',{name:/Stopped early/}).getAttribute('aria-expanded')).toBe('true');
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.getByText('Parent')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'1 done'}));expect(screen.getByText('Current step parent')).toBeTruthy();expect(s.calls.setResolved).not.toHaveBeenCalled();
});
it('native refresh reuses displayed DTO without loading flicker',()=>{
 const s=setup();s.adapter.useThreadPlans=ids=>({status:'loading',plans:s.plans,requestedThreadIds:ids,loadedThreadIds:[],errors:{},refresh:async()=>{}});s.rerender();
 expect(screen.queryByText('Loading plans...')).toBeNull();expect(screen.getByTestId('group-needsYou')).toBeTruthy();expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();
});
it('does not repaint rows for unchanged poll, clock or plan revision; actual step changes repaint',()=>{
 const s=setup();s.renders.mockClear();s.world.threads[0]!.updatedAt+=1;s.world.marks={unrelated:false,parent:false};s.plans.parent!.revision++;s.plans.parent!.current!.updatedAt++;s.world.state=structuredClone(s.world.state);s.rerender();expect(s.renders).not.toHaveBeenCalled();
 s.plans.parent!.current!.items[0]!.text='Changed actual step';s.rerender();expect(s.renders).toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.getByText('Changed actual step')).toBeTruthy();
});
it('segments group actual statuses monotonically and include helpers beyond twelve steps',()=>{
 const s=setup();const states=['pending','in_progress','completed','failed','needs_input'] as const;s.plans.parent!.current!.items=Array.from({length:15},(_,i)=>({id:String(i),text:'Step '+i,status:states[i%5]!,interactionIds:[]}));s.rerender();
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;expect(row.querySelectorAll('.wp-progress-segments i')).toHaveLength(10);expect(row.querySelector('.wp-progress-count')!.textContent).toBe('3/16');
});
it.each([{root:'active',helper:'idle'},{root:'starting',helper:'idle'},{root:'idle',helper:'active'},{root:'idle',helper:'starting'},{root:'idle',helper:'pending'},{root:'idle',helper:'stopping'}] as const)('keeps completed plans visible while root=$root or helper=$helper runs',({root,helper})=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.plans.parent!.current!.items[0]!.status='completed';s.world.threads[0]!.status=root;s.world.threads[1]!.status=helper;s.rerender();
 expect(screen.getByTestId(helper==='pending'?'group-waiting':'group-working').textContent).toContain('Parent');expect(screen.getByRole('button',{name:'Parent'})).toBeTruthy();
 s.world.threads[0]!.status='idle';s.world.threads[1]!.status='idle';s.rerender();expect(screen.getByRole('button',{name:'Parent'})).toBeTruthy();expect(screen.getByRole('button',{name:/Stopped early/}).getAttribute('aria-expanded')).toBe('true');expect(s.calls.setResolved).not.toHaveBeenCalled();
});

it('puts own metadata in the header and helpers in the same step window with right-hand roles',()=>{
 const s=setup();s.world.threads[0]!.model='Own model';s.plans.parent!.current!.items=Array.from({length:5},(_,i)=>({id:String(i),text:'Plan item '+i,status:'pending',actor:i===3?'builder':undefined,interactionIds:[]}));s.rerender();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(screen.getByRole('button',{name:'Parent'}).title).toBe('Parent');
 expect(row.querySelector('.wp-thread-line .wp-thread-meta')).toBeNull();
 expect(row.querySelector('.wp-thread-expanded .wp-thread-meta')).toBeNull();
 const list=row.querySelector('ol')!;expect(list.children).toHaveLength(4);fireEvent.click(screen.getByRole('button',{name:'+3 more'}));expect(list.children).toHaveLength(7);expect(row.querySelectorAll('ol')).toHaveLength(1);
 const helper=screen.getByRole('button',{name:'Helper'}).closest('li')!;expect(helper.parentElement).toBe(list);
 expect(screen.getByRole('button',{name:'Helper'}).textContent).toBe('Helper');
 expect(screen.getByRole('button',{name:'Helper'}).querySelector('[data-state]')).toBeTruthy();
 const step=screen.getByText('Plan item 3').closest('li')!;expect(step.querySelector('.wp-role-chip')).toBeNull();
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('0/6');expect(row.querySelectorAll('.wp-progress-segments i')).toHaveLength(6);
});
it('remembers group disclosures across remount and opens the asking section directly',()=>{
 const s=setup();s.world.threads[0]!.status='active';s.plans.helper!.ownAttention='none';s.rerender();
 const working=screen.getByRole('button',{name:/^Working/});expect(working.getAttribute('aria-expanded')).toBe('true');fireEvent.click(working);expect(screen.queryByRole('button',{name:'Parent'})).toBeNull();s.remount();
 expect(screen.getByRole('button',{name:/^Working/}).getAttribute('aria-expanded')).toBe('false');expect(screen.queryByRole('button',{name:'Parent'})).toBeNull();
 s.plans.helper!.ownAttention='needs_input';s.rerender();fireEvent.click(screen.getByRole('button',{name:/^Needs you/}));expect(screen.queryByRole('button',{name:'Parent'})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/^Needs you/}));expect(screen.getByRole('button',{name:'Parent'})).toBeTruthy();expect(s.calls.open).not.toHaveBeenCalled();
});

it.each(['pending','stopping'] as const)('shows honest execution for %s threads',status=>{const s=setup();s.plans.helper!.ownAttention='none';s.world.threads[0]!.status=status;s.rerender();const group=status==='pending'?'waiting':'working';expect(screen.getByTestId('group-'+group).querySelector('.wp-thread-open > [data-state='+group+']')).toBeTruthy();});

it('idle saved active steps have no Working glyph and failed helpers appear in the same total',()=>{
 const s=setup();s.plans.helper!.ownAttention='failed';s.rerender();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelectorAll('li')).toHaveLength(2);expect(row.querySelector('.wp-progress-count')!.textContent).toBe('0/2');
 expect(row.querySelectorAll('[data-state=working]')).toHaveLength(0);expect(row.querySelector('[data-kind=helper]')!.getAttribute('data-status')).toBe('failed');
});

it.each(['needs_input','failed'] as const)('agrees across group, glyph and segment for stale root with current %s',attention=>{
 const s=setup();s.plans.helper!.ownAttention='none';const p=s.plans.parent!;p.current!.staleSince=2;p.ownAttention=attention;
 p.current!.items=[{id:'done',text:'Done before',status:'completed',interactionIds:[]},{id:'current',text:'Native attention step',status:attention==='needs_input'?'needs_input':'in_progress',interactionIds:attention==='needs_input'?['native-q']:[]},{id:'future',text:'Other old step',status:'pending',interactionIds:[]}];
 p.attentionInteractionIds=attention==='needs_input'?['native-q']:[];s.world.threads[0]!.status=attention==='failed'?'error':'idle';s.rerender();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 const state=attention==='needs_input'?'needsYou':'failed',row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(screen.getByTestId('group-'+state).contains(row)).toBe(true);
 const item=row.querySelector('li[title="Native attention step"]')!;expect(item.getAttribute('data-status')).toBe(attention);expect(item.querySelector('[data-state='+state+']')).toBeTruthy();
 expect(Array.from(row.querySelectorAll('.wp-progress-segments i')).map(el=>el.getAttribute('data-status'))).toEqual(['completed',attention,'pending','pending']);
});


it.each(['active','idle'] as const)('keeps root %s with an old failed helper factual with the progress disclosure',status=>{
 const s=setup();s.world.threads[0]!.status=status;s.world.threads[1]!.status='error';s.plans.helper!.ownAttention='failed';s.rerender();
 const group=screen.getByTestId('group-'+(status==='active'?'working':'stoppedEarly'));

 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(group.contains(row)).toBe(true);expect(screen.queryByTestId('group-failed')).toBeNull();
 expect(row.querySelector('.wp-thread-reason')).toBeNull();
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('0/2');expect(row.querySelector('ol')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 expect(row.querySelector('[data-kind=helper]')!.getAttribute('data-status')).toBe('failed');
 fireEvent.click(screen.getByRole('button',{name:'Helper'}));expect(s.calls.open).toHaveBeenCalledWith('helper',expect.anything());
});
it('a running helper keeps an idle root Working despite a failed sibling',()=>{
 const s=setup();s.plans.helper!.ownAttention='failed';s.world.threads[1]!.status='error';s.world.threads.push(makeThread({id:'replacement',parentId:'parent',status:'active'}));s.plans.replacement={...s.plans.helper!,threadId:'replacement',ownAttention:'none',current:null};s.rerender();
 expect(screen.getByTestId('group-working').textContent).toContain('Parent');expect(screen.queryByTestId('group-failed')).toBeNull();expect(screen.getByRole('button',{name:'Toggle steps: Parent'})).toBeTruthy();
});
it('root error retains priority over running helper and native helper input retains priority over root error',()=>{
 const s=setup();s.world.threads[0]!.status='error';s.world.threads[1]!.status='active';s.plans.helper!.ownAttention='none';s.rerender();expect(screen.getByTestId('group-failed').textContent).toContain('Parent');
 s.plans.helper!.ownAttention='needs_input';s.rerender();expect(screen.getByTestId('group-needsYou').textContent).toContain('Parent');fireEvent.click(screen.getByRole('button',{name:'Parent'}));expect(s.calls.open).toHaveBeenCalledWith('parent',expect.objectContaining({target:'auto'}));
});
it.each(['loading','ready'] as const)('keeps known native input and progress with incomplete %s plan coverage',status=>{
 const s=setup();s.world.threads.push(makeThread({id:'new',parentId:'parent'}));
 s.adapter.useThreadPlans=ids=>({status,plans:s.plans,requestedThreadIds:ids,loadedThreadIds:Object.keys(s.plans),errors:{},refresh:async()=>{}});s.rerender();
 expect(screen.getByTestId('group-needsYou').textContent).toContain('Parent');expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();expect(document.querySelector('.wp-progress-count')).toBeNull();expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();
});
it('closed failed helpers remain truthful after explicit resolution and retain their failure segment',()=>{
 const s=setup();s.plans.parent!.current!.items[0]!.status='completed';s.plans.helper!.ownAttention='failed';s.world.threads[1]!.status='error';s.world.marks={helper:true};s.rerender();
 expect(screen.getByTestId('group-stoppedEarly')).toBeTruthy();expect(screen.getByText('1/2')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));expect(screen.getByRole('button',{name:'Helper'}).closest('li')!.getAttribute('data-status')).toBe('failed');
});

it('a successful replacement does not erase the failed attempt or complete an idle root',()=>{
 const s=setup();s.plans.helper!.ownAttention='failed';s.world.threads[1]!.status='error';s.plans.parent!.current!.items[0]!.status='completed';
 s.world.threads.push(makeThread({id:'replacement',title:'Fresh review',parentId:'parent'}));s.plans.replacement={...s.plans.parent!,threadId:'replacement'};s.rerender();
 expect(screen.getByText('2/3')).toBeTruthy();expect(screen.getByRole('button',{name:'Toggle steps: Parent'})).toBeTruthy();expect(screen.queryByTestId('group-failed')).toBeNull();
});
it.each(['loading','ready'] as const)('retains known root and helper failure while other plans are missing during %s',status=>{
 const s=setup();s.world.threads[0]!.status='error';s.world.threads[1]!.status='error';s.plans.helper!.ownAttention='failed';delete s.plans.archived;
 s.adapter.useThreadPlans=ids=>({status,plans:s.plans,requestedThreadIds:ids,loadedThreadIds:Object.keys(s.plans),errors:{},refresh:async()=>{}});s.rerender();
 expect(screen.getByTestId('group-failed').textContent).toContain('Parent');expect(screen.getByRole('button',{name:'Toggle steps: Parent'})).toBeTruthy();expect(screen.getByText('0/2')).toBeTruthy();
});

it('keeps a partly completed unresolved plan visible in expanded Stopped early until explicit resolution',()=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.plans.parent!.current!.items[0]!.status='completed';s.rerender();
 expect(screen.getByTestId('group-stoppedEarly').textContent).toContain('Parent');
 expect(screen.getByRole('button',{name:/^Stopped early/}).getAttribute('aria-expanded')).toBe('true');
 expect(screen.getByRole('button',{name:'Parent'})).toBeTruthy();expect(screen.getByText('1/2')).toBeTruthy();
 expect(screen.getByTestId('group-resolved').textContent).not.toContain('Parent');
 expect(s.calls.setResolved).not.toHaveBeenCalled();
 s.world.marks={parent:true};s.rerender();expect(screen.queryByTestId('group-stoppedEarly')).toBeNull();
 expect(screen.getByRole('button',{name:/^Resolved/}).getAttribute('aria-expanded')).toBe('false');
});


it.each(['loading','ready'] as const)('withholds exact totals for an unknown root during %s and restores them when loaded',status=>{
 const s=setup();s.world.threads[0]!.status='active';s.plans.helper!.ownAttention='none';s.plans.helper!.current!.items[0]!.status='completed';const root=s.plans.parent!;delete s.plans.parent;
 s.adapter.useThreadPlans=ids=>({status,plans:s.plans,requestedThreadIds:ids,loadedThreadIds:Object.keys(s.plans),errors:{},refresh:async()=>{}});s.rerender();
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-progress-count')).toBeNull();expect(row.querySelector('.wp-row-progress')!.getAttribute('aria-label')).toBe('Loading plans...');
 s.plans.parent=root;s.rerender();expect(row.querySelector('.wp-progress-count')!.textContent).toBe('1/2');expect(row.querySelector('.wp-row-progress')!.getAttribute('aria-label')).toBe('1 of 2 items completed');
});
it.each(['loading','ready'] as const)('retains known native input and runtime with a missing root during %s',status=>{
 const s=setup();delete s.plans.parent;s.world.threads[0]!.status='active';
 s.adapter.useThreadPlans=ids=>({status,plans:s.plans,requestedThreadIds:ids,loadedThreadIds:Object.keys(s.plans),errors:{},refresh:async()=>{}});s.rerender();
 expect(screen.getByTestId('group-needsYou').textContent).toContain('Parent');expect(screen.queryByText(/of \d+ steps completed/)).toBeNull();expect(document.querySelector('.wp-progress-count')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Parent'}));expect(s.calls.open).toHaveBeenCalledWith('parent',expect.objectContaining({target:'auto'}));
 s.plans.helper!.ownAttention='none';s.rerender();expect(screen.getByTestId('group-working').textContent).toContain('Parent');
 s.world.threads[0]!.status='error';s.rerender();expect(screen.getByTestId('group-failed').textContent).toContain('Parent');
});
it.each(['loading','ready'] as const)('does not fabricate a closed helper completion or exact totals with missing helper plan during %s',status=>{
 const s=setup();s.world.threads[0]!.status='active';delete s.plans.helper;s.world.marks={helper:true};
 s.adapter.useThreadPlans=ids=>({status,plans:s.plans,requestedThreadIds:ids,loadedThreadIds:Object.keys(s.plans),errors:{},refresh:async()=>{}});s.rerender();fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-progress-count')).toBeNull();expect(row.querySelector('.wp-row-progress')!.getAttribute('aria-label')).toBe('Loading plans...');// Closed without a readable plan: skipped history in the fold, neither completed nor open (native-helper-row-closure).
 expect(row.querySelector('[data-kind=helper][data-status=completed]')).toBeNull();expect(row.querySelector('[data-kind=helper][data-status=pending]')).toBeNull();
 fireEvent.click(row.querySelector('.wp-step-fold button')!);expect(row.querySelector('[data-kind=helper]')!.getAttribute('data-status')).toBe('skipped');
 s.plans.helper={...s.plans.parent!,threadId:'helper',ownAttention:'failed'};s.rerender();expect(row.querySelector('.wp-progress-count')!.textContent).toBe('0/2');expect(row.querySelector('[data-kind=helper]')!.getAttribute('data-status')).toBe('failed');
});
it('bounds twenty failed helpers to one disclosure and one shared scrollable list with guarded chat access',()=>{
 const s=setup();s.plans.helper!.ownAttention='failed';s.world.threads[1]!.status='error';
 for(let i=0;i<19;i++){const id='failed'+i;s.world.threads.push(makeThread({id,title:'Failed '+i,parentId:'parent',status:'error'}));s.plans[id]={...s.plans.helper!,threadId:id};}
 s.rerender();const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelectorAll('.wp-helper-failures')).toHaveLength(0);expect(row.querySelectorAll('.wp-flat-steps')).toHaveLength(0);
 const summary=screen.getByRole('button',{name:'Toggle steps: Parent'});expect(summary.getAttribute('aria-expanded')).toBe('false');expect(row.querySelectorAll('.wp-progress-segments i')).toHaveLength(10);expect(screen.getByText('0/21')).toBeTruthy();
 fireEvent.click(summary);expect(summary.getAttribute('aria-expanded')).toBe('true');expect(row.querySelectorAll('.wp-flat-steps')).toHaveLength(1);expect(row.querySelectorAll('.wp-helper-failures')).toHaveLength(0);expect(row.querySelectorAll('[data-kind=helper][data-status=failed]')).toHaveLength(20);
 fireEvent.click(screen.getByRole('button',{name:'Failed 18'}));expect(s.calls.open).toHaveBeenCalledWith('failed18',expect.objectContaining({target:'auto'}));
 s.world.openOutcome={opened:false,reason:'unavailable'} as never;fireEvent.click(screen.getByRole('button',{name:'Failed 0'}));expect(screen.getByRole('alert')).toBeTruthy();
});

it('shows only the native open task, including helper selection, and keeps no Answer button',()=>{
 const s=setup();let id:string|null='helper';s.adapter.useCurrentThreadId=()=>id;s.rerender();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 expect(screen.getByRole('button',{name:'Helper'}).getAttribute('aria-current')).toBe('location');
 expect(screen.getByRole('button',{name:'Parent'}).hasAttribute('aria-current')).toBe(false);
 expect(screen.getByTestId('thread-card').hasAttribute('data-open')).toBe(false);
 expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();
 id='archived';s.rerender();expect(screen.getByRole('button',{name:'Helper'}).hasAttribute('aria-current')).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:/Resolved/}));expect(screen.getByRole('button',{name:'Archived'}).getAttribute('aria-current')).toBe('location');
});

it('B2 omits role chips and keeps helper access through its status glyph',()=>{
 const s=setup();s.world.state=makeState({outcomes:{parent:{since:1,role:'builder'},helper:{since:1,role:'reviewer'}}});s.rerender();
 expect(document.querySelector('.wp-role-chip')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 const helper=screen.getByRole('button',{name:'Helper'});fireEvent.click(helper.querySelector('[data-state]')!);
 expect(s.calls.open).toHaveBeenCalledWith('helper',expect.objectContaining({target:'auto'}));
 expect(helper.querySelector('button')).toBeNull();expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();
});
it('opens from the primary row and keeps progress as a separate action',()=>{
 const s=setup();const row=screen.getByRole('button',{name:'Parent'});
 expect(row.querySelector('.wp-thread-reason')).toBeNull();
 fireEvent.click(row.querySelector('[data-state]')!);fireEvent.click(row);
 expect(s.calls.open).toHaveBeenCalledTimes(2);
 const progress=screen.getByRole('button',{name:'Toggle steps: Parent'});expect(row.contains(progress)).toBe(false);
 fireEvent.click(progress);expect(s.calls.open).toHaveBeenCalledTimes(2);expect(progress.getAttribute('aria-expanded')).toBe('true');
 expect(screen.queryByRole('button',{name:'Answer'})).toBeNull();
});

it('closes the delivered reviewer reference in the 2/5 native plan case, while keeping open root steps',()=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.plans.helper!.current=null;
 s.plans.parent!.current!.items=['completed','completed','in_progress','pending','pending'].map((status,i)=>({id:'s'+i,text:'Step '+i,status:status as 'completed'|'in_progress'|'pending',interactionIds:[]}));
 s.world.state={...s.world.state,helperProgress:{helper:'result'}} as typeof s.world.state;s.rerender();
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('3/6');
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 expect(row.querySelectorAll('li[data-status=pending]')).toHaveLength(2);
 fireEvent.click(screen.getByRole('button',{name:'3 done'}));fireEvent.click(screen.getByRole('button',{name:'+1 more'}));
 expect(row.querySelector('[data-kind=helper]')!.getAttribute('data-status')).toBe('completed');
 expect(row.querySelectorAll('li[data-status=pending]')).toHaveLength(3);
 expect(screen.getByRole('button',{name:'Helper'})).toBeTruthy();
 s.world.threads.find(t=>t.id==='helper')!.queuedWork='waiting';s.rerender();
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('2/6');
});
it('strikes resolved pending leftovers as skipped without converting them to completed steps',()=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.plans.helper!.current!.items[0]!.status='pending';
 s.plans.parent!.current!.items=[{id:'done',text:'Real completion',status:'completed',interactionIds:[]},{id:'old',text:'Abandoned work',status:'pending',interactionIds:[]}];
 s.world.marks={parent:true};s.rerender();fireEvent.click(screen.getByRole('button',{name:/^Resolved/}));
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('1/1');
 expect(row.querySelectorAll('.wp-progress-segments [data-status=skipped]')).toHaveLength(0);
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 expect(row.querySelector('li[title="Abandoned work"]')!.getAttribute('data-status')).toBe('skipped');
 expect(row.querySelector('[data-kind=helper]')!.getAttribute('data-status')).toBe('skipped');
 expect(screen.getByRole('button',{name:'Helper'})).toBeTruthy();
});

it('keeps attention in its section without an extra Next pill across refreshes',()=>{
 const s=setup();
 for(const status of ['loading','error','unavailable','ready'] as const){
  s.adapter.useThreadPlans=ids=>({status,plans:s.plans,requestedThreadIds:ids,loadedThreadIds:[],errors:{},refresh:async()=>{}});s.rerender();
  expect(screen.queryByRole('button',{name:/Next:/})).toBeNull();
  expect(screen.getByTestId('group-needsYou')).toBeTruthy();
 }
 expect(s.calls.open).not.toHaveBeenCalled();
});

it('omits skipped segments and totals while preserving failure and skipped history',async()=>{
 const s=setup();s.plans.helper!.ownAttention='none';
 s.plans.parent!.current!.items=[
  {id:'done',text:'Completed work',status:'completed',interactionIds:[]},
  {id:'skip',text:'Abandoned after closure',status:'pending',interactionIds:[]},
  {id:'failed',text:'Retained failure',status:'failed',interactionIds:[]},
 ];
 s.world.marks={parent:true};s.rerender();
 fireEvent.click(screen.getByRole('button',{name:/^Resolved/}));
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('1/2');
 expect(row.querySelector('.wp-row-progress')!.getAttribute('aria-label')).toBe('1 of 2 items completed');
 expect(Array.from(row.querySelectorAll('.wp-progress-segments i')).map(el=>el.getAttribute('data-status'))).toEqual(['completed','failed']);
 expect(row.querySelector('.wp-progress-segments [data-status=skipped]')).toBeNull();
 s.world.threads.push(makeThread({id:'working',title:'Open task with pending helper'}));
 s.plans.working={...s.plans.parent!,threadId:'working'};s.rerender();
 if(process.env.WP_PROGRESS_EVIDENCE){const {writeFileSync}=await import('node:fs');writeFileSync(process.env.WP_PROGRESS_EVIDENCE,document.body.innerHTML);}
});

it('keeps disclosure and history without a bar or 0/0 when every item is skipped',()=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.world.marks={parent:true};s.rerender();
 fireEvent.click(screen.getByRole('button',{name:/^Resolved/}));
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-row-progress')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Toggle steps: Parent'}));
 expect(row.querySelectorAll('li[data-status=skipped]')).toHaveLength(2);
 expect(screen.getByRole('button',{name:'Helper'})).toBeTruthy();
});

it('keeps headings label-only without a canonical snapshot, whatever the loaded rows',()=>{
 const s=setup();s.adapter.useProjectThreads=()=>({status:'ready',activeComplete:false,threads:s.world.threads,archive:{status:'loading',deferred:true,retry:async()=>{}}});s.rerender();
 expect(screen.getByRole('button',{name:/Needs you/}).textContent).toMatch(/^Needs you\s*[›⌄]$/);
});

it('renders the real-shaped attention task 5/9 as one monotonic bar',async()=>{
 const s=setup();s.world.threads=s.world.threads.filter(t=>t.id==='parent'||t.id==='helper');
 s.world.threads[0]!.title='Ложный счётчик «needs input» без видимых вопросов';s.world.threads[0]!.status='active';
 s.world.threads[1]!.title='Plugin implementation';s.world.threads[1]!.status='active';s.plans.helper!.ownAttention='none';
 const titles=['Закрепить версию ядра и согласовать файлы','Зафиксировать выбор A и строки Project chat','Реализовать общий источник открытых вопросов','Подключить счётчики и навигацию','Пройти проверки и независимое ревью','Получить решение о релизе ядра'];
 s.plans.parent!.current!.items=titles.map((text,i)=>({id:String(i),text,status:i<3?'completed':i===3?'in_progress':'pending',interactionIds:[]}));
 for(const [id,title] of [['design','Design alternatives'],['review','Proposal review']]){
  s.world.threads.push(makeThread({id,title,parentId:'parent'}));s.plans[id!]={...s.plans.helper!,threadId:id!,current:{sourceSeq:1,updatedAt:1,items:[{id:'done',text:title!,status:'completed',interactionIds:[]}]}};
 }
 s.rerender();
 const row=screen.getByRole('button',{name:s.world.threads[0]!.title}).closest('[data-testid=thread-card]')!;
 if(process.env.WP_MONOTONIC_EVIDENCE){const {writeFileSync}=await import('node:fs');writeFileSync(process.env.WP_MONOTONIC_EVIDENCE,document.body.innerHTML);}
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('5/9');
 expect(Array.from(row.querySelectorAll('.wp-progress-segments i')).map(el=>el.getAttribute('data-status'))).toEqual(['completed','completed','completed','completed','completed','in_progress','in_progress','pending','pending']);
 fireEvent.click(screen.getByRole('button',{name:/Toggle steps:/}));
 const listed=()=>Array.from(row.querySelectorAll('.wp-flat-steps li[data-status]')).map(el=>el.getAttribute('data-status'));
 expect(listed()).toEqual(['in_progress','in_progress','pending','pending']);
 fireEvent.click(screen.getByRole('button',{name:'5 done'}));expect(listed()).toEqual(['completed','completed','completed','completed','completed','in_progress','in_progress','pending','pending']);
});
it('moves only pinned root tasks to Pinned, without duplicates, preserving their status and native attention',()=>{
 const s=setup();
 expect(screen.queryByTestId('group-pinned')).toBeNull();
 Object.assign(s.world.threads[0]!,{pinnedAt:42});
 Object.assign(s.world.threads[1]!,{pinnedAt:43});
 s.rerender();
 const pinned=screen.getByTestId('group-pinned');
 expect(pinned.textContent).toContain('Parent');
 expect(pinned.querySelectorAll('[data-testid="thread-card"]')).toHaveLength(1);
 expect(screen.getAllByTestId('thread-card')).toHaveLength(1);
 expect(screen.queryByTestId('group-needsYou')).toBeNull();
 expect(pinned.querySelector('[data-attention="needs_input"]')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Parent'}));
 expect(s.calls.open).toHaveBeenCalledWith('parent',expect.objectContaining({target:'auto'}));
 Object.assign(s.world.threads[0]!,{pinnedAt:null});s.rerender();
 expect(screen.queryByTestId('group-pinned')).toBeNull();
 expect(screen.getByTestId('group-needsYou')).toBeTruthy();
});
it('orders native pins newest first, keeps resolved status, and remembers Pinned disclosure',()=>{
 const s=setup();Object.assign(s.world.threads[0]!,{pinnedAt:10});Object.assign(s.world.threads[2]!,{pinnedAt:20});s.rerender();
 const pinned=()=>screen.getByTestId('group-pinned');
 expect(Array.from(pinned().querySelectorAll('[data-testid="thread-card"]')).map(el=>el.getAttribute('data-thread-id'))).toEqual(['archived','parent']);
 expect(pinned().querySelector('[data-thread-id="archived"]')?.className).toContain('wp-row-resolved');
 fireEvent.click(screen.getByRole('button',{name:/Pinned/}));expect(pinned().querySelector('[data-testid="thread-card"]')).toBeNull();
 s.remount();expect(pinned().querySelector('[data-testid="thread-card"]')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/Pinned/}));expect(pinned().querySelector('[data-thread-id="parent"]')).toBeTruthy();
});

it('restores focus to the row action after Pin moves the row between sections',()=>{
 const s=setup();
 s.adapter.ThreadRowMenu=({name,children})=><>{children}<button className="wp-row-actions" aria-label={`Actions for ${name}`}>...</button></>;
 s.remount();
 const old=screen.getByRole('button',{name:'Actions for Parent'});old.focus();
 Object.assign(s.world.threads[0]!,{pinnedAt:42});s.rerender();
 const moved=screen.getByRole('button',{name:'Actions for Parent'});
 expect(moved).not.toBe(old);expect(document.activeElement).toBe(moved);
 Object.assign(s.world.threads[0]!,{pinnedAt:null});s.rerender();
 expect(document.activeElement).toBe(screen.getByRole('button',{name:'Actions for Parent'}));
});

it('keeps the mounted Board subscribed to resolution recovery',()=>{
 const s=setup();const original=s.adapter.useResolved;const reads=vi.fn(original);s.adapter.useResolved=reads;s.rerender();
 expect(reads).toHaveBeenLastCalledWith(expect.any(Array),false,false);
});

it.each(['loading','error'] as const)('does not reuse retained helper completion proofs during %s',status=>{
 const s=setup();s.plans.helper!.ownAttention='none';s.plans.helper!.current=null;
 s.plans.parent!.current!.items=[{id:'s',text:'Open work',status:'pending',interactionIds:[]}];
 s.world.state=makeState({helperProgress:{helper:'result'}});s.rerender();
 const row=screen.getByRole('button',{name:'Parent'}).closest('[data-testid=thread-card]')!;
 expect(row.querySelector('.wp-progress-count')!.textContent).toBe('1/2');
 s.world.stateStatus=status;s.rerender();expect(row.querySelector('.wp-progress-count')!.textContent).toBe('0/2');
});
