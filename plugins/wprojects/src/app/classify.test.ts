import { describe, expect, it } from "vitest";
import { GROUP_PAGE_SIZE } from "../types";
import type { ClassifyInput, ProjectThread, OutcomeView } from "../types";
import { buildOverview as modelOverview, classifyThread, compareRows, currentTaskOutcome, pageRows, relativeTime } from "./classify";
import { makeThread } from "./test-utils";

// Native classification fixtures use owner-facing root chats. Managed task fixtures keep their task axis.
const buildOverview=(threads:readonly ProjectThread[],marks:Readonly<Record<string,boolean>>,outcomes:Record<string,OutcomeView>={})=>modelOverview(threads.map(t=>outcomes[t.id]?t:{...t,parentId:null}),marks,outcomes);
const base: ClassifyInput = { resolved: false, status: "idle", hasPendingInteraction: false, isUnread: false, backgroundCommands: 0 };
const classify = (patch: Partial<ClassifyInput>) => classifyThread({ ...base, ...patch });

describe("classifyThread (M1 Q3 fields)", () => {
  it("puts an idle, read thread in Idle", () => {
    expect(classify({})).toEqual({ group: "idle", statusKey: "idle", clearResolved: false });
  });

  it("puts a waiting thread in Needs you even though bb reports it as active", () => {
    expect(classify({ status: "active", hasPendingInteraction: true })).toEqual({ group: "needsYou", statusKey: "needsYou", clearResolved: false });
  });

  it.each([
    ["active", "running"],
    ["starting", "starting"],
    ["stopping", "stopping"],
  ] as const)("puts a %s thread in Running with the %s line", (status, statusKey) => {
    expect(classify({ status })).toEqual({ group: "running", statusKey, clearResolved: false });
  });

  it("puts an unread idle thread in Ready", () => {
    expect(classify({ isUnread: true })).toEqual({ group: "ready", statusKey: "ready", clearResolved: false });
  });

  it("keeps running above unread", () => {
    expect(classify({ status: "active", isUnread: true }).group).toBe("running");
  });

  it("keeps an idle thread with a background command in Idle with its own line", () => {
    expect(classify({ backgroundCommands: 2 })).toEqual({ group: "idle", statusKey: "background", clearResolved: false });
  });

  it("lets unread outrank the background-command line", () => {
    expect(classify({ backgroundCommands: 1, isUnread: true }).group).toBe("ready");
  });

  it("puts a resolved thread in Resolved, above running and unread", () => {
    expect(classify({ resolved: true })).toEqual({ group: "resolved", statusKey: "resolved", clearResolved: false });
    expect(classify({ resolved: true, status: "active", isUnread: true }).group).toBe("resolved");
  });

  it("keeps a resolved request gated until the server acknowledges reopen", () => {
    expect(classify({ resolved: true, hasPendingInteraction: true })).toEqual({ group: "resolved", statusKey: "resolved", clearResolved: false });
  });

  it("does not ask to clear the flag of an unresolved waiting thread", () => {
    expect(classify({ hasPendingInteraction: true }).clearResolved).toBe(false);
  });

  it("distinguishes execution error and queued work", () => {
    expect(classify({ status: "error" }).group).toBe("error");
    expect(classify({ status: "pending" }).group).toBe("queued");
  });
});

describe("buildOverview", () => {
  it("orders groups Needs you, Running, Ready, Idle, Resolved and drops empty ones", () => {
    const threads = [
      makeThread({ id: "idle" }),
      makeThread({ id: "res" }),
      makeThread({ id: "need", hasPendingInteraction: true, status: "active" }),
      makeThread({ id: "run", status: "active" }),
      makeThread({ id: "rdy", isUnread: true }),
    ];
    const model = buildOverview(threads, { res: true });
    expect(model.groups.map((g) => g.group)).toEqual(["needsYou", "running", "idle", "resolved"]);
    expect(model.total).toBe(5);
    expect(model.needsYou).toBe(1);
    expect(buildOverview([threads[0] as (typeof threads)[number]], {}).groups.map((g) => g.group)).toEqual(["idle"]);
  });

  it("groups failed work with owner attention and queued work with working", () => {
    const model = buildOverview([makeThread({id: "error", status: "error"}), makeThread({id: "queued", status: "pending"}), makeThread({id: "failed", queuedWork: "failed"})], {});
    expect(model.groups.map(g => [g.group, g.rows.length])).toEqual([["error", 2], ["queued", 1]]);
  });

  it("sorts rows by latest activity, then creation, then id", () => {
    const rows = buildOverview(
      [
        makeThread({ id: "b", updatedAt: 10, createdAt: 1 }),
        makeThread({ id: "a", updatedAt: 10, createdAt: 1 }),
        makeThread({ id: "new", updatedAt: 30, createdAt: 3 }),
        makeThread({ id: "tie", updatedAt: 10, createdAt: 2 }),
      ],
      {},
    ).groups[0]?.rows.map((r) => r.thread.id);
    expect(rows).toEqual(["new", "tie", "a", "b"]);
    expect(compareRows(makeThread({ updatedAt: 2 }), makeThread({ updatedAt: 1 }))).toBeLessThan(0);
  });

  it("lists resolved threads that need the owner again so their flag can be cleared", () => {
    const model = buildOverview([makeThread({ id: "x", hasPendingInteraction: true }), makeThread({ id: "y" })], { x: true, y: true });
    expect(model.clearResolvedIds).toEqual([]);
    expect(model.groups.map((g) => [g.group, g.rows.map((r) => r.thread.id)])).toEqual([
      ["resolved", ["y", "x"]],
    ]);
  });

  it("handles no threads", () => {
    expect(buildOverview([], {})).toEqual({ groups: [], unknown: [], total: 0, needsYou: 0, clearResolvedIds: [] });
  });
});

