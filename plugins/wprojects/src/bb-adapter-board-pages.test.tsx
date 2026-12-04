// @vitest-environment jsdom
import {createElement,Fragment,useEffect} from 'react';
import {act,cleanup,renderHook,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {projectPresentation} from './app/project-presentation';
import type {ProjectThread} from './types';
const host=vi.hoisted(()=>({projectId:'p',visible:true,connection:'connected',call:vi.fn(),listeners:new Map<string,Set<(payload:unknown)=>void>>()}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>({projectId:host.projectId,threadId:'host'}),useRpc:()=>({call:()=>new Promise(()=>{})}),useSdk:()=>({plugins:{callRpc:host.call}}),useRealtimeConnectionState:()=>host.connection,experimental_useTabVisible:()=>host.visible,
 experimental_useSidebarThreads:()=>({status:'ready',threads:[{id:'host',projectId:host.projectId,parentThreadId:'c'}]}),
 useRealtime:(channel:string,callback:(payload:unknown)=>void)=>useEffect(()=>{const listeners=host.listeners.get(channel)??new Set();listeners.add(callback);host.listeners.set(channel,listeners);return()=>{listeners.delete(callback);};},[channel,callback]),
}));
import {appAdapter} from './bb-adapter-app';
const rows=Array.from({length:20},(_,i)=>({id:String(i),archivedAt:100-i} as ProjectThread));
function surface(consumers=1){
 let registration:any;
 let values:ReturnType<NonNullable<typeof appAdapter.useBoardArchive>>[]=[];
 const Consumer=({index}:{index:number})=>{values[index]=appAdapter.useBoardArchive!('c');return null;};
 const Probe=()=>createElement(Fragment,null,...Array.from({length:consumers},(_,index)=>createElement(Consumer,{index,key:index})));
 appAdapter.registerPaneTab({slots:{experimental_tab:(r:unknown)=>registration=r}} as any,{id:'overview',title:'Tasks',icon:'List',useVisible:()=>true,component:Probe});
 const wrapper=({children}:any)=>createElement(registration.component,{threadId:'host'},children);
 const view=renderHook(()=>null,{wrapper});return {...view,values:()=>values,setConsumers:(count:number)=>{consumers=count;view.rerender();}};
}
async function event(){await act(async()=>{for(const callback of host.listeners.get('board-archive')??[])callback({projectId:'p'});});}
beforeEach(()=>{host.projectId='p';host.visible=true;host.call.mockImplementation(async({input})=>({rows:rows.slice(input.offset,input.offset+input.limit)}));projectPresentation.seed({id:'p',name:'P',enabled:true,coordinatorId:'c',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'v'});});
afterEach(()=>{cleanup();host.listeners.clear();host.call.mockReset();host.connection='connected';});
it('two consumers share initial flight, one event owner and each genuine later invalidation',async()=>{
 const view=surface(2);await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));expect(host.call).toHaveBeenCalledTimes(1);expect(host.listeners.get('board-archive')?.size).toBe(1);
 await event();expect(host.call).toHaveBeenCalledTimes(2);await event();expect(host.call).toHaveBeenCalledTimes(3);
 await act(async()=>{await view.values()[0]!.morePage();});expect(view.values()[1]!.target).toBe(10);
 host.connection='reconnecting';view.rerender();host.connection='connected';view.rerender();await waitFor(()=>expect(host.call).toHaveBeenCalledTimes(5));
 expect(host.call.mock.calls.at(-1)![0].input.limit).toBe(10);
});
it('separate surfaces keep independent windows and disposal aborts an ignored completion',async()=>{
 const a=surface(),b=surface();await waitFor(()=>expect(host.call).toHaveBeenCalledTimes(2));await act(async()=>{await a.values()[0]!.morePage();});expect(a.values()[0]!.target).toBe(10);expect(b.values()[0]!.target).toBe(5);
 let complete!:(data:unknown)=>void;host.call.mockImplementation(()=>new Promise(r=>complete=r));await act(async()=>{b.values()[0]!.reload();});const signal=host.call.mock.calls.at(-1)![0].signal;b.unmount();expect(signal.aborted).toBe(true);await act(async()=>complete({rows}));expect(a.values()[0]!.rows).toHaveLength(10);
});
it('park retains ten rows, revokes demand, coalesces dirty events and reconciles once',async()=>{
 const view=surface(2);await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));await act(async()=>{await view.values()[0]!.morePage();});const prior=view.values()[0]!.rows;host.call.mockClear();
 host.visible=false;view.rerender();await event();await event();await act(async()=>{await view.values()[0]!.morePage();view.values()[1]!.reload();});expect(host.call).not.toHaveBeenCalled();expect(view.values()[0]!.rows).toBe(prior);
 host.visible=true;view.rerender();await waitFor(()=>expect(host.call).toHaveBeenCalledTimes(1));expect(host.call.mock.calls[0]![0].input.limit).toBe(10);
});
it('raw TypeError retries once and concurrent explicit retries join a new chain',async()=>{
 host.call.mockRejectedValue(new TypeError('offline'));const view=surface(2);await waitFor(()=>expect(view.values()[0]!.error).toBe(true));expect(host.call).toHaveBeenCalledTimes(2);
 let complete!:(v:unknown)=>void;host.call.mockImplementation(()=>new Promise(r=>complete=r));await act(async()=>{view.values()[0]!.reload();view.values()[1]!.reload();});expect(host.call).toHaveBeenCalledTimes(3);await act(async()=>complete({rows:rows.slice(0,5)}));expect(view.values()[0]!.error).toBe(false);
});
it.each([
 ['plain',()=>new Error('network')],['syntax',()=>new SyntaxError('bad JSON')],['abort',()=>new DOMException('aborted','AbortError')],
 ['HTTP',()=>Object.assign(new TypeError('HTTP'),{status:503})],['refusal',()=>Object.assign(new Error('denied'),{status:403})],
 ['normalized',()=>Object.assign(new Error('normalized'),{code:'transport_error'})],['timeout',()=>new DOMException('late','TimeoutError')],
 ['schema',()=>{try{z.object({rows:z.array(z.string())}).parse({rows:2});}catch(e){return e;}}],
] as const)('does not auto retry raw %s failure',async(_label,error)=>{
 host.call.mockRejectedValue(error());const view=surface();await waitFor(()=>expect(view.values()[0]!.error).toBe(true));expect(host.call).toHaveBeenCalledTimes(1);
});
it('real output-schema failure masks warm rows until current success',async()=>{
 const view=surface();await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));host.call.mockImplementation(async({outputSchema})=>outputSchema.parse({rows:'bad'}));await act(async()=>{await view.values()[0]!.morePage();});expect(view.values()[0]!.category).toBe('schema');expect(view.values()[0]!.rows).toEqual([]);
});
it('raw SDK 503 retains warm rows and unknown coverage without automatic retry',async()=>{
 const view=surface();await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));const prior=view.values()[0]!.rows;
 host.call.mockRejectedValue(Object.assign(new TypeError('HTTP unavailable'),{status:503}));
 await act(async()=>{await view.values()[0]!.morePage();});
 expect(host.call).toHaveBeenCalledTimes(2);expect(view.values()[0]!.error).toBe(true);
 expect(view.values()[0]!.rows).toBe(prior);expect(view.values()[0]!.more).toBe(true);expect(view.values()[0]!.target).toBe(5);expect(view.values()[0]!.category).toBe('other');
});
it.each([401,403,429])('raw SDK %i still masks warm rows without automatic retry',async status=>{
 const view=surface();await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));host.call.mockRejectedValue(Object.assign(new Error('HTTP refusal'),{status}));
 await act(async()=>{await view.values()[0]!.morePage();});
 expect(host.call).toHaveBeenCalledTimes(2);expect(view.values()[0]!.error).toBe(true);expect(view.values()[0]!.rows).toEqual([]);expect(view.values()[0]!.category).toBe(status===429?'refusal':'authorization');
});
it('only last consumer release aborts; late completion cannot seed a replacement demand',async()=>{
 let complete!:(data:unknown)=>void;host.call.mockImplementation(()=>new Promise(r=>complete=r));const view=surface(2);
 const signal=host.call.mock.calls[0]![0].signal as AbortSignal;view.setConsumers(1);expect(signal.aborted).toBe(false);await act(async()=>view.setConsumers(0));expect(signal.aborted).toBe(true);
 await act(async()=>complete({rows}));host.call.mockResolvedValue({rows:rows.slice(0,5)});view.setConsumers(1);await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));expect(host.call).toHaveBeenCalledTimes(2);
});
it('one visibility return reconciles the shown target and foreign events admit no read',async()=>{
 const view=surface(2);await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));await act(async()=>{await view.values()[0]!.morePage();});host.call.mockClear();
 await act(async()=>{for(const callback of host.listeners.get('board-archive')??[])callback({projectId:'foreign'});});expect(host.call).not.toHaveBeenCalled();
 await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));});expect(host.call).toHaveBeenCalledTimes(1);expect(host.call.mock.calls[0]![0].input.limit).toBe(10);
});
it('same coordinator in another confirmed project retires the old owner/window',async()=>{
 const view=surface();await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));await act(async()=>{await view.values()[0]!.morePage();});expect(view.values()[0]!.target).toBe(10);
 host.projectId='new-project';projectPresentation.seed({id:host.projectId,name:'New',enabled:true,coordinatorId:'c',coordinatorStatus:'ready',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color:'rose'},presentationVersion:'new'});
 view.rerender();await waitFor(()=>expect(view.values()[0]!.rows).toHaveLength(5));expect(view.values()[0]!.target).toBe(5);expect(host.call.mock.calls.at(-1)![0].input.limit).toBe(5);
});
