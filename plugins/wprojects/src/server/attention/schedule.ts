/**
 * What follows one judged ending: the timer a continuation is scheduled with, and the gates that
 * stop one. Pure — no timers, no KV, no host access.
 *
 * Values and gate ids are ported from bb-plugin-nudger v0.1.1 (`continuation.ts`,
 * `recovery.ts` § classifyEnding, `decision-log.ts` § GATE; Apache-2.0).
 */
import type { JudgmentClassification } from "./contract.js";

/** The countdown a nudge waits before it is sent, so the owner can cancel it. */
export const NUDGE_DELAY_MS = 20_000;
/**
 * A thread waiting on work it started is woken by that work: on 2026-10-12..19, half of those
 * waits were woken within 4.4 minutes and 75% within 13. A check-in fires only when nothing has
 * reached the thread for this long, doubling with each unanswered nudge.
 */
export const CHECK_IN_MS = 30 * 60_000;
/** Nudges in a row that drew no other message before nudging the thread stops. */
export const NUDGE_STREAK_LIMIT = 3;

/** A thread whose own subthread or workflow is still running has not really stopped. */
export type AttentionHold = "subthread" | "workflow" | null;

export interface ContinuationPlan {
  action: "nudge" | "check-in" | "hold" | "report" | "finished" | "off" | "exhausted";
  /** When the continuation is sent; null for every action that sends nothing. */
  delayMs: number | null;
  /** The stable gate id that decided this action. */
  gate: string;
  reason: string;
}

const HELD_GATE: Record<NonNullable<AttentionHold>, string> = {
  subthread: "subthread-hold",
  workflow: "workflow-hold",
};

const HELD_REASON: Record<NonNullable<AttentionHold>, string> = {
  subthread: "Waiting for its subthreads",
  workflow: "Waiting for its workflow",
};

/**
 * A finished ending is left alone, and an obstacle or a request for the owner is reported rather
 * than continued. A continuation needs auto-continue on for the thread, no hold of its own work, and
 * fewer than {@link NUDGE_STREAK_LIMIT} nudges in a row; a check-in is spaced further out the longer
 * the streak, because nothing has answered the earlier ones.
 */
export function planContinuation(input: {
  classification: JudgmentClassification;
  /** True for a continuation that waits on work the thread started (see `isCheckIn`). */
  checkIn: boolean;
  streak: number;
  enabled: boolean;
  hold: AttentionHold;
}): ContinuationPlan {
  if (input.classification === "finished") {
    return { action: "finished", delayMs: null, gate: "finished", reason: "The ending is finished; nothing is sent" };
  }
  if (input.classification !== "continue") {
    return { action: "report", delayMs: null, gate: "obstacle", reason: "The ending is an obstacle or a request for the owner; reporting is not continuation" };
  }
  if (!input.enabled) {
    return { action: "off", delayMs: null, gate: "auto-continue-off", reason: "Continuation candidate classified, but auto-continue is off for this thread" };
  }
  if (input.hold) {
    return { action: "hold", delayMs: null, gate: HELD_GATE[input.hold], reason: HELD_REASON[input.hold] };
  }
  if (input.streak >= NUDGE_STREAK_LIMIT) {
    return {
      action: "exhausted",
      delayMs: null,
      gate: "nudge-streak",
      reason: `${input.streak} nudges in a row drew nothing; nothing more is sent until something else reaches the thread`,
    };
  }
  if (input.checkIn) {
    return {
      action: "check-in",
      delayMs: CHECK_IN_MS * 2 ** input.streak,
      gate: "check-in-scheduled",
      reason: "The ending waits on work it started: a late check-in, cancelled by anything reaching the thread first",
    };
  }
  return { action: "nudge", delayMs: NUDGE_DELAY_MS, gate: "nudge-scheduled", reason: "Continuation scheduled; admission checked at send time" };
}
