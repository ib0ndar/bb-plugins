import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';

/** Hold time before a touch press opens the row menu; shorter than iOS's own link preview. */
export const LONG_PRESS_MS = 500;
/** Finger travel that turns a press into a scroll and cancels it, in CSS pixels. */
export const LONG_PRESS_SLOP = 10;

/** Opens a row's menu from a touch long-press or a right-click, and swallows the tap that
 * ends the long-press so the row does not also navigate. Mouse presses keep their click.
 * Inside a `[data-touch-drag]` container a touch hold belongs to the drag (a pinned row
 * reorders by its own long-press), so neither the hold nor its contextmenu opens the menu. */
export function useLongPress(open: () => void) {
  const press = useRef<{ id: number; x: number; y: number; timer: number } | null>(null);
  const fired = useRef(false);
  const touchDrag = useRef(false);
  const latest = useRef(open);
  latest.current = open;
  const clear = () => { if (press.current) { window.clearTimeout(press.current.timer); press.current = null; } };
  useEffect(() => clear, []);
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      fired.current = false;
      clear();
      touchDrag.current = event.pointerType !== 'mouse' && !!event.currentTarget.closest('[data-touch-drag]');
      if (event.pointerType === 'mouse' || event.isPrimary === false || touchDrag.current) return;
      press.current = {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        timer: window.setTimeout(() => {
          press.current = null;
          fired.current = true;
          navigator.vibrate?.(10);
          latest.current();
        }, LONG_PRESS_MS),
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const p = press.current;
      if (p && event.pointerId === p.id && Math.hypot(event.clientX - p.x, event.clientY - p.y) > LONG_PRESS_SLOP) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onContextMenu(event: MouseEvent<HTMLElement>) {
      event.preventDefault();
      clear();
      if (touchDrag.current) return;
      // Android sends its own contextmenu for the same hold; open once. The next pointerdown resets.
      if (fired.current) return;
      fired.current = true;
      latest.current();
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (!fired.current) return;
      fired.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
