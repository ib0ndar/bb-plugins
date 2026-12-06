// @vitest-environment jsdom
import {useEffect,useState,useSyncExternalStore} from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {unavailablePlans} from './thread-plans';
import {ResolvedPages} from './resolved-pages';
import {Overview} from './Overview';
import {makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
vi.mock('./navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
import {uiStore} from './store';
afterEach(()=>{cleanup();uiStore.reset();});
it('renders five resolved rows and requests plans only for displayed rows; next click appends five',()=>{
 const rows=Array.from({length:12},(_,i)=>makeThread({id:`closed-${i}`,title:`Closed ${i}`,archivedAt:100-i,updatedAt:100-i,parentId:'coord'}));
 const {adapter}=makeAdapter(makeWorld({threads:rows}));
 adapter.useBoardArchive=()=>({rows:[],more:false,busy:false,error:false,morePage:vi.fn(),reload:vi.fn()});
 const read=adapter.useThreadPlans!,ids:string[][]=[];adapter.useThreadPlans=(keys)=>{ids.push([...keys]);return read?.(keys)??unavailablePlans;};
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 fireEvent.click(screen.getByRole('button',{name:/Resolved/}));
 expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
 expect(ids.at(-1)).toHaveLength(6);expect(ids.at(-1)).not.toContain('closed-5');
 fireEvent.click(screen.getByText('Load 5 more'));expect(screen.getAllByTestId('thread-card')).toHaveLength(10);expect(ids.at(-1)).toHaveLength(11);
});
it.each([{busy:true,error:false,more:true}, {busy:false,error:true,more:true}, {busy:false,error:false,more:true}, {busy:false,error:false,more:false}])('shows label-only headings and specific paging state without a primary history banner: %j',state=>{
 const rows=Array.from({length:5},(_,i)=>makeThread({id:`closed-${i}`,archivedAt:100-i,parentId:'coord'}));
 const {adapter}=makeAdapter(makeWorld({threads:rows}));const reload=vi.fn();adapter.useBoardArchive=()=>({rows:[],...state,morePage:vi.fn(),reload});
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));const heading=screen.getByRole('button',{name:/Resolved/});if(heading.getAttribute('aria-expanded')==='false')fireEvent.click(heading);
 expect(heading.textContent).not.toMatch(/\d|•/);expect(screen.queryByTestId('history-coverage')).toBeNull();expect(screen.queryByRole('button',{name:'Load history'})).toBeNull();
 if(state.more){expect(screen.getByText('Total unknown')).toBeTruthy();expect(screen.getByRole('button',{name:state.busy?'Loading…':'Load 5 more'}).hasAttribute('disabled')).toBe(state.busy);}
 else expect(screen.queryByText('Total unknown')).toBeNull();
 if(state.error){fireEvent.click(screen.getByText('Could not load resolved tasks.').closest('[role=alert]')!.querySelector('button')!);expect(reload).toHaveBeenCalledOnce();}
 else expect(screen.queryByText('Could not load resolved tasks.')).toBeNull();
});

it('retries failed Load more without advancing the displayed window',async()=>{
 const rows=Array.from({length:15},(_,i)=>makeThread({id:`closed-${i}`,archivedAt:100-i,updatedAt:100-i,parentId:'coord'}));
 const {adapter}=makeAdapter(makeWorld());let attempts=0;
 adapter.useBoardArchive=()=>{const [loaded,setLoaded]=useState(5);return {rows:rows.slice(0,loaded),more:loaded<rows.length,busy:false,error:false,morePage:async()=>{if(++attempts===1)return false;setLoaded(n=>n+5);return true;},reload:vi.fn()};};
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));const heading=screen.getByRole('button',{name:/Resolved/});if(heading.getAttribute('aria-expanded')==='false')fireEvent.click(heading);
 expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
 fireEvent.click(screen.getByText('Load 5 more'));await waitFor(()=>expect(attempts).toBe(1));expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
 fireEvent.click(screen.getByText('Load 5 more'));await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(10));expect(screen.getByText('Load 5 more')).toBeTruthy();
});

