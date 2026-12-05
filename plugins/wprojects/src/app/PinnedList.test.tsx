// @vitest-environment jsdom
// The pinned row itself is the drag surface: mouse and pen move at 5 px, a finger only after a
// long press, and controls that own their click stay untouched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { PinnedList, type PinEntry } from "./PinnedList";

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  isPrimary: boolean;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
    this.pointerType = init.pointerType ?? "mouse";
  }
}

beforeEach(() => {
  if (!("PointerEvent" in window)) Object.defineProperty(window, "PointerEvent", { configurable: true, value: TestPointerEvent });
});
afterEach(async () => {
  // A finished drag removes its click swallow on a zero timer; let it run before the next test.
  if (vi.isFakeTimers()) {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  cleanup();
  vi.restoreAllMocks();
});

const twoRows = (): PinEntry[] => [
  { key: "one", label: "One", node: <button type="button">Row one</button> },
  { key: "two", label: "Two", node: <button type="button">Row two</button> },
];

const mount = (entries: PinEntry[] = twoRows()) => {
  const view = render(<PinnedList entries={entries} onReorder={() => {}} />);
  const list = () => view.container.querySelector(".wp-pin-list") as HTMLElement;
  const row = (key: string) => view.container.querySelector(`[data-pin-key="${key}"]`) as HTMLElement;
  const dragging = () => list().classList.contains("wp-pin-list-dragging");
  return { view, list, row, dragging };
};

const down = (target: Element, init: PointerEventInit = {}) => fireEvent.pointerDown(target, { button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 10, clientY: 10, ...init });
const move = (init: PointerEventInit = {}) => fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 10, clientY: 10, ...init });
const up = (init: PointerEventInit = {}) => fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 10, clientY: 10, ...init });

describe("dragging a pinned row", () => {
  it("starts a drag from a press anywhere on the row once it moves 5 px", () => {
    const pins = mount();
    down(pins.row("one"));
    move({ clientY: 13 });
    expect(pins.dragging()).toBe(false);
    move({ clientY: 16 });
    expect(pins.dragging()).toBe(true);
    expect(pins.row("one").classList.contains("wp-pin-source")).toBe(true);
    up({ clientY: 16 });
  });

  it("leaves the click of a press without movement alone", () => {
    const onClick = vi.fn();
    const pins = mount([{ key: "one", label: "One", node: <button type="button" onClick={onClick}>Row one</button> }]);
    down(pins.row("one"));
    up();
    fireEvent.click(screen.getByRole("button", { name: "Row one" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(pins.dragging()).toBe(false);
  });

  it("clones the visible row into the drag plate, not the notices beside it", () => {
    const pins = mount([{
      key: "one",
      label: "One",
      node: <div className="wp-project-row"><div className="wp-row"><button type="button">Row one</button></div><div data-pin-no-drag><button type="button">Notice retry</button></div></div>,
    }]);
    down(pins.row("one"));
    move({ clientY: 16 });
    const plate = pins.view.container.querySelector(".wp-pin-plate") as HTMLElement;
    expect(plate.style.display).toBe("block");
    expect(plate.querySelector(".wp-row")).not.toBeNull();
    expect(plate.textContent).toBe("Row one");
    up({ clientY: 16 });
  });

  it("does not start a drag from a control marked data-pin-no-drag", () => {
    const pins = mount([{
      key: "one",
      label: "One",
      node: <div><button type="button">Row one</button><button type="button" data-pin-no-drag>Row menu</button></div>,
    }]);
    down(screen.getByRole("button", { name: "Row menu" }));
    move({ clientY: 30 });
    expect(pins.dragging()).toBe(false);
    up({ clientY: 30 });
    down(pins.row("one"));
    move({ clientY: 20 });
    expect(pins.dragging()).toBe(true);
    up({ clientY: 20 });
  });

  it("waits for a 350 ms touch long press before a finger drag starts", () => {
    vi.useFakeTimers();
    const pins = mount();
    const touch = { pointerId: 7, pointerType: "touch" };
    down(pins.row("one"), touch);
    act(() => vi.advanceTimersByTime(349));
    expect(pins.dragging()).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(pins.dragging()).toBe(true);
    up(touch);
    expect(pins.dragging()).toBe(false);
  });

  it("cancels the touch long press as soon as the finger moves past the scroll slop", () => {
    vi.useFakeTimers();
    const pins = mount();
    const touch = { pointerId: 7, pointerType: "touch" };
    down(pins.row("one"), touch);
    move({ ...touch, clientY: 19 });
    act(() => vi.advanceTimersByTime(500));
    expect(pins.dragging()).toBe(false);
    expect(pins.row("one").classList.contains("wp-pin-source")).toBe(false);
    up({ ...touch, clientY: 19 });
  });
});
