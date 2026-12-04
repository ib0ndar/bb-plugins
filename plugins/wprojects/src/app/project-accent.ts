// Project accent for own messages and composer focus; the unread divider stays neutral.
// bb 0.48 has no thread or project id in its DOM, so the plugin marks the pane of a project thread
// (coordinator or verified child) and CSS keys off the mark. Stone (the default grey) keeps native message and focus styling.
export const ACCENT_TOKENS: Record<string, string> = { stone: "8", teal: "6", indigo: "12", rose: "13", sand: "3", plum: "5", red: "1", green: "2", blue: "4", yellow: "11", orange: "9", cyan: "14" };

const styleId = "wprojects-project-accent";
const PANE = "data-wp-accent";
const DIVIDER = "data-wp-neutral-divider";
const ACCENT_PERCENT = 80;

/** Shared display colour; stored palette ids and status tokens remain untouched. */
export function projectAccentColor(color: string): string {
  const token = ACCENT_TOKENS[color];
  return !token || color === "stone" ? "var(--ansi-8)"
    : `color-mix(in srgb, var(--ansi-${token}) ${ACCENT_PERCENT}%, var(--ansi-8))`;
}

export function installProjectAccentStyles(): void {
  if (typeof document === "undefined") return;
  // Reuse the element: a plugin reload keeps the page, and its old rules must not outlive the new code.
  const style = document.getElementById(styleId) ?? document.head.appendChild(document.createElement("style"));
  style.id = styleId;
  style.textContent = `
    [${DIVIDER}] [data-testid="thread-unread-divider"] { color: var(--muted-foreground); }
    [${DIVIDER}] [data-testid="thread-unread-divider"] > [aria-hidden="true"] {
      height: 6px; background: var(--foreground);
      mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='6'%3E%3Cpath d='M0 3Q3 0 6 3T12 3' fill='none' stroke='black'/%3E%3C/svg%3E") repeat-x center;
    }
    [${PANE}] [data-message-column] > .ml-auto .border-border-seam {
      background-image: linear-gradient(color-mix(in srgb, var(--wp-accent) 5%, transparent), color-mix(in srgb, var(--wp-accent) 5%, transparent));
      border-color: color-mix(in srgb, var(--wp-accent) 18%, transparent); }
    [${PANE}] [data-composer-box] { caret-color: var(--wp-accent); }
    [${PANE}] [data-composer-box] form.rounded-xl:focus-within { border-color: var(--wp-accent); box-shadow: none; }
    [${PANE}] [data-composer-box] ::selection { background: color-mix(in srgb, var(--wp-accent) 35%, transparent); }
  `;
}

/** The header row: the highest ancestor of the actions group that is still a thin bar. */
function headerOf(actions: Element): HTMLElement {
  let node = actions.parentElement!;
  while (node.parentElement && node.parentElement !== document.body && node.parentElement.getBoundingClientRect().height <= 80) node = node.parentElement;
  return node;
}

/** The smallest ancestor of the header that also holds the thread window (header and timeline of one pane). */
function paneOf(header: HTMLElement): HTMLElement | null {
  let node = header.parentElement;
  while (node && node !== document.body && !node.querySelector("[data-thread-window]")) node = node.parentElement;
  return node && node !== document.body && node.querySelectorAll("[data-thread-window]").length===1 ? node : null;
}

export type AccentMark = { slot: HTMLElement | null; undo: () => void };

/** Marks the pane of the thread whose header holds `from` and opens a slot before the title; `undo` removes every mark. */
export function markAccent(from: Element, color: string, showChip = true): AccentMark {
  const token = ACCENT_TOKENS[color];
  const actions = from.closest("[data-thread-header-workflow-actions]");
  if (!actions) return { slot: null, undo: () => {} };
  const header = headerOf(actions);
  const pane = paneOf(header);
  if (!pane) return {slot:null,undo:()=>{}};
  pane.setAttribute(DIVIDER, "");
  if (token && color !== "stone") {
    pane.setAttribute(PANE, "");
    pane.style.setProperty("--wp-accent", projectAccentColor(color));
  }
  const titleBox = showChip ? header.querySelector("p")?.parentElement : null;
  const slot = titleBox ? document.createElement("span") : null;
  if (slot && titleBox) {
    slot.setAttribute("data-wp-accent-slot", "");
    // The native title group adds an 8px gap; subtract 4px for the shared 4px column gap.
    slot.style.cssText = "display:flex;align-items:center;justify-content:center;width:28px;height:28px;flex-shrink:0;margin-right:-4px";
    titleBox.before(slot);
  }
  const undo = () => {
    slot?.remove();
    pane.removeAttribute(PANE);
    pane.style.removeProperty("--wp-accent");
    pane.removeAttribute(DIVIDER);
  };
  return { slot, undo };
}

/** Missing override inherits the current project; neutral stops inheritance. */
export function resolveChatAccent(accent:string|undefined,projectColor:string|undefined):string|undefined {
  return accent==='neutral' ? undefined : accent ?? projectColor;
}
