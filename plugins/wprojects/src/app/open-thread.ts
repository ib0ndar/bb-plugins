import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import type { OpenThreadOptions } from "../types";

// Focusing historical content on pointer-down can make the host scroll it away before click.
export function preservePointerPosition(event: PointerEvent<HTMLButtonElement>) { event.preventDefault(); }

/** Native button activation, preserving Ctrl/Cmd on Enter as well as pointer clicks. */
export function threadButton(open: (target: Exclude<OpenThreadOptions["target"], "panel">) => void) {
  const activate = (event: Pick<MouseEvent, "ctrlKey" | "metaKey">) => open(event.ctrlKey || event.metaKey ? "tab" : "auto");
  return {
    onPointerDown: preservePointerPosition,
    onClick: activate,
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (event.key !== "Enter") return;
      event.preventDefault(); // Suppress the native synthetic click so Enter opens exactly once.
      if (!event.repeat) activate(event);
    },
  };
}

/** Use the host-provided route for browser tabs; never substitute in-place navigation. */
export function threadRowButton(
  open: (target: Exclude<OpenThreadOptions["target"], "panel">) => void,
  href?: string,
  onError = () => console.warn('Browser tab unavailable: bb did not provide a thread href.'),
) {
  const plain = threadButton(open);
  const isRow = (event: MouseEvent<HTMLButtonElement>) => event.target instanceof Element &&
    event.target.closest('button, [role="button"], a, input, select, textarea') === event.currentTarget;
  const browserTab = () => {
    if (!href || !href.startsWith('/') || href.startsWith('//')) { onError(); return; }
    window.open(href, '_blank', 'noopener,noreferrer');
  };
  return {
    ...plain,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (!isRow(event) || event.button !== 0) return;
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); event.stopPropagation(); browserTab(); }
      else plain.onClick(event);
    },
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault(); event.stopPropagation(); if (!event.repeat) browserTab();
      } else plain.onKeyDown(event);
    },
    onMouseDown(event: MouseEvent<HTMLButtonElement>) {
      if (event.button === 1 && isRow(event)) event.preventDefault();
    },
    onAuxClick(event: MouseEvent<HTMLButtonElement>) {
      if (event.button !== 1 || !isRow(event)) return;
      event.preventDefault(); event.stopPropagation(); browserTab();
    },
  };
}
