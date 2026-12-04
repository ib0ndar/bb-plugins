vi.mock('./ThreadAppearance',()=>({useThreadAppearance:()=>({accent:state.accent})}));
// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, render, screen} from '@testing-library/react';
import {projectAccentColor} from './project-accent';
import {ProjectAccent, ChildChatAccent} from './ProjectAccent';
const state=vi.hoisted(()=>({color:'rose' as string|undefined, projectId:'',known:undefined as any,accent:undefined as string|undefined,contextProjectId:'proj_child' as string|null}));
vi.mock('../bb-adapter-app',()=>({ProjectIcon:({color}:{color:string})=><span data-testid="project-icon" data-color={color}/>,useProjectPresentation:()=>state.known ?? (state.color===undefined ? undefined : {presentation:{color:state.color}}),useChatProjectId:()=>state.contextProjectId,useShellData:(_method:string,{projectId}:{projectId:string})=>{
  state.projectId=projectId;
  return {data:state.color===undefined ? undefined : {presentation:{color:state.color}}};
}}));
afterEach(cleanup);
it('scopes only the child using its owning project and updates colour',()=>{
  state.color='rose';
  const view=render(<><div>Other chat</div><ChildChatAccent><div>Child chat</div></ChildChatAccent></>);
  const scope=screen.getByText('Child chat').parentElement!;
  expect(state.projectId).toBe('proj_child');
  expect(scope.hasAttribute('data-wp-accent')).toBe(true);
  expect(scope.style.getPropertyValue('--wp-accent')).toBe(projectAccentColor('rose'));
  expect(screen.getByText('Other chat').closest('[data-wp-accent]')).toBeNull();
  state.color='teal';
  view.rerender(<ChildChatAccent><div>Child chat</div></ChildChatAccent>);
  expect(screen.getByText('Child chat').parentElement!.style.getPropertyValue('--wp-accent')).toBe(projectAccentColor('teal'));
});
it.each(['stone','unknown',undefined])('retains native styling for %s',color=>{
  state.color=color;
  const {container}=render(<ChildChatAccent>Chat</ChildChatAccent>);
  expect(container.querySelector('[data-wp-accent]')).toBeNull();
  expect((container.firstChild as HTMLElement).style.getPropertyValue('--wp-accent')).toBe('');
});

it('colors the child synchronously from known presentation while its RPC is pending',()=>{
  state.color=undefined;state.known={presentation:{color:'teal'}};
  const view=render(<ChildChatAccent>Known child</ChildChatAccent>);
  expect(view.container.firstElementChild?.getAttribute('data-wp-accent')).toBe('');
  expect((view.container.firstElementChild as HTMLElement).style.getPropertyValue('--wp-accent')).toBe(projectAccentColor('teal'));
  state.known=undefined;
});

it('shows a stone header chip while leaving native message and focus colours alone',()=>{
  state.color='stone';state.known={name:'Stone project',presentation:{color:'stone',icon:'Folder'}};
  const rect=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){return {height:this.tagName==='HEADER'?40:900} as DOMRect;});
  const view=render(<section data-testid="pane"><header><div><p>Title</p></div><div data-thread-header-workflow-actions><ProjectAccent projectId="proj_stone"/></div></header><div data-thread-window/></section>);
  expect(screen.getByRole('img',{name:'Stone project'}).querySelector('[data-color="stone"]')).not.toBeNull();
  expect(screen.getByTestId('pane').hasAttribute('data-wp-neutral-divider')).toBe(true);
  expect(screen.getByTestId('pane').hasAttribute('data-wp-accent')).toBe(false);
  expect(screen.getByTestId('pane').style.getPropertyValue('--wp-accent')).toBe('');
  view.unmount();expect(document.querySelector('[data-wp-accent-slot]')).toBeNull();
  rect.mockRestore();state.known=undefined;
});
it('does not inherit project styling outside accentVisible',()=>{
 state.color='plum';state.known={name:'Plain project',presentation:{color:'plum',icon:'Folder'}};
 const rect=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){return {height:this.tagName==='HEADER'?40:900} as DOMRect;});
 const view=render(<section><header><div><p>Plain chat</p></div><div data-thread-header-workflow-actions><ProjectAccent projectId="proj_plain" showChip={false}/></div></header><div data-thread-window/></section>);
 expect(view.container.querySelector('[data-wp-accent]')).toBeNull();expect(view.container.querySelector('[data-wp-neutral-divider]')).toBeNull();expect(view.container.querySelector('[data-wp-accent-slot]')).toBeNull();
 view.unmount();rect.mockRestore();state.known=undefined;
});

it('keeps an explicit accent for plain and projectless compact chats',()=>{
 state.color='teal';state.accent='plum';
 const rect=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){return {height:this.tagName==='HEADER'?40:900} as DOMRect;});
 const view=render(<section><header><div><p>Plain</p></div><div data-thread-header-workflow-actions><ProjectAccent threadId="thr_plain" projectId="proj_plain" showChip={false}/></div></header><div data-thread-window/></section>);
 expect(view.container.querySelector<HTMLElement>('[data-wp-accent]')?.style.getPropertyValue('--wp-accent')).toBe(projectAccentColor('plum'));
 expect(view.container.querySelector('[data-wp-accent-slot]')).toBeNull();view.unmount();rect.mockRestore();
 state.contextProjectId=null;const compact=render(<ChildChatAccent threadId="thr_plain">Chat</ChildChatAccent>);
 expect((compact.container.firstElementChild as HTMLElement).style.getPropertyValue('--wp-accent')).toBe(projectAccentColor('plum'));
 state.contextProjectId='proj_child';state.accent=undefined;
});
