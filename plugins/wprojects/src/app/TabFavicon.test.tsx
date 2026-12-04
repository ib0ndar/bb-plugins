// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TabFavicon } from './TabFavicon';
import { mountTabFavicon } from './tab-favicon';
const state=vi.hoisted(()=>({threadId:'thr_a' as string|null,projectId:null as string|null,pageProject:null as string|null,rpc:vi.fn(),event:()=>{}}));
vi.mock('../bb-adapter-app',()=>({useFaviconContext:()=>state,useShellRpc:()=>state.rpc,useStateEvents:(fn:()=>void)=>{state.event=fn;},ShellIcon:()=> <svg viewBox="0 0 24 24"><path d="M0 0"/></svg>}));
vi.mock('./shell-selection',()=>({usePublishedProjectId:()=>state.pageProject}));
const image=(data:string)=>({records:{'thread:thr_a':{visual:{kind:'image',data}}},errors:[]});
it('follows chat/project appearance, state events, failures and navigation; ignores stale reads',async()=>{
 document.head.innerHTML='<link rel="icon" href="/native.svg">';const stop=mountTabFavicon();
 let late!:(value:unknown)=>void;state.rpc.mockImplementationOnce(()=>new Promise(resolve=>{late=resolve;}));
 const view=render(<TabFavicon/>);
 state.threadId='thr_b';state.rpc.mockResolvedValue({records:{'thread:thr_b':{visual:{kind:'icon',icon:'Rocket'}}},errors:[]});view.rerender(<TabFavicon/>);
 await waitFor(()=>expect(document.head.lastElementChild?.getAttribute('href')).toContain('data:image/svg+xml,'));
 await act(async()=>late(image('/old.png')));expect(document.head.lastElementChild?.getAttribute('href')).not.toBe('/old.png');
 state.rpc.mockImplementationOnce(()=>new Promise(()=>{}));act(()=>state.event());expect(document.head.lastElementChild?.getAttribute('href')).toContain('data:image/svg+xml,');
 state.rpc.mockRejectedValueOnce(Error('read failed'));act(()=>state.event());await waitFor(()=>expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1));
 state.threadId=null;state.pageProject='proj_a';state.rpc.mockResolvedValue({records:{'project:proj_a':{visual:{kind:'image',data:'/project.png'}}},errors:[]});view.rerender(<TabFavicon/>);
 await waitFor(()=>expect(document.head.lastElementChild?.getAttribute('href')).toBe('/project.png'));
 state.pageProject=null;view.rerender(<TabFavicon/>);expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);
 view.unmount();expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);stop();
});
it('inherits project identity for default/missing threads, including default project visual',async()=>{
 state.threadId='thr_a';state.projectId='proj_a';state.pageProject='proj_stale';
 document.head.innerHTML='<link rel="icon" href="/native.svg">';const stop=mountTabFavicon();
 state.rpc.mockResolvedValue({records:{'thread:thr_a':{visual:{kind:'default'}},'project:proj_a':{visual:{kind:'image',data:'/project.png'}}},errors:[]});
 const view=render(<TabFavicon/>);
 await waitFor(()=>expect(document.head.lastElementChild?.getAttribute('href')).toBe('/project.png'));
 expect(state.rpc).toHaveBeenLastCalledWith('appearanceRead',{entities:[{kind:'thread',id:'thr_a'},{kind:'project',id:'proj_a'}]});
 state.rpc.mockResolvedValue({records:{'project:proj_a':{visual:{kind:'default'},color:'stone'}},errors:['thread:thr_a']});act(()=>state.event());
 await waitFor(()=>expect(document.head.lastElementChild?.getAttribute('href')).toContain('data:image/svg+xml,'));
 state.rpc.mockResolvedValue(image('/own.png'));act(()=>state.event());await waitFor(()=>expect(document.head.lastElementChild?.getAttribute('href')).toBe('/own.png'));
 state.rpc.mockResolvedValue({records:{},errors:['project:proj_a']});act(()=>state.event());await waitFor(()=>expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1));
 view.unmount();stop();state.projectId=null;state.threadId='thr_a';state.pageProject=null;
});