it('keeps archive error recovery in the reserved read-notice slot',()=>{
 const {adapter}=makeAdapter(makeWorld());const reload=vi.fn();
 adapter.useBoardArchive=()=>({rows:[],more:true,busy:false,error:true,morePage:vi.fn(),reload});
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 const notice=screen.getByText('Could not load resolved tasks.');expect(notice.closest('.wp-task-panel>.wp-task-load-notice')).toBeTruthy();
 expect(screen.queryByTestId('overview-empty')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Retry'}));expect(reload).toHaveBeenCalledOnce();
});
it('real pager failed More -> explicit Retry commits ten; next genuine More targets fifteen',async()=>{
 const rows=Array.from({length:20},(_,i)=>makeThread({id:`archived-${i}`,title:`Archive ${i}`,archivedAt:100-i,updatedAt:100-i,parentId:'coord'}));
 let fail=true;const calls:number[][]=[];
 const pager=new ResolvedPages(async(offset,limit)=>{calls.push([offset,limit]);if(offset===4&&fail){fail=false;throw Error('temporary');}return rows.slice(offset,offset+limit);});
 const {adapter}=makeAdapter(makeWorld());
 adapter.useBoardArchive=()=>{const value=useSyncExternalStore(pager.subscribe,pager.get,pager.get);useEffect(()=>{void pager.ensure();return()=>pager.cancel();},[]);return {...value,morePage:target=>pager.more(target),reload:()=>{void pager.reload();}};};
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 const heading=screen.getByRole('button',{name:/Resolved/});if(heading.getAttribute('aria-expanded')==='false')fireEvent.click(heading);
 await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(5));
 fireEvent.click(screen.getByText('Load 5 more'));await waitFor(()=>expect(screen.getByText('Could not load resolved tasks.')).toBeTruthy());expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
 fireEvent.click(screen.getByText('Could not load resolved tasks.').closest('[role=alert]')!.querySelector('button')!);
 await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(10));expect(pager.get().target).toBe(10);
 fireEvent.click(screen.getByText('Load 5 more'));await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(15));expect(pager.get().target).toBe(15);expect(calls).toEqual([[0,5],[4,6],[4,6],[9,6]]);
});
it.each([
 {name:'unknown total and failed jumped More retry',failJump:true,canonical:false},
 {name:'canonical totals and Pinned coverage',failJump:false,canonical:true},
])('mixed mark-only resolved and archive paging: $name',async({failJump,canonical})=>{
 const active=Array.from({length:10},(_,i)=>makeThread({id:`marked-${i}`,title:`Marked ${i}`,updatedAt:2000-i,parentId:'coord'}));
 const pin=makeThread({id:'live-pin',title:'Live pin',status:'active',pinnedAt:1,parentId:'coord'});
 const archived=Array.from({length:35},(_,i)=>makeThread({id:`mixed-archive-${i}`,title:`Archived ${i}`,archivedAt:1000-i,updatedAt:1000-i,parentId:'coord'}));
 const reads:number[][]=[];let exhaustedRead=false,fail=failJump;
 const pager=new ResolvedPages(async(offset,limit)=>{
  reads.push([offset,limit]);if(reads.length===2&&fail){fail=false;throw Error('temporary jumped More failure');}
  const page=archived.slice(offset,offset+limit);
  if(page.length<limit&&offset+page.length===archived.length)exhaustedRead=true;
  return page;
 });
 const {adapter}=makeAdapter(makeWorld({threads:[...active,pin],marks:Object.fromEntries(active.map(row=>[row.id,true])),
  state:makeState(canonical?{agents:{needsYou:0,failed:0,unread:0,working:1,waiting:0,ready:0,resolved:45}}:{})}));
 adapter.useBoardArchive=()=>{const value=useSyncExternalStore(pager.subscribe,pager.get,pager.get);useEffect(()=>{void pager.ensure();return()=>pager.cancel();},[]);return {...value,morePage:target=>pager.more(target),reload:()=>{void pager.reload();}};};
 render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 const resolved=screen.getByRole('button',{name:/Resolved/});if(resolved.getAttribute('aria-expanded')==='false')fireEvent.click(resolved);
 const visible=()=>screen.getByTestId('group-resolved').querySelectorAll('[data-testid="thread-card"]').length;
 const pinned=()=>screen.getByRole('region',{name:'Continuing without you'}).querySelector('[data-group-heading]')!.textContent;
 await waitFor(()=>expect(pager.get().rows).toHaveLength(5));expect(visible()).toBe(5);
 for(const count of [10,15]){fireEvent.click(screen.getByText('Load 5 more'));await waitFor(()=>expect(visible()).toBe(count));}
 expect(reads).toEqual([[0,5]]);expect(pinned()).not.toContain('•');
 fireEvent.click(screen.getByText('Load 5 more'));
 if(failJump){
  await waitFor(()=>expect(screen.getByText('Could not load resolved tasks.')).toBeTruthy());expect(visible()).toBe(15);expect(pager.get().target).toBe(5);
  fireEvent.click(screen.getByText('Could not load resolved tasks.').closest('[role=alert]')!.querySelector('button')!);
 }
 await waitFor(()=>expect(visible()).toBe(20));expect(pager.get().target).toBe(20);
 // The old implementation committed target 20 after only five new archive rows,
 // falsely hid More and promoted pin completeness with 25 archives still unread.
 expect(pager.get().more).toBe(true);expect(exhaustedRead).toBe(false);
 expect(screen.getByText('Load 5 more')).toBeTruthy();expect(pinned()).not.toContain('•');
 if(!canonical)expect(screen.getByText('Total unknown')).toBeTruthy();
 // Archive signals and explicit reload reconcile the committed jumped target.
 await act(async()=>{pager.invalidate();await pager.ensure();});expect(reads.at(-1)).toEqual([0,20]);expect(pager.get().target).toBe(20);expect(pager.get().more).toBe(true);
 await act(async()=>{await pager.reload();});expect(reads.at(-1)).toEqual([0,20]);expect(visible()).toBe(20);
 for(let count=25;count<=50;count+=5){
  fireEvent.click(screen.getByText('Load 5 more'));
  await waitFor(()=>expect(visible()).toBe(Math.min(count,45)));
  await waitFor(()=>expect(pager.get().busy).toBe(false));
  if(!exhaustedRead){expect(pager.get().more).toBe(true);expect(screen.getByText('Load 5 more')).toBeTruthy();expect(pinned()).not.toContain('•');}
 }
 expect(exhaustedRead).toBe(true);expect(pager.get().more).toBe(false);expect(pager.get().rows).toHaveLength(35);
 expect(screen.queryByText('Load 5 more')).toBeNull();expect(screen.queryByText('Total unknown')).toBeNull();
 // The heading counts its own live row once rows and marks are known; archive paging never adds to it.
 // No group shows a count, open or collapsed (owner, 2026-12-06).
 expect(pinned()).toBe('Continuing without you');
 fireEvent.click(screen.getByRole('button',{name:/^Continuing without you/}));
 expect(pinned()).toBe('Continuing without you');
});

