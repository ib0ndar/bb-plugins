// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { StatusMark } from './StatusMark';
afterEach(cleanup);
it.each([['needsYou','Waiting for you'],['failed','Error'],['working','In progress'],['ready','Idle'],['waiting','Waiting'],['resolved','Resolved']] as const)('%s has a named, distinct mark',(state,name)=>{render(<StatusMark state={state}/>);expect(screen.getByRole('img',{name}).getAttribute('data-state')).toBe(state);expect(screen.getByRole('img').hasAttribute('title')).toBe(false);});
it('unknown state draws no invented mark',()=>{render(<StatusMark state="unknown"/>);expect(screen.queryByRole('img')).toBeNull();});

it('uses the picked ring family with a different cue for every state',()=>{
 const {container,rerender}=render(<StatusMark state="working"/>);
 expect(container.querySelector('circle')?.getAttribute('opacity')).toBe('0.25');
 expect(container.querySelector('path')?.getAttribute('d')).toBe('M8 1.5a6.5 6.5 0 0 1 6.5 6.5');
 rerender(<StatusMark state="needsYou"/>);expect(container.querySelectorAll('circle')).toHaveLength(2);
 rerender(<StatusMark state="ready"/>);expect(container.querySelector('path')).toBeNull();
 rerender(<StatusMark state="waiting"/>);expect(container.querySelector('circle')?.getAttribute('stroke-dasharray')).toBe('2 2.2');
 rerender(<StatusMark state="resolved"/>);expect(container.querySelector('circle')?.getAttribute('opacity')).toBe('0.5');expect(container.querySelector('path')).toBeTruthy();
});
