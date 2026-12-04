// Stalled turn (2026-11-28): a provider can report a retryable error (`willRetry`, e.g. 429 on an exhausted quota) and then go
// silent. The host never ends such a turn, so no `turn.failed` or idle event reaches the plugin and the helper stays `active`.
// This module holds the facts only: how long the quiet tail must last and how to read it from a thread's newest events.
// The router arms a one-shot timer on `thread.active` (no polling of the host) and reports the stall to the parent once.

/** A retrying provider error with no event after it for this long counts as a stall. */
export const STALLED_AFTER_MS = 10 * 60_000;

/** The slice of a host event the stall read needs; the adapter maps native events to it. */
export interface StalledEvent { seq: number; createdAt: number; type: string; turnId?: string; willRetry?: boolean; detail?: string; httpStatusCode?: number; category?: string; clientRequestId?: string }

export interface StalledTurn { requestId: string | null; turnId: string | null; since: number; reason: string }

/** Bookkeeping events a quiet provider can still emit; they say nothing about progress. */
const NOISE = new Set(["thread/extensionState/updated", "provider/unhandled", "thread/identity", "provider.env-resolved"]);

/** `eventsNewestFirst`: the thread's newest events. A stall is a tail whose newest meaningful event is a retrying provider error. */
export function readStalledTurn(eventsNewestFirst: readonly StalledEvent[]): StalledTurn | null {
  const last = eventsNewestFirst.find(e => !NOISE.has(e.type));
  if (!last || last.type !== "provider/error" || last.willRetry !== true) return null;
  const accepted = last.turnId ? eventsNewestFirst.find(e => e.type === "turn/input/accepted" && e.turnId === last.turnId && e.seq < last.seq) : undefined;
  const why = [last.httpStatusCode ? `HTTP ${last.httpStatusCode}` : null, last.category ?? null].filter(Boolean).join(" ");
  const detail = (last.detail ?? "").replace(/\s+/gu, " ").trim().slice(0, 300);
  return { requestId: accepted?.clientRequestId ?? null, turnId: last.turnId ?? null, since: last.createdAt, reason: [why, detail].filter(Boolean).join(": ") };
}

/** The parent-facing summary of a stall. */
export function stalledSummary(s: StalledTurn, quietMs: number): string {
  return `Stalled: the provider reported a retryable error (${s.reason || "no detail"}) and has been silent for ${Math.round(quietMs / 60_000)} min; the turn has neither failed nor ended, so the thread still shows active. Likely an exhausted provider quota (check \`bb pool account list\`). Stop the thread, and restart it once quota is available or on another provider.`;
}
