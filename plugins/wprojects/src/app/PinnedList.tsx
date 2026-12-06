import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

export type PinEntry = { key: string; label: string; node: ReactNode };

/** Movement before a press on the row becomes a mouse or pen drag, in CSS pixels. */
const DRAG_THRESHOLD = 5;
/** A finger must hold still this long before it can drag; a shorter hold stays a tap or a scroll. */
const TOUCH_LONG_PRESS_MS = 350;
/** Finger movement that cancels the long press and hands the gesture to the sidebar scroller. */
const TOUCH_SCROLL_SLOP = 8;

/** Where the dragged row lands among the other rows: how many of their midpoints lie above `y`. */
export function insertionIndex(mids: readonly number[], y: number): number {
  let index = 0;
  for (const mid of mids) if (y > mid) index++;
  return index;
}

/** Applies a new order of the visible keys to the full saved order: keys that are not
 * shown now (another page, unpinned for a while) keep their saved slots. */
export function mergePinOrder(saved: readonly string[], visible: readonly string[], next: readonly string[]): string[] {
  const shown = new Set(visible);
  const queue = [...next];
  const merged = [...new Set(saved)].map(key => shown.has(key) ? queue.shift()! : key);
  return [...merged, ...queue];
}

type Session = {
  pointerId: number;
  key: string;
  keys: readonly string[];
  startX: number; startY: number;
  x: number; y: number;
  active: boolean;
  /** Pointer position inside the plate, and the plate's fixed-position origin. */
  offsetX: number; offsetY: number; originX: number; originY: number;
  height: number;
  /** Midpoints of the other rows in list content coordinates, measured once at the start. */
  mids: number[];
  /** The insertion index the slot shows; the drop saves exactly this one. */
  index: number;
  frame: number;
  /** Touch sessions wait for a long press; mouse and pen sessions start at DRAG_THRESHOLD. */
  touch: boolean;
  timer: number;
  restoreFocus: HTMLElement | null;
  detach: () => void;
};

