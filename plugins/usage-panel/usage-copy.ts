import {
  formatClock,
  formatDuration,
  formatUntil,
  formatUsdCents,
} from "./usage-format.js";
import type { GroupedAccount, GroupedWindow } from "./usage-groups.js";
import type { UsageTile } from "./usage-tiles.js";

export type TipLines = [string, ...string[]];

export function sentence(text: string): string {
  return /[.!?…]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

function accountTitle(account: GroupedAccount): string {
  return account.planLabel === null
    ? account.label
    : `${account.label} · ${account.planLabel}`;
}

function percent(value: number): string {
  return `${Math.round(value)}%`;
}

function at(iso: string | null, now: number): string {
  const until = formatUntil(iso, now);
  const clock = formatClock(iso, now);
  const when = until === "now" ? "now" : `in ${until}`;
  return clock === null ? when : `${when} (${clock})`;
}

function resetDue(iso: string | null, now: number): boolean {
  return iso !== null && Date.parse(iso) <= now;
}

export function staleLine(account: GroupedAccount, now: number): string | null {
  if (!account.stale || account.ageMs === null) return null;
  const clock =
    account.observedAt === null
      ? null
      : formatClock(new Date(account.observedAt).toISOString(), now);
  return `Snapshot ${formatDuration(account.ageMs)} old${clock === null ? "" : ` (${clock.replace(/^today /u, "")})`}. May have changed.`;
}

function failureLine(account: GroupedAccount): string | null {
  return account.state !== "error" && account.message !== null
    ? `Last refresh failed: ${account.message}`
    : null;
}

export function windowResetLine(window: GroupedWindow, now: number): string {
  if (resetDue(window.resetsAt, now))
    return "Reset due. Waiting for a fresh reading.";
  if (window.full)
    return window.resetsAt === null
      ? "Full. Return time not reported."
      : `Full. Back ${at(window.resetsAt, now)}`;
  if (window.resetsAt === null)
    return window.usedPercent === 0
      ? "Window not started: no reset pending."
      : "Reset time not reported.";
  return `Resets ${at(window.resetsAt, now)}`;
}

function windowName(window: GroupedWindow): string {
  return window.model === null
    ? window.short
    : `${window.short} · ${window.model.charAt(0).toUpperCase()}${window.model.slice(1)}`;
}

function windowLine(window: GroupedWindow, now: number): string {
  const amount =
    window.cost === null
      ? `${percent(window.usedPercent)} used`
      : `${formatUsdCents(window.cost.usedUsdCents, true)} of ${formatUsdCents(window.cost.limitUsdCents, false)} (${percent(window.usedPercent)})`;
  const reset =
    window.cost !== null && window.resetsAt === null
      ? "No reset reported."
      : windowResetLine(window, now);
  return `${windowName(window)} · ${amount}. ${reset}`;
}

export function tileTip(tile: UsageTile, now: number): TipLines {
  const { account } = tile;
  const lines: TipLines = [accountTitle(account)];
  if (tile.kind === "problem") {
    lines.push(tile.keySource ? "Budget unavailable" : "Usage unavailable");
    lines.push(sentence(account.message ?? "The source reported an error"));
    lines.push(
      tile.signIn
        ? "Sign in again in Settings."
        : "Fix it in the source plugin’s settings.",
    );
    return lines;
  }
  if (tile.kind === "empty") {
    lines.push(
      tile.reason === "new"
        ? "No reading yet: the account was just added."
        : "No usage limits reported for this plan.",
    );
  }
  for (const window of account.windows) lines.push(windowLine(window, now));
  for (const line of [failureLine(account), staleLine(account, now)])
    if (line !== null) lines.push(line);
  return lines;
}
