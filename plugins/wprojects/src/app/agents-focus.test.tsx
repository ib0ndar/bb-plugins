// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { requestAgentsFocus, requestAgentsPanel, useAgentsPanelOpen, useAgentsFocus } from './agents-focus';
afterEach(cleanup);
function Panel({id = 'coord'}: {id?: string}) {
  const ref = useRef<HTMLHeadingElement>(null);
  useAgentsFocus(ref, id);
  return <h2 ref={ref} tabIndex={-1}>Threads</h2>;
}
it('does not focus on mount without a request', () => { render(<Panel/>); expect(document.activeElement).toBe(document.body); });
it('consumes a request before mount once and scopes it to the coordinator', async () => {
  requestAgentsFocus('coord');
  const other = render(<Panel id="other"/>); expect(document.activeElement).toBe(document.body); other.unmount();
  const first = render(<Panel/>); await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole('heading'))); first.unmount();
  render(<Panel/>); expect(document.activeElement).toBe(document.body);
});
it('focuses on every explicit request after mount', async () => {
  render(<Panel/>); act(() => requestAgentsFocus('coord')); await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole('heading')));
  (document.activeElement as HTMLElement).blur(); act(() => requestAgentsFocus('coord')); await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole('heading')));
});

it.each(['focus','open'])('expires an unconsumed %s request in two seconds', kind => {
  vi.useFakeTimers();
  try {
    if(kind==='focus')requestAgentsFocus('coord');else requestAgentsPanel('coord');
    vi.advanceTimersByTime(2001);
    const open=vi.fn(()=>true);
    function Header(){useAgentsPanelOpen('coord',open);return null;}
    render(<><Panel/><Header/></>);
    expect(document.activeElement).toBe(document.body);expect(open).not.toHaveBeenCalled();
  } finally {vi.useRealTimers();}
});

it('retries a coordinator surface until the host accepts its tab', async () => {
  const open=vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  function Header(){useAgentsPanelOpen('coord',open);return null;}
  render(<Header/>);act(()=>requestAgentsPanel('coord'));
  await waitFor(()=>expect(open).toHaveBeenCalledTimes(2));
});


it('hands a board request to the target conversation, never the source header', async () => {
  const source=vi.fn(()=>true),target=vi.fn(()=>true);
  function Header({id,open}:{id:string;open:()=>boolean}){useAgentsPanelOpen('coord',open,id);return null;}
  const first=render(<Header id="source" open={source}/>);
  act(()=>requestAgentsPanel('coord','target'));
  expect(source).not.toHaveBeenCalled();first.unmount();
  const next=render(<Header id="target" open={target}/>);
  await waitFor(()=>expect(target).toHaveBeenCalledTimes(1));next.unmount();
  render(<Header id="target" open={target}/>);expect(target).toHaveBeenCalledTimes(1);
});