// Owner rule (2026-12-05): no status text row in the panel; refreshes keep the last rows in place.
it('keeps panel rows and their position across fresh, updating and failed refreshes',()=>{
 const rows=[makeThread({id:'a',title:'Alpha',parentId:'coord'}),makeThread({id:'b',title:'Beta',parentId:'coord'})];
 const {adapter}=makeAdapter(makeWorld({threads:rows}));
 let member:{status:'ready'|'error';updating?:boolean}={status:'ready'};
 adapter.useBoardMembers=()=>({threads:rows,...member,refresh:vi.fn()});
 const view=render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 // Idle children sit in On hold, which starts collapsed.
 fireEvent.click(screen.getByRole('button',{name:/^On hold/}));
 const layout=()=>{
  const scroller=view.container.querySelector('.wp-task-scroll')!;
  const all=Array.from(scroller.querySelectorAll('*'));
  const cards=screen.getAllByTestId('thread-card');
  return {ids:cards.map(card=>card.dataset.threadId),before:all.indexOf(cards[0]!),notice:!!scroller.querySelector('.wp-task-load-notice'),text:scroller.textContent!.replace(/\s+/g,' ')};
 };
 const fresh=layout();
 expect(fresh.ids.length).toBeGreaterThan(0);
 member={status:'ready',updating:true};view.rerender(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 expect(layout()).toEqual(fresh);
 member={status:'error'};view.rerender(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 const failed=layout();
 expect(failed.ids).toEqual(fresh.ids);expect(failed.before).toBe(fresh.before);expect(failed.notice).toBe(false);
 // The actionable failure floats over the panel foot, outside the scroller.
 expect(view.container.querySelector('.wp-task-panel>.wp-task-load-notice')?.getAttribute('role')).toBe('alert');
 member={status:'ready'};view.rerender(withAdapter(adapter,<Overview coordinatorId="coord"/>));
 expect(layout()).toEqual(fresh);
 expect(view.container.textContent).not.toMatch(/Last known|Updating|Loading tasks|unavailable/i);
});