describe("pageRows", () => {
  const rows = Array.from({ length: GROUP_PAGE_SIZE * 2 + 7 }, (_, i) => i);

  it("shows one page, then reveals the next on each Show more", () => {
    const first = pageRows(rows, 0);
    expect(first.visible).toHaveLength(GROUP_PAGE_SIZE);
    expect(first.hidden).toBe(GROUP_PAGE_SIZE + 7);
    expect(first.nextCount).toBe(GROUP_PAGE_SIZE);
    const third = pageRows(rows, 2);
    expect(third.visible).toHaveLength(rows.length);
    expect(third.hidden).toBe(0);
  });

  it("announces only what the next click reveals", () => {
    expect(pageRows(rows, 1).nextCount).toBe(7);
  });

  it("shows everything when the group fits one page", () => {
    expect(pageRows([1, 2, 3], 0)).toEqual({ visible: [1, 2, 3], hidden: 0, nextCount: 0 });
  });
});

describe("relativeTime", () => {
  const now = 10_000_000;
  it.each([
    [0, { key: "row.time.now" }],
    [59_000, { key: "row.time.now" }],
    [60_000, { key: "row.time.minutes", n: 1 }],
    [59 * 60_000, { key: "row.time.minutes", n: 59 }],
    [60 * 60_000, { key: "row.time.hours", n: 1 }],
    [23 * 3_600_000, { key: "row.time.hours", n: 23 }],
    [24 * 3_600_000, { key: "row.time.days", n: 1 }],
    [3 * 86_400_000, { key: "row.time.days", n: 3 }],
  ])("%i ms ago", (age, expected) => {
    expect(relativeTime(now, now - age)).toEqual(expected);
  });

  it("never reads a future timestamp as negative", () => {
    expect(relativeTime(now, now + 5000)).toEqual({ key: "row.time.now" });
  });
});

it('uses authoritative queued work without allowing stale queue failure to hide a run',()=>{
  expect(classify({queuedWork:'waiting'}).group).toBe('queued');
  expect(classify({queuedWork:'failed'}).group).toBe('error');
  expect(classify({queuedWork:'failed',status:'active'}).group).toBe('running');
});

it('places waiting outcomes in Needs you', () => {
  const threads = [makeThread({id:'read',updatedAt:10}),makeThread({id:'unread',updatedAt:1,isUnread:true}),makeThread({id:'input'})];
  const model = buildOverview(threads, {}, {input:{since:1,taskStatus:'needs-you',nextActor:'owner'}});
  expect(model.groups.find(g=>g.group==='taskNeedsYou')?.rows[0]?.thread.id).toBe('input');
});

describe("currentTaskOutcome", () => {
  const idleThread = makeThread({ id: "t", status: "idle" });
  const view = (patch: Partial<OutcomeView>): OutcomeView => ({ since: 1, taskStatus: "working", nextActor: "agent", ...patch });
  it("clamps a server working status even with a scheduled reason", () => {
    expect(currentTaskOutcome(idleThread, view({ taskReason: "waiting for scheduled continuation" }))).toMatchObject({ taskStatus: "needs-attention" });
  });
  it("lets a current error or input request win over a stale waiting reason", () => {
    const stale = view({ taskReason: "waiting for scheduled continuation" });
    expect(currentTaskOutcome(makeThread({ id: "t", status: "error" }), stale)).toMatchObject({ taskStatus: "error", taskReason: "Error" });
    expect(currentTaskOutcome(makeThread({ id: "t", status: "idle", hasPendingInteraction: true }), stale)).toMatchObject({ taskStatus: "needs-you", nextActor: "owner" });
  });
  it("keeps the server's specific wait reason when clamping an idle thread", () => {
    expect(currentTaskOutcome(idleThread, view({ taskReason: "waiting for scheduled continuation" }))).toMatchObject({ taskStatus: "needs-attention", taskReason: "waiting for scheduled continuation" });
  });
  it("still corrects a stale reasonless working status on an idle thread", () => {
    expect(currentTaskOutcome(idleThread, view({}))).toMatchObject({ taskStatus: "needs-attention", taskReason: "finished, not closed" });
  });
});

