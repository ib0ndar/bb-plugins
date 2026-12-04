// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pollWhileVisible } from "./poll";

let state: DocumentVisibilityState = "visible";
const setVisibility = (v: DocumentVisibilityState) => { state = v; document.dispatchEvent(new Event("visibilitychange")); };
beforeEach(() => { state = "visible"; vi.useFakeTimers(); Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state }); });
afterEach(() => { vi.useRealTimers(); });

it("ticks while visible, skips while hidden, catches up once on return and stops on cleanup", () => {
  const run = vi.fn();
  const stop = pollWhileVisible(run, 1000);
  vi.advanceTimersByTime(3000); expect(run).toHaveBeenCalledTimes(3);
  setVisibility("hidden");
  vi.advanceTimersByTime(10_000); expect(run).toHaveBeenCalledTimes(3);
  setVisibility("visible"); expect(run).toHaveBeenCalledTimes(4);
  setVisibility("hidden"); setVisibility("visible"); expect(run).toHaveBeenCalledTimes(4); // nothing was skipped
  stop();
  vi.advanceTimersByTime(5000); expect(run).toHaveBeenCalledTimes(4);
});

it("treats prerender as visible", () => {
  const run = vi.fn(); const stop = pollWhileVisible(run, 1000);
  state = "prerender" as DocumentVisibilityState; vi.advanceTimersByTime(1000);
  expect(run).toHaveBeenCalledTimes(1); stop();
});

it('defers visible reads past paint, cancels unmounted work, and pauses idle work while hidden',async()=>{
  const {afterPaint,whenIdle}=await import('./poll');
  const run=vi.fn();const stop=afterPaint(run);
  vi.advanceTimersToNextFrame();expect(run).not.toHaveBeenCalled();
  stop();vi.advanceTimersByTime(500);expect(run).not.toHaveBeenCalled();
  setVisibility('hidden');const idle=whenIdle(run);vi.advanceTimersByTime(500);expect(run).not.toHaveBeenCalled();
  setVisibility('visible');vi.advanceTimersByTime(300);expect(run).toHaveBeenCalledTimes(1);
  idle();
});
