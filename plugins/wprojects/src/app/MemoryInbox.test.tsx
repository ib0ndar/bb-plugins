// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const test = vi.hoisted(() => ({ open: vi.fn(), native:vi.fn(), memoryText:'- [Autonomy](a.md) — after go\n', refresh: vi.fn(), inbox: { data: undefined as any, error: undefined as any } }));
vi.mock('./adapter', () => ({ useAdapter: () => ({ useOpenThread: () => test.open }) }));
vi.mock('../bb-adapter-app', () => ({
  useNativeChatOpen:()=>({project:test.native}),
  useShellData: (method: string, input: { topic?: string }) => method === 'memoryInbox' ? { ...test.inbox, refresh: test.refresh } :
    { data: { text: input.topic ? 'Note body' : test.memoryText }, refresh: vi.fn() },
}));
import { Memory } from './Memory';
afterEach(() => { cleanup(); vi.clearAllMocks(); test.inbox = { data: undefined, error: undefined }; });

const entry = (over: object = {}) => ({ threadId: 'thr_a', file: 'f.md', at: Date.now() - 5 * 60_000, text: 'Briefs must name the work dir.\nSecond line of detail.', title: 'Routing review', ...over });

it('shows no inbox section when nothing is pending', () => {
  test.inbox.data = { total: 0, entries: [] };
  render(<Memory projectId="proj_a" coordinatorId="thr_c"/>);
  expect(screen.queryByText(/Inbox/)).toBeNull();
  expect(screen.getByRole('button', { name: /Autonomy/ })).toBeTruthy();
});
it('lists proposals above the notes, opens the full text, and links the sender thread', () => {
  test.inbox.data = { total: 1, entries: [entry()] };
  render(<Memory projectId="proj_a" coordinatorId="thr_c"/>);
  expect(screen.getByText('Inbox · 1')).toBeTruthy();
  expect(screen.getByText('Proposed by tasks. Project chat accepts or drops them.')).toBeTruthy();
  expect(screen.getByText('Briefs must name the work dir.')).toBeTruthy();
  fireEvent.click(screen.getByText('Briefs must name the work dir.'));
  expect(screen.getByRole('heading', { name: 'Proposed memory' })).toBeTruthy();
  expect(screen.getByText(/Second line of detail\./)).toBeTruthy();
  const links = screen.getAllByRole('button', { name: 'Routing review' });
  fireEvent.click(links[links.length - 1]!);
  expect(test.open).toHaveBeenCalledWith('thr_a');
  fireEvent.click(screen.getByRole('button', { name: /Autonomy/ }));
  expect(screen.queryByRole('heading', { name: 'Proposed memory' })).toBeNull();
});
it('says so when the inbox cannot be read, keeps the notes, and retries', () => {
  test.inbox.error = new Error('x');
  render(<Memory projectId="proj_a" coordinatorId="thr_c"/>);
  expect(screen.getByText(/Could not read the inbox\./)).toBeTruthy();
  expect(screen.getByRole('button', { name: /Autonomy/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(test.refresh).toHaveBeenCalled();
});

it('shows one empty block and opens Project chat through its native opener',()=>{
 test.memoryText='';test.inbox.data={total:0,entries:[]};
 const {container}=render(<Memory projectId="proj_a" coordinatorId="thr_c"/>);
 expect(screen.getAllByText('No notes yet.')).toHaveLength(1);
 expect(container.querySelector('.wp-memory-panes')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Project chat'}));
 expect(test.native).toHaveBeenCalledWith('proj_a','thr_c');
});
