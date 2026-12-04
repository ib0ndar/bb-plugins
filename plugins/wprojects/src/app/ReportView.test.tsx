// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReportView } from './ReportView';

afterEach(cleanup);

describe('report view', () => {
  it('shows the selected turn and a cut warning after loading', async () => {
    const load = vi.fn().mockResolvedValue({text:'Earlier result', truncated:true});
    render(<ReportView threadId="thr_a" turn={12} load={load} onClose={() => {}} onOpenThread={() => {}} />);
    expect(await screen.findByText('Earlier result')).toBeTruthy();
    expect(screen.getByText('Report truncated')).toBeTruthy();
    expect(load).toHaveBeenCalledWith('thr_a',12);
  });
  it('does not display an older request after selection changes', async () => {
    let resolveFirst!: (value: {text:string;truncated:boolean}) => void;
    const load = vi.fn().mockImplementationOnce(() => new Promise(resolve => {resolveFirst=resolve;})).mockResolvedValueOnce({text:'Second',truncated:false});
    const props = {load,onClose:()=>{},onOpenThread:()=>{}};
    const view = render(<ReportView {...props} threadId="thr_a" turn={1} />);
    view.rerender(<ReportView {...props} threadId="thr_a" turn={2} />);
    expect(await screen.findByText('Second')).toBeTruthy();
    resolveFirst({text:'First',truncated:false});
    await waitFor(() => expect(screen.queryByText('First')).toBeNull());
  });
  it('offers retry after a retrieval error and reports missing history', async () => {
    const load = vi.fn().mockRejectedValueOnce(Error('failed')).mockResolvedValueOnce(null);
    render(<ReportView threadId="thr_a" turn={12} load={load} onClose={() => {}} onOpenThread={() => {}} />);
    expect(await screen.findByText('Could not load report. Try again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'Retry'}));
    expect(await screen.findByText('Report unavailable')).toBeTruthy();
  });
});
