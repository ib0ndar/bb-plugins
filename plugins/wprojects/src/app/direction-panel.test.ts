import { describe, expect, it } from "vitest";
import type { ProjectThread } from "../types";
import { buildPanel, secondaryLine } from "./direction-panel";
import { Router } from "../server/router";

const thread = (id: string, parentId: string | null): ProjectThread => ({ id, parentId, title: id, status: "idle", createdAt: 2_000, updatedAt: 1_000_000, hasPendingInteraction: false } as unknown as ProjectThread);
const done = (summary: string, ...ids: string[]) => ({ turnOutcomes: Object.fromEntries(ids.map(id => [id, { latestWorkTurn: "t-" + id, state: "outcome", running: false, hasAnyOutcome: true, outcome: { outcomeId: "o-" + id, threadId: id, kind: "result", summary, createdAt: 1_000_000 } }])) }) as never;
const outcome = (route: object) => ({ since: 1, taskManaged: true, route: { loop: false, retrying: false, retried: false, failedTwice: false, deliveryFailed: false, ...route } }) as never;

describe("panel from route facts", () => {
  it("shows a direction with a queued digest as Ready, and a failed delivery with its chip", () => {
    const threads = [thread("d1", "coord"), thread("d2", "coord"), thread("d3", "coord")];
    const outcomes = { d1: outcome({ queued: true }), d2: outcome({ queued: true, deliveryFailed: true }), d3: outcome({}) };
    const model = buildPanel("coord", threads, {}, outcomes, { d1: "Done", d2: "Done", d3: "Done" }, 1_000_000, 1);
    expect(model.ready.map(r => r.id).sort()).toEqual(["d1", "d2", "d3"]);
    expect(model.working).toEqual([]);
    expect(model.ready.find(r => r.id === "d2")!.chips).toEqual([{ kind: "deliveryFailed" }]);
    expect(model.ready.find(r => r.id === "d1")!.chips).toEqual([]);
  });

  it("a note never names why a row needs you or failed (Router.reason)", () => {
    const reason = (route: object, extra: object = {}) => {
      const model = buildPanel("coord", [{ ...thread("d", "coord"), ...extra }], {}, { d: outcome(route) }, {}, 1_000_000, 1);
      const row = [...model.needsYou, ...model.failed, ...model.ready][0]!;
      return Router.prototype.reason.call(null as never, row);
    };
    expect(reason({ failedTwice: true }, { status: "error" })).toBe("failed twice");
    expect(reason({ deliveryFailed: true }, { status: "error" })).toBe("failed");
    expect(reason({}, { hasPendingInteraction: true })).toBe("a question");
    expect(reason({})).toBe("needs you");
  });

  it("the quiet chip reads the server's activity inputs: a reopen or a fresh 2a record resets it", () => {
    const DAY = 86_400_000, now = 1_000_000 + 10 * DAY;
    const threads = [thread("old", "coord"), thread("reopened", "coord"), thread("reported", "coord")];
    const outcomes = { old: outcome({}), reopened: { ...(outcome({}) as object), reopenedAt: now - DAY }, reported: outcome({}) } as never;
    const facts = { turnOutcomes: { reported: { state: "outcome", running: false, hasAnyOutcome: true, outcome: { outcomeId: "o", threadId: "reported", kind: "result", summary: "Done", createdAt: now - DAY } } } } as never;
    const model = buildPanel("coord", threads, {}, outcomes, { old: "Done", reopened: "Done", reported: "Done" }, now, 1, facts);
    const quiet = [...model.quiet, ...model.ready].filter(r => r.chips.some(c => c.kind === "quiet")).map(r => r.id);
    expect(quiet, "only the untouched task is quiet; a reopen and a recent record restart the clock").toEqual(["old"]);
  });
});
