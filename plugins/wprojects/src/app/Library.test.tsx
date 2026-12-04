// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const test = vi.hoisted(() => ({ open: vi.fn(), refreshList: vi.fn(), refreshFile: vi.fn(), list: {} as any, file: {} as any, calls: [] as any[] }));
vi.mock('./adapter', () => ({ useAdapter: () => ({ useOpenThread: () => test.open }) }));
vi.mock('./hooks', () => ({ useNow: () => 1_000_000_000_000 }));
vi.mock('../bb-adapter-app', () => ({
  useShellData: (method: string, input: unknown) => { test.calls.push([method, input]); return method === 'libraryList' ? { ...test.list, refresh: test.refreshList } : { ...test.file, refresh: test.refreshFile }; },
}));
import { Library } from './Library';

const NOW = 1_000_000_000_000;
const file = (over: Record<string, unknown> = {}) => ({ path: 'screens.md', name: 'screens.md', absolutePath: '/s/thr_a/screens.md', size: 4096, modifiedAt: NOW - 120_000, threadId: 'thr_a', threadTitle: 'Apply stage 8', role: 'direction', folder: null, ...over });
const group = (over: Record<string, unknown> = {}) => ({ id: 'thread:thr_a', kind: 'direction', title: 'Stage 8', threadId: 'thr_a', hidden: 0, moreExact: true, files: [file()], ...over });
beforeEach(() => { test.list = { data: { threadFiles: 'available', groups: [group()] } }; test.file = { data: { kind: 'text', text: '# hello', size: 7 } }; test.calls = []; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('shows loading, then the list error with Retry', () => {
  test.list = {}; const view = render(<Library projectId="proj_a"/>);
  expect(screen.getByRole('status').textContent).toBe('Loading...');
  test.list = { error: new Error('x') }; view.rerender(<Library projectId="proj_a"/>);
  fireEvent.click(screen.getByText('Retry')); expect(test.refreshList).toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('Could not load the Library.');
});
it('shows the empty state', () => {
  test.list = { data: { threadFiles: 'available', groups: [] } }; render(<Library projectId="proj_a"/>);
  expect(screen.getByText(/No files yet/)).toBeTruthy();
});
it('opens the first group only and names each file by role and thread', () => {
  test.list = { data: { threadFiles: 'available', groups: [group(), group({ id: 'thread:thr_b', title: 'Rotation', files: [file({ name: 'handoff.md', path: 'handoff.md', threadId: 'thr_b' })] })] } };
  render(<Library projectId="proj_a"/>);
  expect(screen.getByText('screens.md')).toBeTruthy(); expect(screen.getByText('Task · Apply stage 8')).toBeTruthy();
  expect(screen.queryByText('handoff.md')).toBeNull();
  expect(screen.getByText('4 KB · 2m')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Rotation/ })); expect(screen.getByText('handoff.md')).toBeTruthy();
});
it('truncates long names visually and keeps the full path in the title', () => {
  const name = 'a-very-long-file-name-that-keeps-going-and-going-and-going.md';
  test.list = { data: { threadFiles: 'available', groups: [group({ title: 'T'.repeat(200), files: [file({ name, path: `deep/${name}` })] })] } }; render(<Library projectId="proj_a"/>);
  expect(screen.getByText(name).getAttribute('title')).toBe(`deep/${name}`);
});
it('closes the preview on Escape', () => {
  render(<Library projectId="proj_a" coordinatorId="thr_c"/>);
  fireEvent.click(screen.getByRole('button', { name: /screens\.md/ })); expect(screen.getByText('# hello')).toBeTruthy();
  fireEvent.keyDown(screen.getByText('Copy path'), { key: 'Escape' }); expect(screen.queryByText('# hello')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: /screens\.md/ }));
});
it('previews text under the row and requests the right file', () => {
  render(<Library projectId="proj_a" coordinatorId="thr_c"/>);
  fireEvent.click(screen.getByRole('button', { name: /screens\.md/ }));
  expect(screen.getByText('# hello')).toBeTruthy();
  expect(test.calls.at(-1)).toEqual(['libraryFile', { projectId: 'proj_a', threadId: 'thr_a', path: 'screens.md' }]);
  fireEvent.click(screen.getByRole('button', { name: /screens\.md/ })); expect(screen.queryByText('# hello')).toBeNull();
});
it('shows an image through img, too-large and unsupported messages', () => {
  const view = render(<Library projectId="proj_a"/>); fireEvent.click(screen.getByRole('button', { name: /screens\.md/ }));
  test.file = { data: { kind: 'image', mime: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,AAAA', size: 4 } }; view.rerender(<Library projectId="proj_a"/>);
  expect(screen.getByRole('img').getAttribute('src')).toBe('data:image/svg+xml;base64,AAAA');
  test.file = { data: { kind: 'none', reason: 'too-large', size: 3_100_000 } }; view.rerender(<Library projectId="proj_a"/>);
  expect(screen.getByText('This file is too large to preview (3.0 MB).')).toBeTruthy(); expect(screen.getByText('Copy path')).toBeTruthy();
  test.file = { data: { kind: 'none', reason: 'unsupported', size: 2 } }; view.rerender(<Library projectId="proj_a"/>);
  expect(screen.getByText('No preview for this file type.')).toBeTruthy();
});
it('shows a read error with Retry and a loading line', () => {
  const view = render(<Library projectId="proj_a"/>); fireEvent.click(screen.getByRole('button', { name: /screens\.md/ }));
  test.file = {}; view.rerender(<Library projectId="proj_a"/>); expect(screen.getByRole('status').textContent).toBe('Loading...');
  test.file = { error: new Error('x') }; view.rerender(<Library projectId="proj_a"/>);
  expect(screen.getByRole('alert').textContent).toContain('Could not read screens.md.'); fireEvent.click(screen.getByText('Retry')); expect(test.refreshFile).toHaveBeenCalled();
});
it('opens the thread and copies the absolute path; brain files offer Copy path only', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined); Object.assign(navigator, { clipboard: { writeText } });
  const view = render(<Library projectId="proj_a" coordinatorId="thr_c"/>); fireEvent.click(screen.getByRole('button', { name: /screens\.md/ }));
  fireEvent.click(screen.getByText('Open task')); expect(test.open).toHaveBeenCalledWith('thr_a');
  fireEvent.click(screen.getByText('Copy path')); expect(writeText).toHaveBeenCalledWith('/s/thr_a/screens.md'); expect(await screen.findByText('Copied')).toBeTruthy();
  test.list = { data: { threadFiles: 'available', groups: [group({ id: 'brain', kind: 'brain', title: 'Project brain', threadId: null, files: [file({ threadId: null, threadTitle: null, role: 'brain', folder: 'briefs', name: 'b.md', path: 'b.md' })] })] } };
  view.unmount(); render(<Library projectId="proj_a" coordinatorId="thr_c"/>); fireEvent.click(screen.getByRole('button', { name: /b\.md/ }));
  expect(screen.queryByText('Open task')).toBeNull(); expect(screen.getByText('Copy path')).toBeTruthy(); expect(screen.getByText('briefs/')).toBeTruthy();
  expect(test.calls.at(-1)).toEqual(['libraryFile', { projectId: 'proj_a', folder: 'briefs', path: 'b.md' }]);
});
it('says when copying fails', async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('no')) } });
  render(<Library projectId="proj_a"/>); fireEvent.click(screen.getByRole('button', { name: /screens\.md/ })); fireEvent.click(screen.getByText('Copy path'));
  expect((await screen.findByText('Could not copy the path.'))).toBeTruthy();
});
it('notes files beyond the cap, with and without an exact count', () => {
  test.list = { data: { threadFiles: 'available', groups: [group({ hidden: 150 })] } }; const view = render(<Library projectId="proj_a"/>);
  expect(screen.getByText('150 more files are not shown.')).toBeTruthy();
  test.list = { data: { threadFiles: 'available', groups: [group({ hidden: 1, moreExact: false })] } }; view.rerender(<Library projectId="proj_a"/>);
  expect(screen.getByText('More files are not shown.')).toBeTruthy();
});
it('shows the unavailable notice with only the brain group', () => {
  test.list = { data: { threadFiles: 'unavailable', groups: [group({ id: 'brain', kind: 'brain', title: 'Project brain', threadId: null, files: [file({ threadId: null, role: 'brain', folder: 'handoff', name: 'h.md', path: 'h.md' })] })] } };
  render(<Library projectId="proj_a"/>);
  expect(screen.getByText('Task files are unavailable on this bb version.')).toBeTruthy(); expect(screen.getByText('h.md')).toBeTruthy();
});
it('shows only the notice when thread files are unavailable and there is no brain file', () => {
  test.list = { data: { threadFiles: 'unavailable', groups: [] } }; render(<Library projectId="proj_a"/>);
  expect(screen.getByText('Task files are unavailable on this bb version.')).toBeTruthy(); expect(screen.queryByText(/No files yet/)).toBeNull();
});
it('labels the chat and brain groups from the app copy, not the server title, and collapses a group', () => {
  test.list = { data: { threadFiles: 'available', groups: [group({ id: 'c', kind: 'chat', title: 'Acme', threadId: 'thr_c', files: [file({ name: 'c.md', path: 'c.md', role: 'chat' })] }), group({ id: 'brain', kind: 'brain', title: 'x', threadId: null, files: [file({ threadId: null, threadTitle: null, role: 'brain', folder: 'briefs', name: 'b.md', path: 'b.md' })] })] } };
  render(<Library projectId="proj_a"/>);
  expect(screen.getByRole('button', { name: /^Project chat \d+ file/ })).toBeTruthy(); expect(screen.getByRole('button', { name: /^Project brain \d+ file/ })).toBeTruthy(); expect(screen.queryByText('Acme')).toBeNull();
  expect(screen.getByText('c.md')).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: /^Project chat \d+ file/ })); expect(screen.queryByText('c.md')).toBeNull();
});
