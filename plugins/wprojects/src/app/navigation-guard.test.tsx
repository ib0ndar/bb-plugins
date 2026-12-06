// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';

const calls = vi.hoisted(() => ({ route: vi.fn(), newChat: vi.fn(), thread:vi.fn(), nativeProject:vi.fn(), warmProject:vi.fn(), nativePlain:vi.fn(), rename:vi.fn(async()=>{}), openList: vi.fn(), rpc: vi.fn(async()=>({})), projects: null as any, rootChats: [] as {id: string; title: string}[], sidebarChatRows:[] as any[],sidebarChecking:false, listRows:[] as any[], listArgs:vi.fn(), rowAffordances:false, archiveState:null as any, chatMarks:{} as Record<string,number|null>, gateMarks:{} as Record<string,boolean>, chatMarksReady:true, endingRead:{data:{},status:'ready'} as any, listUpdating:false, projectSignalStatus:'ready' as 'ready'|'loading'|'error', projectSignalState:{enabled:true,outcomes:{}} as any, rosterDown:false,rosterError:'',listError:'' }));
vi.mock('../bb-adapter-app', () => ({
  ModelsLink:({children}:any)=><a href="/settings/plugins/models">{children}</a>,
  appAdapter: {useOpenThread:()=>vi.fn(),useResolved:(ids:string[])=>(useMarkStore(),{status:'ready',marks:{...Object.fromEntries(ids.map(id=>[id,false])),...Object.fromEntries(Object.keys(calls.chatMarks).map(id=>[id,true])),...calls.gateMarks}}),UrlLink:({children,...props}:any)=><a {...props}>{children}</a>,useProjectThreads:()=>({status:'ready',threads:[]})},
  useProjectSignalState:()=>({status:calls.projectSignalStatus,state:calls.projectSignalState}),
  useChatMarks: () => ({marks:calls.chatMarks,ready:calls.chatMarksReady,error:false,refresh:async()=>{}}),
  useShellNavigation: () => calls,
  useNativeChatOpen: () => ({project:(...args:any[])=>guardNavigation(()=>calls.nativeProject(...args as [])),plain:calls.nativePlain,legacyRoot:calls.nativePlain,warmProject:calls.warmProject}),
  useCurrentEndings:()=>calls.endingRead,
  useShellData: (method: string, input: {kind?: string}) => ({
    data: method === 'roster' && calls.rosterDown ? undefined : method === 'roster' ? calls.projects ?? { projects: [{id:'proj_other',name:'Other project',enabled:true,coordinatorId:'thr_other',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}], preferences: {pinned:[],order:[]} } :
      method === 'project' ? {id:'proj_current',name:'Current project',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_current',presentation:{icon:'Folder',color:'stone'}} :
      method === 'profileRead' ? {pack:'all',default:'available',readyCount:1,excludedCount:1,implicit:false,profiles:['available','excluded'].map(id=>({id,name:id,model:'model',recommendedUse:'Use for tasks',effort:{min:'low',default:'low',max:'high'},enabled:true})),excluded:[{id:'excluded',reason:'unavailable'}]} :
      method === 'brainContext' ? {text:input.kind === 'instructions' ? 'Original instructions' : 'Goal',version:'v1'} : undefined,
    error: method==='roster'?calls.rosterError:undefined,
    refresh: vi.fn(),
  }),
  useShellRpc: () => calls.rpc, useShellHost:()=>({rename:calls.rename,hosts:async()=>[{id:'host_test',name:'Test host'}]}), useRootChats: () => ({status:'ready',threads:calls.rootChats}), useNavTaskOpen:()=>({openList:calls.openList}),
  useSidebarChats: () => ({status:'ready',rows:calls.sidebarChatRows.length?calls.sidebarChatRows:calls.listRows,coordinatorIds:[],checking:calls.sidebarChecking,error:false,retry:vi.fn()}),
  useListThreads: (includeArchived=false) => (calls.listArgs(includeArchived),{status:calls.listError?'error':calls.listUpdating?'loading':'ready',updating:calls.listUpdating,error:calls.listError,rows:calls.listRows,canUnarchive:()=>!calls.listUpdating&&!calls.listError,archived:calls.archiveState}),
  useListRowAffordances: () => ({hasDraft:calls.rowAffordances,inSplit:calls.rowAffordances,splitProps:{}}),
  ProjectIcon: () => null, ShellIcon: () => null, CoordinatorNotifications:()=>null, ThreadRowMenu:({threadId,children}:{threadId:string;children:unknown})=><div data-testid="row-menu" data-thread-id={threadId}>{children as never}</div>, SidebarChatStatus:()=> <span data-testid="chat-status"/>,
  GoalMarkdown: ({content}:{content:string}) => <div>{content}</div>,
}));
vi.mock('./ThreadAppearance',async importOriginal=>{
  const actual=await importOriginal<typeof import('./ThreadAppearance')>();
  return {...actual,ThreadAppearance:(props:Parameters<typeof actual.ThreadAppearance>[0])=>props.threadId==='thr_custom'?<span className="wp-thread-identity" data-testid="custom-appearance">🌈</span>:<actual.ThreadAppearance {...props}/>};
});
import { ProjectsHeader, ProjectsPage, ProjectsThreadList } from './Shell';
import { ProjectContext } from './ProjectContext';
import { ProjectPage } from './ProjectPage';
import { guardNavigation } from './navigation-guard';
import { usePublishedProjectId } from './shell-selection';
import { chatTime, chatTimeTitle } from './Sidebar';
// Like the host's resolved-marks store, the mock re-renders its readers when marks change (memoized rows do not re-run on a parent rerender).
const markListeners=new Set<()=>void>();let markVersion=0;
function useMarkStore(){return useSyncExternalStore(listener=>{markListeners.add(listener);return()=>{markListeners.delete(listener);};},()=>markVersion);}
function setGateMarks(marks:Record<string,boolean>){act(()=>{calls.gateMarks=marks;markVersion++;markListeners.forEach(listener=>listener());});}

describe('compact sidebar time',()=>{
  const now=new Date(2026,10,16,12,0).getTime();
  const day=86_400_000;
  it.each([
    [0,'now'],[59_999,'now'],[60_000,'1m'],[3_599_999,'59m'],
    [3_600_000,'1h'],[day-1,'23h'],[day,'1d'],[7*day-1,'6d'],
    [7*day,'1w'],[365*day-1,'52w'],[365*day,'1y'],
    [100*365*day-1,'99y'],[100*365*day,'99y+'],
  ] as const)('formats %i ms as %s',(age,label)=>{
    expect(chatTime(now-age,now)).toBe(label);
  });
  it.each([0,NaN,Infinity,-Infinity,8.64e15+1])('handles unavailable timestamps (%s)',at=>{
    expect(chatTime(at,now)).toBe('—');
    expect(chatTimeTitle(at)).toBe('Activity time unavailable');
  });
  it('uses elapsed hours across midnight and clamps future clock skew',()=>{
    expect(chatTime(new Date(2026,10,15,23).getTime(),new Date(2026,10,16,1).getTime())).toBe('2h');
    expect(chatTime(now+5000,now)).toBe('now');
  });
  it('shows exact local date and time in the title',()=>{
    expect(chatTimeTitle(new Date(2026,0,2,3,4).getTime())).toBe('2026-01-02 03:04');
  });
});

const onNavigate = vi.fn();

it('offers an exit after keeping a dirty draft when a legacy link attempts to open', async () => {
  const view=render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
  fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Unsaved draft'}});
  view.rerender(<><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/><ProjectPage projectId="proj_current" view="chat"/></>);
  expect(await screen.findByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Keep editing'}));
  expect(calls.nativeProject).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox',{name:/^Instructions/}) as HTMLTextAreaElement).value).toBe('Unsaved draft');
  expect(screen.getByRole('status').textContent).toContain('Opening Project chat');
  fireEvent.click(screen.getByRole('button',{name:/^Projects$/}));
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button',{name:'Discard'}).at(-1)!);
  expect(calls.route).toHaveBeenCalledWith('');
});

// Node's jsdom environment may not provide localStorage without a backing file.
const storage = new Map<string,string>();
Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value),clear:()=>storage.clear()}});
const session = new Map<string,string>();
Object.defineProperty(window,'sessionStorage',{configurable:true,value:{getItem:(key:string)=>session.get(key)??null,setItem:(key:string,value:string)=>session.set(key,value),removeItem:(key:string)=>session.delete(key),clear:()=>session.clear()}});
// jsdom does not implement popovers or native modal dialog methods.
HTMLElement.prototype.showPopover = function () {};
HTMLElement.prototype.hidePopover = function () {};
HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
afterEach(() => { cleanup(); window.localStorage.clear(); window.sessionStorage.clear(); calls.projects=null; calls.sidebarChatRows=[];calls.sidebarChecking=false;calls.rootChats=[]; calls.listRows=[]; calls.listRows=[]; calls.rowAffordances=false; calls.archiveState=null; calls.chatMarks={}; calls.gateMarks={}; calls.chatMarksReady=true; calls.rosterDown=false;calls.rosterError='';calls.listError=''; calls.projectSignalStatus='ready'; calls.endingRead={data:{},status:'ready'}; calls.listUpdating=false; vi.clearAllMocks(); });
it('lists root chats across projects while excluding coordinators',()=>{
  calls.projects={projects:[{id:'proj_one',name:'Enabled',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}},{id:'proj_two',name:'Other',enabled:false,coordinatorId:null,coordinatorStatus:'none',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_coord',title:'Project chat',parentId:null}},{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_chat',title:'Enabled chat',parentId:null}},{projectId:'proj_two',hidden:false,archived:false,thread:{id:'thr_other',title:'Other chat',parentId:null}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={onNavigate}/>);
  expect(screen.queryByRole('button',{name:'Project chat'})).toBeNull();
  expect(screen.getByRole('button',{name:'Enabled chat'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'Other chat'})).toBeTruthy();
});
it('archives and restores project visibility through preferences',async()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:['proj_one']}};
  const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  fireEvent.click(screen.getByLabelText('Actions for One'));
  fireEvent.click(screen.getByRole('button',{name:'Archive project'}));
  await waitFor(()=>expect(calls.rpc).toHaveBeenCalledWith('preferences',expect.objectContaining({archived:['proj_one']})));
  calls.projects.preferences.archived=['proj_one'];view.rerender(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  expect(screen.queryByRole('button',{name:'One'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Archived projects'}));
  const before=calls.rpc.mock.calls.length;
  fireEvent.click(screen.getByText('One'));
  expect(calls.rpc.mock.calls.length).toBe(before);
  fireEvent.click(screen.getByRole('button',{name:'Unarchive One'}));
  await waitFor(()=>expect(calls.rpc).toHaveBeenLastCalledWith('preferences',expect.objectContaining({archived:[]})));
});
it('sends JSON-safe preferences when pinning a project without archive history',async()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:['proj_one']}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);fireEvent.click(screen.getByLabelText('Actions for One'));
  fireEvent.click(screen.getByRole('button',{name:'Pin'}));
  await waitFor(()=>expect(calls.rpc).toHaveBeenCalledWith('preferences',expect.objectContaining({archived:[],pinned:['proj_one']})));
});
it('renames a project through its menu',async()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:['proj_one']}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);fireEvent.click(screen.getByLabelText('Actions for One'));
  fireEvent.click(screen.getByRole('button',{name:'Rename'}));
  expect(document.activeElement).toBe(screen.getByRole('textbox',{name:'Project name'}));
  fireEvent.change(screen.getByRole('textbox',{name:'Project name'}),{target:{value:'Renamed'}});
  fireEvent.click(screen.getByRole('button',{name:'Save'}));
  await waitFor(()=>expect(calls.rename).toHaveBeenCalledWith('proj_one','Renamed'));
  await waitFor(()=>expect(screen.queryByRole('dialog',{name:'Rename'})).toBeNull());
});
it('cancels the rename dialog without saving',()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:['proj_one']}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);fireEvent.click(screen.getByLabelText('Actions for One'));fireEvent.click(screen.getByRole('button',{name:'Rename'}));
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(screen.queryByRole('dialog',{name:'Rename'})).toBeNull();expect(calls.rename).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByLabelText('Actions for One'));
});
it('keeps Escape inside the rename modal and restores focus on cancel',()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:['proj_one']}};
  const hostKey=vi.fn();document.addEventListener('keydown',hostKey);
  try {
    render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);fireEvent.click(screen.getByLabelText('Actions for One'));fireEvent.click(screen.getByRole('button',{name:'Rename'}));
    const dialog=screen.getByRole('dialog',{name:'Rename'});fireEvent.keyDown(dialog,{key:'Escape'});expect(hostKey).not.toHaveBeenCalled();
    fireEvent(dialog,new Event('cancel',{cancelable:true}));expect(screen.queryByRole('dialog',{name:'Rename'})).toBeNull();expect(document.activeElement).toBe(screen.getByLabelText('Actions for One'));
  } finally { document.removeEventListener('keydown',hostKey); }
});
it('keeps the project list clear and secondary actions accessible', () => {
  render(<ProjectsPage subPath=""/>);
  expect(screen.getByRole('button',{name:'Other project'})).toBeTruthy();
  expect(screen.queryByText('Open Project chat')).toBeNull();
  const menu=screen.getByText('More actions').closest('details')!;
  expect(menu.open).toBe(false);
  fireEvent.click(screen.getByText('More actions'));
  expect(menu.open).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'New chat'}));
  expect(calls.newChat).toHaveBeenCalledOnce();
});
it('asks before a sidebar project can discard an instructions draft', () => {
  render(<><ProjectsThreadList activeThreadId={null} activeProjectId="proj_current" onNavigate={onNavigate}/><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/></>);
  fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Unsaved draft'}});
  fireEvent.click(screen.getByRole('button',{name:'Other project'}));
  expect(calls.route).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Keep editing'}));
  expect((screen.getByRole('textbox',{name:/^Instructions/}) as HTMLTextAreaElement).value).toBe('Unsaved draft');
  fireEvent.click(screen.getByRole('button',{name:'Other project'}));
  fireEvent.click(screen.getAllByRole('button',{name:'Discard'}).at(-1)!);
  expect((calls.nativeProject.mock.calls as unknown[][])[0]?.slice(0,2)).toEqual(['proj_other','thr_other']);
});
it('guards reselecting the current project with an unsaved draft', () => {
  calls.projects={projects:[{id:'proj_current',name:'Current project',enabled:true,presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  render(<><ProjectsThreadList activeThreadId={null} activeProjectId="proj_current" onNavigate={onNavigate}/><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/></>);
  fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Unsaved draft'}});
  fireEvent.click(screen.getByRole('button',{name:'Current project'}));
  expect(calls.route).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('button',{name:'Discard'}).at(-1)!);
  expect(calls.route).toHaveBeenCalledWith('p/proj_current/chat');
});
it('discards the draft even when the guarded action keeps the page mounted', () => {
  const openPanel=vi.fn();
  render(<><button onClick={()=>guardNavigation(openPanel)}>Open panel</button><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/></>);
  fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Unsaved draft'}});
  fireEvent.click(screen.getByRole('button',{name:'Open panel'}));
  fireEvent.click(screen.getAllByRole('button',{name:'Discard'}).at(-1)!);
  expect(openPanel).toHaveBeenCalledOnce();
  expect((screen.getByRole('textbox',{name:/^Instructions/}) as HTMLTextAreaElement).value).toBe('Original instructions');
});
it('restores keyboard focus to the selected tab after route remount', () => {
  const view=render(<ProjectContext key="settings" projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
  const instructions=screen.getByRole('tab',{name:/^Instructions/});
  instructions.focus();
  fireEvent.keyDown(instructions,{key:'ArrowRight'});
  expect(calls.route).not.toHaveBeenCalled();
  expect(screen.getByRole('tab',{name:/^Memory/}).getAttribute('aria-selected')).toBe('true');
  view.rerender(<ProjectContext key="settings" projectId="proj_current" name="Current" initialTab="memory" profiles={()=>null}/>);
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:/^Memory/}));
});
it('keeps pins and the selected project visible, and collapses after project selection', () => {
  const projects=Array.from({length:7},(_,i)=>({id:`proj_p${i}`,name:`Project ${i}`,enabled:true,presentation:{icon:'Folder',color:'stone'}}));
  calls.projects={projects,preferences:{pinned:['proj_p0'],order:projects.map(p=>p.id)}};
  const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_p6" onNavigate={onNavigate}/>);
  expect(screen.getByRole('button',{name:/^Project 0/})).toBeTruthy();
  expect(screen.getByRole('button',{name:/^Project 6/})).toBeTruthy();
  expect(screen.queryByRole('button',{name:/^Project 5/})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Show more projects'}));
  expect(screen.getByRole('button',{name:/^Project 5/})).toBeTruthy();
  view.rerender(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_p5" onNavigate={onNavigate}/>);
  expect(screen.getByRole('button',{name:/^Project 5/})).toBeTruthy();
  expect(screen.queryByRole('button',{name:/^Project 6/})).toBeNull();
});
it('keeps all pinned projects visible and collapses after Show less or reselecting the project', () => {
  const projects=Array.from({length:8},(_,i)=>({id:`proj_p${i}`,name:`Project ${i}`,enabled:true,presentation:{icon:'Folder',color:'stone'}}));
  calls.projects={projects,preferences:{pinned:projects.slice(0,6).map(p=>p.id),order:projects.map(p=>p.id)}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_p0" onNavigate={onNavigate}/>);
  for(let i=0;i<5;i++) expect(screen.getByRole('button',{name:new RegExp(`^Project ${i}`)})).toBeTruthy();
  expect(screen.getByRole('button',{name:/^Project 5/})).toBeTruthy();
  expect(screen.queryByRole('button',{name:/^Project 7/})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Show more projects'}));
  fireEvent.click(screen.getByRole('button',{name:'Show less projects'}));
  expect(screen.queryByRole('button',{name:/^Project 7/})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Show more projects'}));
  fireEvent.click(screen.getByRole('button',{name:/^Project 0/}));
  expect(screen.queryByRole('button',{name:/^Project 7/})).toBeNull();
  expect(calls.route).toHaveBeenCalledWith('p/proj_p0/chat');
});
it('opens Project chat from the project row without a duplicate entry and preserves root Chats', () => {
  calls.projects={projects:[{id:'proj_current',name:'Current project',enabled:true,presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.rootChats=[{id:'thr_current',title:'Project chat'}, {id:'thr_root',title:'A root chat'}];
  calls.listRows=calls.rootChats.map(thread=>({projectId:'proj_current',hidden:false,archived:false,thread:{...thread,parentId:null}}));
  calls.projects.projects[0].coordinatorId='thr_current';calls.projects.projects[0].coordinatorStatus='ready';
  render(<ProjectsThreadList activeThreadId="thr_root" activeProjectId="proj_current" onNavigate={onNavigate}/>);
  expect(screen.queryByRole('button',{name:'Project chat'})).toBeNull();
  expect(screen.queryByRole('button',{name:'Project chat'})).toBeNull();
  expect(screen.getByRole('button',{name:'A root chat'}).getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('button',{name:'Current project'}).getAttribute('aria-current')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Current project'}));
  expect(calls.nativeProject).toHaveBeenCalledWith('proj_current','thr_current',false,expect.any(Function),expect.any(Function));
  fireEvent.click(screen.getByRole('button',{name:'A root chat'}));
  expect(calls.nativePlain).toHaveBeenCalledWith('thr_root',false,onNavigate);
});
it('marks Project chat active on the selected project row', () => {
  calls.projects={projects:[{id:'proj_current',name:'Current project',enabled:true,coordinatorId:'thr_current',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  render(<ProjectsThreadList activeThreadId="thr_current" activeProjectId="proj_current" onNavigate={onNavigate}/>);
  expect(screen.getByRole('button',{name:'Current project'}).getAttribute('aria-current')).toBe('page');
  fireEvent.click(screen.getByRole('button',{name:'Current project'}));
  expect(calls.nativeProject).toHaveBeenCalledWith('proj_current','thr_current',false,expect.any(Function),expect.any(Function));
});
it('keeps Chats creation available when there are no root chats', () => {
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_current" onNavigate={onNavigate}/>);
  expect(screen.getByRole('button',{name:'Chats'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'New thread'})).toBeNull();
});
it('opens the project menu from a touch long-press or a right-click without opening the project', () => {
  vi.useFakeTimers();
  try {
    render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const trigger=screen.getByLabelText('Actions for Other project');
    const row=trigger.closest('.wp-project-link')!.querySelector('.wp-row-main')!;
    fireEvent.pointerDown(row,{pointerType:'touch',isPrimary:true,pointerId:7});
    act(()=>{vi.advanceTimersByTime(600);});
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    fireEvent.pointerUp(row,{pointerType:'touch',pointerId:7});
    fireEvent.click(row);
    expect(calls.nativeProject).not.toHaveBeenCalled();
    expect(calls.route).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.contextMenu(row);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  } finally { vi.useRealTimers(); }
});
it('does not offer project reordering in the menu', () => {
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  fireEvent.click(screen.getByLabelText('Actions for Other project'));
  expect(screen.queryByRole('button',{name:'Move down'})).toBeNull();
  expect(screen.queryByRole('button',{name:'Move up'})).toBeNull();
});
it('keeps one Threads entry and leaves project actions in their menu', () => {
  render(<ProjectsHeader subPath="p/proj_current/chat"/>);
  expect(screen.queryByRole('button',{name:'Tasks'})).toBeNull();
  const menu=screen.getByLabelText('Project actions: Current project').closest('details')!;
  fireEvent.click(screen.getByLabelText('Project actions: Current project'));
  expect(within(menu).queryByRole('button',{name:'All threads'})).toBeNull();
  expect(within(menu).queryByRole('button',{name:'Threads (direct)'})).toBeNull();
  expect(within(menu).getByRole('button',{name:'Task profiles'})).toBeTruthy();
});
it('marks the current section once in the navigation', () => {
  render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
  const summary=screen.getByRole('tablist',{name:'Project context'});
  expect(summary.querySelector('[aria-selected="true"]')?.textContent).toContain('Instructions');
  expect(summary.textContent).toContain('2 profiles');
});
it('opens settings from each project entry without changing project chat navigation', () => {
  render(<><ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/><ProjectsPage subPath=""/></>);
  fireEvent.click(screen.getByLabelText('Actions for Other project'));
  const sidebar = document.querySelector('.wp-sidebar')! as HTMLElement;
  fireEvent.click(within(sidebar).getByRole('button',{name:'Project settings'}));
  expect(calls.route).toHaveBeenLastCalledWith('p/proj_other/context/instructions');
  const landing = document.querySelector('.wp-welcome')! as HTMLElement;
  fireEvent.click(within(landing).getByRole('button',{name:'Project settings for Other project'}));
  expect(calls.route).toHaveBeenLastCalledWith('p/proj_other/context/instructions');
  fireEvent.click(within(landing).getByRole('button',{name:'Other project'}));
  expect((calls.nativeProject.mock.calls as unknown[][])[0]?.slice(0,2)).toEqual(['proj_other','thr_other']);
});

it('replaces settings with its known parent route', () => {
  render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
  fireEvent.click(screen.getByRole('button',{name:'← Project chat'}));
  expect(calls.route).toHaveBeenLastCalledWith('p/proj_current/chat',{replace:true});
  expect(calls.nativeProject).not.toHaveBeenCalled();
});
it.each(['Instructions','Memory','Profiles','Files','Library'])('switches the %s pane without reopening the shell', label=>{
 render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
 fireEvent.click(screen.getByRole('tab',{name:new RegExp(label)}));
 expect(calls.route).not.toHaveBeenCalled();
 expect(screen.getByRole('tab',{name:new RegExp(label)}).getAttribute('aria-selected')).toBe('true');
});
it('keyboard tab switching replaces the route',()=>{
 render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
 fireEvent.keyDown(screen.getByRole('tab',{name:'Instructions'}),{key:'ArrowRight'});
 expect(calls.route).not.toHaveBeenCalled();
 expect(screen.getByRole('tab',{name:/^Memory/}).getAttribute('aria-selected')).toBe('true');
});
it('instructions survive native back/reload remount without a discard',()=>{
 const ui=<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>;
 const first=render(ui);fireEvent.change(screen.getByRole('textbox',{name:'Instructions'}),{target:{value:'Keep this text'}});first.unmount();
 render(ui);expect((screen.getByRole('textbox',{name:'Instructions'}) as HTMLTextAreaElement).value).toBe('Keep this text');
});
it.each(['← Projects','Cancel'])('creation %s replaces the parent and preserves its draft',async label=>{
 const first=render(<ProjectsPage subPath="new"/>);
 fireEvent.change(screen.getByRole('textbox',{name:'Name'}),{target:{value:'Keep project'}});
 fireEvent.click(screen.getByRole('button',{name:label}));expect(calls.route).toHaveBeenLastCalledWith('',{replace:true});first.unmount();
 render(<ProjectsPage subPath="new"/>);expect((screen.getByRole('textbox',{name:'Name'}) as HTMLInputElement).value).toBe('Keep project');
});

it('opens an adopted ready project through the policy after setup', async () => {
  calls.rpc.mockResolvedValueOnce({id:'proj_other',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_other',transition:false} as any);
  render(<ProjectsPage subPath="existing"/>);
  fireEvent.click(screen.getByRole('button',{name:/Other project/}));
  fireEvent.click(screen.getByRole('button',{name:'Use this project'}));
  await waitFor(()=>expect(calls.nativeProject).toHaveBeenCalled());
  expect((calls.nativeProject.mock.calls as unknown[][])[0]?.slice(0,2)).toEqual(['proj_other','thr_other']);
});

it('opens a newly created ready project through the policy', async () => {
  calls.rpc.mockResolvedValueOnce({id:'proj_other',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_other',transition:false} as any);
  render(<ProjectsPage subPath="new"/>);
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:'New project'}});
  await screen.findByRole('option',{name:'Test host'});
  fireEvent.change(screen.getByLabelText('Machine'),{target:{value:'host_test'}});
  fireEvent.change(screen.getByLabelText('Local source'),{target:{value:'/tmp/fixture'}});
  fireEvent.click(screen.getByRole('button',{name:'Create project'}));
  await waitFor(()=>expect(calls.nativeProject).toHaveBeenCalled());
  expect((calls.nativeProject.mock.calls as unknown[][])[0]?.slice(0,2)).toEqual(['proj_other','thr_other']);
});

it('publishes landing, settings and legacy selection and clears on return', () => {
  function Selection() { return <output>{usePublishedProjectId() ?? 'none'}</output>; }
  const view=render(<><Selection/><ProjectsPage subPath=""/></>);
  expect(screen.getByText('none')).toBeTruthy();
  view.rerender(<><Selection/><ProjectsPage subPath="p/proj_current/context/general"/></>);
  expect(screen.getByText('proj_current')).toBeTruthy();
  view.rerender(<><Selection/><ProjectsPage subPath="p/proj_current/chat"/></>);
  expect(screen.getByText('proj_current')).toBeTruthy();
  view.rerender(<><Selection/><ProjectsPage subPath=""/></>);
  expect(screen.getByText('none')).toBeTruthy();
});

it('highlights the selected project on settings and legacy pages and clears it on landing', () => {
  calls.projects={projects:[{id:'proj_current',name:'Current project',enabled:true,coordinatorId:'thr_current',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  const ui=(path:string)=><><ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/><ProjectsPage subPath={path}/></>;
  const view=render(ui('p/proj_current/context/general'));
  const row=()=>document.querySelector('.wp-sidebar .wp-project-link')!;
  expect(row().classList.contains('wp-selected')).toBe(true);
  view.rerender(ui('p/proj_current/chat'));
  expect(row().classList.contains('wp-selected')).toBe(true);
  view.rerender(ui(''));
  expect(row().classList.contains('wp-selected')).toBe(false);
});

it('keeps the project settings control available on phone',()=>{
  render(<ProjectsHeader subPath="p/proj_current/chat"/>);
  expect(screen.getByRole('button',{name:'Project settings'})).toBeTruthy();
});

it('keeps project actions open across the pointer gap and dismisses on light dismiss and Escape',()=>{
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  const trigger=screen.getByLabelText('Actions for Other project');
  fireEvent.click(trigger); const panel=trigger.parentElement!.querySelector('[popover]')!;
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  const dismissed=new Event('toggle');Object.defineProperty(dismissed,'newState',{value:'closed'});fireEvent(panel,dismissed);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(trigger);fireEvent.mouseLeave(trigger,{relatedTarget:document.body});expect(trigger.getAttribute('aria-expanded')).toBe('true');
  fireEvent.mouseLeave(panel,{relatedTarget:document.body});expect(trigger.getAttribute('aria-expanded')).toBe('true');
  const hostEscape=vi.fn();window.addEventListener('keydown',hostEscape);fireEvent.keyDown(trigger,{key:'Escape'});window.removeEventListener('keydown',hostEscape);expect(hostEscape).not.toHaveBeenCalled();expect(trigger.getAttribute('aria-expanded')).toBe('false');expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);fireEvent.keyDown(panel,{key:'Escape'});expect(trigger.getAttribute('aria-expanded')).toBe('false');expect(document.activeElement).toBe(trigger);
});

it('shows the latest fifteen chats, exposes the rest and leaves read rows without a status slot',()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.listRows=Array.from({length:17},(_,i)=>({projectId:'proj_one',hidden:false,archived:false,thread:{id:`thr_${i}`,title:`Chat ${i}`,parentId:null,updatedAt:i,createdAt:i}}));
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={onNavigate}/>);
  expect(screen.queryAllByTestId('chat-status')).toHaveLength(0);
  expect(screen.queryByRole('button',{name:'Chat 0'})).toBeNull();expect(screen.getByRole('button',{name:'Chat 16'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Show more chats'}));expect(screen.getAllByTestId('row-menu')).toHaveLength(17);
});
it('wraps every chat row in the thread actions menu without changing what the row opens',()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_a',title:'Chat A',parentId:null,updatedAt:1,createdAt:1}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={onNavigate}/>);
  const menu=screen.getByTestId('row-menu');
  expect(menu.getAttribute('data-thread-id')).toBe('thr_a');
  expect(menu.contains(screen.getByRole('button',{name:'Chat A'}))).toBe(true);
});
it('reveals a directly linked active settings chip and discloses strip overflow',()=>{
 const scroll=vi.spyOn(Element.prototype,'scrollWidth','get').mockReturnValue(700);
 const width=vi.spyOn(Element.prototype,'clientWidth','get').mockReturnValue(300);
 const bounds=vi.spyOn(Element.prototype,'getBoundingClientRect').mockImplementation(function(this:Element){
  return (this.id==='context-tab-files'?{left:500,right:600}:{left:10,right:310}) as DOMRect;
 });
 try {
  render(<ProjectContext projectId="proj_current" name="Current" initialTab="files" profiles={()=>null}/>);
  expect(screen.getByRole('tablist').scrollLeft).toBe(290);
  expect(screen.getByText('Scroll for more settings')).toBeTruthy();
 } finally {bounds.mockRestore();scroll.mockRestore();width.mockRestore();}
});

it('keeps plain sidebar activation native and opens modified activation at the host href',()=>{
  const browser=vi.spyOn(window,'open').mockReturnValue(null);
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',thread:{id:'thr_plain',title:'Plain chat',parentId:null,href:'/host-plain'}},{projectId:'proj_one',thread:{id:'thr_coord',title:'Project chat',parentId:null,href:'/host-coordinator'}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={onNavigate}/>);
  fireEvent.keyDown(screen.getByRole('button',{name:'One'}),{key:'Enter',ctrlKey:true});
  expect(browser).toHaveBeenCalledWith('/host-coordinator','_blank','noopener,noreferrer');
  expect(calls.nativeProject).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'One'}));
  expect(calls.nativeProject).toHaveBeenCalledWith('proj_one','thr_coord',false,expect.any(Function),expect.any(Function));
  fireEvent.click(screen.getByRole('button',{name:'Plain chat'}));
  expect(calls.nativePlain).toHaveBeenCalledWith('thr_plain',false,onNavigate);
  browser.mockRestore();
});
it('leaves sidebar search to the host instead of mounting a second field',()=>{
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  expect(screen.queryByRole('textbox',{name:'Search projects and tasks'})).toBeNull();
});
it('keeps the project selected in the host list while its settings page is open',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[{id:'proj_current',name:'Current project',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_current',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  render(<><ProjectsPage subPath="p/proj_current/context/general"/><ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/></>);
  await waitFor(()=>expect(screen.getAllByRole('button',{name:'Current project'}).some(b=>b.closest('.wp-project-link')?.classList.contains('wp-selected'))).toBe(true));
});

it('shows foreign roots and hides coordinator tasks from the host list',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_missing',hidden:false,archived:false,thread:{id:'thr_plain',title:'Unmanaged root',parentId:null,updatedAt:10}},{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_child',title:'Child task',parentId:'thr_coord',updatedAt:20}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={()=>{}}/>);
  expect(screen.getByRole('button',{name:'Unmanaged root'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Child task'})).toBeNull();
});

it('shows host draft and split state for a visible native row',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.rowAffordances=true;calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_plain',title:'Draft chat',parentId:null,updatedAt:10}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={()=>{}}/>);
  expect(screen.getByLabelText('Unsent draft')).toBeTruthy();
  expect(screen.getByLabelText('Open in split')).toBeTruthy();
});
it('passes the host drawer callback through the native row opening policy',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_plain',title:'Plain native chat',parentId:null,updatedAt:10}}];
  const closed=vi.fn();calls.nativePlain.mockImplementationOnce((_id:string,_split:boolean,onNavigate?:()=>void)=>onNavigate?.());
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={closed}/>);
  fireEvent.click(screen.getByRole('button',{name:'Plain native chat'}));
  expect(closed).toHaveBeenCalledOnce();
});

it('leaves archived threads to native search and archive',()=>{
  calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:null,archived:true,thread:{id:'archived',title:'Archived chat',parentId:null}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
  expect(screen.queryByRole('button',{name:'Archived chat'})).toBeNull();
  expect(screen.queryByRole('button',{name:/Archived threads/})).toBeNull();
});

it('withholds chats until the project roster classifies the coordinator',async()=>{
  const {ProjectsThreadList}=await import('./Shell');calls.rosterDown=true;
  calls.listRows=[{projectId:'proj_missing',hidden:false,archived:false,thread:{id:'thr_plain',title:'Independent chat',parentId:null,updatedAt:10}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_missing" onNavigate={()=>{}}/>);
  expect(screen.queryByRole('button',{name:'Independent chat'})).toBeNull();
  expect(screen.getByRole('status',{name:'Loading chats'})).toBeTruthy();
});
it('closes the host drawer after opening project settings',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  const closed=vi.fn();render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={closed}/>);
  fireEvent.click(screen.getByLabelText('Actions for One'));
  fireEvent.click(screen.getByRole('button',{name:'Project settings'}));
  expect(calls.route).toHaveBeenCalledWith('p/proj_one/context/instructions');
  expect(closed).toHaveBeenCalledOnce();
});
it('leaves the native New thread action above the registered list',()=>{
  render(<><button>New thread</button><ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/></>);
  expect(screen.getAllByRole('button',{name:'New thread'})).toHaveLength(1);
});
it('reveals long chat lists in bounded batches',async()=>{
  const {ProjectsThreadList}=await import('./Shell');calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.listRows=Array.from({length:150},(_,i)=>({projectId:'proj_one',hidden:false,archived:false,thread:{id:`thr_r${i}`,title:`Chat ${i}`,parentId:null,updatedAt:150-i}}));
  render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={()=>{}}/>);
  expect(screen.queryByRole('button',{name:'Chat 15'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Show more chats'}));
  expect(screen.getByRole('button',{name:'Chat 29'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Chat 120'})).toBeNull();
});
it('keeps an active old chat visible in the collapsed list',async()=>{
  const {ProjectsThreadList}=await import('./Shell');calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.listRows=Array.from({length:40},(_,i)=>({projectId:'proj_one',hidden:false,archived:false,thread:{id:`thr_r${i}`,title:`Chat ${i}`,parentId:null,updatedAt:40-i}}));
  render(<ProjectsThreadList activeThreadId="thr_r39" activeProjectId="proj_one" onNavigate={()=>{}}/>);
  expect(screen.getByRole('button',{name:'Chat 39'}).getAttribute('aria-current')).toBe('page');
});
it('hides an active descendant from the sidebar',async()=>{
  const {ProjectsThreadList}=await import('./Shell');calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,thread:{id:'thr_child',title:'Active child',parentId:'thr_parent',updatedAt:10}}];
  render(<ProjectsThreadList activeThreadId="thr_child" activeProjectId="proj_one" onNavigate={()=>{}}/>);
  expect(screen.queryByRole('button',{name:'Active child'})).toBeNull();
});
it('closes the host drawer when a project row opens recovery',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'missing',coordinatorId:null,presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  const closed=vi.fn();render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={closed}/>);
  fireEvent.click(screen.getByRole('button',{name:'One'}));
  expect(calls.route).toHaveBeenCalledWith('p/proj_one/chat');expect(closed).toHaveBeenCalledOnce();
});
it('collapses the expanded project list after successful native project opening',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  const projects=Array.from({length:7},(_,i)=>({id:`proj_p${i}`,name:`Project ${i}`,enabled:true,coordinatorStatus:'ready',coordinatorId:`thr_c${i}`,presentation:{icon:'Folder',color:'stone'}}));
  calls.projects={projects,preferences:{pinned:[],order:projects.map(p=>p.id)}};
  calls.nativeProject.mockImplementationOnce((_p:string,_c:string,_s:boolean,_e:()=>void,done:()=>void)=>done());
  render(<ProjectsThreadList activeThreadId="thr_c0" activeProjectId="proj_p0" onNavigate={()=>{}}/>);
  fireEvent.click(screen.getByRole('button',{name:'Show more projects'}));expect(screen.getByRole('button',{name:'Project 6'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Project 0'}));expect(screen.queryByRole('button',{name:'Project 6'})).toBeNull();
});

it('waits for draft discard before opening project creation and closing the host drawer', () => {
  const closed=vi.fn();
  render(<><ProjectsThreadList activeThreadId={null} activeProjectId="proj_current" onNavigate={closed}/><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/></>);
  fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Unsaved draft'}});
  fireEvent.click(screen.getByRole('button',{name:'New project'}));
  expect(calls.route).not.toHaveBeenCalled();expect(closed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Keep editing'}));
  expect(calls.route).not.toHaveBeenCalled();expect(closed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'New project'}));
  fireEvent.click(screen.getAllByRole('button',{name:'Discard'}).at(-1)!);
  expect(calls.route).toHaveBeenCalledWith('new');expect(closed).toHaveBeenCalledOnce();
});

it('unpins a project through the host list menu', async () => {
  calls.projects={projects:[{id:'p1',name:'First',enabled:true,presentation:{icon:'Folder',color:'stone'}},{id:'p2',name:'Second',enabled:true,presentation:{icon:'Folder',color:'stone'}}],preferences:{version:1,pinned:['p2'],order:['p1','p2']}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  fireEvent.click(screen.getByLabelText('Actions for Second'));
  fireEvent.click(screen.getByRole('button',{name:'Unpin'}));
  await waitFor(()=>expect(calls.rpc).toHaveBeenCalledWith('preferences',expect.objectContaining({pinned:[]})));

});

it('shows the draft guard in the native modal top layer',()=>{
  render(<><ProjectsThreadList activeThreadId={null} activeProjectId="proj_current" onNavigate={onNavigate}/><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/></>);
  fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Unsaved draft'}});
  fireEvent.click(screen.getByRole('button',{name:'Other project'}));
  const dialog=screen.getByRole('dialog',{name:'Discard unsaved changes?'});
  expect(dialog.tagName).toBe('DIALOG');
  expect(dialog.hasAttribute('open')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Keep editing'}));
  expect(screen.queryByRole('dialog',{name:'Discard unsaved changes?'})).toBeNull();
});

it('guards replacement from the sidebar with a dirty goal', () => {
  render(<><ProjectsThreadList activeThreadId={null} activeProjectId="proj_current" onNavigate={onNavigate}/><ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/></>);
  fireEvent.change(screen.getByRole('textbox',{name:'Goal'}),{target:{value:'Unsaved goal'}});
  fireEvent.click(screen.getByLabelText('Actions for Other project'));
  fireEvent.click(screen.getByRole('button',{name:'Replace Project chat…'}));
  fireEvent.click(screen.getByRole('button',{name:'Keep editing'}));
  expect((screen.getByRole('textbox',{name:'Goal'}) as HTMLTextAreaElement).value).toBe('Unsaved goal');
});

it('landing shows root chats across projects',()=>{
 calls.listRows=[{projectId:null,thread:{id:'thr_plain',title:'Plain',parentId:null}},{projectId:'proj_one',thread:{id:'thr_project',title:'Project root',parentId:null}}];
 render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
 expect(screen.getByRole('button',{name:'Plain'})).toBeTruthy();
 expect(screen.getByRole('button',{name:'Project root'})).toBeTruthy();
});
it('shows only root chats, including pinned roots, without promoting descendants',()=>{
 calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
 calls.listRows=[{id:'thr_coord',parentId:null},{id:'root',parentId:null,pinned:true},{id:'child',parentId:'root',pinned:true},{id:'orphan',parentId:'missing'},{id:'task',parentId:'thr_coord'}].map(({id,parentId,pinned})=>({projectId:'proj_one',pinned,thread:{id,title:id,parentId}}));
 render(<ProjectsThreadList activeThreadId={null} activeProjectId="proj_one" onNavigate={()=>{}}/>);
 expect(screen.getByRole('button',{name:'root'})).toBeTruthy();
 for(const name of ['child','orphan','task','thr_coord']) expect(screen.queryByRole('button',{name})).toBeNull();
 expect(screen.queryByRole('button',{name:'Expand root'})).toBeNull();
 expect(screen.queryByText('Other threads')).toBeNull();
 expect(screen.queryByText('Archived threads')).toBeNull();
});
describe('chat time groups, resolve and archive (chat-resolve-auto-archive)',()=>{
  beforeEach(() => {
    // Local noon keeps relative dates away from midnight in every TZ. Equal
    // fixture timestamps also make the expected stable ordering intentional.
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 3, 12).getTime());
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const DAY=24*60*60*1000;
  const row=(id:string,title:string,ago:number,extra:object={})=>({projectId:'proj_one',hidden:false,archived:false,pinned:false,unread:false,thread:{id,title,parentId:null,updatedAt:Date.now()-ago},...extra});
  it('groups chats by update time, hides empty groups and collapses one',()=>{
    calls.projects={projects:[],preferences:{version:0,pinned:[],order:[]}};
    calls.listRows=[row('thr_a','Fresh chat',1000),row('thr_b','Old chat',40*DAY)];
    render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(screen.getByRole('button',{name:'Today'})).toBeTruthy();
    expect(screen.getByRole('button',{name:'Older'})).toBeTruthy();
    expect(screen.queryByRole('button',{name:/^Yesterday/})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'Today'}));
    expect(screen.queryByRole('button',{name:'Fresh chat'})).toBeNull();
    expect(screen.getByRole('button',{name:'Old chat'})).toBeTruthy();
  });
  it('an idle root reads Working while an open descendant works; an archived one contributes nothing (shared working rule)',()=>{
    calls.projects={projects:[],preferences:{version:0,pinned:[],order:[]}};
    calls.listRows=[row('thr_parent','Parent chat',1000),row('thr_quiet','Quiet chat',1000),
      row('thr_child','Idle child',1000,{projectId:'proj_two',thread:{id:'thr_child',title:'Idle child',parentId:'thr_parent',status:'idle',updatedAt:Date.now()-1000}}),
      row('thr_grand','Working grandchild',1000,{thread:{id:'thr_grand',title:'Working grandchild',parentId:'thr_child',status:'active',updatedAt:Date.now()-1000}}),
      row('thr_gone','Archived child',1000,{archived:true,thread:{id:'thr_gone',title:'Archived child',parentId:'thr_quiet',status:'active',updatedAt:Date.now()-1000}})];
    render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const description=(name:string)=>document.getElementById(screen.getByRole('button',{name}).getAttribute('aria-describedby')!)!.textContent;
    expect(description('Parent chat')).toBe('Working');
    expect(description('Quiet chat')).toBe('');
    expect(screen.queryByRole('button',{name:'Working grandchild'})).toBeNull();
  });
  it('an idle root reads Needs you while an open descendant asks (owner card 2026-11-26)',()=>{
    calls.projects={projects:[],preferences:{version:0,pinned:[],order:[]}};
    calls.listRows=[row('thr_parent','Parent chat',1000),
      row('thr_child','Asking child',1000,{projectId:'proj_two',thread:{id:'thr_child',title:'Asking child',parentId:'thr_parent',status:'idle',hasPendingInteraction:true,updatedAt:Date.now()-1000}})];
    render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const description=(name:string)=>document.getElementById(screen.getByRole('button',{name}).getAttribute('aria-describedby')!)!.textContent;
    expect(description('Parent chat')).toMatch(/^Needs you/);
    expect(screen.queryByRole('button',{name:'Asking child'})).toBeNull();
  });
  const prefs=(extra:object={})=>({projects:[],preferences:{version:0,pinned:[],order:[],...extra}});
  it('lists resolved chats in one collapsed Resolved group, dimmed, newest resolved first, without a row timestamp',()=>{
    calls.projects=prefs();
    calls.listRows=[row('thr_live','Live chat',1000),row('thr_a','Done old',2000),row('thr_b','Done new',3000)];calls.chatMarks={thr_a:Date.UTC(2026,9,31,12),thr_b:Date.UTC(2026,10,1,12)};
    const {container}=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const heading=screen.getByRole('button',{name:'Resolved'});
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    expect(heading.textContent).not.toContain('archives after');
    expect(screen.queryByRole('button',{name:'Done new'})).toBeNull();
    expect(screen.getByRole('button',{name:'Live chat'})).toBeTruthy();
    fireEvent.click(heading);
    expect(container.querySelector('[data-group=resolved] .wp-cap')?.textContent).toBe('Archives after 3 days');
    expect(container.querySelectorAll('[data-group=resolved] .wp-resolved').length).toBe(2);
    const titles=Array.from(container.querySelectorAll('[data-group=resolved] .wp-chat-title')).map(n=>n.textContent);
    expect(titles).toEqual(['Done new','Done old']);
    expect(container.querySelector('[data-group=resolved] .wp-chat-date')).toBeNull();
    expect(window.localStorage.getItem('wprojects.sidebar.resolvedgroup.v1')).toBe('open');
  });
  it('places Resolved between Yesterday and This week and hides it when empty',()=>{
    calls.projects=prefs();
    calls.listRows=[row('thr_t','Today chat',1000),row('thr_y','Yesterday chat',DAY),row('thr_w','Week chat',3*DAY),row('thr_r','Done chat',1000)];calls.chatMarks={thr_r:123};
    const {container}=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(Array.from(container.querySelectorAll('.wp-chat-group:not([data-group=archived])')).map(n=>n.getAttribute('data-group'))).toEqual(['today','yesterday','resolved','week']);
    calls.chatMarks={};
    const {container:other}=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(other.querySelector('[data-group=resolved]')).toBeNull();
  });
  it('words the archive caption from the preference inside the expanded group and hides it for Never',()=>{
    calls.listRows=[row('thr_r','Done chat',1000)];calls.chatMarks={thr_r:123};
    for(const [days,text] of [[1,'Archives after 1 day'],[7,'Archives after 7 days']] as const){
      calls.projects=prefs({resolvedArchiveDays:days});
      const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
      const heading=screen.getByRole('button',{name:'Resolved'});
      expect(heading.textContent).not.toMatch(/archives after/i);
      if(heading.getAttribute('aria-expanded')!=='true')fireEvent.click(heading);
      expect(view.container.querySelector('[data-group=resolved] .wp-cap')?.textContent).toBe(text);
      view.unmount();
    }
    calls.projects=prefs({resolvedArchiveDays:'never'});
    const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(view.container.querySelector('[data-group=resolved] .wp-cap')).toBeNull();
  });
  it('shows no count on any group or section header (owner, 2026-12-06)',()=>{
 calls.archiveState={status:'ready',hasNextPage:false};
    calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}},{id:'proj_two',name:'Two',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:['proj_one','proj_two'],archived:['proj_two']}};
    calls.listRows=[row('thr_t','Today chat',1000),row('thr_t2','Today two',2000),row('thr_y','Yesterday chat',DAY),row('thr_r','Done chat',1000),row('thr_z','Archived chat',5*DAY,{archived:true})];calls.chatMarks={thr_r:123};
    const {container}=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    for(const name of ['Today','Yesterday','Resolved'])expect(screen.getAllByRole('button',{name}).length).toBeGreaterThan(0);
    for(const toggle of screen.getAllByRole('button',{name:/^Archived (chats|projects)$|^Show more projects$/}))expect(toggle.textContent).toMatch(/^(Archived|Show more projects)$/);
    expect(container.querySelectorAll('.wp-toggle-count,.wp-toggle-dot').length).toBe(0);
    expect(Array.from(container.querySelectorAll('.wp-hd')).map(n=>n.textContent).filter(text=>/\d/.test(text!))).toEqual([]);
    expect(container.querySelector('.wp-count,.wp-resolved-hint')).toBeNull();
  });
  describe('pinned rows reorder by pointer drag',()=>{
    const KEY='wprojects.sidebar.pinorder.v1';
    // Geometry the browser would report: list at y=100, each pin a 34 px step (32 px row + 2 px margin).
    const TOP=100, STEP=34, ROW=32;
    const [ONE,TWO,A,B]=['project:proj_one','project:proj_two','thread:thr_a','thread:thr_b'];
    let frames=new Map<number,FrameRequestCallback>(), frameId=0;
    beforeEach(()=>{
      frames=new Map(); frameId=0;
      if(!('PointerEvent' in window)) Object.defineProperty(window,'PointerEvent',{configurable:true,value:class extends MouseEvent{
        pointerId:number; isPrimary:boolean; pointerType:string;
        constructor(type:string,init:PointerEventInit={}){super(type,init);this.pointerId=init.pointerId??1;this.isPrimary=init.isPrimary??true;this.pointerType=init.pointerType??'mouse';}
      }});
      vi.spyOn(window,'requestAnimationFrame').mockImplementation(cb=>{frames.set(++frameId,cb);return frameId;});
      vi.spyOn(window,'cancelAnimationFrame').mockImplementation(id=>{frames.delete(id);});
      vi.spyOn(Element.prototype,'getBoundingClientRect').mockImplementation(function(this:Element){
        const box=(top:number,height:number)=>({x:0,y:top,left:0,top,width:240,height,right:240,bottom:top+height,toJSON(){}}) as DOMRect;
        const pinTop=(pin:Element)=>TOP+Array.from(pin.parentElement!.querySelectorAll(':scope>.wp-pin')).indexOf(pin)*STEP;
        if(this.classList.contains('wp-pin-list'))return box(TOP,this.querySelectorAll(':scope>.wp-pin:not(.wp-pin-source),:scope>.wp-pin-slot').length*STEP);
        if(this.classList.contains('wp-pin'))return box(pinTop(this),STEP);
        if(this.parentElement?.classList.contains('wp-pin'))return box(pinTop(this.parentElement),ROW);
        return box(0,0);
      });
    });
    const flush=()=>act(()=>{const run=[...frames.values()];frames.clear();run.forEach(cb=>cb(0));});
    const mount=()=>{
      const project=(id:string,name:string)=>({id,name,enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}});
      calls.projects={projects:[project('proj_one','One'),project('proj_two','Two')],preferences:{version:0,pinned:['proj_one','proj_two'],order:['proj_one','proj_two']}};
      calls.listRows=[row('thr_a','Chat A',1000,{pinned:true}),row('thr_b','Chat B',2000,{pinned:true})];
      const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
      const list=()=>view.container.querySelector('.wp-sec.wp-pinned .wp-pin-list')!;
      const order=()=>Array.from(list().querySelectorAll(':scope>.wp-pin')).map(pin=>pin.getAttribute('data-pin-key'));
      // What the owner sees: rows in the flow, the source gone, the slot where it will land.
      const shown=()=>Array.from(list().querySelectorAll(':scope>.wp-pin:not(.wp-pin-source),:scope>.wp-pin-slot')).map(n=>n.classList.contains('wp-pin-slot')?'SLOT':n.getAttribute('data-pin-key'));
      const plate=()=>list().querySelector<HTMLElement>('.wp-pin-plate')!;
      /** Presses the row at its middle and carries it past the 5 px threshold to `y`. */
      const drag=(key:string,y:number,x=4)=>{
        const startY=TOP+order().indexOf(key)*STEP+16;
        fireEvent.pointerDown(list().querySelector(`[data-pin-key="${key}"]`)!,{clientX:x,clientY:startY,pointerId:1,button:0});
        fireEvent.pointerMove(list(),{clientX:x,clientY:startY+3,pointerId:1});
        expect(list().querySelector('.wp-pin-slot')).toBeNull();
        fireEvent.pointerMove(list(),{clientX:x,clientY:startY+6,pointerId:1});
        expect(shown()[order().indexOf(key)]).toBe('SLOT');
        fireEvent.pointerMove(list(),{clientX:x,clientY:y,pointerId:1});
        flush();
      };
      const drop=(y:number,x=4)=>fireEvent.pointerUp(list(),{clientX:x,clientY:y,pointerId:1});
      return {view,list,order,shown,plate,drag,drop};
    };
    it.each([
      ['down between later rows',TWO,200,[ONE,A,'SLOT',B],[ONE,A,TWO,B]],
      ['up between earlier rows',A,130,[ONE,'SLOT',TWO,B],[ONE,A,TWO,B]],
      ['last row to the top',B,104,['SLOT',ONE,TWO,A],[B,ONE,TWO,A]],
      ['first row to the end',ONE,232,[TWO,A,B,'SLOT'],[TWO,A,B,ONE]],
    ] as const)('moves a row %s: the slot shown before release is where it lands',(_,key,y,preview,result)=>{
      const pins=mount();
      expect(pins.order()).toEqual([ONE,TWO,A,B]);
      pins.drag(key,y);
      expect(pins.shown()).toEqual(preview);
      // The plate is under the cursor: the pointer keeps its 4,16 px offset inside it.
      expect(pins.plate().style.display).toBe('block');
      expect(pins.plate().style.transform).toBe(`translate3d(0px,${y-16}px,0)`);
      pins.drop(y);
      expect(pins.order()).toEqual(result);
      expect(pins.order().indexOf(key)).toBe(preview.indexOf('SLOT'));
      expect(pins.list().querySelector('.wp-pin-slot,.wp-pin-source')).toBeNull();
      expect(pins.plate().style.display).toBe('');
      expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(result);
    });
    it('takes a release at the row\'s left edge as a drop inside the list',()=>{
      // A row pressed on its first pixel still has the whole list as its drop area.
      const pins=mount();
      pins.drag(TWO,200,0);
      pins.drop(200,0);
      expect(pins.order()).toEqual([ONE,A,TWO,B]);
    });
    it('commits even when the browser drops pointer capture before pointerup',()=>{
      // Chrome fires lostpointercapture ahead of pointerup; the drop must survive it.
      const pins=mount();
      pins.drag(TWO,200);
      expect(pins.shown()).toEqual([ONE,A,'SLOT',B]);
      pins.list().dispatchEvent(new Event('lostpointercapture',{bubbles:true}));
      pins.drop(200);
      expect(pins.order()).toEqual([ONE,A,TWO,B]);
    });
    it('keeps the order and writes nothing for a drag onto itself, Escape or a release outside the list',()=>{
      const pins=mount();
      pins.drag(TWO,158);
      expect(pins.shown()).toEqual([ONE,'SLOT',A,B]);
      pins.drop(158);
      pins.drag(ONE,200);
      expect(pins.shown()).toEqual([TWO,A,'SLOT',B]);
      fireEvent.keyDown(window,{key:'Escape'});
      expect(pins.list().querySelector('.wp-pin-slot')).toBeNull();
      pins.drop(200);
      pins.drag(ONE,200);
      pins.drop(200,500);
      expect(pins.order()).toEqual([ONE,TWO,A,B]);
      expect(window.localStorage.getItem(KEY)).toBeNull();
    });
    it('saves the index last shown, even when a newer move has not been painted yet',()=>{
      const pins=mount();
      pins.drag(ONE,170);
      expect(pins.shown()).toEqual([TWO,'SLOT',A,B]);
      fireEvent.pointerMove(pins.list(),{clientX:4,clientY:232,pointerId:1});
      pins.drop(232);
      expect(pins.order()).toEqual([TWO,ONE,A,B]);
    });
    it('reorders the visible rows inside the full saved order, keeping keys not shown now',()=>{
      window.localStorage.setItem(KEY,JSON.stringify(['thread:gone',TWO,'thread:elsewhere',ONE]));
      const pins=mount();
      expect(pins.order()).toEqual([TWO,ONE,A,B]);
      pins.drag(A,104);
      pins.drop(104);
      expect(pins.order()).toEqual([A,TWO,ONE,B]);
      expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual(['thread:gone',A,'thread:elsewhere',TWO,ONE,B]);
    });
    it('swallows only the click of the drag; the next click opens the chat',async()=>{
      const pins=mount();
      pins.drag(A,104);
      pins.drop(104);
      fireEvent.click(screen.getByRole('button',{name:'Chat A'}));
      expect(calls.nativePlain).not.toHaveBeenCalled();
      await new Promise(resolve=>setTimeout(resolve,0));
      fireEvent.click(screen.getByRole('button',{name:'Chat A'}));
      expect(calls.nativePlain).toHaveBeenCalledTimes(1);
    });
    it('moves with Alt+Arrow from the row, keeps focus on it, and survives a remount',()=>{
      const pins=mount();
      const chat=screen.getByRole('button',{name:'Chat A'});
      chat.focus();
      fireEvent.keyDown(chat,{key:'ArrowUp',altKey:true});
      expect(pins.order()).toEqual([ONE,A,TWO,B]);
      expect(document.activeElement).toBe(chat);
      fireEvent.keyDown(chat,{key:'ArrowUp',altKey:true});
      fireEvent.keyDown(chat,{key:'ArrowUp',altKey:true});
      expect(pins.order()).toEqual([A,ONE,TWO,B]);
      fireEvent.keyDown(chat,{key:'ArrowDown',altKey:true});
      expect(pins.order()).toEqual([ONE,A,TWO,B]);
      expect(document.activeElement).toBe(chat);
      pins.view.unmount();
      expect(mount().order()).toEqual([ONE,A,TWO,B]);
    });
  });
  it('closes a section from its own line, dashes that line and remembers the state',()=>{
    window.localStorage.setItem('wprojects.sidebar.sections.v1','[]');
    calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}},{id:'proj_two',name:'Two',enabled:true,coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:['proj_one'],order:['proj_one','proj_two']}};
    calls.listRows=[row('thr_t','Today chat',1000)];
    const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    for(const label of ['Pinned','Projects','Chats']) {
      expect(screen.getByRole('button',{name:new RegExp(`^${label}`)}).getAttribute('aria-expanded')).toBe('true');
    }
    const pinned=view.container.querySelector('.wp-sec.wp-pinned .wp-hd-1')!;
    expect(pinned.classList.contains('wp-hd-closed')).toBe(false);
    fireEvent.click(screen.getByRole('button',{name:'Pinned'}));
    expect(screen.queryByRole('button',{name:'One'})).toBeNull();
    expect(pinned.classList.contains('wp-hd-closed')).toBe(true);
    expect(pinned.textContent).toBe('Pinned');
    fireEvent.click(screen.getByRole('button',{name:'Pinned'}));
    expect(screen.getByRole('button',{name:'One'})).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'Pinned'}));
    fireEvent.click(screen.getByRole('button',{name:'Today'}));
    expect(screen.queryByRole('button',{name:'Today chat'})).toBeNull();
    view.unmount();
    render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(screen.getByRole('button',{name:'Pinned'}).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button',{name:'Today'}).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button',{name:'New project'})).toBeTruthy();
    expect(screen.queryByRole('button',{name:'New thread'})).toBeNull();
  });
  it('keeps a resolved chat that needs the owner in its date group',()=>{
    calls.projects=prefs();
    calls.listRows=[row('thr_r','Asks you',1000,{thread:{id:'thr_r',title:'Asks you',parentId:null,updatedAt:Date.now()-1000,hasPendingInteraction:true}})];calls.chatMarks={thr_r:123};
    const {container}=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(container.querySelector('[data-group=resolved]')).toBeNull();
    expect(container.querySelector('[data-group=today]')).toBeTruthy();
  });
  it('groups by last activity: a read that bumps updatedAt keeps the chat in place (regression)',()=>{
    calls.projects=prefs();
    const read=(id:string,title:string,activity:number,extra:object={})=>row(id,title,0,{thread:{id,title,parentId:null,updatedAt:Date.now(),latestAttentionAt:Date.now()-activity,...extra}});
    calls.listRows=[read('thr_n','New chat',1000),read('thr_o','Read old chat',3*DAY),read('thr_r','Read resolved',3*DAY)];calls.chatMarks={thr_r:123};
    const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const layout=()=>Array.from(view.container.querySelectorAll('.wp-chat-group:not([data-group=archived])')).map(n=>`${n.getAttribute('data-group')}:${Array.from(n.querySelectorAll('.wp-chat-title')).map(t=>t.textContent).join(',')}`);
    fireEvent.click(screen.getByRole('button',{name:'Resolved'}));
    const before=layout();
    expect(before).toEqual(['today:New chat','resolved:Read resolved','week:Read old chat']);
    // Opening the old chats: the host moves updatedAt to now; latestAttentionAt is untouched.
    calls.listRows=calls.listRows.map(r=>({...r,thread:{...r.thread,updatedAt:Date.now()+5}}));
    view.rerender(<ProjectsThreadList activeThreadId="thr_r" activeProjectId={null} onNavigate={onNavigate}/>);
    expect(layout()).toEqual(before);
    expect(view.container.querySelector('[data-group=resolved] .wp-resolved')).toBeTruthy();
  });
  const live=(id:string,title:string,activity:number,extra:object={})=>row(id,title,0,{thread:{id,title,parentId:null,updatedAt:Date.now(),latestAttentionAt:Date.now()-activity,...extra}});
  const layoutOf=(container:HTMLElement)=>Array.from(container.querySelectorAll('.wp-chat-group:not([data-group=archived])')).map(n=>`${n.getAttribute('data-group')}:${Array.from(n.querySelectorAll('.wp-chat-title')).map(t=>t.textContent).join(',')}`);
  it('puts a running chat with old attention in Today and keeps an idle one in its old group (M1)',()=>{
    calls.projects=prefs();
    calls.listRows=[live('thr_run','Running old',5*DAY,{status:'active'}),live('thr_ask','Asks old',5*DAY,{hasPendingInteraction:true}),live('thr_idle','Idle old',5*DAY,{status:'idle'})];
    const {container}=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(layoutOf(container)).toEqual(['today:Running old,Asks old','week:Idle old']);
  });
  it('moves a chat between Today, Resolved and its date group on Resolve, Reopen and a new message',()=>{
    calls.projects=prefs();
    calls.listRows=[live('thr_a','Chat A',5*DAY,{status:'idle'}),live('thr_n','Fresh',1000,{status:'idle'})];
    const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const again=()=>view.rerender(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(layoutOf(view.container)).toEqual(['today:Fresh','week:Chat A']);
    calls.chatMarks={thr_a:123}; again();                                      // Resolve
    expect(layoutOf(view.container)).toEqual(['today:Fresh','resolved:']);
    fireEvent.click(screen.getByRole('button',{name:'Resolved'}));
    expect(layoutOf(view.container)).toEqual(['today:Fresh','resolved:Chat A']);
    calls.chatMarks={}; again();                                               // Reopen
    expect(layoutOf(view.container)).toEqual(['today:Fresh','week:Chat A']);
    calls.chatMarks={thr_a:123}; again();
    calls.listRows=[live('thr_a','Chat A',5*DAY,{status:'active'}),calls.listRows[1]]; again();   // a new message: running, the mark is still there until the server clears it
    expect(layoutOf(view.container)).toEqual(['today:Chat A,Fresh']);
  });
  it('does not mount even the open resolved chat before disclosure',()=>{
    calls.projects=prefs();
    calls.listRows=[live('thr_a','Open done',1000,{status:'idle'}),live('thr_b','Other done',1000,{status:'idle'})];calls.chatMarks={thr_a:123,thr_b:124};
    const {container}=render(<ProjectsThreadList activeThreadId="thr_a" activeProjectId={null} onNavigate={onNavigate}/>);
    expect(screen.getByRole('button',{name:'Resolved'}).getAttribute('aria-expanded')).toBe('false');
    expect(layoutOf(container)).toEqual(['resolved:']);
  });
  it('lists archived chats without a timestamp and unarchives through setResolved',async()=>{
 calls.archiveState={status:'ready',hasNextPage:false};
    calls.projects={projects:[],preferences:{version:0,pinned:[],order:[]}};
    calls.listRows=[row('thr_a','Live chat',1000),row('thr_z','Archived chat',5*DAY,{archived:true})];calls.chatMarks={thr_z:Date.UTC(2026,9,20)};
    const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const {container}=view;
    fireEvent.click(screen.getByRole('button',{name:'Archived chats'}));
    expect(container.querySelector('[data-group=archived] .wp-chat-date')).toBeNull();
    calls.listUpdating=true;
    const again=()=>view.rerender(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    again();
    expect((screen.getByRole('button',{name:'Unarchive Archived chat'}) as HTMLButtonElement).disabled).toBe(true);
    calls.listUpdating=false;again();
    fireEvent.click(screen.getByRole('button',{name:'Unarchive Archived chat'}));
    await waitFor(()=>expect(calls.rpc).toHaveBeenCalledWith('setResolved',{threadId:'thr_z',resolved:false,projectId:'proj_one'}));
  });
});

it.each([false,true])('project pending input takes the sole project cell and clears only on the last answer (pinned=%s)',pinned=>{
  calls.projects={projects:[{id:'proj_one',name:'Attention project',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:pinned?['proj_one']:[],order:[]}};
  const row=(id:string,projectId='proj_one',archived=false)=>({projectId,archived,unread:id==='thr_coord',thread:{id,title:id,parentId:id==='thr_coord'?null:'thr_coord',hasPendingInteraction:true,status:'active'}});
  calls.projectSignalState={enabled:true,agents:{needsYou:2},outcomes:{}};
  calls.listRows=[row('thr_coord'),row('child'),row('foreign','proj_else'),row('archived','proj_one',true)];
  const view=render(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  const card=()=>screen.getByText('Attention project').closest('.wp-project-link') as HTMLElement;
  expect(within(card()).getByLabelText('Needs you')).toBeTruthy();
  expect(within(card()).queryByLabelText('Unread')).toBeNull();
  expect(card().querySelector('.wp-sidebar-title .wp-unread-marker')).toBeNull();
  // Host snapshots are immutable: a changed row arrives as a new object (memoized rows rely on it).
  const edit=(i:number,thread:object,top:object={})=>{calls.listRows=calls.listRows.map((r,j)=>j===i?{...r,...top,thread:{...r.thread,...thread}}:r);};
  edit(0,{hasPendingInteraction:false});
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  expect(within(card()).getByLabelText('Needs you')).toBeTruthy();
  edit(1,{hasPendingInteraction:false,status:'idle'});
  calls.projectSignalState={enabled:true,agents:{},outcomes:{}};
  edit(0,{status:'idle'});
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  expect(within(card()).queryByLabelText('Needs you')).toBeNull();
  expect(within(card()).queryByLabelText('Unread')).toBeNull();
  edit(0,{},{unread:false});
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  expect(within(card()).queryByLabelText('Unread')).toBeNull();
});

it('keeps a cold project signal neutral until task state arrives',()=>{
 calls.projects={projects:[{id:'proj_one',name:'Loading signals',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
 calls.listRows=[{projectId:'proj_one',archived:false,unread:true,thread:{id:'thr_coord',title:'Project chat',parentId:null,status:'idle'}},{projectId:'proj_one',archived:false,unread:true,thread:{id:'task',title:'Task',parentId:'thr_coord',status:'active',backgroundCommands:0,indicator:'none'}}];
 calls.projectSignalState=null;
 const view=render(<ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>);
 const project=()=>screen.getByText('Loading signals').closest('.wp-project-link') as HTMLElement;
 expect(project().querySelector('.wp-status-mark')).toBeNull();
 expect(within(project()).queryByLabelText('Unread')).toBeNull();
 calls.projectSignalState={enabled:true,agents:{failed:1},outcomes:{task:{taskStatus:'blocked',taskManaged:true,ownerDirect:false}}};
 view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>);
 expect(within(project()).queryByLabelText('Needs you')).toBeNull();
 expect(project().querySelector('.wp-project-signal-value')).toBeNull();
 expect(project().querySelector('.wp-sidebar-title .wp-unread-marker')).toBeNull();
 calls.projectSignalState={enabled:true,outcomes:{}};
});

it('suppresses resolved owner-direct descendants in the project aggregate',()=>{
 calls.projects={projects:[{id:'proj_one',name:'Direct project',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
 calls.listRows=[{projectId:'proj_one',archived:false,unread:true,thread:{id:'direct',parentId:'thr_coord',status:'idle',backgroundCommands:0,indicator:'unread-success'}}];
 calls.projectSignalState={enabled:true,outcomes:{direct:{ownerDirect:true,taskManaged:true}}};calls.chatMarks={direct:1};
 render(<ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>);
 const card=screen.getByText('Direct project').closest('.wp-project-link') as HTMLElement;
 expect(card.querySelector('.wp-status-mark')).toBeNull();
 expect(within(card).queryByLabelText('Unread')).toBeNull();
 calls.projectSignalState={enabled:true,outcomes:{}};
});

// Row-count regression: hidden pages must not mount native menu/affordance consumers.
it.each([216,1000])('bounds every date group with %i roots and keeps the selected row',count=>{
  const now=Date.now();
  for(const age of [0,86400000,3*86400000,30*86400000]) {
    calls.listRows=Array.from({length:count},(_,i)=>({projectId:null,hidden:false,archived:false,pinned:false,unread:i===count-1,thread:{id:`thr_limit${i}`,title:`Limit ${i}`,parentId:null,status:'idle',latestAttentionAt:now-age-i}}));
    const view=render(<ProjectsThreadList activeThreadId={`thr_limit${count-1}`} activeProjectId={null} onNavigate={onNavigate}/>);
    expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(16);
    const more=view.container.querySelector('.wp-toggle-row')!;
    fireEvent.click(more);
    expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(31);
    fireEvent.click(more);
    expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(31);
    expect(screen.getByRole('button',{name:new RegExp(`^Limit ${count-1}`)})).toBeTruthy();
    view.unmount();
  }
});
it('does not mount resolved row consumers until disclosure and bounds them afterwards',()=>{
  // Keep the selected last row outside the newest page regardless of clock
  // granularity: advancing Date.now() used to move it into that page (15 vs 16).
  const at=new Date(2026,10,6,12).getTime();
  calls.listRows=Array.from({length:216},(_,i)=>({projectId:null,hidden:false,archived:false,thread:{id:`thr_done${i}`,title:`Done ${i}`,parentId:null,status:'idle',latestAttentionAt:at-i}}));
  calls.chatMarks=Object.fromEntries(calls.listRows.map((row,i)=>[row.thread.id,at-i]));
  const view=render(<ProjectsThreadList activeThreadId="thr_done215" activeProjectId={null} onNavigate={onNavigate}/>);
  expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button',{name:'Resolved'}));
  expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(16);
  expect(screen.getByRole('button',{name:/^Done 215/})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Show more chats'}));
  expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(31);
});

it('defers archived lifecycle until disclosure and exposes loading and retry',()=>{
  calls.archiveState={status:'loading',hasNextPage:true,fetchNextPage:vi.fn()};
  const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  expect(calls.listArgs).toHaveBeenLastCalledWith(false);
  fireEvent.click(screen.getByRole('button',{name:'Archived chats'}));
  expect(calls.listArgs).toHaveBeenLastCalledWith(true);
  expect(calls.archiveState.fetchNextPage).not.toHaveBeenCalled();
  expect(screen.queryByText(/Loading archived/)).toBeNull();
  calls.archiveState.status='error';view.rerender(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  fireEvent.click(screen.getByRole('button',{name:/Could not load archived/}));
  expect(calls.archiveState.fetchNextPage).toHaveBeenCalledOnce();
});
it('bounds pinned and archived Chats without losing the selected row',()=>{
  calls.listRows=Array.from({length:216},(_,i)=>({projectId:null,hidden:false,pinned:true,archived:false,thread:{id:`thr_pin${i}`,title:`Pinned ${i}`,parentId:null,status:'idle'}}));
  const view=render(<ProjectsThreadList activeThreadId="thr_pin215" activeProjectId={null} onNavigate={onNavigate}/>);
  expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(16);
  fireEvent.click(screen.getByRole('button',{name:'Show more chats'}));
  expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(31);
  view.unmount();calls.listRows=calls.listRows.map(row=>({...row,pinned:false,archived:true}));calls.archiveState={status:'ready',hasNextPage:false};
  const archive=render(<ProjectsThreadList activeThreadId="thr_pin215" activeProjectId={null} onNavigate={onNavigate}/>);
  expect(archive.container.querySelectorAll('.wp-archived-chat')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button',{name:'Archived chats'}));
  expect(archive.container.querySelectorAll('.wp-archived-chat')).toHaveLength(16);
  fireEvent.click(screen.getByRole('button',{name:'Show more archived chats'}));
  expect(archive.container.querySelectorAll('.wp-archived-chat')).toHaveLength(31);
});
it('retains the selected date row when its group is collapsed',()=>{
  calls.listRows=[{projectId:null,hidden:false,archived:false,thread:{id:'thr_selected',title:'Selected chat',parentId:null,status:'idle',latestAttentionAt:Date.now()}}];
  const view=render(<ProjectsThreadList activeThreadId="thr_selected" activeProjectId={null} onNavigate={onNavigate}/>);
  fireEvent.click(screen.getByRole('button',{name:'Today'}));
  expect(view.container.querySelectorAll('.wp-chat-link')).toHaveLength(1);
  expect(screen.getByRole('button',{name:'Selected chat'}).getAttribute('aria-current')).toBe('page');
});

it('project warming preserves native pointer behavior and warms only primary presses',()=>{
  calls.projects={projects:[{id:'proj_one',name:'One',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{version:0,pinned:[],order:[]}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  const button=screen.getByRole('button',{name:/^One/});
  for(const mouseButton of [1,2]){
    const event=new MouseEvent('pointerdown',{button:mouseButton,bubbles:true,cancelable:true});fireEvent(button,event);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(calls.warmProject).not.toHaveBeenCalled();
  const primary=new MouseEvent('pointerdown',{button:0,bubbles:true,cancelable:true});fireEvent(button,primary);
  expect(primary.defaultPrevented).toBe(false);expect(calls.warmProject).toHaveBeenCalledWith('proj_one','thr_coord');
  const middleDown=new MouseEvent('mousedown',{button:1,bubbles:true,cancelable:true});fireEvent(button,middleDown);
  expect(middleDown.defaultPrevented).toBe(true);
});

it('recovers Instructions and their original version after host unmount, without writing',()=>{
 const props={projectId:'proj_current',name:'Current',initialTab:'instructions',profiles:()=>null};
 const first=render(<ProjectContext {...props}/>);
 fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Kept after Escape'}});first.unmount();
 render(<ProjectContext {...props}/>);
 expect((screen.getByRole('textbox',{name:/^Instructions/}) as HTMLTextAreaElement).value).toBe('Kept after Escape');
 expect(calls.rpc).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'Discard'}));cleanup();render(<ProjectContext {...props}/>);
 expect((screen.getByRole('textbox',{name:/^Instructions/}) as HTMLTextAreaElement).value).toBe('Original instructions');
});

it('restored Instructions still guard navigation and preserve the old write base',()=>{
 const props={projectId:'proj_current',name:'Current',initialTab:'instructions',profiles:()=>null};
 const first=render(<ProjectContext {...props}/>);fireEvent.change(screen.getByRole('textbox',{name:/^Instructions/}),{target:{value:'Old base draft'}});first.unmount();
 const key='wprojects-instructions-draft:proj_current';const saved=JSON.parse(sessionStorage.getItem(key)!);saved.instructions.version='older-version';sessionStorage.setItem(key,JSON.stringify(saved));
 render(<ProjectContext {...props}/>);expect(screen.getByText('Changed on disk.')).toBeTruthy();expect((screen.getByRole('button',{name:'Save'}) as HTMLButtonElement).disabled).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:/Project chat/}));expect(screen.getByRole('dialog',{name:'Discard unsaved changes?'})).toBeTruthy();expect(calls.route).not.toHaveBeenCalled();
});

it('dirty Instructions Back shows Discard before any route navigation',()=>{
 render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
 fireEvent.change(screen.getByRole('textbox',{name:'Instructions'}),{target:{value:'Unsaved Instructions'}});
 fireEvent.click(screen.getByRole('button',{name:'← Project chat'}));
 const dialog=screen.getByRole('dialog',{name:'Discard unsaved changes?'});
 expect(within(dialog).getByRole('button',{name:'Discard'})).toBeTruthy();
 expect(calls.route).not.toHaveBeenCalled();expect(calls.nativeProject).not.toHaveBeenCalled();
});

it.each([false,true])('keeps chats visible on a roster error (no stale data=%s)',noData=>{
 calls.rosterDown=noData;calls.rosterError='Roster poll timed out';calls.projects={projects:[],preferences:{pinned:[],order:[]}};
 calls.listRows=[{projectId:null,hidden:false,archived:false,thread:{id:'thr_plain',title:'Still available',parentId:null,updatedAt:Date.now()}}];
 render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
 expect(screen.getByRole('button',{name:'Still available'})).toBeTruthy();
 // With last roster data kept, the failure stays silent (no status row); only an empty roster explains itself.
 if(noData)expect(screen.getByText('Roster poll timed out').closest('details')).toBeTruthy();else expect(screen.queryByText('Roster poll timed out')).toBeNull();
});
it('preserves the sidebar failure cause in details',()=>{
 calls.listError='Sidebar transport timeout';render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
 expect(screen.getByText('Sidebar transport timeout').closest('details')).toBeTruthy();
});
it('counts an archived child and shows it when Archived opens',()=>{
 calls.projects={projects:[],preferences:{pinned:[],order:[]}};calls.archiveState={status:'ready',hasNextPage:false};
 calls.listRows=[{projectId:'proj_one',hidden:false,archived:true,thread:{id:'thr_child',title:'Archived child',parentId:'thr_coord',updatedAt:1}}];
 render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
 fireEvent.click(screen.getByRole('button',{name:'Archived chats'}));expect(screen.getByRole('button',{name:'Archived child'})).toBeTruthy();expect(screen.queryByText(/^\d+$/,{selector:'.wp-toggle-row *'})).toBeNull();
});

it('keeps the settings shell and navigation nodes mounted while only the pane changes',()=>{
 const ui=render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=><button>Fork</button>}/>);
 const shell=ui.container.querySelector('main');const navigation=screen.getByRole('tablist');
 const instructions=screen.getByRole('tab',{name:'Instructions'});
 for(const name of ['Memory','Profiles','Files','Instructions']){
  fireEvent.click(screen.getByRole('tab',{name:new RegExp('^'+name)}));
  expect(ui.container.querySelector('main')).toBe(shell);
  expect(screen.getByRole('tablist')).toBe(navigation);
  expect(screen.getByRole('tab',{name:'Instructions'})).toBe(instructions);
 }
 expect(calls.route).not.toHaveBeenCalled();
 expect(screen.getAllByRole('tab',{name:/Profiles/})).toHaveLength(1);
});
it('keeps legacy profiles links working inside the single Roles section',()=>{
 render(<ProjectContext projectId="proj_current" name="Current" initialTab="profiles" profiles={()=><button>Fork</button>}/>);
 expect(screen.getByRole('tab',{name:/Profiles/}).getAttribute('aria-selected')).toBe('true');
 expect(screen.queryByText('Manage roles')).toBeNull();
 expect(screen.getByText('Fork')).toBeTruthy();
});

it('keeps the settings shell and navigation mounted without scrolling ancestors on section clicks', () => {
  const ancestor=document.createElement('div');document.body.append(ancestor);
  const scrollIntoView=vi.fn(function(this:HTMLElement){ancestor.scrollTop=31;});
  const original=HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView=scrollIntoView;
  try {
    const view=render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>,{container:ancestor});
    const shell=view.container.querySelector('.wp-context');
    const navigation=screen.getByRole('tablist');
    const instructions=screen.getByRole('tab',{name:'Instructions'});
    for(const label of ['Memory','Profiles','Files','Library','Instructions']) {
      fireEvent.click(within(navigation).getByRole('tab',{name:new RegExp('^'+label)}));
      expect(view.container.querySelector('.wp-context')).toBe(shell);
      expect(screen.getByRole('tablist')).toBe(navigation);
      expect(screen.getByRole('tab',{name:'Instructions'})).toBe(instructions);
      expect(ancestor.scrollTop).toBe(0);
    }
    expect(calls.route).not.toHaveBeenCalled();
  } finally {
    HTMLElement.prototype.scrollIntoView=original;
    cleanup();ancestor.remove();
  }
});

it('reveals an overflowing tab inside its own navigation scroller in either direction', () => {
  render(<ProjectContext projectId="proj_current" name="Current" initialTab="instructions" profiles={()=>null}/>);
  const list=screen.getByRole('tablist');
  Object.defineProperties(list,{clientWidth:{value:300},scrollWidth:{value:600}});
  vi.spyOn(list,'getBoundingClientRect').mockReturnValue({left:10,right:310} as DOMRect);
  const library=within(list).getByRole('tab',{name:'Library'});
  vi.spyOn(library,'getBoundingClientRect').mockReturnValue({left:500,right:600} as DOMRect);
  fireEvent.click(library);
  expect(list.scrollLeft).toBe(290);
  const instructions=within(list).getByRole('tab',{name:'Instructions'});
  vi.spyOn(instructions,'getBoundingClientRect').mockReturnValue({left:-280,right:-180} as DOMRect);
  fireEvent.click(instructions);
  expect(list.scrollLeft).toBe(0);
  fireEvent.keyDown(instructions,{key:'ArrowRight'});
  expect(document.activeElement).toBe(within(list).getByRole('tab',{name:/^Memory/}));
  expect(calls.route).not.toHaveBeenCalled();
});

it('keeps unread title emphasis beside a single working mark',async()=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,unread:true,thread:{id:'thr_plain',title:'Running unread',parentId:null,status:'active',updatedAt:Date.now()-120000,isUnread:true}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
  const row=screen.getByRole('button',{name:'Running unread'});
  expect(row.querySelector('.wp-signal-cell [data-mark="working"]')).toBeTruthy();
  expect(row.querySelector('.wp-chat-title.wp-title-unread')).toBeTruthy();
  expect(row.querySelector('.wp-chat-status')?.childElementCount).toBe(0);
  expect(row.querySelector('.wp-chat-date')).toBeNull();
  expect(row.firstElementChild?.className).toBe('wp-chat-status');
});

it.each(['active','idle'] as const)('keeps custom appearance with the primary status and describes all row metadata (%s)',async status=>{
  const {ProjectsThreadList}=await import('./Shell');
  calls.projects={projects:[],preferences:{pinned:[],order:[]}};
  calls.rowAffordances=true;
  calls.listRows=[{projectId:'proj_one',hidden:false,archived:false,unread:true,thread:{id:'thr_custom',title:'Custom unread',parentId:null,status,updatedAt:Date.now()-120000}}];
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
  const row=screen.getByRole('button',{name:'Custom unread',description:status==='active'?'Working, Unread, Unsent draft, Open in split':'Unread, Unsent draft, Open in split'});
  expect(row.querySelector('.wp-chat-status [data-testid="custom-appearance"]')).toBeTruthy();
  expect(row.querySelector('.wp-chat-title.wp-title-unread')).toBeTruthy();
  expect(row.querySelector('.wp-signal-cell [data-mark]')?.getAttribute('data-mark')).toBe(status==='active'?'working':'unread');
});

it.each([false,true])('project attention stays empty through native unread changes (pinned=%s)',pinned=>{
  calls.projects={projects:[{id:'proj_one',name:'Unread project',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:pinned?['proj_one']:[],order:[]}};
  calls.listRows=[
    {projectId:'proj_one',unread:true,thread:{id:'thr_coord',title:'Coordinator',parentId:null}},
    {projectId:'proj_one',unread:true,thread:{id:'task',title:'Task',parentId:'thr_coord'}},
    {projectId:'proj_one',unread:true,thread:{id:'plain',title:'Independent chat',parentId:null}},
  ];
  calls.projectSignalState={enabled:true,agents:{needsYou:2},outcomes:{}};
  const view=render(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  const project=()=>screen.getByText('Unread project').closest('.wp-project-link') as HTMLElement;
  const unread=()=>project().querySelector('.wp-sidebar-title .wp-unread-marker');
  expect(unread()).toBeNull();
  calls.listRows[0].unread=false;
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  expect(unread()).toBeNull();
  expect(calls.listRows[1].unread).toBe(true);
  expect(screen.getByRole('button',{name:'Independent chat'}).querySelector('[data-mark=unread]')).toBeTruthy();
  expect(within(project()).queryByLabelText('Needs you')).toBeNull();
  expect(project().querySelector('.wp-project-signal-value')).toBeNull();
  calls.listRows[0].unread=true;
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId="thr_coord" onNavigate={onNavigate}/>);
  expect(unread()).toBeNull();
  calls.projects.projects[0].coordinatorId='thr_new';
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>);
  expect(unread()).toBeNull();
  calls.listRows.push({projectId:'proj_one',unread:true,thread:{id:'thr_new',title:'New coordinator',parentId:null}});
  view.rerender(<ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>);
  expect(unread()).toBeNull();
  expect(calls.rpc).not.toHaveBeenCalled();
});

it.each(['none','missing','unavailable'])('does not infer project unread from an unready coordinator (%s)',coordinatorStatus=>{
  calls.projects={projects:[{id:'proj_one',name:'Unknown project',enabled:true,coordinatorId:'thr_coord',coordinatorStatus,presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',unread:true,thread:{id:'thr_coord',parentId:null}},{projectId:'proj_one',unread:true,thread:{id:'task',parentId:'thr_coord'}}];
  render(<ProjectsThreadList activeProjectId={null} activeThreadId={null} onNavigate={onNavigate}/>);
  expect(screen.getByText('Unknown project').closest('.wp-project-link')?.querySelector('.wp-unread-marker')).toBeNull();
});

it.each([false,true])('coordinator unread alone leaves the project cell empty (marks ready=%s)',ready=>{
  calls.projects={projects:[{id:'proj_one',name:'Native unread',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  calls.listRows=[{projectId:'proj_one',unread:true,thread:{id:'thr_coord',parentId:null}}];
  calls.chatMarksReady=ready;calls.chatMarks={thr_coord:1};
  render(<ProjectsThreadList activeProjectId={null} activeThreadId={null} onNavigate={onNavigate}/>);
  expect(screen.getByText('Native unread').closest('.wp-project-link')?.querySelector('[data-mark]')).toBeNull();
});

it('keeps known chat targets mounted while an unrelated project is checking',()=>{
 calls.projects={projects:[],preferences:{pinned:[],order:[]}};
 const row={projectId:null,hidden:false,archived:false,thread:{id:'known',title:'Known chat',parentId:null,updatedAt:Date.now()}};
 const pinned={...row,pinned:true,thread:{...row.thread,id:'pinned',title:'Known pinned chat'}};
 calls.listRows=[row,pinned];calls.sidebarChatRows=[row,pinned];calls.sidebarChecking=false;
 const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
 const target=screen.getByRole('button',{name:'Known chat'});const pinnedTarget=screen.getByRole('button',{name:'Known pinned chat'});
 calls.sidebarChecking=true;view.rerender(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={()=>{}}/>);
 expect(screen.getByRole('button',{name:'Known chat'})).toBe(target);expect(screen.getByRole('button',{name:'Known pinned chat'})).toBe(pinnedTarget);
 expect(screen.queryByRole('status',{name:'Loading chats'})).toBeNull();
 calls.sidebarChecking=false;calls.sidebarChatRows=[];
});

it.each(['loading','error'] as const)('keeps the project count absent throughout %s',async status=>{
 const {ProjectsThreadList}=await import('./Shell');
 calls.projects={projects:[{id:'proj_one',name:'Count project',enabled:true,coordinatorId:'thr_coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
 calls.projectSignalState={enabled:true,agents:{working:3},outcomes:{}};
 const content=()=> <ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>;
 const view=render(content());
 const signal=()=>screen.getByText('Count project').closest('.wp-project-link')!.querySelector('.wp-project-signal-value');
 expect(signal()).toBeNull();
 calls.projectSignalStatus=status;view.rerender(content());
 expect(signal()).toBeNull();
 for(const state of [null,{enabled:false}, {enabled:true,outcomes:{}}]){
   calls.projectSignalState=state;view.rerender(content());expect(signal()).toBeNull();
 }
});

it('lights a project mark only when its Task Board has a Your turn row (same gate marks, same derivation)',()=>{
  // Anima, 2026-12-05: resolved failures of coordinator tasks have no root-chat mark, so a sidebar
  // that read chat marks counted them as failed and lit "needs you" while the board was calm.
  calls.projects={projects:[{id:'proj_one',name:'Calm project',enabled:true,coordinatorId:'coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  const failed={id:'thr_failed',title:'Old failure',parentId:'coord',status:'error',latestAttentionAt:10};
  const working={id:'thr_working',title:'Running task',parentId:'coord',status:'active',latestAttentionAt:20};
  calls.listRows=[{projectId:'proj_one',thread:failed},{projectId:'proj_one',thread:working}];
  calls.chatMarks={};calls.gateMarks={thr_failed:true};
  const panel=()=> <ProjectsThreadList activeProjectId={null} activeThreadId={null} onNavigate={onNavigate}/>;
  const view=render(panel());
  const project=()=>screen.getByText('Calm project').closest('.wp-project-link')!;
  expect(project().querySelector('[data-mark="needsYou"]')).toBeNull();
  setGateMarks({thr_failed:false});view.rerender(panel());
  expect(project().querySelector('[data-mark="needsYou"]')).toBeTruthy();
  setGateMarks({thr_failed:true});view.rerender(panel());
  expect(project().querySelector('[data-mark="needsYou"]')).toBeNull();
});

it('keeps the owner mark and keyboard focus throughout a failed refresh and a pending membership read',()=>{
  calls.projects={projects:[{id:'proj_one',name:'Review project',enabled:true,coordinatorId:'coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  const thread={id:'thr_request',title:'Permission request',parentId:null,status:'idle',latestAttentionAt:10};
  calls.listRows=[{projectId:'proj_one',thread}];
  const fact={kind:'request',attentionAt:10,messageAt:10};
  calls.endingRead={status:'ready',data:{[thread.id]:fact}};
  const panel=()=> <ProjectsThreadList activeProjectId="proj_one" activeThreadId={null} onNavigate={onNavigate}/>;
  const view=render(panel());
  const row=screen.getByRole('button',{name:thread.title});
  const project=screen.getByText('Review project').closest('.wp-project-link')!;
  row.focus();
  calls.endingRead={status:'error',data:{[thread.id]:{...fact,lastKnown:true}}};
  calls.listUpdating=true;
  view.rerender(panel());
  expect(screen.queryByText(/Last known|Updating/)).toBeNull();
  expect(row.closest('[data-stale="true"]')).toBeTruthy();
  expect(row.querySelector('[data-mark="needsYou"]')).toBeTruthy();
  expect(project.querySelector('[data-mark="needsYou"]')).toBeTruthy();
  expect(document.activeElement).toBe(row);
  calls.listUpdating=false;
  view.rerender(panel());
  expect(screen.queryByText(/Last known|Updating/)).toBeNull();
  expect(row.querySelector('[data-mark="needsYou"]')).toBeTruthy();
  expect(document.activeElement).toBe(row);
  calls.endingRead={status:'ready',data:{}};
  view.rerender(panel());
  expect(screen.queryByText('Last known')).toBeNull();
  expect(row.querySelector('[data-mark]')).toBeNull();
  expect(project.querySelector('[data-mark]')).toBeNull();
});

it.each([
  ['unconfirmed','Continuation unconfirmed after restart','Open'],
  ['exhausted','Paused after repeated attempts','Open'],
] as const)('keeps %s audible and discoverable on a failed sidebar chat',(kind,reason,action)=>{
  calls.listRows=[{projectId:'proj_current',hidden:false,archived:false,thread:{
    id:'thr_collision',title:'Interrupted work',parentId:null,status:'error',latestAttentionAt:20,
  }}];
  calls.endingRead={status:'ready',data:{thr_collision:{kind,messageAt:19,attentionAt:20}}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  const chat=screen.getByRole('button',{name:'Interrupted work'});
  const description=document.getElementById(chat.getAttribute('aria-describedby')!);
  expect(description?.textContent).toBe('Failed, '+reason+', '+action);
  expect(within(chat).getByRole('img',{name:'Failed'}).parentElement?.hasAttribute('title')).toBe(false); // no hover tooltip (owner); the reason stays in the description
  fireEvent.click(chat);
  expect(calls.nativePlain).toHaveBeenCalledWith('thr_collision',false,onNavigate);
});

it('the sidebar retains the same-thread failure detail when an owner request takes priority',()=>{
  calls.listRows=[{projectId:'proj_current',hidden:false,archived:false,thread:{
    id:'thr_collision',title:'Review interrupted',parentId:null,status:'error',hasPendingInteraction:true,
    indicator:'unread-error',indicatorLabel:'Provider stopped',latestAttentionAt:20,
  }}];
  calls.endingRead={status:'ready',data:{thr_collision:{kind:'unconfirmed',messageAt:19,attentionAt:20}}};
  render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
  const chat=screen.getByRole('button',{name:'Review interrupted'});
  const description=document.getElementById(chat.getAttribute('aria-describedby')!)!.textContent;
  expect(description).toContain('Continuation unconfirmed after restart');
  expect(description).toContain('Stopped with an error');
  expect(chat.querySelector('.wp-signal-cell')?.hasAttribute('title')).toBe(false);
});

// Owner rule (2026-12-05): loading, stale and updating states never add or remove a row; last data stays put.
it('keeps sidebar rows, their order and their text identical across fresh, updating and stale reads',()=>{
  calls.projects={projects:[{id:'proj_one',name:'Review project',enabled:true,coordinatorId:'coord',coordinatorStatus:'ready',presentation:{icon:'Folder',color:'stone'}}],preferences:{pinned:[],order:[]}};
  const thread={id:'thr_request',title:'Permission request',parentId:null,status:'idle',latestAttentionAt:10,updatedAt:Date.now()};
  calls.listRows=[{projectId:'proj_one',thread},{projectId:null,hidden:false,archived:false,thread:{id:'thr_plain',title:'Plain chat',parentId:null,updatedAt:Date.now()}}];
  const fact={kind:'request',attentionAt:10,messageAt:10};
  calls.endingRead={status:'ready',data:{[thread.id]:fact}};
  const panel=()=> <ProjectsThreadList activeProjectId={null} activeThreadId={null} onNavigate={onNavigate}/>;
  const view=render(panel());
  const layout=()=>{
    const aside=view.container.querySelector('aside')!;
    const blocks=Array.from(aside.querySelectorAll('.wp-sec,.wp-hd,.wp-row,.wp-toggle-row,.wp-chat-group,[role=status],[role=alert],details,p'))
      .filter(el=>!el.classList.contains('sr-only'))
      .map(el=>`${el.tagName}.${el.className.split(' ').filter(c=>c.startsWith('wp-')&&c!=='wp-selected')[0]??''}:${el.textContent}`);
    const text=Array.from(aside.querySelectorAll('*')).filter(el=>el.children.length===0&&!el.closest('.sr-only')&&!(el as HTMLElement).style?.display?.includes('none')&&el.textContent?.trim()).map(el=>el.textContent!.trim());
    return {blocks,text};
  };
  const fresh=layout();
  expect(fresh.blocks.length).toBeGreaterThan(3);
  calls.listUpdating=true;view.rerender(panel());
  expect(layout()).toEqual(fresh);
  calls.listUpdating=false;calls.endingRead={status:'error',data:{[thread.id]:{...fact,lastKnown:true}}};calls.rosterError='Roster poll timed out';view.rerender(panel());
  expect(view.container.querySelector('aside')!.dataset.stale).toBe('true');
  expect(layout()).toEqual(fresh);
  calls.endingRead={status:'ready',data:{[thread.id]:fact}};calls.rosterError=undefined as never;view.rerender(panel());
  expect(layout()).toEqual(fresh);
  expect(view.container.textContent).not.toMatch(/Last known|Updating|Loading|unavailable/i);
});

// Owner (2026-12-05): no hover tooltip on sidebar rows; a clipped name is read aloud by keyboard focus only.
it('shows no tooltip or title on hovering or clicking a sidebar row; keyboard focus still reveals a clipped name',()=>{
  calls.listRows=[{projectId:null,hidden:false,archived:false,thread:{id:'thr_long',title:'Unfinished thread debts',parentId:null,updatedAt:Date.now()}}];
  const widths=[vi.spyOn(HTMLElement.prototype,'scrollWidth','get').mockReturnValue(300),vi.spyOn(HTMLElement.prototype,'clientWidth','get').mockReturnValue(100)];
  try{
    const view=render(<ProjectsThreadList activeThreadId={null} activeProjectId={null} onNavigate={onNavigate}/>);
    const row=screen.getByRole('button',{name:'Unfinished thread debts'});
    expect(view.container.querySelector('.wp-chat-link[title],.wp-chat-link [title],.wp-project-link [title]')).toBeNull();
    fireEvent.pointerOver(row);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerDown(row);act(()=>row.focus());
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(()=>row.blur());fireEvent.keyDown(row,{key:'Tab'});act(()=>row.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('Unfinished thread debts');
  }finally{widths.forEach(spy=>spy.mockRestore());}
});