/** Pinned rows, reordered by dragging the row itself (pointer) or with Alt+Up/Down (keyboard). */
export function PinnedList({ entries, onReorder }: { entries: readonly PinEntry[]; onReorder: (keys: string[]) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const plate = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  const focusAfter = useRef<HTMLElement | null>(null);
  // Window listeners outlive the render that attached them; reorder through the latest callback.
  const reorder = useRef(onReorder);
  reorder.current = onReorder;
  const [preview, setPreview] = useState<{ key: string; index: number; step: number; row: number } | null>(null);
  const keys = entries.map(entry => entry.key);
  const keysId = keys.join('\n');

  // A reorder moves DOM nodes and a drag hides the source; keep focus on the row that had it.
  useLayoutEffect(() => {
    const element = focusAfter.current;
    if (!element) return;
    focusAfter.current = null;
    if (element.isConnected && document.activeElement !== element) element.focus({ preventScroll: true });
  });

  const rowOf = (key: string) => Array.from(list.current?.children ?? []).find(node => node.getAttribute('data-pin-key') === key) as HTMLElement | undefined;

  const finish = (commit: boolean) => {
    const s = session.current;
    if (!s) return;
    session.current = null;
    if (s.timer) clearTimeout(s.timer);
    s.detach();
    if (s.frame) cancelAnimationFrame(s.frame);
    try { list.current?.releasePointerCapture?.(s.pointerId); } catch { /* Not captured. */ }
    const layer = plate.current;
    if (layer) { layer.style.display = ''; layer.style.transform = ''; layer.replaceChildren(); }
    if (!s.active) return;
    // The click this gesture produces must not open the row under the pointer.
    const swallow = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };
    window.addEventListener('click', swallow, true);
    setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    focusAfter.current = s.restoreFocus;
    setPreview(null);
    if (!commit) return;
    const next = s.keys.filter(key => key !== s.key);
    next.splice(s.index, 0, s.key);
    if (next.some((key, i) => key !== s.keys[i])) reorder.current(next);
  };

  const indexAt = (s: Session) => {
    const container = list.current!;
    const center = s.y - s.offsetY + s.height / 2 - container.getBoundingClientRect().top + container.scrollTop;
    return insertionIndex(s.mids, center);
  };

  const paint = (s: Session) => {
    const layer = plate.current;
    if (layer) layer.style.transform = `translate3d(${s.x - s.offsetX - s.originX}px,${s.y - s.offsetY - s.originY}px,0)`;
    const index = indexAt(s);
    if (index === s.index) return;
    s.index = index;
    flushSync(() => setPreview(current => current && { ...current, index }));
  };

  const schedule = (s: Session) => {
    if (!s.frame) s.frame = requestAnimationFrame(() => { s.frame = 0; if (session.current === s) paint(s); });
  };

  const activate = (s: Session) => {
    const container = list.current, source = rowOf(s.key), layer = plate.current;
    // The visible row, not the wrapper or the notices and dialogs a project row can also render.
    const row = source?.querySelector<HTMLElement>(':scope > .wp-row, :scope > .wp-project-row > .wp-row') ?? source?.lastElementChild;
    if (!container || !source || !layer || !row) return false;
    const box = container.getBoundingClientRect();
    const rect = source.getBoundingClientRect();
    s.mids = s.keys.filter(key => key !== s.key).map(key => {
      const other = rowOf(key)!.getBoundingClientRect();
      return other.top - box.top + container.scrollTop + other.height / 2;
    });
    s.offsetX = s.startX - rect.left;
    s.offsetY = s.startY - rect.top;
    s.height = rect.height;
    const focused = document.activeElement;
    s.restoreFocus = focused instanceof HTMLElement && source.contains(focused) ? focused : null;
    const copy = row.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    layer.replaceChildren(copy);
    layer.style.width = `${rect.width}px`;
    layer.style.transform = 'none';
    layer.style.display = 'block';
    // A transformed ancestor would move the fixed origin; measure it instead of assuming (0, 0).
    const origin = layer.getBoundingClientRect();
    s.originX = origin.left;
    s.originY = origin.top;
    s.active = true;
    s.index = indexAt(s);
    // No setPointerCapture: gaining it costs a lostpointercapture on release, and Chrome fires
    // that before pointerup reaches the window, which cancelled the drop. Window listeners
    // already track the pointer for the whole gesture.
    const rowRect = row.getBoundingClientRect();
    flushSync(() => setPreview({ key: s.key, index: s.index, step: rect.height, row: rowRect.height || rect.height }));
    paint(s);
    return true;
  };

  const start = (key: string, event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary || session.current) return;
    // A control inside the row (menu, action button) owns the press and its click.
    if ((event.target as Element | null)?.closest('[data-pin-no-drag]')) return;
    const s: Session = {
      pointerId: event.pointerId, key, keys,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
      active: false, offsetX: 0, offsetY: 0, originX: 0, originY: 0, height: 0,
      mids: [], index: -1, frame: 0, touch: event.pointerType === 'touch', timer: 0, restoreFocus: null, detach: () => {},
    };
    // A touch press stays a tap or a scroll until the long press fires, so do not preventDefault here.
    if (s.touch) {
      s.timer = window.setTimeout(() => {
        s.timer = 0;
        if (session.current === s && !activate(s)) finish(false);
      }, TOUCH_LONG_PRESS_MS);
    }
    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== s.pointerId || session.current !== s) return;
      s.x = e.clientX; s.y = e.clientY;
      if (s.active) { schedule(s); return; }
      const distance = Math.hypot(s.x - s.startX, s.y - s.startY);
      if (s.touch) {
        if (distance > TOUCH_SCROLL_SLOP) { if (s.timer) clearTimeout(s.timer); s.timer = 0; finish(false); }
        return;
      }
      if (distance < DRAG_THRESHOLD) return;
      if (!activate(s)) finish(false);
    };
    const up = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== s.pointerId) return;
      if (s.timer) clearTimeout(s.timer);
      s.timer = 0;
      const box = list.current?.getBoundingClientRect();
      // The press starts on the row inside the list, so its own bounds are the whole drop area.
      const inside = !!box && e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
      finish(s.active && inside);
    };
    const cancel = (e: globalThis.PointerEvent) => { if (e.pointerId === s.pointerId) finish(false); };
    const escape = (e: globalThis.KeyboardEvent) => { if (e.key !== 'Escape') return; if (s.active) { e.preventDefault(); e.stopPropagation(); } finish(false); };
    const scroll = () => { if (s.active) schedule(s); };
    // A touch drag that outlived the long press keeps the finger for the row instead of scrolling.
    const hold = (e: TouchEvent) => { if (s.active) e.preventDefault(); };
    const menu = (e: Event) => { if (s.active) e.preventDefault(); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('scroll', scroll, { capture: true, passive: true });
    if (s.touch) {
      window.addEventListener('touchmove', hold, { passive: false });
      window.addEventListener('contextmenu', menu);
    }
    s.detach = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('scroll', scroll, { capture: true });
      window.removeEventListener('touchmove', hold);
      window.removeEventListener('contextmenu', menu);
    };
    session.current = s;
  };

  // A list that changed under the drag has stale geometry: cancel rather than guess.
  useEffect(() => { if (session.current && session.current.keys.join('\n') !== keysId) finish(false); }, [keysId]);
  useEffect(() => () => {
    const s = session.current;
    session.current = null;
    if (s) { if (s.timer) clearTimeout(s.timer); s.detach(); if (s.frame) cancelAnimationFrame(s.frame); }
  }, []);

  const nudge = (key: string, event: KeyboardEvent<HTMLDivElement>) => {
    if (!event.altKey || session.current) return;
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    const from = keys.indexOf(key), to = from + step;
    if (from < 0 || to < 0 || to >= keys.length) return;
    const next = [...keys];
    next.splice(from, 1);
    next.splice(to, 0, key);
    focusAfter.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    reorder.current(next);
  };

  const rest = preview ? keys.filter(key => key !== preview.key) : [];
  const slot = preview && <div key="wp-pin-slot" className="wp-pin-slot" aria-hidden="true" style={{ height: preview.step }}><div className="wp-pin-slot-box" style={{ height: preview.row }}/></div>;
  const rows: ReactNode[] = [];
  for (const entry of entries) {
    // Rows keep their DOM order; only the slot moves, so nothing under the pointer reflows twice.
    if (preview && rest[preview.index] === entry.key) rows.push(slot);
    rows.push(<div key={entry.key} data-pin-key={entry.key} data-touch-drag className={`wp-pin${preview?.key === entry.key ? ' wp-pin-source' : ''}`} onKeyDown={event => nudge(entry.key, event)} onPointerDown={event => start(entry.key, event)}>
      {entry.node}
    </div>);
  }
  if (preview && preview.index >= rest.length) rows.push(slot);
  return <div ref={list} className={`wp-pin-list${preview ? ' wp-pin-list-dragging' : ''}`}>
    {rows}
    <div ref={plate} className="wp-pin-plate" aria-hidden="true" inert/>
  </div>;
}
