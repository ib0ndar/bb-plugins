// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {Overview} from './Overview';
import {makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
vi.mock('./navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
afterEach(()=>{cleanup();uiStore.reset();});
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
it('renders occupied turn groups in order and keeps pins in the group of their current turn',()=>{
 const threads=[makeThread({id:'ask',hasPendingInteraction:true}),makeThread({id:'live',title:'Pinned task',status:'active',pinnedAt:5}),makeThread({id:'pause'})];
 setup(threads,makeState({agents:counts({needsYou:1,working:2,ready:900})}));
 const headings=screen.getAllByRole('heading',{level:3}).map(el=>el.textContent);
 expect(headings).toEqual(['Your turn','Continuing without you','On hold']);
 expect(screen.getByRole('region',{name:'Continuing without you'}).textContent).toContain('Pinned task');
 expect(screen.queryByRole('region',{name:'Finished'})).toBeNull();
});
it.each(['loading','error','ready'] as const)('never projects canonical counts onto turn headings during %s',status=>{
 const s=setup([makeThread({id:'t',status:'active'})],makeState({agents:counts({working:12})}));
 s.world.stateStatus=status;s.rerender(s.content());
 expect(screen.getByRole('heading',{level:3}).textContent).toBe('Continuing without you');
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

it('limits plan demand to the visible page when the project has 100 resolved members',()=>{
 const threads=Array.from({length:100},(_,i)=>makeThread({id:`closed${i}`,parentId:i%2?'coord':null,archivedAt:100+i}));
 const s=setup(threads,makeState(),{},adapter=>{
  adapter.useBoardArchive=()=>({rows:[],more:true,busy:false,error:false,morePage:()=>false,reload:()=>{}});
 });
 fireEvent.click(screen.getByRole('button',{name:/Resolved/}));
 expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
 expect(s.stateHook.mock.calls.every(call=>call[0]==='coord'&&call[1]===true)).toBe(true);
 expect(s.demand.mock.calls.every(([ids])=>ids.length<=6)).toBe(true);
 expect(s.demand.mock.calls.at(-1)?.[0]).toEqual(['coord',...threads.slice(-5).map(t=>t.id)].sort());
});
