// The one pure function behind the Threads panel: facts about a direction and its helpers -> one of six owner
// states, a holder of the next move and text chips. No SDK types and no agent prose. Plan section 4.1;
// openspec/changes/direction-panel/design.md decisions 1-3.
import { RUNNING_CHILD_STATUSES, type ThreadStatus } from "../types";

export type OwnerState = "needsYou" | "failed" | "working" | "ready" | "waiting" | "resolved";
export type Holder = "owner" | "thread" | "coordinator" | null;
export type HelperState = "running" | "ended" | "failed";
export const QUIET_AFTER_MS = 3 * 24 * 3600_000;

export interface HelperFacts {
  id: string;
  role: string;
  title: string;
  status: ThreadStatus;
  /** A pending native interaction (question, approval). */
  pending: boolean;
  /** First line of the pending question when the host tells it. */
  question?: string;
  queued: "none" | "waiting" | "failed";
  backgroundWork: boolean;
  updatedAt: number;
  /** The platform retry also failed (`platform-routing`). */
  failedTwice?: boolean;
  /** The platform retry is scheduled or running; the failure is not current. */
  retrying?: boolean;
}

export interface DirectionFacts {
  now: number;
  status: ThreadStatus;
  pending: boolean;
  queued: "none" | "waiting" | "failed";
  /** Future scheduled send, epoch ms. */
  sendAt?: number;
  backgroundWork: boolean;
  /** Undelivered digests for this direction in the plugin outbox. Arrives with `platform-routing`; zero until then. */
  outbox: number;
  /** The loop cap was hit (`platform-routing`). */
  loop: boolean;
  /** The platform retry is scheduled or running, so an execution error is not current. */
  retrying?: boolean;
  /** The platform retry succeeded; shown until new work arrives. */
  retried?: boolean;
  /** The platform retry also failed. */
  failedTwice?: boolean;
  /** A digest of this direction stays in the outbox because no live sender exists. */
  deliveryFailed?: boolean;
  /** An idle thread of this direction keeps background work quiet past the stale threshold (`stale-background-signal`): the earliest quiet start and whether the coordinator was told. */
  staleBackground?: { since: number; notified: boolean };
  resolved: boolean;
  archived: boolean;
  lastActivityAt: number;
  helpers: readonly HelperFacts[];
  /** Question text of the direction's own pending interaction, when known. */
  question?: string;
}

export type Chip =
  | { kind: "failed" }
  | { kind: "failedTwice" }
  | { kind: "helperFailed"; role: string }
  | { kind: "retried" }
  | { kind: "deliveryFailed" }
  | { kind: "looping" }
  | { kind: "waitingForYou" }
  | { kind: "asks"; role: string; line?: string }
  | { kind: "scheduled"; at: number }
  | { kind: "queued" }
  | { kind: "staleBackground"; minutes: number; notified: boolean }
  | { kind: "quiet"; days: number };

export interface HelperView { id: string; role: string; title: string; state: HelperState }
export interface Disposition { state: OwnerState; holder: Holder; chips: Chip[]; helpers: HelperView[]; running: number; quiet: boolean; openId: string | null }

// Pending reserves capacity but is not current execution. Keep admission semantics unchanged.
const RUNNING: readonly ThreadStatus[] = RUNNING_CHILD_STATUSES.filter(status => status !== "pending");

export function helperState(h: Pick<HelperFacts, "status" | "queued" | "backgroundWork" | "failedTwice" | "retrying"> & { pending?: boolean }): HelperState {
  if (!h.pending && RUNNING.includes(h.status)) return "running";
  if (h.failedTwice || h.status === "error" || h.queued === "failed") return "failed";
  // Shared working rule (src/working.ts): fresh background work runs too, below a current failure as everywhere else.
  // `backgroundWork` is already the fresh-idle fact.
  return !h.pending && h.backgroundWork ? "running" : "ended";
}

/** Delivery notes ride along a row's line: they never name why it needs you, nor stand in for its state or result. */
export const isNoteChip = (chip: Chip): boolean => chip.kind === "deliveryFailed";

const firstLine = (text: string | undefined): string | undefined => text?.split("\n").map(s => s.trim()).find(Boolean)?.slice(0, 120);

export function disposition(f: DirectionFacts): Disposition {
  const helpers = f.helpers.map(h => ({ id: h.id, role: h.role, title: h.title, state: helperState(h) }));
  const running = helpers.filter(h => h.state === "running").length;
  const base = { helpers, running, quiet: false, openId: null as string | null };
  if (f.resolved || f.archived) return { ...base, state: "resolved", holder: null, chips: [] };
  const chips: Chip[] = [];
  if (f.deliveryFailed) chips.push({ kind: "deliveryFailed" });
  const askingHelper = f.helpers.find(h => h.pending);
  const executing = RUNNING.includes(f.status);
  // Execution error is current only while nothing runs; a retried or resumed thread is not "failed".
  const failed = !executing && !f.retrying && (f.failedTwice || f.status === "error" || f.queued === "failed");
  if (f.pending) chips.push({ kind: "waitingForYou" });
  else if (askingHelper) chips.push({ kind: "asks", role: askingHelper.role, line: firstLine(askingHelper.question) });
  if (failed) chips.push({ kind: f.failedTwice ? "failedTwice" : "failed" });
  // A failed helper is information: its direction hears of it (T1) and decides; it does not ask the owner by itself.
  const info: Chip[] = f.helpers.filter(h => (h.failedTwice || h.status === "error" || h.queued === "failed") && !h.retrying && !RUNNING.includes(h.status)).map(h => ({ kind: "helperFailed" as const, role: h.role }));
  if (f.loop) chips.push({ kind: "looping" });
  if (f.pending || askingHelper) {
    const openId = f.pending ? null : askingHelper?.id ?? null;
    return { ...base, state: "needsYou", holder: "owner", chips: [...chips, ...info], openId };
  }
  if (failed) return { ...base, state: "failed", holder: "owner", chips: [...chips, ...info] };
  const waiting = f.sendAt !== undefined && f.sendAt > f.now;
  const working = executing || f.backgroundWork || running > 0;
  if (working) {
    if (f.retried) chips.push({ kind: "retried" });
    chips.push(...info);
    if (f.staleBackground) chips.push({ kind: "staleBackground", minutes: Math.max(1, Math.floor((f.now - f.staleBackground.since) / 60_000)), notified: f.staleBackground.notified });
    return { ...base, state: "working", holder: "thread", chips: chips };
  }
  if (waiting || f.queued === "waiting" || f.status === "pending" || f.retrying) return { ...base, state: "waiting", holder: "thread", chips: [...chips, waiting ? { kind: "scheduled", at: f.sendAt! } : { kind: "queued" }, ...info] };
  const quiet = f.now - f.lastActivityAt >= QUIET_AFTER_MS;
  if (f.retried) chips.push({ kind: "retried" });
  if (f.staleBackground) chips.push({ kind: "staleBackground", minutes: Math.max(1, Math.floor((f.now - f.staleBackground.since) / 60_000)), notified: f.staleBackground.notified });
  if (quiet) chips.push({ kind: "quiet", days: Math.floor((f.now - f.lastActivityAt) / 86_400_000) });
  chips.push(...info);
  return { ...base, state: "ready", holder: "coordinator", chips: chips, quiet };
}
