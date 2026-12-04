// @vitest-environment jsdom
// Stock bb has no host modal slot: overlay routes open in the plugin's own dialog, mounted once as an app overlay (loss L9).
import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook, cleanup } from '@testing-library/react';
const nav=vi.hoisted(()=>({toPluginPanel:vi.fn(),toCompose:vi.fn()}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<any>(),useBbNavigate:()=>nav}));
import { registerOverlayShell, useShellNavigation } from './bb-adapter-app';
import { shellDialog } from './app/ShellDialog';
afterEach(()=>{act(()=>shellDialog.close());cleanup();vi.clearAllMocks();});
const opened=()=>renderHook(()=>shellDialog.useOpen()).result;

it('registers one app overlay for the dialog',()=>{
 const overlay=vi.fn();
 registerOverlayShell({slots:{experimental_appOverlay:overlay}} as any,()=>null);
 expect(overlay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id:'shell-dialog'}));
});
it('settings and creation open the dialog and never navigate the chat; the chat route navigates the panel',()=>{
 const {result}=renderHook(()=>useShellNavigation());
 const state=opened();
 for(const path of ['new','profiles','p/proj_a/context/instructions','direction/thr_a/proj_a','start/proj_a']){act(()=>result.current.route(path));expect(state.current?.subPath).toBe(path);}
 expect(nav.toPluginPanel).not.toHaveBeenCalled();
 act(()=>result.current.route('new'));expect(state.current).toMatchObject({subPath:'new',title:'New project'});
 act(()=>result.current.route('p/proj_a/chat'));
 expect(state.current).toBeNull();expect(nav.toPluginPanel).toHaveBeenCalledExactlyOnceWith('projects',{subPath:'p/proj_a/chat'});
});
it('a panel route replaces the entry',()=>{const path='p/proj_a/chat';
 const {result}=renderHook(()=>useShellNavigation());act(()=>result.current.route(path,{replace:true}));
 expect(nav.toPluginPanel).toHaveBeenCalledExactlyOnceWith('projects',{subPath:path,replace:true});
});
it('Projects Back closes the open dialog even when replace is requested',()=>{
 const {result}=renderHook(()=>useShellNavigation());const state=opened();
 act(()=>result.current.route('profiles'));expect(state.current).not.toBeNull();
 act(()=>result.current.route('',{replace:true}));
 expect(state.current).toBeNull();expect(nav.toPluginPanel).not.toHaveBeenCalled();
});
it('Projects Back with no dialog open navigates the panel root',()=>{
 const {result}=renderHook(()=>useShellNavigation());act(()=>result.current.route('',{replace:true}));
 expect(nav.toPluginPanel).toHaveBeenCalledExactlyOnceWith('projects',{subPath:'',replace:true});
});
