import { describe, expect, it } from "vitest";
import { admissionRefusal, type AdmissionInput } from "./admission.js";

const input = (overrides: Partial<AdmissionInput> = {}): AdmissionInput => ({
  nudge: { threadId: "thr_a", runId: "run-1", messageId: "msg-1", messageRevision: 3, state: "pending" },
  attempt: { threadId: "thr_a", status: "idle", attempt: "start-turn" },
  cursor: { runId: "run-1", messageId: "msg-1", messageRevision: 3, knownStop: false, ownerReplied: false, waitingOn: null },
  enabled: true,
  paused: false,
  ...overrides,
});

describe("admissionRefusal", () => {
  it("admits the continuation it scheduled when nothing changed", () => {
    expect(admissionRefusal(input())).toEqual({ admit: true });
  });

  it("withholds a continuation that is no longer pending", () => {
    for (const state of ["cancelled", "sent", "withheld"] as const) {
      expect(admissionRefusal(input({ nudge: { ...input().nudge, state } }))).toMatchObject({ admit: false, gate: "nudge-withheld" });
    }
  });

  it("withholds when auto-continue went off or the engine is paused", () => {
    expect(admissionRefusal(input({ enabled: false }))).toMatchObject({ admit: false, gate: "auto-continue-off" });
    expect(admissionRefusal(input({ paused: true }))).toMatchObject({ admit: false, gate: "paused" });
  });

  it("withholds a continuation aimed at another thread or an unobserved one", () => {
    expect(admissionRefusal(input({ attempt: { threadId: "thr_b", status: "idle", attempt: "start-turn" } }))).toMatchObject({ admit: false, gate: "nudge-withheld" });
    expect(admissionRefusal(input({ cursor: null }))).toMatchObject({ admit: false, gate: "nudge-withheld" });
  });

  it("withholds after a Stop, a newer turn or a changed final message", () => {
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, knownStop: true } }))).toMatchObject({ admit: false, gate: "operator-stop", reason: "a manual Stop was observed" });
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, ownerReplied: true } }))).toMatchObject({ admit: false, gate: "owner-replied" });
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, runId: "run-2" } }))).toMatchObject({ admit: false, gate: "superseded" });
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, messageRevision: 4 } }))).toMatchObject({ admit: false, gate: "message-changed" });
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, messageId: "msg-2" } }))).toMatchObject({ admit: false, gate: "message-changed" });
  });

  it("withholds while its own subthread or workflow still runs", () => {
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, waitingOn: "subthread" } }))).toMatchObject({ admit: false, gate: "subthread-hold" });
    expect(admissionRefusal(input({ cursor: { ...input().cursor!, waitingOn: "workflow" } }))).toMatchObject({ admit: false, gate: "workflow-hold" });
  });

  it("withholds when the thread is busy or the attempt would join a turn", () => {
    expect(admissionRefusal(input({ attempt: { threadId: "thr_a", status: "running", attempt: "start-turn" } }))).toMatchObject({ admit: false, gate: "active-execution" });
    expect(admissionRefusal(input({ attempt: { threadId: "thr_a", status: "idle", attempt: "queue" } }))).toMatchObject({ admit: false, gate: "active-execution" });
  });
});
