// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
const state = vi.hoisted(() => ({ project: {} as any, roots: {status:'ready',threads:[] as {id:string}[]}, open: vi.fn((..._args:any[]) => {}), plain: vi.fn(), route: vi.fn(), rpc: vi.fn(), error: '' }));
vi.mock('../bb-adapter-app', () => ({
  useShellData: () => ({data:state.project,error:state.error,refresh:vi.fn()}),
  useRootChats: () => state.roots, useShellRpc: () => state.rpc,
  useNativeChatOpen: () => ({project:state.open,legacyRoot:state.plain}),
}));
vi.mock('./navigation-guard', () => ({useGuardedNavigation:()=>({route:state.route})}));
vi.mock('./ShellForms', () => ({StartChat:()=>null}));
vi.mock('./ProjectContext', () => ({ProjectContext:()=>null}));
vi.mock('./ProfilesSummary', () => ({ProfilesSummary:()=>null}));
import { ProjectPage } from './ProjectPage';
beforeEach(() => {state.project={id:'proj_test',name:'Example',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord'};state.roots={status:'ready',threads:[]};state.error='';});
afterEach(() => {cleanup();vi.clearAllMocks();});
it('hands a ready legacy coordinator link to the policy once without embedding a composer or report', async () => {
  const view=render(<ProjectPage projectId="proj_test" view="chat" />);
  expect(await screen.findByText('Opening Project chat…')).toBeTruthy();
  await waitFor(()=>expect(state.open).toHaveBeenCalledTimes(1));
  view.rerender(<ProjectPage projectId="proj_test" view="chat" />);
  expect(state.open).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('project-chat')).toBeNull();
});
it('opens a known root Chat but rejects an unknown root', async () => {
  state.roots.threads=[{id:'thr_root'}];
  const view=render(<ProjectPage projectId="proj_test" view="chat" rootId="thr_root" />);
  await waitFor(()=>expect(state.plain).toHaveBeenCalledTimes(1));
  view.unmount();vi.clearAllMocks();
  render(<ProjectPage projectId="proj_test" view="chat" rootId="thr_foreign" />);
  expect(screen.getByText('Chat unavailable')).toBeTruthy();
  expect(state.plain).not.toHaveBeenCalled();
});
it.each([['none','Ready to start Project chat'],['missing','Project chat unavailable'],['unavailable','Project chat lookup unavailable']])('does not open a %s coordinator', (status,heading) => {
  state.project.coordinatorStatus=status;
  render(<ProjectPage projectId="proj_test" view="chat" />);
  expect(screen.getByText(heading)).toBeTruthy();
  expect(state.open).not.toHaveBeenCalled();
});
it('does not open while disabled or while replacement is in progress', () => {
  state.project.enabled=false;
  const view=render(<ProjectPage projectId="proj_test" view="chat" />);
  expect(screen.getByText('WProjects is off for this project')).toBeTruthy();
  view.unmount();state.project.enabled=true;state.project.transition={};
  render(<ProjectPage projectId="proj_test" view="chat" />);
  expect(screen.getByText('Replacement in progress')).toBeTruthy();
  expect(state.open).not.toHaveBeenCalled();
});
it('offers Projects when the opening policy refuses the target', async () => {
  render(<ProjectPage projectId="proj_test" view="chat" />);
  await waitFor(()=>expect(state.open).toHaveBeenCalledOnce());
  act(()=>state.open.mock.calls[0]![3]());
  expect(screen.getByText('Could not open the conversation.')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Projects'})).toBeTruthy();
});
it('shows a retry notice and does not open stale project data on lookup error', () => {
  state.error='Lookup failed';
  render(<ProjectPage projectId="proj_test" view="chat" />);
  expect(screen.getByText('Lookup failed')).toBeTruthy();
  expect(screen.queryByText('Ready to start Project chat')).toBeNull();
  expect(state.open).not.toHaveBeenCalled();
});
it('does not treat a failed root list lookup as a foreign Chat', () => {
  state.roots.status='error';
  render(<ProjectPage projectId="proj_test" view="chat" rootId="thr_root" />);
  expect(screen.getByText('Chat lookup unavailable')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Try again'})).toBeTruthy();
  expect(state.plain).not.toHaveBeenCalled();
});
it('does not open a known root while the project lookup is unavailable', () => {
  state.roots.threads=[{id:'thr_root'}];state.project.coordinatorStatus='unavailable';
  render(<ProjectPage projectId="proj_test" view="chat" rootId="thr_root" />);
  expect(screen.getByText('Project chat lookup unavailable')).toBeTruthy();
  expect(state.plain).not.toHaveBeenCalled();
});
it('does not treat the current coordinator as an ordinary root Chat', () => {
  state.roots.threads=[{id:'thr_coord'}];
  render(<ProjectPage projectId="proj_test" view="chat" rootId="thr_coord" />);
  expect(screen.getByText('Chat unavailable')).toBeTruthy();
  expect(state.plain).not.toHaveBeenCalled();
});
it('does not substitute a resolved viewer or banner for a ready conversation', async () => {
  state.project.resolved=true;
  render(<ProjectPage projectId="proj_test" view="chat" />);
  await waitFor(()=>expect(state.open).toHaveBeenCalledOnce());
  expect(screen.queryByTestId('resolved-viewer')).toBeNull();
  expect(screen.queryByText(/read.only|thread is resolved/i)).toBeNull();
  expect(state.route).not.toHaveBeenCalled();
});

it('renders the setup card in an empty project instead of a composer',()=>{
 state.project.coordinatorStatus='none';state.project.coordinatorId=null;const {container}=render(<ProjectPage projectId="proj_test" view="chat"/>);
 expect(screen.getByTestId('project-setup').classList.contains('wp-list-state')).toBe(true);expect(screen.getByRole('button',{name:'Start Project chat'})).toBeTruthy();expect(container.querySelector('textarea,[contenteditable="true"]')).toBeNull();expect(state.open).not.toHaveBeenCalled();
});

it('tells the owner a project is off in the board\'s words, with the button and no command',()=>{
 state.project.enabled=false;const {container}=render(<ProjectPage projectId="proj_test" view="chat"/>);
 expect(screen.getByRole('heading',{name:'WProjects is off for this project'})).toBeTruthy();
 expect(screen.getByText('Tasks can’t start here until WProjects is turned on for this project.')).toBeTruthy();
 expect(screen.getByRole('button',{name:'Use this project'})).toBeTruthy();
 expect(container.textContent).not.toMatch(/bb wprojects|proj_test/);expect(container.querySelector('code')).toBeNull();
});
