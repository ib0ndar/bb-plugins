// Page-visibility helpers: a hidden tab or minimised window stops polling and catches up once on return. SDK-free.
/**
 * The one recovery interval of display reads that already refresh on the state signal (gates, identities, header, chat marks,
 * details). The server publishes the signal on every change it makes, so the timer only bounds a missed signal.
 */
export const BACKSTOP_POLL_MS = 120_000;
export const pageHidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

/** Runs `listener` whenever the page becomes visible again. */
export function onVisible(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const handler = () => { if (!pageHidden()) listener(); };
  document.addEventListener("visibilitychange", handler);
  return () => document.removeEventListener("visibilitychange", handler);
}

/** `setInterval(run, everyMs)` that skips ticks while the page is hidden and runs once when it returns. */
export function pollWhileVisible(run: () => void, everyMs: number): () => void {
  let skipped = false;
  const timer = setInterval(() => { if (pageHidden()) skipped = true; else run(); }, everyMs);
  const stop = onVisible(() => { if (skipped) { skipped = false; run(); } });
  return () => { clearInterval(timer); stop(); };
}

/** Two frames let the browser paint known content before visible reads begin. */
export function afterPaint(run: () => void): () => void {
  let second = 0;
  const first = requestAnimationFrame(() => { second = requestAnimationFrame(run); });
  return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
}

/** Background reads wait for idle, and do not start in a hidden page. */
export function whenIdle(run: () => void): () => void {
  let cancel = () => {};
  let complete=false;
  const invoke=()=>{if(!complete && !pageHidden()){complete=true;run();}};
  const schedule = () => {
    cancel();
    if (complete || pageHidden()) return;
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(invoke,{timeout:1500});
      cancel = () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(invoke, 250);
      cancel = () => clearTimeout(id);
    }
  };
  const stop = onVisible(schedule);
  const paint=afterPaint(schedule);
  return () => { paint(); cancel(); stop(); };
}
