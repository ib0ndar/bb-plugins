// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {Overview} from './Overview';
import {makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
vi.mock('./navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
afterEach(()=>{cleanup();uiStore.reset();});
const heading=(group:string)=>screen.getByTestId('group-'+group).querySelector('[data-group-heading]')!.textContent!.replace(/\s+/g,' ').trim();
const labelOnly=(text:string,label:string)=>{expect(text).toMatch(new RegExp('^'+label+'\\s*[›⌄]$'));};
const counts=(over:Partial<Record<'needsYou'|'failed'|'working'|'waiting'|'ready'|'resolved',number>>={})=>({needsYou:0,failed:0,working:0,waiting:0,ready:0,resolved:0,...over});
const plansFor=(ids:readonly string[])=>Object.fromEntries(ids.map(threadId=>[threadId,{threadId,revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:threadId==='ask'?'needs_input' as const:'none' as const,attentionInteractionIds:[],unboundInteractionIds:[]}]));
function setup(threads:ReturnType<typeof makeThread>[],state:ReturnType<typeof makeState>|null,opts:{stateStatus?:'loading'|'ready'|'error'}={},configure:(adapter:ReturnType<typeof makeAdapter>['adapter'])=>void=()=>{}){
 const world=makeWorld({threads,state,...opts});
 const {adapter}=makeAdapter(world);
 const plans=plansFor(['coord',...threads.map(t=>t.id)]);
 const demand=vi.fn((ids:readonly string[])=>({status:'ready' as const,plans,errors:{},requestedThreadIds:ids,loadedThreadIds:ids,refresh:async()=>{}}));adapter.useThreadPlans=demand;
 const stateHook=vi.fn(adapter.useProjectState);adapter.useProjectState=stateHook;
 configure(adapter);
 const content=()=>withAdapter(adapter,<Overview coordinatorId="coord"/>);
 return {world,adapter,demand,stateHook,content,...render(content())};
}
it('numbers every status header from the canonical totals, ready as Idle (rendered as Finished)', ()=>{
 const threads=[makeThread({id:'ask'}),makeThread({id:'bad',status:'error'}),makeThread({id:'live',status:'active'}),makeThread({id:'queued',status:'pending'}),makeThread({id:'idle'}),makeThread({id:'closed',archivedAt:1})];
 setup(threads,makeState({agents:counts({needsYou:1,failed:1,working:1,waiting:1,ready:1,resolved:1})}));
 for(const [group,label] of Object.entries({needsYou:'Needs you',failed:'Failed',working:'Working',waiting:'Waiting',finished:'Finished',resolved:'Resolved'}))expect(heading(group)).toContain(label+' • 1');
});
it('a pinned Working root is inside Working • 2 while its row sits in Pinned (no pin subtraction)',()=>{
 const threads=[makeThread({id:'live',status:'active'}),makeThread({id:'pin',status:'active',pinnedAt:5})];
 setup(threads,makeState({agents:counts({working:2})}));
 expect(heading('working')).toContain('Working • 2');
 expect(screen.getByTestId('group-working').querySelectorAll('[data-testid="thread-card"]')).toHaveLength(1);
 expect(screen.getByTestId('group-pinned').querySelector('[data-thread-id="pin"]')).toBeTruthy();
 expect(heading('pinned')).toContain('Pinned • 1');
});
it('canonical status totals do not depend on pin coverage or native plan phase',()=>{
 // Canonical says needsYou1/ready1; the pinned root is still idle in native plans. The counts are not adjusted by it.
 const threads=[makeThread({id:'pin',pinnedAt:1}),makeThread({id:'idle'})];
 const s=setup(threads,makeState({agents:counts({needsYou:1,ready:1})}));
 const shown=()=>[heading('pinned'),heading('finished')];
 const before=shown();
 s.adapter.useThreadPlans=ids=>({status:'loading',plans:{},errors:{},requestedThreadIds:ids,loadedThreadIds:[],refresh:async()=>{}});s.rerender(s.content());
 expect(shown()).toEqual(before);
 // The Idle presentation sections count their rows only while canonical Idle covers every rendered Idle row (here 1 vs 2).
 labelOnly(before[1]!,'Finished');
});
it('shows the status total with Pinned label-only while pin inventory is unknown',()=>{
 const threads=[makeThread({id:'live',status:'active'}),makeThread({id:'pin',status:'active',pinnedAt:5})];
 setup(threads,makeState({agents:counts({working:2})}),{},adapter=>{adapter.useBoardArchive=()=>({rows:[],more:true,busy:false,error:false,morePage:vi.fn(),reload:vi.fn()});});
 expect(heading('working')).toContain('Working • 2');
 labelOnly(heading('pinned'),'Pinned');
});
it('counts all canonical members, not the five rendered resolved rows, with no added reads',()=>{
 const threads=Array.from({length:12},(_,i)=>makeThread({id:`closed${i}`,archivedAt:100+i}));
 const s=setup(threads,makeState({agents:counts({resolved:100})}),{},adapter=>{adapter.useBoardArchive=()=>({rows:[],more:true,busy:false,error:false,morePage:vi.fn(),reload:vi.fn()});});
 expect(heading('resolved')).toContain('Resolved • 100');
 fireEvent.click(screen.getByRole('button',{name:/Resolved/}));expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
 expect(s.stateHook.mock.calls.every(call=>call[0]==='coord'&&call[1]===true)).toBe(true);
 expect(s.demand.mock.calls.every(([ids])=>ids.length<=6)).toBe(true);
});
it.each([['loading',null,'loading'],['error',null,'error'],['no agents',makeState(),'ready']] as const)('shows only labels while canonical totals are %s',(_name,state,stateStatus)=>{
 setup([makeThread({id:'idle'}),makeThread({id:'pin',pinnedAt:1})],state,{stateStatus});
 labelOnly(heading('finished'),'Finished');labelOnly(heading('pinned'),'Pinned');
 expect(screen.getByTestId('group-finished').querySelector('[aria-label="Total unavailable"]')).toBeNull();
});
it('does not turn a missing or invalid count into a number',()=>{
 setup([makeThread({id:'idle'}),makeThread({id:'ask'})],makeState({agents:{...counts({ready:1}),needsYou:Number.NaN}}));
 expect(heading('finished')).toContain('Finished • 1');labelOnly(heading('needsYou'),'Needs you');
});

it.each(['loading','error'] as const)('retains covered canonical totals while %s and describes freshness',status=>{
 const s=setup([makeThread({id:'live',status:'active'})],makeState({agents:counts({working:3,resolved:189})}));
 expect(heading('working')).toContain('Working • 3');
 s.world.stateStatus=status;s.rerender(s.content());
 expect(heading('working')).toContain('Working • 3');
 expect(screen.getByTestId('overview').textContent).toContain(status==='loading'?'Updating task counts; showing last known counts.':'Task counts may be stale; refresh failed.');
 s.world.state=null;s.rerender(s.content());
 expect(heading('working')).not.toContain('• 3');
});

it('preserves plan/archive failures above count freshness and offers Retry only for failures',()=>{
 const s=setup([makeThread({id:'live',status:'active'})],makeState({agents:counts({working:3})}));
 s.world.stateStatus='loading';s.rerender(s.content());
 expect(screen.queryByRole('button',{name:'Retry'})).toBeNull();
 s.adapter.useThreadPlans=ids=>({status:'error',plans:{},requestedThreadIds:ids,loadedThreadIds:[],errors:{live:'offline'},refresh:async()=>{}});
 s.rerender(s.content());expect(screen.getByTestId('overview').textContent).toContain('Couldn’t load plans.');
 expect(screen.getByRole('button',{name:'Retry'})).toBeTruthy();
 s.adapter.useBoardArchive=()=>({rows:[],more:false,busy:false,error:true,morePage:()=>false,reload:()=>{}});
 s.rerender(s.content());expect(screen.getByTestId('overview').textContent).toContain('Could not load resolved tasks.');
});
