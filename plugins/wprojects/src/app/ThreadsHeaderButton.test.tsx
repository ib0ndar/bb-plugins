vi.mock('./ThreadAppearance',()=>({useThreadAppearance:()=>undefined}));
// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,render,screen,fireEvent} from '@testing-library/react';
const state=vi.hoisted(()=>({visible:true,count:0,agents:{needsYou:0,failed:0,working:0,ready:0,waiting:0,resolved:0},error:'',countsStatus:'',countsBadge:'',open:vi.fn(),retry:vi.fn()}));
vi.mock('../bb-adapter-app',()=>({useThreadsHeader:()=>state,useShellData:()=>({data:undefined}),ShellIcon:()=>null,useProjectPresentation:()=>undefined}));
import {ThreadsHeaderButton} from './ThreadsHeaderButton';
let resize:()=>void;
beforeEach(()=>vi.stubGlobal('ResizeObserver',class {constructor(callback:()=>void){resize=callback;}observe(){}disconnect(){}}));
afterEach(()=>{cleanup();state.visible=true;state.error='';state.countsStatus='';state.countsBadge='';state.count=0;Object.assign(state.agents,{ready:0,working:0,needsYou:0,failed:0});vi.clearAllMocks();vi.restoreAllMocks();vi.unstubAllGlobals();});
it.each([[0,'Tasks'],[1,'Tasks, 1 needs you'],[2,'Tasks, 2 needs you']])('names and signals count %i',(count,name)=>{
 state.count=count;state.agents.needsYou=count;
 render(<ThreadsHeaderButton threadId="thr_test" projectId="proj_test" isCompactViewport={false}/>);
 const button=screen.getByRole('button',{name});
 expect(button.classList.contains('wp-threads-attention')).toBe(false);
 expect(button.textContent).toContain(count>0 ? `${count}` : '');fireEvent.click(button);expect(state.open).toHaveBeenCalledOnce();
});
it('hides unmanaged threads',()=>{state.visible=false;render(<ThreadsHeaderButton threadId="thr_plain" projectId={null} isCompactViewport={false}/>);expect(screen.queryByRole('button')).toBeNull();});
it('keeps only the failure mark in the header and retries the aggregate from its popover',()=>{
 state.error='RPC aggregate failure';render(<ThreadsHeaderButton threadId="thr_child" projectId="proj_test" isCompactViewport/>);
 const trigger=screen.getByRole('button',{name:'Task status unavailable'});
 expect(trigger.querySelector('[data-state="failed"]')).toBeTruthy();
 const panel=document.getElementById(trigger.getAttribute('popovertarget')!)!;
 expect(panel.getAttribute('popover')).toBe('auto');
 expect(screen.getByText('RPC aggregate failure').closest('[popover]')).toBe(panel);
 fireEvent.click(screen.getByRole('button',{name:'Try again'}));expect(state.retry).toHaveBeenCalledOnce();expect(state.open).not.toHaveBeenCalled();
 expect(screen.getByRole('button',{name:'Tasks'}).classList.contains('wp-threads-compact')).toBe(true);
});
it('keeps all nonzero Task counts numeric at every viewport size',()=>{
 Object.assign(state.agents,{ready:7,working:2,needsYou:2,failed:1});
 const view=render(<ThreadsHeaderButton threadId="thr_test" projectId="proj_test" isCompactViewport={false}/>);
 const button=screen.getByRole('button',{name:'Tasks, 7 idle, 2 tasks working, 2 needs you, 1 failed'});
 expect(button.textContent).toBe('7221');
 expect(button.querySelectorAll('[data-pulse-state]')).toHaveLength(4);
 expect(screen.queryByText(/Project limit/)).toBeNull();
 view.rerender(<ThreadsHeaderButton threadId="thr_test" projectId="proj_test" isCompactViewport/>);
 expect(button.textContent).toBe('7221');
});

it.each(['Updating task counts; showing last known counts.','Task counts may be stale; refresh failed.'])('describes retained header numbers: %s',status=>{
 state.countsStatus=status;state.countsBadge=status.startsWith('Updating')?'Updating':'Last known';state.agents.working=3;
 render(<ThreadsHeaderButton threadId="thr_test" projectId="proj_test" isCompactViewport={false}/>);
 const button=screen.getByRole('button',{name:`Tasks, 3 tasks working. ${status}`});
 expect(button.textContent).toBe(`3${state.countsBadge}`);expect(button.title).toBe(status);expect(button.closest('[data-wp-counts-stale]')).toBeTruthy();
});