it.each([
  {status:'idle' as const,queuedWork:'waiting' as const,expected:'queued'},
  {status:'error' as const,expected:'error'},
  {status:'idle' as const,backgroundCommands:1,expected:'working'},
  {status:'idle' as const,indicator:'background-agent' as const,expected:'needsAttention'},
])('separates native state from stale Working: %j',({expected,...fields})=>{
  const t=makeThread({id:'child',updatedAt:Date.now(),...fields});
  const model=buildOverview([t],{}, {child:{since:1,taskStatus:'working',taskReason:'finished, not closed'}});
  expect(model.groups[0]?.group).toBe(expected);
});

it.each([{backgroundCommands:1},{backgroundAgents:1}])('fresh background counts project Working across delayed task reads: %j', fields => {
  const t=makeThread({id:'child',updatedAt:Date.now(),...fields});
  const stale:OutcomeView={since:1,taskStatus:'needs-attention',nextActor:'coordinator',taskReason:'finished, not closed'};
  expect(currentTaskOutcome(t,stale)).toMatchObject({taskStatus:'working',taskReason:'background command running',nextActor:'agent'});
  expect(buildOverview([t],{}, {child:stale}).groups[0]?.group).toBe('working');
  const working={...stale,taskStatus:'working' as const,taskReason:'background command running'};
  expect(currentTaskOutcome(makeThread({id:'child'}),working)).toMatchObject({taskStatus:'needs-attention',taskReason:'finished, not closed'});
  expect(currentTaskOutcome({...t,hasPendingInteraction:true},working)?.taskStatus).toBe('needs-you');
  expect(currentTaskOutcome({...t,status:'error'},working)?.taskStatus).toBe('error');
});

it.each([
  {taskReason:'resolve failed'},
  {taskReason:'waiting for outcome reply'},
])('background cannot promote authoritative attention %j', fields=>{
  const t=makeThread({backgroundCommands:1,updatedAt:Date.now()});
  const outcome:OutcomeView={since:1,taskStatus:'needs-attention',...fields};
  expect(currentTaskOutcome(t,outcome)).toBe(outcome);
});

it('expires quiet background work at 30 minutes in the UI',()=>{
  const now=Date.now();
  const outcome:OutcomeView={since:1,taskStatus:'working',taskReason:'background command running'};
  const stale=makeThread({backgroundCommands:1,updatedAt:now-30*60_000});
  expect(currentTaskOutcome(stale,outcome)?.taskStatus).toBe('needs-attention');
  expect(currentTaskOutcome({...stale,updatedAt:now},outcome)?.taskStatus).toBe('working');
});

describe("Idle without an owner acceptance group", () => {
  const ready: OutcomeView = { since: 1, taskStatus: "ready", nextActor: "owner" };
  const rowsOf = (model: ReturnType<typeof buildOverview>, group: string) => model.groups.find(g => g.group === group)?.rows.map(r => r.thread.id) ?? [];
  it("puts a terminal task and a plain idle chat in one ordinary Idle group", () => {
    const model = buildOverview([makeThread({ id: "dir" }), makeThread({ id: "idle" })], {}, { dir: ready });
    expect(model.groups.map(g=>g.group)).toEqual(["idle"]);
    expect(rowsOf(model,"idle").sort()).toEqual(["dir","idle"]);
  });
  it("puts a closed direction in Resolved, by mark or archive", () => {
    const model = buildOverview([makeThread({ id: "a" }), makeThread({ id: "b", archivedAt: 5 })], { a: true }, { a: ready, b: ready });
    expect(rowsOf(model, "resolved").sort()).toEqual(["a", "b"]);
    expect(rowsOf(model, "idle")).toEqual([]);
  });
  it("does not count a terminal task in Needs you", () => {
    const model = buildOverview([makeThread({ id: "dir" })], {}, { dir: ready });
    expect(model.needsYou).toBe(0);
  });
  it("preserves native Unread while grouping its ordinary row under Idle", () => {
    const model = buildOverview([makeThread({ id: "u", isUnread: true } as never)], {}, {});
    expect(rowsOf(model, "idle")).toEqual(["u"]);
    expect(classify({isUnread:true})).toMatchObject({group:"ready",statusKey:"ready"});
  });
  it("normalizes a legacy ready next actor to coordinator", () => {
    expect(currentTaskOutcome(makeThread({ id: "dir" }), ready)).toMatchObject({ taskStatus: "ready", nextActor: "coordinator" });
  });
});
