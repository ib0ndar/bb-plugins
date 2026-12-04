// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {ActionError,ListSkeleton,ReadError,ListState} from './ListState';
afterEach(cleanup);
it('keeps RPC details collapsed and provides a retry button',()=>{
 const retry=vi.fn();const {container}=render(<ReadError details="RPC 500 internal failure" retry={retry}/>);
 expect(container.querySelector('details')!.open).toBe(false);
 expect(screen.getByText('RPC 500 internal failure').closest('details')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Try again'}));expect(retry).toHaveBeenCalledOnce();
});
it('loads with final row placeholders and an accessible name',()=>{
 const {container}=render(<ListSkeleton label="Loading projects"/>);
 expect(screen.getByRole('status',{name:'Loading projects'})).toBeTruthy();expect(container.querySelectorAll('.wp-skeleton-row')).toHaveLength(3);
});
it('gives an empty list one next action',()=>{
 const run=vi.fn();render(<ListState what="No profiles yet." next="Add a profile to choose how agents run." action={{label:'Add profile',run}}/>);
 expect(screen.getAllByRole('button')).toHaveLength(1);fireEvent.click(screen.getByRole('button'));expect(run).toHaveBeenCalledOnce();
});

it('shows action failures immediately without retry or reload',()=>{
 const {container}=render(<ActionError message="The name is already taken."/>);
 expect(screen.getByRole('alert').textContent).toBe('The name is already taken.');
 expect(container.querySelector('details')).toBeNull();expect(screen.queryByRole('button')).toBeNull();
});

it('ShellNotice treats an error without retry as an action failure',async()=>{
 const {ShellNotice}=await import('./shell-shared');render(<ShellNotice error="Save refused: profile changed."/>);
 expect(screen.getByRole('alert').textContent).toBe('Save refused: profile changed.');
 expect(screen.queryByRole('button')).toBeNull();
});
