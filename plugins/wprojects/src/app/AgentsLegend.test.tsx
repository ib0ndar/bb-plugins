// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AgentsLegend } from './AgentsLegend';
import { uiStore } from './store';
afterEach(cleanup); beforeEach(() => uiStore.reset());
it('starts closed and reveals six states and modifiers without tooltips', () => {
  const {container} = render(<AgentsLegend coordinatorId="coord"/>);
  const toggle = screen.getByRole('button'); expect(toggle.getAttribute('aria-expanded')).toBe('false');
  toggle.focus(); fireEvent.click(toggle); expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelectorAll('dt')).toHaveLength(6);
  for(const word of ['Waiting for you','Error','In progress','Idle','Waiting','Resolved']) expect(screen.getByText(word)).toBeTruthy();
  expect(screen.getByText(/Bold title/)).toBeTruthy(); expect(screen.getByText(/^earlier:/)).toBeTruthy();
  expect(screen.queryByText(/running limit/)).toBeNull(); expect(container.querySelector('[title]')).toBeNull();
});
it('retains disclosure only in session and displays a configured cap including zero', () => {
  const view = render(<AgentsLegend coordinatorId="coord" running={{used:0,cap:0}}/>);
  fireEvent.click(screen.getByRole('button')); expect(screen.getByText(/0 of 0 occupied task slots/)).toBeTruthy(); view.unmount();
  render(<AgentsLegend coordinatorId="coord"/>); expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('true');
});
