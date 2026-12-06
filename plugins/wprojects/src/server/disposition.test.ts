import { describe, expect, it } from "vitest";
import { disposition, helperState, isNoteChip, QUIET_AFTER_MS, type DirectionFacts, type HelperFacts } from "./disposition";

const NOW = 10 * 86_400_000;
const facts = (over: Partial<DirectionFacts> = {}): DirectionFacts => ({ now: NOW, status: "idle", pending: false, queued: "none", backgroundWork: false, outbox: 0, loop: false, 
  resolved: false, archived: false, lastActivityAt: NOW - 1000, helpers: [], ...over });
const helper = (over: Partial<HelperFacts> = {}): HelperFacts => ({ id: "thr_h", role: "reviewer", title: "Review", status: "idle", pending: false, queued: "none", backgroundWork: false, updatedAt: NOW, ...over });

describe("disposition (plan 4.1)", () => {
  it.each<[string, Partial<DirectionFacts>, string]>([
    ["finished and idle", {}, "ready"],
    ["resolved mark", { resolved: true }, "resolved"],
    ["archived", { archived: true }, "resolved"],
    ["resolved wins over a pending question", { resolved: true, pending: true }, "resolved"],
    ["direction pending question", { pending: true }, "needsYou"],
    ["question over failure", { pending: true, status: "error" }, "needsYou"],
    ["queued behind execution", { status: "active", queued: "waiting" }, "working"],
    ["retry pending", { status: "error", retrying: true }, "waiting"],
    ["execution error", { status: "error" }, "failed"],
    ["failed queued work while idle", { queued: "failed" }, "failed"],
    ["loop cap", { loop: true }, "ready"],
    ["active", { status: "active" }, "working"],
    ["starting", { status: "starting" }, "working"],
    ["queued row", { status: "pending" }, "waiting"],
    ["waiting queued work", { queued: "waiting" }, "waiting"],
    ["queued helper does not imply execution", { helpers: [helper({queued:"waiting"})] }, "ready"],
    ["future scheduled send", { sendAt: NOW + 120_000 }, "waiting"],
    ["past scheduled send is not waiting", { sendAt: NOW - 1 }, "ready"],
    ["fresh background work (shared working rule)", { backgroundWork: true }, "working"],
    ["undelivered digest in the outbox", { outbox: 1 }, "ready"],
    ["error while retried work runs is not failed", { status: "active", queued: "failed" }, "working"],
    ["needs you beats working", { status: "active", pending: true }, "needsYou"],
  ])("%s -> %s", (_name, over, state) => expect(disposition(facts(over)).state).toBe(state));

  it("a helper question makes an idle direction Needs you with its source chip", () => {
    const d = disposition(facts({ helpers: [helper({ id: "thr_q", pending: true, question: "Keep batch confirm?\nmore" })] }));
    expect(d.state).toBe("needsYou");
    expect(d.chips).toEqual([{ kind: "asks", role: "reviewer", line: "Keep batch confirm?" }]);
    expect(d.openId).toBe("thr_q");
  });
  it("the direction's own question opens the direction", () => {
    const d = disposition(facts({ pending: true, helpers: [helper({ pending: true })] }));
    expect(d.chips).toEqual([{ kind: "waitingForYou" }]);
    expect(d.openId).toBeNull();
  });
  it("a running helper keeps an idle direction Working and is counted", () => {
    const d = disposition(facts({ helpers: [helper({ status: "active" }), helper({ id: "thr_2", status: "starting" }), helper({ id: "thr_3" })] }));
    expect(d.state).toBe("working");
    expect(d.running).toBe(2);
  });
  it("a failed or ended helper alone does not leave Ready", () => {
    const d = disposition(facts({ helpers: [helper({ status: "error" }), helper({ id: "thr_2" })] }));
    expect(d.state).toBe("ready");
    expect(d.helpers.map(h => h.state)).toEqual(["failed", "ended"]);
    expect(d.chips).toEqual([{kind:"helperFailed",role:"reviewer"}]);
  });
  it("failed and looping carry their chips", () => {
    expect(disposition(facts({ status: "error" })).chips).toEqual([{ kind: "failed" }]);
    expect(disposition(facts({ loop: true })).chips).toEqual([{ kind: "looping" }]);
  });
  it("shows how long a scheduled send waits", () => {
    expect(disposition(facts({ sendAt: NOW + 3 * 60_000 })).chips).toEqual([{ kind: "scheduled", at: NOW + 3 * 60_000 }]);
  });
  it("folds a Ready direction into Quiet after three days without resolving it", () => {
    const d = disposition(facts({ lastActivityAt: NOW - QUIET_AFTER_MS - 86_400_000 }));
    expect(d).toMatchObject({ state: "ready", quiet: true, chips: [{ kind: "quiet", days: 4 }] });
    expect(disposition(facts({ lastActivityAt: NOW - QUIET_AFTER_MS + 1000 })).quiet).toBe(false);
  });
  it("never reads agent prose: a trailing question mark changes nothing", () => {
    expect(disposition(facts({ ...{ lastResult: "Shall I continue?" } as object })).state).toBe("ready");
  });
  it("classifies helper states", () => {
    expect(helperState({ status: "idle", queued: "none", backgroundWork: true })).toBe("running");
    expect(helperState({ status: "idle", queued: "waiting", backgroundWork: false })).toBe("ended");
    expect(helperState({ status: "idle", queued: "failed", backgroundWork: false })).toBe("failed");
    expect(helperState({ status: "idle", queued: "none", backgroundWork: false })).toBe("ended");
  });
});

describe("stale background chip (stale-background-signal)", () => {
  const stale = { since: NOW - 22 * 60_000, notified: true };
  it("a Working row carries the chip last, after the other working chips, with the quiet minutes", () => {
    const d = disposition(facts({ status: "active", backgroundWork: true, retried: true, staleBackground: stale }));
    expect(d.state).toBe("working");
    expect(d.chips).toEqual([{ kind: "retried" }, { kind: "staleBackground", minutes: 22, notified: true }]);
  });
  it("keeps the mark on a Ready row once the working window has passed, and never changes the state or the owner", () => {
    const d = disposition(facts({ staleBackground: { since: NOW - 45 * 60_000, notified: false } }));
    expect(d).toMatchObject({ state: "ready", holder: "coordinator" });
    expect(d.chips).toEqual([{ kind: "staleBackground", minutes: 45, notified: false }]);
  });
  it("Needs you and Resolved rows do not show it", () => {
    expect(disposition(facts({ pending: true, staleBackground: stale })).chips).toEqual([{ kind: "waitingForYou" }]);
    expect(disposition(facts({ resolved: true, staleBackground: stale })).chips).toEqual([]);
  });
});

it.each(['pending','active','idle','error'] as const)('retains the coordinator loop blocker alongside %s runtime facts',status=>{
 const view=disposition(facts({status,loop:true}));
 expect(view.state).toBe(status==='pending'?'waiting':status==='active'?'working':status==='error'?'failed':'ready');
 expect(view.chips).toContainEqual({kind:'looping'});
});
it("only delivery notes are note chips", () => {
  expect(isNoteChip({ kind: "deliveryFailed" } as never)).toBe(true);
  expect(["failed", "failedTwice", "waitingForYou", "asks", "quiet"].some(kind => isNoteChip({ kind } as never))).toBe(false);
});
