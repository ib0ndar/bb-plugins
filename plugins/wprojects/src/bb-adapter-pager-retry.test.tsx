// @vitest-environment jsdom
import {createElement} from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {projectPresentation} from './app/project-presentation';
import {PaneTab} from './app/tabs';
import {makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './app/test-utils';
const host=vi.hoisted(()=>({visible:true,call:vi.fn()}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>({projectId:'retry-project',threadId:'retry-host'}),useRpc:()=>({call:()=>new Promise(()=>{})}),useSdk:()=>({plugins:{callRpc:host.call}}),
 experimental_useTabVisible:()=>host.visible,useRealtime:()=>{},useRealtimeConnectionState:()=> 'connected',
 experimental_useSidebarThreads:()=>({status:'ready',threads:[{id:'retry-host',projectId:'retry-project',parentThreadId:'retry-coord'}]}),
}));
vi.mock('./app/navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
import {appAdapter} from './bb-adapter-app';
const rows=Array.from({length:20},(_,i)=>makeThread({id:`retry-${i}`,title:`Archive ${i}`,archivedAt:100-i,updatedAt:100-i,parentId:'retry-coord'}));
beforeEach(()=>{host.visible=true;projectPresentation.seed({id:'retry-project',name:'Retry',enabled:true,coordinatorId:'retry-coord',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'v'});});
afterEach(()=>{cleanup();host.call.mockReset();});
function mount(){
 let registration:any;appAdapter.registerPaneTab({slots:{experimental_tab:(r:unknown)=>registration=r}} as any,{id:'overview',title:'Tasks',icon:'List',useVisible:()=>true,component:PaneTab});
 const {adapter}=makeAdapter(makeWorld({state:makeState({projectId:'retry-project',coordinatorThreadId:'retry-coord'})}));adapter.useBoardArchive=appAdapter.useBoardArchive;
 const tree=()=>withAdapter(adapter,createElement(registration.component,{threadId:'retry-host',environment:null}));
 const view=render(tree());return {...view,refresh:()=>view.rerender(tree())};
}
async function failMore(){
 const heading=screen.getByRole('button',{name:/Resolved/});if(heading.getAttribute('aria-expanded')==='false')fireEvent.click(heading);
 await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(5));fireEvent.click(screen.getByText('Load 5 more'));
 await waitFor(()=>expect(screen.getByText('Could not load resolved tasks.')).toBeTruthy());expect(screen.getAllByTestId('thread-card')).toHaveLength(5);
}
it('actual PaneTab Retry remount joins one live chain for failed More target ten',async()=>{
 let finish!:(v:unknown)=>void;host.call.mockImplementation(async({input})=>{if(host.call.mock.calls.length===2)throw Error('More unavailable');if(host.call.mock.calls.length===3)return new Promise(r=>finish=r);return {rows:rows.slice(input.offset,input.offset+input.limit)};});
 const view=mount();await failMore();await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Retry'})));
 expect(host.call).toHaveBeenCalledTimes(3);expect(host.call.mock.calls[2]![0].signal.aborted).toBe(false);
 await act(async()=>finish({rows:rows.slice(4,10)}));await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(10));
 fireEvent.click(screen.getByText('Load 5 more'));await waitFor(()=>expect(screen.getAllByTestId('thread-card')).toHaveLength(15));expect(host.call).toHaveBeenCalledTimes(4);
 host.visible=false;view.refresh();const count=host.call.mock.calls.length;fireEvent.click(screen.getByText('Load 5 more'));await act(async()=>{});expect(host.call).toHaveBeenCalledTimes(count);
});
it.each(['hidden','unmounted'] as const)('actual PaneTab Retry still cancels when genuinely %s',async mode=>{
 let reject!:(v:unknown)=>void;host.call.mockImplementation(async({input})=>{if(host.call.mock.calls.length===2)throw Error('More unavailable');if(host.call.mock.calls.length>=3)return new Promise((_r,j)=>reject=j);return {rows:rows.slice(input.offset,input.offset+input.limit)};});
 const view=mount();await failMore();await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Retry'})));expect(host.call).toHaveBeenCalledTimes(3);
 const signal=host.call.mock.calls[2]![0].signal as AbortSignal;
 if(mode==='hidden'){host.visible=false;view.refresh();}else view.unmount();expect(signal.aborted).toBe(true);
 await act(async()=>reject(new TypeError('ignored abort')));expect(host.call).toHaveBeenCalledTimes(3);
});
