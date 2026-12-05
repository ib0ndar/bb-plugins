import { describe, expect, it } from "vitest";
import { CHECK_IN_MS, NUDGE_DELAY_MS, NUDGE_STREAK_LIMIT, planContinuation } from "./schedule.js";

const base = { classification: "continue" as const, checkIn: false, streak: 0, enabled: true, hold: null };

describe("planContinuation", () => {
  it("nudges a continuation it can do itself after the countdown", () => {
    expect(planContinuation(base)).toEqual({ action: "nudge", delayMs: NUDGE_DELAY_MS, gate: "nudge-scheduled", reason: expect.stringContaining("admission checked") });
  });

  it("leaves a finished ending alone and reports an obstacle or a request", () => {
    expect(planContinuation({ ...base, classification: "finished" })).toMatchObject({ action: "finished", delayMs: null, gate: "finished" });
    for (const classification of ["blocker", "permission", "uncertainty"] as const) {
      expect(planContinuation({ ...base, classification })).toMatchObject({ action: "report", delayMs: null, gate: "obstacle" });
    }
  });

  it("sends nothing when auto-continue is off for the thread", () => {
    expect(planContinuation({ ...base, enabled: false })).toMatchObject({ action: "off", delayMs: null, gate: "auto-continue-off" });
  });

  it("holds a thread whose own subthread or workflow is still running", () => {
    expect(planContinuation({ ...base, hold: "subthread" })).toMatchObject({ action: "hold", delayMs: null, gate: "subthread-hold", reason: "Waiting for its subthreads" });
    expect(planContinuation({ ...base, hold: "workflow" })).toMatchObject({ action: "hold", delayMs: null, gate: "workflow-hold", reason: "Waiting for its workflow" });
  });

  it("stops nudging once the streak limit is reached", () => {
    expect(planContinuation({ ...base, streak: NUDGE_STREAK_LIMIT - 1 })).toMatchObject({ action: "nudge" });
    expect(planContinuation({ ...base, streak: NUDGE_STREAK_LIMIT })).toMatchObject({ action: "exhausted", delayMs: null, gate: "nudge-streak" });
    expect(planContinuation({ ...base, streak: 9 })).toMatchObject({ action: "exhausted" });
  });

  it("spaces a check-in further out with each unanswered nudge", () => {
    expect(planContinuation({ ...base, checkIn: true, streak: 0 })).toMatchObject({ action: "check-in", delayMs: CHECK_IN_MS, gate: "check-in-scheduled" });
    expect(planContinuation({ ...base, checkIn: true, streak: 1 })).toMatchObject({ delayMs: CHECK_IN_MS * 2 });
    expect(planContinuation({ ...base, checkIn: true, streak: 2 })).toMatchObject({ delayMs: CHECK_IN_MS * 4 });
    // The streak limit still wins over a check-in.
    expect(planContinuation({ ...base, checkIn: true, streak: NUDGE_STREAK_LIMIT })).toMatchObject({ action: "exhausted" });
  });
});
