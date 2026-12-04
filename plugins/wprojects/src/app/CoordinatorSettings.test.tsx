// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CoordinatorSettings } from './CoordinatorSettings';
const mocks = vi.hoisted(() => ({
  call: vi.fn(async (_method: string, input: any) => ({ ...input.base, model: input.model, effort: input.effort })),
  state: {} as any, refresh: vi.fn(async () => {}),
}));
vi.mock('../bb-adapter-app', () => ({
  useShellData: () => ({ ...mocks.state, refresh: mocks.refresh }),
  useShellRpc: () => mocks.call,
  ProfileModelPicker: ({ onChange }: any) => <><button onClick={() => onChange({providerId:'codex',model:'model-a',effort:'high'})}>Select high</button><button onClick={() => onChange({providerId:'claude-code',model:'model-b',effort:'low'})}>Select provider</button></>,
}));
beforeEach(() => { mocks.call.mockClear(); mocks.refresh.mockClear(); mocks.state = { data: { providerId:'codex',model:'model-a',effort:'low',permissionMode:'full',environmentId:'env' } }; });
afterEach(cleanup);
it('edits and saves coordinator effort using the displayed native choice', async () => {
  const dirty = vi.fn(); render(<CoordinatorSettings projectId="proj_test" onDirty={dirty} />);
  expect(screen.getByText(/model-a/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.click(screen.getByRole('button', { name: 'Select high' })); expect(dirty).toHaveBeenCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mocks.call).toHaveBeenCalledWith('setCoordinatorExecution', expect.objectContaining({ projectId:'proj_test', model:'model-a', effort:'high', base: expect.objectContaining({effort:'low'}) })));
  await waitFor(() => expect(dirty).toHaveBeenCalledWith(false));
});
it('disables saving and retains the draft if the native selection changes', () => {
  const {rerender} = render(<CoordinatorSettings projectId="proj_test" onDirty={() => {}} />);
  fireEvent.click(screen.getByRole('button', {name:'Edit'})); fireEvent.click(screen.getByRole('button', {name:'Select high'}));
  mocks.state.data = {...mocks.state.data, effort:'medium'}; rerender(<CoordinatorSettings projectId="proj_test" onDirty={() => {}} />);
  expect(screen.getByRole('alert').textContent).toContain('changed'); expect((screen.getByRole('button',{name:'Save'}) as HTMLButtonElement).disabled).toBe(true);
});
it('does not show a stale choice when native readback is unavailable', () => {
  mocks.state = {error:'Project chat unavailable'}; render(<CoordinatorSettings projectId="proj_test" onDirty={() => {}} />);
  expect(screen.getByRole('alert').textContent).toContain('Project chat unavailable'); expect(screen.queryByRole('button',{name:'Edit'})).toBeNull();
});
it('directs provider changes to replacement without writing', async () => {
  render(<CoordinatorSettings projectId="proj_test" onDirty={() => {}} />); fireEvent.click(screen.getByRole('button',{name:'Edit'}));
  fireEvent.click(screen.getByRole('button',{name:'Select provider'})); fireEvent.click(screen.getByRole('button',{name:'Save'}));
  await waitFor(()=>expect(screen.getByRole('alert').textContent).toContain('Replace Project chat')); expect(mocks.call).not.toHaveBeenCalled();
});

const readyProject = {id:'proj_test',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord'} as any;
it('offers replacement for a ready coordinator', () => {
  const replace=vi.fn(); render(<CoordinatorSettings projectId="proj_test" onDirty={()=>{}} project={readyProject} onReplace={replace}/>);
  fireEvent.click(screen.getByRole('button',{name:'Replace Project chat…'})); expect(replace).toHaveBeenCalledOnce();
});
it.each([{enabled:false,coordinatorStatus:'ready'}, {enabled:true,coordinatorStatus:'missing'}])('hides replacement when unavailable: %o', (state) => {
  render(<CoordinatorSettings projectId="proj_test" onDirty={()=>{}} project={{...readyProject,...state}} onReplace={()=>{}}/>);
  expect(screen.queryByRole('button',{name:'Replace Project chat…'})).toBeNull();
});
