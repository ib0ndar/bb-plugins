// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LONG_PRESS_MS, useLongPress } from './long-press';

function Row({ open, click }: { open: () => void; click: () => void }) {
  const press = useLongPress(open);
  return <button {...press} onClick={click}>Row</button>;
}

// jsdom has no PointerEvent; without it pointerType, pointerId and coordinates are dropped.
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number; pointerType: string; isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0; this.pointerType = init.pointerType ?? ''; this.isPrimary = init.isPrimary ?? true;
    }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventPolyfill;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('useLongPress', () => {
  it('opens on a touch hold and swallows the tap that ends it', () => {
    vi.useFakeTimers();
    const open = vi.fn(), click = vi.fn();
    render(<Row open={open} click={click}/>);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(row, { pointerType: 'touch', pointerId: 1 });
    fireEvent.click(row);
    expect(click).not.toHaveBeenCalled();
  });

  it('keeps a short tap a tap', () => {
    vi.useFakeTimers();
    const open = vi.fn(), click = vi.fn();
    render(<Row open={open} click={click}/>);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true, pointerId: 1 });
    vi.advanceTimersByTime(LONG_PRESS_MS / 2);
    fireEvent.pointerUp(row, { pointerType: 'touch', pointerId: 1 });
    fireEvent.click(row);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(open).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('cancels when the finger scrolls', () => {
    vi.useFakeTimers();
    const open = vi.fn();
    render(<Row open={open} click={vi.fn()}/>);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(row, { pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 40 });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores a mouse hold but opens on right-click, once per press', () => {
    vi.useFakeTimers();
    const open = vi.fn(), click = vi.fn();
    render(<Row open={open} click={click}/>);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerDown(row, { pointerType: 'mouse', isPrimary: true, pointerId: 1 });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(open).not.toHaveBeenCalled();
    fireEvent.contextMenu(row);
    fireEvent.contextMenu(row);
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(row, { pointerType: 'mouse', isPrimary: true, pointerId: 1 });
    fireEvent.click(row);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('leaves a touch hold inside a touch-drag row to the drag', () => {
    vi.useFakeTimers();
    const open = vi.fn(), click = vi.fn();
    render(<div data-touch-drag><Row open={open} click={click}/></div>);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerDown(row, { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    fireEvent.contextMenu(row);
    expect(open).not.toHaveBeenCalled();
    fireEvent.pointerDown(row, { pointerType: 'mouse', isPrimary: true, pointerId: 2 });
    fireEvent.contextMenu(row);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
