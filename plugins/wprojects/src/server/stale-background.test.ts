// Stale background signal (openspec stale-background-signal): detection, episode, repeat cap, resets, delivery, holds, counters.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundActivityTracker } from "../background-activity";
import { BrainStore } from "./brain";
import { Protocol } from "./protocol";
import { COMMAND_QUIET_POLICY_MS, STALE_AFTER_MS, STALE_CAP, STALE_REPEAT_MS, commandBound, episodeLive, isStale, staleConfig, staleTasks, type StaleEpisode } from "./stale-background";
import { INVALID_SENDER, KV_KEYS as K, providerFacts, settleContinuation, type IdleSignals, type ProviderFacts, type ServerAdapter, type ThreadInfo } from "../types";

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(10_000_000); });
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); vi.useRealTimers(); });

const min = 60_000;
const row = (id: string, parentThreadId: string | null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_test", title: id, providerId: "pi", model: null, permissionMode: null,
  status: "idle", environmentId: null, turn: 1, updatedAt: Date.now() });

/** coord > d1 > h1, coord > d2. All idle, on a provider with no settle facts (the alert applies). `bg` gives a thread background work that has been quiet since `since`. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "stale-"));
  const kv = new Map<string, unknown>(), meta = new Map<string, Record<string, unknown>>(), bg = new Map<string, { commands: number; agents: number; since: number }>();
  const rows = new Map([["coord", row("coord", null)], ["d1", row("d1", "coord")], ["d2", row("d2", "coord")], ["h1", row("h1", "d1")]]);
  const sent: { to: string; text: string; sender?: string }[] = [];
  const invalidSenders = new Set<string>();
  const signals = async (id: string): Promise<IdleSignals> => ({ pending: false, busy: bg.has(id), queuedWork: "none", ...(bg.has(id) ? { background: bg.get(id)! } : {}) });
  const a = {
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }), // host-like: a null value stays an enumerable key
    kvDelete: vi.fn(async (k: string) => { kv.delete(k); }), outcomeHost: vi.fn(async () => ({ seq: 0 })),
    getThread: vi.fn(async (id: string) => rows.get(id) ? { ...rows.get(id)! } : null),
    getMetadata: vi.fn(async (id: string) => ({ projectChild: id !== "coord", coordinatorThreadId: "coord", ...meta.get(id) })),
    isDescendant: vi.fn(async (id: string, ancestor: string) => { for (let c = rows.get(id)?.parentThreadId; c; c = rows.get(c)?.parentThreadId) if (c === ancestor) return true; return false; }),
    listChildren: vi.fn(async () => [...rows.values()].filter(t => t.parentThreadId !== null).map(t => ({ ...t }))),
    idleSignals: vi.fn(signals), idleSignalsMany: vi.fn(async (ids: string[]) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await signals(id)] as const)))),
    sendUserMessage: vi.fn(async (to: string, text: string, sender?: string) => {
      if (sender && invalidSenders.has(sender)) throw Object.assign(new Error("Sender thread is invalid"), { code: INVALID_SENDER });
      sent.push({ to, text, ...(sender ? { sender } : {}) });
    }),
    pendingRequests: vi.fn(async () => []), publishStateChanged: vi.fn(),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, a); await brain.init(); await brain.enable("proj_test", { providerId: "codex", model: "m", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; await brain.save(config);
  const p = new Protocol(a, brain, async () => null);
  cleanups.push(async () => { await p.dispose(); brain.dispose(); await rm(dir, { recursive: true, force: true }); });
  const tick = () => p.router.stale.tick("proj_test");
  const quiet = (id: string, minutes: number, tasks = 1, agents = 0) => bg.set(id, { commands: tasks, agents, since: Date.now() - minutes * min });
  const view = async (id: string) => (await p.router.taskView({ ...rows.get(id)! })).route?.staleBackground;
  return { a, p, kv, meta, rows, bg, sent, invalidSenders, tick, quiet, view };
}

describe("policy", () => {
  const idle = { status: "idle" as const };
  it("needs an idle thread, a counted task and a quiet clock past the threshold", () => {
    const s = (since: number, commands = 1): IdleSignals => ({ pending: false, busy: true, background: { commands, agents: 0, since } });
    const now = 1_000_000_000;
    expect(isStale(idle, s(now - STALE_AFTER_MS), now)).toBe(true);
    expect(isStale(idle, s(now - STALE_AFTER_MS + 1), now)).toBe(false);
    expect(isStale({ status: "active" }, s(now - 99 * min), now)).toBe(false);
    expect(isStale(idle, { pending: false, busy: false }, now)).toBe(false);
    expect(isStale(idle, undefined, now)).toBe(false);
    expect(staleTasks({ pending: false, busy: true, background: { commands: 1, agents: 2, since: 0 } })).toBe(3);
  });
  it("a live episode needs the same turn and an idle thread", () => {
    const ep: StaleEpisode = { projectId: "p", turn: 3, since: 1, tasks: 1, sent: 0, lastAt: 0 };
    expect(episodeLive(ep, { status: "idle", turn: 3 })).toBe(true);
    expect(episodeLive(ep, { status: "idle", turn: 4 })).toBe(false);
    expect(episodeLive(ep, { status: "active", turn: 3 })).toBe(false);
    expect(episodeLive(undefined, { status: "idle", turn: 3 })).toBe(false);
  });
});

describe("signal", () => {
  it("sends one line to the coordinator once the work is quiet for the threshold, sent by the direction", async () => {
    const f = await fixture();
    f.quiet("d1", 14);
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(await f.view("d1")).toBeUndefined();
    f.quiet("d1", 15);
    await f.tick();
    expect(f.sent).toEqual([{ to: "coord", sender: "d1", text: "Stale background: d1 — idle, 1 background task, quiet 15 min. @thread:d1" }]);
    expect(await f.view("d1")).toMatchObject({ tasks: 1, notified: true });
  });
  it("a helper reaches the coordinator through its own direction as sender, plural tasks, one message for all due threads", async () => {
    const f = await fixture();
    f.quiet("h1", 20, 2); f.quiet("d2", 30);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ to: "coord", sender: "d2" });
    expect(f.sent[0]!.text.split("\n")).toEqual(["Stale background: d2 — idle, 1 background task, quiet 30 min. @thread:d2", "Stale background: h1 — idle, 2 background tasks, quiet 20 min. @thread:h1"]);
  });
  it("is silent for a thread with no counters (a provider that reports none)", async () => {
    const f = await fixture();
    f.rows.get("d1")!.providerId = "codex"; f.rows.get("d1")!.updatedAt = Date.now() - 600 * min;
    await f.tick(); await f.tick();
    expect(f.sent).toEqual([]);
    expect(await f.view("d1")).toBeUndefined();
  });
  it("ignores an active thread, a resolved thread and an archived thread", async () => {
    const f = await fixture();
    f.quiet("d1", 40); f.quiet("d2", 40); f.quiet("h1", 40);
    f.rows.get("d1")!.status = "active"; f.meta.set("d2", { resolved: true }); f.rows.get("h1")!.archivedAt = 1;
    await f.tick();
    expect(f.sent).toEqual([]);
  });
  it("skips a held direction and does not change hold, returned, loop or wake state", async () => {
    const f = await fixture();
    f.quiet("d1", 40);
    await f.kv.set(K.routeHoldPrefix + "d1", true);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({to:"coord",sender:"d1"});
    expect(await f.view("d1")).toMatchObject({notified:true});
    f.quiet("d2", 40);
    await f.tick();
    expect(f.sent).toHaveLength(2);
    expect([...f.kv.keys()].filter(k => /^route-(hold|returned|loop|wake|outbox):/.test(k))).toEqual([K.routeHoldPrefix+"d1"]);
    expect(f.kv.get(K.routeHoldPrefix+"d1")).toBe(true);
  });
  it("the send is an agent send from a direction, never an owner or sender-less one", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(f.sent.every(m => m.to === "coord" && m.sender === "d1")).toBe(true);
    // The coordinator is not a managed thread, so its own input never counts for the router's owner hold.
    await f.p.router.input({ projectId: "proj_test", threadId: "coord", kind: "work", sender: "d1" });
    expect(await f.kv.get(K.routeHoldPrefix + "d1")).toBeUndefined();
  });
});

describe("episode", () => {
  it("repeats after the repeat window and stops at the cap", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    for (let n = 2; n <= STALE_CAP; n++) {
      vi.setSystemTime(Date.now() + STALE_REPEAT_MS - 1); await f.tick();
      expect(f.sent).toHaveLength(n - 1);
      vi.setSystemTime(Date.now() + 1); await f.tick();
      expect(f.sent).toHaveLength(n);
    }
    vi.setSystemTime(Date.now() + 10 * STALE_REPEAT_MS); await f.tick();
    expect(f.sent).toHaveLength(STALE_CAP);
    expect(await f.view("d1")).toMatchObject({ notified: true });
  });
  it("does not repeat within the repeat window", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    vi.setSystemTime(Date.now() + 5 * min); await f.tick(); await f.tick();
    expect(f.sent).toHaveLength(1);
  });
  it.each([
    ["the work finished", (f: Awaited<ReturnType<typeof fixture>>) => { f.bg.delete("d1"); }],
    ["a new turn ran", (f: Awaited<ReturnType<typeof fixture>>) => { f.rows.get("d1")!.turn = 2; f.quiet("d1", 1); }],
    ["progress renewed the quiet clock", (f: Awaited<ReturnType<typeof fixture>>) => { f.quiet("d1", 2); }],
    ["the thread is working", (f: Awaited<ReturnType<typeof fixture>>) => { f.rows.get("d1")!.status = "active"; }],
  ])("ends the episode when %s, and the next stale period is a new episode", async (_name, end) => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    end(f);
    await f.tick();
    expect(await f.kv.get(K.routeStalePrefix + "d1")).toBeFalsy();
    expect(await f.view("d1")).toBeUndefined();
    f.rows.get("d1")!.status = "idle"; f.quiet("d1", 25);
    await f.tick();
    expect(f.sent).toHaveLength(2);
  });
  it("the router view drops a stale mark as soon as the thread is active or ran another turn, before the next tick", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(await f.view("d1")).toBeDefined();
    f.rows.get("d1")!.status = "active";
    expect(await f.view("d1")).toBeUndefined();
    f.rows.get("d1")!.status = "idle"; f.rows.get("d1")!.turn = 2;
    expect(await f.view("d1")).toBeUndefined();
  });
  it("a turn end or new input resets the record at once", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    await f.p.router.idle({ ...f.rows.get("d1")!, turn: 2 }, "done");
    expect(await f.kv.get(K.routeStalePrefix + "d1")).toBeFalsy();
    f.rows.get("d1")!.turn = 1; await f.tick();
    expect(await f.kv.get(K.routeStalePrefix + "d1")).toBeTruthy();
    await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "wake", sender: "d1" });
    expect(await f.kv.get(K.routeStalePrefix + "d1")).toBeFalsy();
  });
  it("a duplicate completion (counter already zero) leaves nothing behind", async () => {
    const f = await fixture();
    await f.tick(); await f.tick();
    expect([...f.kv.keys()].filter(k => k.startsWith(K.routeStalePrefix))).toEqual([]);
  });
});

describe("delivery", () => {
  it("a failed delivery does not consume a send: the mark shows without 'notified' and the next tick retries", async () => {
    const f = await fixture();
    f.quiet("d1", 20); f.invalidSenders.add("d1");
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(await f.view("d1")).toMatchObject({ notified: false });
    f.invalidSenders.clear();
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(await f.view("d1")).toMatchObject({ notified: true });
  });
  // openspec/changes/genui-choices-stay-live: the signal is a user-role message too and would close the owner's open choice in the coordinator chat.
  it('ignores legacy choice flags and leaves their bytes untouched',async()=>{
    const f=await fixture();f.quiet('d1',20);await f.a.kvSet(K.routeChoicePrefix+'coord',{turn:1});await f.tick();
    expect(f.sent).toHaveLength(1);expect(f.kv.get(K.routeChoicePrefix+'coord')).toEqual({turn:1});
  });
  it("waits while the coordinator is mid-turn (it may be writing a choice), then sends", async () => {
    const f = await fixture();
    f.quiet("d1", 20); f.rows.get("coord")!.status = "active";
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(await f.view("d1")).toMatchObject({ notified: false });
    f.rows.get("coord")!.status = "idle";
    await f.tick();
    expect(f.sent).toHaveLength(1);
  });
  it("a choice flag left by a turn the plugin never saw end does not hold the signal for ever", async () => {
    const f = await fixture();
    f.quiet("d1", 20); await f.a.kvSet(K.routeChoicePrefix + "coord", { turn: 0 }); // the coordinator is at turn 1
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.kv.get(K.routeChoicePrefix + "coord")).toEqual({turn:0});
  });
  it("another direction's sender is used when the first is invalid", async () => {
    const f = await fixture();
    f.quiet("d1", 20); f.quiet("d2", 20); f.invalidSenders.add("d1");
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.sender).toBe("d2");
  });
  it("the coordinator replaced mid-switch gets nothing", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.a.kvSet("coordinator-transition:proj_test", { attempt: "x" });
    await f.tick();
    expect(f.sent).toEqual([]);
  });
});

describe("design decisions", () => {
  it("a returned direction is skipped like a held one; the record is kept and the first send follows Hand back", async () => {
    const f = await fixture();
    f.quiet("h1", 20);
    await f.kv.set(K.routeReturnedPrefix + "d1", true);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(await f.view("h1")).toMatchObject({ notified: true });
    expect(f.kv.get(K.routeReturnedPrefix+"d1")).toBe(true);
    await f.tick();
    expect(f.sent).toHaveLength(1);
  });
  it("a pending question is neither stale nor a reset: the record stays", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    f.rows.get("d1")!.status = "pending";
    vi.setSystemTime(Date.now() + 40 * min);
    f.quiet("d1", 60);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
  });
  it("a transport error may have delivered, so it counts as a send (round 3 M2a): the next notice waits for the repeat window", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    (f.a.sendUserMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("transport"));
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
    await f.tick();
    expect(f.sent).toEqual([]); // at most one notice is lost; the cap never is
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
  });
  it("route-stale-config shortens the thresholds inside its bounds and falls back otherwise", async () => {
    expect(staleConfig({ afterMinutes: 2, repeatMinutes: 3 })).toEqual({ afterMs: 2 * min, repeatMs: 3 * min });
    for (const bad of [{ afterMinutes: 0 }, { afterMinutes: "2" }, { afterMinutes: 241 }, { repeatMinutes: 721 }, { afterMinutes: 1.5 }, null, "x"]) expect(staleConfig(bad)).toEqual({});
    const f = await fixture();
    await f.kv.set(K.routeStaleConfig, { afterMinutes: 2, repeatMinutes: 3 });
    f.quiet("d1", 3);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    vi.setSystemTime(Date.now() + 3 * min); f.quiet("d1", 6);
    await f.tick();
    expect(f.sent).toHaveLength(2);
  });
  it("an idle event arms an evaluation for the threshold; the repeat is armed after a send; dispose stops the timers", async () => {
    const f = await fixture();
    const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await f.p.maintenance.drain(); };
    f.quiet("d1", 0);
    await f.p.router.stale.armIdle("proj_test", "d1");
    await advance(STALE_AFTER_MS - 1000);
    expect(f.sent).toEqual([]);
    await advance(2000);
    expect(f.sent).toHaveLength(1);
    await advance(STALE_REPEAT_MS + 1000);
    expect(f.sent).toHaveLength(2);
    f.p.router.stale.dispose();
    await advance(10 * STALE_REPEAT_MS);
    expect(f.sent).toHaveLength(2);
  });
  // R4: per-thread idle timers replace the 5-minute sweep of every thread.
  it("R4 an idle event arms only that thread's timer; input clears it; firing evaluates that thread alone; nothing polls", async () => {
    const f = await fixture();
    const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await f.p.maintenance.drain(); };
    const armed = (f.p.router.stale as unknown as { armed: Map<string, unknown> }).armed;
    f.quiet("d1", 0); f.quiet("d2", 0);
    // Nothing armed and nothing read on a clock without events.
    vi.mocked(f.a.listChildren).mockClear(); vi.mocked(f.a.getThread).mockClear();
    await advance(60 * min);
    expect(armed.size).toBe(0); expect(f.a.listChildren).not.toHaveBeenCalled(); expect(f.a.getThread).not.toHaveBeenCalled(); expect(f.sent).toEqual([]);
    // Arm: d1's idle event arms d1 only.
    f.quiet("d1", 0); f.quiet("d2", 0);
    await f.p.idle({ thread: { ...f.rows.get("d1")! }, lastAssistantText: null });
    expect([...armed.keys()]).toEqual(["d1"]);
    // Clear: owner input ends the episode and its timer.
    await f.p.router.input({ projectId: "proj_test", threadId: "d1", kind: "owner", sender: null });
    expect(armed.size).toBe(0);
    await advance(STALE_AFTER_MS + 1000); expect(f.sent).toEqual([]);
    // Fire: a re-armed timer evaluates d1 alone, though d2 is just as quiet.
    f.quiet("d1", 0); f.quiet("d2", 0);
    await f.p.idle({ thread: { ...f.rows.get("d1")! }, lastAssistantText: null });
    vi.mocked(f.a.getThread).mockClear(); vi.mocked(f.a.listChildren).mockClear();
    await advance(STALE_AFTER_MS + 1000);
    expect(f.sent).toHaveLength(1); expect(f.sent[0]!.text).toContain("@thread:d1"); expect(f.sent[0]!.text).not.toContain("d2");
    expect(vi.mocked(f.a.getThread).mock.calls.map(([id]) => id).filter(id => id === "d2" || id === "h1")).toEqual([]);
    expect(f.a.listChildren).not.toHaveBeenCalled();
    // Its repeat is armed for d1 alone.
    expect([...armed.keys()]).toEqual(["d1"]);
  });
  it("a row the host read could not fill in is unknown: the episode and its cap survive a flapping read", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    (f.a.idleSignalsMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ d1: { pending: false, busy: true }, d2: { pending: false, busy: true }, h1: { pending: false, busy: true } });
    await f.tick();
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
    await f.tick();
    expect(f.sent).toHaveLength(1);
  });
  it("a held direction keeps a record and a chip for a thread that first turns stale during the hold, and sends after Hand back", async () => {
    const f = await fixture();
    await f.kv.set(K.routeHoldPrefix + "d1", true);
    f.quiet("h1", 20);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({to:"coord",sender:"d1"});
    expect(f.kv.get(K.routeStalePrefix + "h1")).toMatchObject({ sent: 1, projectId: "proj_test" });
    expect(await f.view("h1")).toMatchObject({ notified: true });
    expect(f.kv.get(K.routeHoldPrefix+"d1")).toBe(true);
    await f.tick();
    expect(f.sent).toHaveLength(1);
  });
  it("drops records of threads that were archived, left the tree or run again, and leaves other projects' records", async () => {
    const f = await fixture();
    f.quiet("d1", 20); f.quiet("d2", 20); f.quiet("h1", 20);
    await f.tick();
    await f.kv.set(K.routeStalePrefix + "other", { projectId: "proj_other", turn: 1, since: 1, tasks: 1, sent: 1, lastAt: 1 });
    f.rows.get("d1")!.archivedAt = Date.now();
    f.rows.delete("h1");
    f.rows.get("d2")!.status = "active";
    await f.tick();
    expect([...f.kv.entries()].filter(([k, v]) => k.startsWith(K.routeStalePrefix) && v !== null).map(([k]) => k)).toEqual([K.routeStalePrefix + "other"]);
  });
  it("reads host signals only for idle threads", async () => {
    const f = await fixture();
    f.rows.get("d2")!.status = "active"; f.quiet("d1", 20);
    await f.tick();
    expect((f.a.idleSignalsMany as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].sort()).toEqual(["d1", "h1"]);
  });
  it("a resolved direction is not messaged for its helper", async () => {
    const f = await fixture();
    f.meta.set("d1", { resolved: true }); f.quiet("h1", 20);
    await f.tick();
    expect(f.sent).toEqual([]);
  });
  it("the view shows no stale fact when the record survives but the host counts are zero", async () => {
    const f = await fixture();
    f.quiet("d1", 20);
    await f.tick();
    expect(await f.view("d1")).toBeDefined();
    f.bg.delete("d1");
    expect(await f.view("d1")).toBeUndefined();
  });
  it("the stale prefix is not a legacy KV prefix for the routing GC", async () => {
    const gc = await import("./routing-gc");
    expect(JSON.stringify((gc as Record<string, unknown>).LEGACY_KV_PREFIXES ?? [])).not.toContain("route-stale");
  });
});

it.each(['reset','revoke'] as const)('does not revive or deliver a page invalidated during host preparation (%s)',async kind=>{
 const f=await fixture();f.quiet('d1',20);let release!:()=>void,enter!:()=>void;
 const gate=new Promise<void>(r=>{release=r;}),entered=new Promise<void>(r=>{enter=r;}),signals=f.a.idleSignalsMany!.bind(f.a);
 f.a.idleSignalsMany=async ids=>{enter();await gate;return signals(ids);};
 const tick=f.p.router.stale.tick('proj_test',['d1']);await entered;
 if(kind==='reset')await f.p.router.stale.reset('d1');else {const {authorityFence}=await import('./authority-fence');authorityFence(f.a).observed('d1');}
 release();await tick;expect(f.sent).toEqual([]);expect(f.kv.get(K.routeStalePrefix+'d1')).toBeFalsy();
});

describe("R4 review: unknown reads do not silence a thread", () => {
  it("a tick whose host read left a row unknown re-arms that thread, and the next firing sends", async () => {
    const f = await fixture();
    const armed = (f.p.router.stale as unknown as { armed: Map<string, unknown> }).armed;
    f.quiet("d1", STALE_AFTER_MS / min + 1);
    vi.mocked(f.a.idleSignalsMany!).mockImplementationOnce(async (ids: string[]) => Object.fromEntries(ids.map(id => [id, { pending: false, busy: true }])));
    await f.p.router.stale.tick("proj_test", ["d1"]);
    expect(f.sent).toEqual([]); expect([...armed.keys()]).toEqual(["d1"]);
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + 1000); await f.p.maintenance.drain();
    expect(f.sent).toHaveLength(1); expect(f.sent[0]!.text).toContain("@thread:d1");
  });
});

// P3b: stale from facts. claude-code resumes a thread natively after a background settle, so commands-only work there waits
// for the plugin policy COMMAND_QUIET_POLICY_MS (Claude Code's default 120-min command maximum + 15 min) before a notice.
// Agents, mixed work, plugin-delivered continuation and unknown providers keep the ordinary threshold.
describe("P3b: bounded commands on a natively resuming provider", () => {
  const BOUND = COMMAND_QUIET_POLICY_MS;
  const withFacts = (id: string, f: ProviderFacts) => { (providerFacts as Record<string, ProviderFacts>)[id] = f; cleanups.push(async () => { delete (providerFacts as Record<string, ProviderFacts>)[id]; }); };
  it("one continuation predicate: native, plugin or none; the bound applies to native commands-only work", () => {
    expect(settleContinuation(providerFacts["claude-code"])).toBe("native");
    expect(settleContinuation(providerFacts.codex)).toBeNull();
    expect(settleContinuation(undefined)).toBeNull();
    expect(settleContinuation({ signalsBackgroundSettle: true, resumesOnBackgroundSettle: false })).toBe("plugin");
    expect(settleContinuation({ signalsBackgroundSettle: true, resumesOnBackgroundSettle: "unknown" })).toBeNull();
    const s = (commands: number, agents: number): IdleSignals => ({ pending: false, busy: true, background: { commands, agents, since: 0 } });
    expect(commandBound("claude-code", s(1, 0))).toBe(BOUND);
    expect(commandBound("claude-code", s(1, 1))).toBeNull();
    expect(commandBound("claude-code", s(0, 1))).toBeNull();
    expect(commandBound("claude-code", undefined)).toBeNull();
    expect(commandBound("pi", s(1, 0))).toBeNull();
    // The bound is a plugin policy, not a provider fact: any natively resuming provider gets it, whatever its (unknown) maximum.
    expect(BOUND).toBe(135 * min);
    expect(commandBound("x", s(1, 0), { x: { resumesOnBackgroundSettle: true } })).toBe(BOUND);
    expect(commandBound("x", s(1, 0), { x: { signalsBackgroundSettle: true, resumesOnBackgroundSettle: false } })).toBeNull();
    expect(commandBound("x", s(1, 0), { x: { resumesOnBackgroundSettle: "unknown" } })).toBeNull();
  });
  it("a claude-code gate within the bound gets no message, record or chip; another provider still does", async () => {
    const f = await fixture();
    f.rows.get("d1")!.providerId = "claude-code";
    f.quiet("d1", 109); f.quiet("d2", 20);
    await f.tick(); await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.text).not.toContain("d1");
    expect(f.kv.get(K.routeStalePrefix + "d1") ?? null).toBeNull();
    expect(await f.view("d1")).toBeUndefined();
    expect(await f.view("d2")).toMatchObject({ tasks: 1 });
  });
  it("a missed wake: a claude-code command still counted past the bound is reported, from the idle timer alone", async () => {
    const f = await fixture();
    const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await f.p.maintenance.drain(); };
    f.rows.get("d1")!.providerId = "claude-code";
    f.quiet("d1", 0);
    await f.p.idle({ thread: { ...f.rows.get("d1")! }, lastAssistantText: null });
    await advance(BOUND - 60_000);
    expect(f.sent).toEqual([]);
    expect(await f.view("d1")).toBeUndefined();
    await advance(2 * 60_000);
    expect(f.sent).toEqual([{ to: "coord", sender: "d1", text: "Stale background: d1 — idle, 1 background task, quiet 136 min. @thread:d1" }]);
    expect(await f.view("d1")).toMatchObject({ tasks: 1, notified: true });
  });
  it("a hung agent beside a healthy command on claude-code keeps the ordinary threshold, as does an agent alone", async () => {
    const f = await fixture();
    f.rows.get("d1")!.providerId = "claude-code"; f.rows.get("d2")!.providerId = "claude-code";
    f.quiet("d1", 20, 1, 1); f.quiet("d2", 20, 0, 1);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.text.split("\n")).toEqual(["Stale background: d1 — idle, 2 background tasks, quiet 20 min. @thread:d1", "Stale background: d2 — idle, 1 background task, quiet 20 min. @thread:d2"]);
    expect(await f.view("d1")).toMatchObject({ tasks: 2 });
  });
  it("plugin-delivered continuation exempts nothing: its dispatcher skips stopped and killed items, so a command keeps the ordinary threshold", async () => {
    const f = await fixture();
    withFacts("plugin-delivery", { signalsBackgroundSettle: true, resumesOnBackgroundSettle: false });
    f.rows.get("d1")!.providerId = "plugin-delivery";
    f.quiet("d1", 20);
    await f.tick();
    expect(f.sent).toHaveLength(1);
  });
  it("an episode from the ordinary threshold stays dormant within the bound: kept byte-for-byte across activations, hidden, undelivered", async () => {
    const f = await fixture();
    f.rows.get("d1")!.providerId = "claude-code";
    f.quiet("d1", 40);
    const ep: StaleEpisode = { projectId: "proj_test", turn: 1, since: Date.now() - 40 * min, tasks: 1, sent: 1, lastAt: Date.now() - 20 * min };
    f.kv.set(K.routeStalePrefix + "d1", structuredClone(ep));
    expect(await f.view("d1")).toBeUndefined();
    await f.p.router.stale.maintain("proj_test"); await f.p.router.stale.maintain("proj_test"); await f.tick();
    expect(f.kv.get(K.routeStalePrefix + "d1")).toEqual(ep);
    expect(f.sent).toEqual([]);
    // Rollback: the previous release treats the provider like any other and reads the kept cap and repeat time.
    f.rows.get("d1")!.providerId = "pi";
    await f.tick();
    expect(f.sent).toEqual([]); // last send 20 min ago, repeat window 30 min
    vi.setSystemTime(Date.now() + 10 * min); f.quiet("d1", 50);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 2, since: ep.since });
  });
  it("a dormant episode wakes at the bound with its count, and a new turn still ends it", async () => {
    const f = await fixture();
    f.rows.get("d1")!.providerId = "claude-code";
    f.quiet("d1", 40);
    f.kv.set(K.routeStalePrefix + "d1", { projectId: "proj_test", turn: 1, since: Date.now() - 40 * min, tasks: 1, sent: 2, lastAt: Date.now() - 20 * min } satisfies StaleEpisode);
    vi.setSystemTime(Date.now() + BOUND - 40 * min); f.quiet("d1", BOUND / min);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 3 });
    await f.p.router.idle({ ...f.rows.get("d1")!, turn: 2 }, "done");
    // The host keeps a key set to null: the reset writes the literal null over the existing key, never deletes it.
    expect(f.kv.has(K.routeStalePrefix + "d1")).toBe(true);
    expect(f.kv.get(K.routeStalePrefix + "d1")).toBeNull();
  });
  it("a claude-code helper under a resolved direction ends its dormant episode before the deadline and is not read again", async () => {
    const f = await fixture();
    const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await f.p.maintenance.drain(); };
    const reads = () => vi.mocked(f.a.getThread).mock.calls.filter(c => c[0] === "h1").length;
    f.rows.get("h1")!.providerId = "claude-code";
    f.quiet("h1", 40);
    f.kv.set(K.routeStalePrefix + "h1", { projectId: "proj_test", turn: 1, since: Date.now() - 40 * min, tasks: 1, sent: 1, lastAt: Date.now() - 20 * min } satisfies StaleEpisode);
    f.meta.set("d1", { resolved: true });
    await f.p.router.stale.maintain("proj_test"); await f.p.maintenance.drain();
    expect(f.kv.has(K.routeStalePrefix + "h1")).toBe(true);
    expect(f.kv.get(K.routeStalePrefix + "h1")).toBeNull();
    const before = reads();
    await advance(2 * STALE_REPEAT_MS);
    expect(reads()).toBe(before);
    expect(f.sent).toEqual([]);
  });
  it("a resolved thread past the deadline ends its episode with a stored null and stops reading the thread", async () => {
    const f = await fixture();
    const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await f.p.maintenance.drain(); };
    const reads = () => vi.mocked(f.a.getThread).mock.calls.filter(c => c[0] === "d1").length;
    f.rows.get("d1")!.providerId = "claude-code";
    f.quiet("d1", 140);
    f.kv.set(K.routeStalePrefix + "d1", { projectId: "proj_test", turn: 1, since: Date.now() - 140 * min, tasks: 1, sent: 1, lastAt: Date.now() - 20 * min } satisfies StaleEpisode);
    f.meta.set("d1", { resolved: true });
    await f.p.router.stale.maintain("proj_test"); await f.p.maintenance.drain();
    expect(f.kv.has(K.routeStalePrefix + "d1")).toBe(true);
    expect(f.kv.get(K.routeStalePrefix + "d1")).toBeNull();
    const before = reads();
    await advance(10_000);
    await advance(2 * STALE_REPEAT_MS);
    expect(reads()).toBe(before);
    expect(f.sent).toEqual([]);
  });
  it("a helper whose direction is resolved ends its episode too", async () => {
    const f = await fixture();
    f.quiet("h1", 40);
    f.kv.set(K.routeStalePrefix + "h1", { projectId: "proj_test", turn: 1, since: Date.now() - 40 * min, tasks: 1, sent: 1, lastAt: Date.now() - 20 * min } satisfies StaleEpisode);
    f.meta.set("d1", { resolved: true });
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(f.kv.has(K.routeStalePrefix + "h1")).toBe(true);
    expect(f.kv.get(K.routeStalePrefix + "h1")).toBeNull();
  });
  it("past the policy a claude-code command gets a notice and nothing worse: a raised maximum (160 min) is not an error", async () => {
    const f = await fixture();
    f.rows.get("d1")!.providerId = "claude-code";
    f.quiet("d1", 160);
    const before = structuredClone(f.rows.get("d1"));
    await f.tick();
    expect(f.sent).toEqual([{ to: "coord", sender: "d1", text: "Stale background: d1 — idle, 1 background task, quiet 160 min. @thread:d1" }]);
    expect(f.rows.get("d1")).toEqual(before);
    expect(await f.view("d1")).toMatchObject({ tasks: 1, notified: true });
  });
});

// Retirement § 9: counter observation is separate from notice due time. Every limit below is a literal from re-review 3
// (threshold + one observation = 20 min after the change), fed by no production constant, and the quiet clock comes from the
// production tracker through the adapter's read path, so a late observation shows up as a late notice.
// The exact clock (each step lands on a timer) measures the scheduled time of each evaluation; execution delay is not in the bound (review M1).
/** A mock entry point the test awaits: `entered` resolves when the code reaches it, which then waits for `open()`. */
interface Gate { hit: boolean; entered: Promise<void>; opened: Promise<void>; enter(): void; open(): void }
function gate(): Gate {
  let enter!: () => void, open!: () => void;
  const g: Gate = { hit: false, entered: new Promise<void>(r => { enter = r; }), opened: new Promise<void>(r => { open = r; }), enter: () => { g.hit = true; enter(); }, open: () => open() };
  cleanups.unshift(async () => { g.open(); }); // a failed assertion must not leave the held job behind
  return g;
}
describe("P3b timing model: observation separate from due time", () => {
  const LIMIT = 20 * 60_000;
  async function harness(id = "d1", providerId = "claude-code") {
    const f = await fixture(), stale = f.p.router.stale;
    const tracker = new BackgroundActivityTracker(), counts = { commands: 1, agents: 0 }, readAt: number[] = [];
    const host = { updatedAt: Date.now() };
    const signals = async (tid: string): Promise<IdleSignals> => tid !== id || counts.commands + counts.agents === 0 ? { pending: false, busy: false, queuedWork: "none" }
      : { pending: false, busy: true, queuedWork: "none", background: { ...counts, since: tracker.observe(tid, counts.commands, counts.agents, host.updatedAt) } };
    vi.mocked(f.a.idleSignals).mockImplementation(signals);
    vi.mocked(f.a.idleSignalsMany!).mockImplementation(async (ids: string[]) => { if (ids.includes(id)) readAt.push(Date.now()); return Object.fromEntries(await Promise.all(ids.map(async t => [t, await signals(t)] as const))); });
    f.rows.get(id)!.providerId = providerId;
    const ticks = vi.spyOn(stale, "tick"), evaluations = () => ticks.mock.calls.filter(([, ids]) => ids?.includes(id)).length;
    const t0 = Date.now(), at = (minutes: number) => t0 + minutes * min;
    // Exact clock: step to each next timer (a sentinel timer stops the walk at the target) and let its tick finish there.
    const step = async (until: () => boolean, target: number) => {
      let reached = false; setTimeout(() => { reached = true; }, Math.max(0, target - Date.now()));
      while (!reached && !until()) { await vi.advanceTimersToNextTimerAsync(); await f.p.maintenance.drain(); }
    };
    const advanceTo = (target: number) => step(() => false, target);
    /** Steps the detector's fake timers until the gate's mock is entered; the held job is never drained, only raced. */
    const reach = async (g: Gate, target: number) => {
      let reached = false; setTimeout(() => { reached = true; }, Math.max(0, target - Date.now()));
      while (!reached && !g.hit) { await vi.advanceTimersToNextTimerAsync(); await Promise.race([f.p.maintenance.drain(), g.entered]); }
    };
    /** The time the `n`th stale message arrived, or null when none did by `deadline`. */
    const noticeAt = async (n: number, deadline: number) => { await step(() => f.sent.length >= n, deadline); return f.sent.length >= n ? Date.now() : null; };
    const idle = () => f.p.idle({ thread: { ...f.rows.get(id)! }, lastAssistantText: null });
    // The host DTO of `experimental_thread.events`: it carries the agent count, never the command count.
    const signal = (agents: number) => stale.signal({ id, status: "idle", activeBackgroundAgentCount: agents });
    const armed = (stale as unknown as { armed: Map<string, unknown> }).armed;
    return { f, stale, counts, host, readAt, evaluations, at, advanceTo, reach, noticeAt, idle, signal, armed };
  }

  it("window 1: an agent signalled at minute 1, before any detector read, is evaluated on the signal and noticed within 20 min", async () => {
    const h = await harness();
    await h.idle(); await h.f.a.idleSignals("d1"); // the only other read: a view at minute 0
    await h.advanceTo(h.at(1));
    expect(h.evaluations()).toBe(0);
    h.counts.agents = 1; h.signal(1);
    await h.advanceTo(h.at(2));
    expect(h.evaluations()).toBe(1); // plan review M1: the signal is compared against the idle seed, not ignored until idle + 5
    const notice = await h.noticeAt(1, h.at(1) + LIMIT + min);
    expect(notice).not.toBeNull();
    expect(notice! - h.at(1)).toBeLessThanOrEqual(LIMIT);
    expect(notice!).toBeLessThanOrEqual(h.at(16) + min); // on the signal, not at the idle + 5 read
    expect(h.f.sent[0]!.text).toContain("2 background tasks");
  });
  it("window 2: an agent signalled at minute 16, between observations, is noticed within 20 min", async () => {
    const h = await harness();
    await h.idle();
    await h.advanceTo(h.at(16));
    expect(h.f.sent).toEqual([]);
    h.counts.agents = 1; h.signal(1);
    const notice = await h.noticeAt(1, h.at(16) + LIMIT + min);
    expect(notice).not.toBeNull();
    expect(notice! - h.at(16)).toBeLessThanOrEqual(LIMIT);
  });
  it("window 3: after the minute-135 command notice, an agent signalled at minute 136 gets a mixed notice within 20 min", async () => {
    const h = await harness();
    await h.idle();
    const first = await h.noticeAt(1, h.at(136));
    expect(first).not.toBeNull();
    expect(h.f.sent[0]!.text).toContain("1 background task,");
    await h.advanceTo(h.at(136));
    h.counts.agents = 1; h.signal(1);
    const notice = await h.noticeAt(2, h.at(136) + LIMIT + min);
    expect(notice).not.toBeNull();
    expect(notice! - h.at(136)).toBeLessThanOrEqual(LIMIT);
    expect(h.f.sent[1]!.text).toContain("2 background tasks");
  });
  it("plan review M1: after the window-3 drop ends the command episode, a second signal before any other read is still noticed", async () => {
    const h = await harness();
    await h.idle();
    expect(await h.noticeAt(1, h.at(136))).not.toBeNull();
    await h.advanceTo(h.at(136));
    h.counts.agents = 1; h.signal(1); // ends the command episode inside the tick (drop -> reset)
    await h.advanceTo(h.at(140));
    const before = h.evaluations();
    h.counts.agents = 2; h.signal(2);
    await h.advanceTo(h.at(141));
    expect(h.evaluations()).toBe(before + 1);
    const notice = await h.noticeAt(2, h.at(140) + LIMIT + min);
    expect(notice).not.toBeNull();
    expect(notice! - h.at(140)).toBeLessThanOrEqual(LIMIT);
    expect(h.f.sent[1]!.text).toContain("3 background tasks");
  });
  it("the bundled-provider path: counts changed inside a turn are observed within 5 min of the idle event and noticed within 20 min of it", async () => {
    const h = await harness();
    await h.idle();
    await h.advanceTo(h.at(30)); // commands-only: observed, not due
    expect(h.f.sent).toEqual([]);
    // The agent opens a turn; the thread goes idle again with the agent counted. No counter signal follows a turn's end.
    h.f.rows.get("d1")!.turn = 2; h.counts.agents = 1; h.host.updatedAt = Date.now();
    const idleAt = Date.now(), reads = h.readAt.length;
    await h.idle();
    const notice = await h.noticeAt(1, idleAt + LIMIT + min);
    expect(h.readAt[reads]! - idleAt).toBeLessThanOrEqual(5 * 60_000);
    expect(notice).not.toBeNull();
    expect(notice! - idleAt).toBeLessThanOrEqual(LIMIT);
  });
  it("a missed signal: the backstop observes the change within the threshold of the previous read, and the notice comes by change + 30", async () => {
    const h = await harness();
    await h.idle();
    await h.advanceTo(h.at(6));
    expect(h.readAt).toEqual([h.at(5)]);
    h.counts.agents = 1; // no signal reaches the plugin
    const notice = await h.noticeAt(1, h.at(6) + 30 * 60_000 + min);
    const next = h.readAt.find(t => t > h.at(6))!;
    expect(next - h.at(5)).toBeLessThanOrEqual(15 * 60_000);
    expect(notice).not.toBeNull();
    expect(notice! - h.at(6)).toBeLessThanOrEqual(30 * 60_000);
  });
  it("an unchanged signal makes no evaluation and no host read, before and after the first read", async () => {
    const h = await harness();
    await h.idle();
    const host = () => vi.mocked(h.f.a.getThread).mock.calls.length + vi.mocked(h.f.a.idleSignalsMany!).mock.calls.length;
    const before = host();
    for (let n = 0; n < 5; n++) h.signal(0); // the seed is unknown: no agent is no change
    await h.advanceTo(h.at(4));
    expect(h.evaluations()).toBe(0); expect(host()).toBe(before);
    await h.advanceTo(h.at(6));
    expect(h.evaluations()).toBe(1);
    const after = host();
    for (let n = 0; n < 5; n++) h.signal(0); // the read saw no agent
    await h.advanceTo(h.at(7));
    expect(h.evaluations()).toBe(1); expect(host()).toBe(after);
  });
  it("an ineligible thread with an agent keeps a negative entry: ten unchanged DTOs cost no evaluation after its first read", async () => {
    const h = await harness("h1");
    h.f.meta.set("d1", { resolved: true }); // h1 is managed, but its direction is resolved
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    await h.advanceTo(h.at(6));
    const first = h.evaluations();
    expect(first).toBe(1);
    for (let n = 0; n < 10; n++) { h.signal(1); await h.advanceTo(Date.now() + 1000); }
    await h.advanceTo(h.at(60));
    expect(h.evaluations()).toBe(first);
    expect(h.f.sent).toEqual([]);
  });
  it("a capped episode has no timer and no reads; an agent signal re-evaluates it and starts a new episode", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(STALE_CAP, h.at(120))).not.toBeNull(); // 15, 45, 75 min
    await h.advanceTo(Date.now() + 1000);
    expect(h.armed.has("d1")).toBe(false);
    // An activation pass evaluates the capped episode and still arms nothing.
    await h.stale.maintain("proj_test"); await h.f.p.maintenance.drain();
    expect(h.armed.has("d1")).toBe(false);
    const reads = h.readAt.length, evaluations = h.evaluations();
    await h.advanceTo(Date.now() + 120 * min);
    expect(h.readAt.length).toBe(reads); expect(h.evaluations()).toBe(evaluations);
    const change = Date.now();
    h.counts.agents = 2; h.signal(2);
    await h.advanceTo(change + 2000);
    expect(h.evaluations()).toBe(evaluations + 1);
    const notice = await h.noticeAt(STALE_CAP + 1, change + LIMIT + min);
    expect(notice).not.toBeNull();
    expect(notice! - change).toBeLessThanOrEqual(LIMIT);
  });
  it("review L1: with route-stale-config afterMinutes 1 the idle arm and the backstop are 1 min", async () => {
    const h = await harness();
    await h.f.kv.set(K.routeStaleConfig, { afterMinutes: 1 });
    await h.idle();
    await h.advanceTo(h.at(5) + 1000);
    expect(h.readAt).toEqual([1, 2, 3, 4, 5].map(h.at)); // commands-only work: observed every configured minute, not due
  });
  it("cost: commands-only work on claude-code costs 4 evaluations per hour until the cap", async () => {
    const h = await harness();
    await h.idle();
    await h.advanceTo(h.at(60));
    expect(h.evaluations()).toBe(4); // 5, 20, 35, 50
    await h.advanceTo(h.at(120));
    expect(h.evaluations()).toBe(8); // 65, 80, 95, 110
    await h.advanceTo(h.at(300));
    expect(h.f.sent).toHaveLength(STALE_CAP); // 135, 165, 195
    expect(h.evaluations()).toBe(14); // 125, 135, 150, 165, 180, 195; nothing after the cap
  });

  // Code review thr_7wpet386bf of 31cc0b5f.
  const watchOf = (h: { stale: unknown }) => (h.stale as { watch: Map<string, unknown> }).watch;
  it("review H1: a failed read after a signal keeps the observed count, so the next DTO still re-evaluates the capped thread", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(STALE_CAP, h.at(120))).not.toBeNull();
    await h.advanceTo(Date.now() + 1000);
    const before = h.evaluations();
    vi.mocked(h.f.a.getThread).mockRejectedValueOnce(new Error("host read failed"));
    h.counts.agents = 2; h.signal(2);
    await h.advanceTo(Date.now() + 2000);
    expect(h.evaluations()).toBe(before + 1); // the evaluation whose read failed
    const change = Date.now();
    h.signal(2);
    await h.advanceTo(change + 2000);
    expect(h.evaluations()).toBe(before + 2);
    const notice = await h.noticeAt(STALE_CAP + 1, change + LIMIT + min);
    expect(notice).not.toBeNull();
  });
  it("review M2: a restored dormant episode already at the cap arms no backstop", async () => {
    const h = await harness();
    h.host.updatedAt = Date.now() - 80 * min;
    const ep: StaleEpisode = { projectId: "proj_test", turn: 1, since: Date.now() - 80 * min, tasks: 1, sent: STALE_CAP, lastAt: Date.now() - 20 * min };
    h.f.kv.set(K.routeStalePrefix + "d1", structuredClone(ep));
    await h.stale.maintain("proj_test"); await h.f.p.maintenance.drain();
    expect(h.armed.has("d1")).toBe(false);
    const reads = h.readAt.length;
    await h.advanceTo(h.at(120));
    expect(h.readAt.length).toBe(reads);
    expect(h.f.sent).toEqual([]);
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toEqual(ep);
  });
  it("review M2: a third notice that found no sender is rolled back below the cap, stays armed and is retried", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(2, h.at(60))).not.toBeNull(); // 15, 45
    h.f.invalidSenders.add("d1");
    await h.advanceTo(h.at(76)); // the third notice at 75 has no live sender: nothing went out
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 2 });
    expect(h.armed.has("d1")).toBe(true);
    h.f.invalidSenders.clear();
    expect(await h.noticeAt(3, h.at(76) + 30 * min)).not.toBeNull();
  });
  it("review M3: an archive clear during the send is not undone by the repeat arm", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    const g = gate(), send = vi.mocked(h.f.a.sendUserMessage), original = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args: Parameters<typeof original>) => { g.enter(); await g.opened; return original(...args); });
    await h.idle();
    await h.reach(g, h.at(16));
    expect(g.hit).toBe(true);
    h.stale.clear("d1"); // archived while the digest is in flight
    g.open(); await h.f.p.maintenance.drain();
    expect(h.armed.has("d1")).toBe(false);
    expect(watchOf(h).has("d1")).toBe(false);
  });
  it("review M3: an archive clear during the evaluation's episode write is not undone by the watch write", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    const write = gate(), kvSet = vi.mocked(h.f.a.kvSet), original = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { if (k === K.routeStalePrefix + "d1" && v && !write.hit) { write.enter(); await write.opened; } return original(k, v); });
    const delivery = gate(), send = vi.mocked(h.f.a.sendUserMessage), sendOriginal = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args: Parameters<typeof sendOriginal>) => { delivery.enter(); await delivery.opened; return sendOriginal(...args); });
    await h.idle();
    await h.reach(write, h.at(16)); // the evaluation's episode write
    expect(write.hit).toBe(true);
    h.stale.clear("d1");
    write.open(); await h.reach(delivery, h.at(17)); // the claim, its watch write included, is over once the send is entered
    expect(delivery.hit).toBe(true);
    expect(watchOf(h).has("d1")).toBe(false);
    delivery.open(); await h.f.p.maintenance.drain();
  });
  it("review M4: a thread that leaves the tree while idle keeps its observation, so a changed DTO after it returns is evaluated", async () => {
    const h = await harness("d1", "pi");
    await h.idle();
    await h.advanceTo(h.at(6)); // read at 5: one command, no agent
    h.f.rows.get("d1")!.parentThreadId = null; // leaves the tree, still idle
    h.counts.agents = 1; h.signal(1);
    await h.advanceTo(h.at(7));
    const before = h.evaluations();
    h.f.rows.get("d1")!.parentThreadId = "coord"; // back in the tree, still idle
    h.counts.agents = 2; h.signal(2);
    await h.advanceTo(h.at(8));
    expect(h.evaluations()).toBe(before + 1);
  });

  // Re-review thr_7wpet386bf of 0a38ad95.
  const gensOf = (h: { stale: unknown }) => (h.stale as { gens: Map<string, unknown> }).gens;
  it("re-review M4: a thread that leaves the tree with a saved episode keeps the count its drop tick read", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(1, h.at(16))).not.toBeNull(); // the episode exists (sent 1)
    h.f.rows.get("d1")!.parentThreadId = null; // leaves the tree, still idle
    h.counts.agents = 2; h.signal(2);
    await h.advanceTo(Date.now() + 2000);
    expect(h.f.kv.get(K.routeStalePrefix + "d1") ?? null).toBeNull(); // that tick dropped the episode
    expect(watchOf(h).get("d1")).toMatchObject({ agents: 2 });
    const before = h.evaluations();
    h.f.rows.get("d1")!.parentThreadId = "coord"; // back without an idle event
    h.counts.agents = 3; h.signal(3);
    await h.advanceTo(Date.now() + 2000);
    expect(h.evaluations()).toBe(before + 1);
  });
  it("re-review M3: an archive clear after the fence check but before the tick's own drop is not undone", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(1, h.at(16))).not.toBeNull();
    const g = gate(), kvGet = vi.mocked(h.f.a.kvGet), original = kvGet.getMockImplementation()!;
    kvGet.mockImplementation(async (k: string) => { if (!g.hit && k === K.routeStalePrefix + "d1") { g.enter(); await g.opened; } return original(k); });
    h.counts.agents = 2; h.signal(2); // progress: the episode ends with a drop, and the new count would re-arm
    await h.reach(g, Date.now() + 2000);
    expect(g.hit).toBe(true); // the claim's records read, after the fence check
    h.stale.clear("d1"); // archived now
    g.open(); await h.f.p.maintenance.drain();
    expect(h.f.kv.get(K.routeStalePrefix + "d1") ?? null).toBeNull();
    expect(watchOf(h).has("d1")).toBe(false);
    expect(h.armed.has("d1")).toBe(false);
  });
  it("re-review M3: an archive clear during armIdle's config read leaves no arm", async () => {
    const h = await harness("d1", "pi");
    const g = gate(), kvGet = vi.mocked(h.f.a.kvGet), original = kvGet.getMockImplementation()!;
    kvGet.mockImplementation(async (k: string) => { if (!g.hit && k === K.routeStaleConfig) { g.enter(); await g.opened; } return original(k); });
    const idle = h.idle();
    await Promise.race([g.entered, idle]); // idle cannot finish before armIdle's config read
    expect(g.hit).toBe(true);
    h.stale.clear("d1");
    g.open(); await idle;
    expect(h.armed.has("d1")).toBe(false);
  });
  it("re-review M2: a failed read after the counted delivery still re-arms the thread", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    let fail = false;
    const kvSet = vi.mocked(h.f.a.kvSet), set0 = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { await set0(k, v); if (k === K.routeStalePrefix + "d1" && (v as StaleEpisode | null)?.sent === 1) fail = true; });
    const kvGet = vi.mocked(h.f.a.kvGet), get0 = kvGet.getMockImplementation()!;
    kvGet.mockImplementation(async (k: string) => { if (fail && k === K.routeStalePrefix + "d1") { fail = false; throw new Error("kv read failed"); } return get0(k); });
    await h.idle();
    expect(await h.noticeAt(1, h.at(16))).not.toBeNull();
    await h.f.p.maintenance.drain();
    fail = false; // only the read right after the sent=1 write fails
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
    expect(h.armed.has("d1")).toBe(true);
    expect(await h.noticeAt(2, h.at(46))).not.toBeNull(); // counters unchanged: only the arm brings the repeat
  });
  it("re-review Low: watch generations are kept only while a tick or armIdle can still compare them", async () => {
    const h = await harness("d1", "pi");
    await h.idle();
    await h.advanceTo(h.at(6));
    expect(gensOf(h).size).toBe(0);
    h.stale.clear("d1"); h.stale.clear("gone");
    expect(gensOf(h).size).toBe(0);
  });

  // Round 3 review thr_7wpet386bf of e2421764.
  it("round 3 M2a: a failed write of the third send count never lets a fourth notice through", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    let fail = true;
    const kvSet = vi.mocked(h.f.a.kvSet), set0 = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { if (fail && k === K.routeStalePrefix + "d1" && (v as StaleEpisode | null)?.sent === STALE_CAP) { fail = false; throw new Error("kv write failed"); } return set0(k, v); });
    await h.idle();
    expect(await h.noticeAt(STALE_CAP, h.at(200))).not.toBeNull();
    expect(fail).toBe(false); // the write did fail once
    await h.advanceTo(h.at(300));
    expect(h.f.sent).toHaveLength(STALE_CAP);
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: STALE_CAP });
  });
  it("round 3 M2b: a claim that fails before any decision re-arms the thread it was fired for", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    let fail = false;
    const kvGet = vi.mocked(h.f.a.kvGet), get0 = kvGet.getMockImplementation()!;
    kvGet.mockImplementation(async (k: string) => { if (fail && k === K.routeStalePrefix + "d1") { fail = false; throw new Error("kv read failed"); } return get0(k); });
    await h.idle();
    fail = true; // the first evaluation's records read fails
    expect(await h.noticeAt(1, h.at(45))).not.toBeNull();
    expect(fail).toBe(false);
  });

  // Round 4 review thr_7wpet386bf of da17799e.
  it("round 4 M-a: an episode saved before round 3 counts its uncounted transport failures as sends", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    h.host.updatedAt = Date.now() - 80 * min;
    const legacy = { projectId: "proj_test", turn: 1, since: Date.now() - 80 * min, tasks: 1, sent: 2, lastAt: Date.now() - 40 * min, fails: 1 };
    h.f.kv.set(K.routeStalePrefix + "d1", structuredClone(legacy));
    await h.stale.maintain("proj_test"); await h.f.p.maintenance.drain();
    await h.advanceTo(h.at(120));
    expect(h.f.sent).toEqual([]); // the failed third attempt may have landed: no fourth
    // Round 5 M-a: the adjustment is in memory only; a capped episode has no further normal write, and the view reads it as notified.
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toEqual(legacy);
    expect((await h.f.p.router.taskView({ ...h.f.rows.get("d1")! })).route?.staleBackground).toMatchObject({ notified: true });
  });
  it("round 4 M-b: a drop whose episode write fails leaves the thread armed, and the next pass drops it", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(1, h.at(16))).not.toBeNull();
    let fail = true;
    const kvSet = vi.mocked(h.f.a.kvSet), set0 = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { if (fail && k === K.routeStalePrefix + "d1" && v === null) { fail = false; throw new Error("kv write failed"); } return set0(k, v); });
    h.counts.agents = 2; h.signal(2); // progress: the episode ends with a drop
    await h.advanceTo(Date.now() + 2000);
    expect(fail).toBe(false); // the drop's write did fail
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
    expect(h.armed.has("d1")).toBe(true);
    const before = h.evaluations();
    await h.advanceTo(Date.now() + 16 * min);
    expect(h.evaluations()).toBeGreaterThan(before); // the retry evaluates the thread again
  });
  it("round 4 M-c: while the first send is blocked the row is not yet 'notified'; it is after delivery", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    const g = gate(), send = vi.mocked(h.f.a.sendUserMessage), original = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args: Parameters<typeof original>) => { g.enter(); await g.opened; return original(...args); });
    const view = async () => (await h.f.p.router.taskView({ ...h.f.rows.get("d1")! })).route?.staleBackground;
    await h.idle();
    await h.reach(g, h.at(16));
    expect(g.hit).toBe(true);
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 }); // the attempt is recorded
    expect(await view()).toMatchObject({ notified: false });
    g.open(); await h.f.p.maintenance.drain();
    expect(h.f.sent).toHaveLength(1);
    expect(await view()).toMatchObject({ notified: true });
  });

  // Round 5 review thr_7wpet386bf of 2c7faccf.
  it("round 5 M-a: a legacy dormant episode stays byte-for-byte before the deadline; its counted fails apply at the next normal write", async () => {
    const h = await harness("d1", "claude-code"); // one quiet command: bounded at 135 min
    h.host.updatedAt = Date.now() - 80 * min;
    const legacy = { projectId: "proj_test", turn: 1, since: Date.now() - 80 * min, tasks: 1, sent: 1, lastAt: Date.now() - 50 * min, fails: 1 };
    h.f.kv.set(K.routeStalePrefix + "d1", structuredClone(legacy));
    await h.stale.maintain("proj_test"); await h.f.p.maintenance.drain();
    await h.advanceTo(h.at(50)); // the policy deadline is minute 55
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toEqual(legacy);
    expect(h.f.sent).toEqual([]);
    expect(await h.noticeAt(1, h.at(80))).not.toBeNull(); // sent 1 + fails 1 = 2: one notice is left
    const stored = h.f.kv.get(K.routeStalePrefix + "d1") as Record<string, unknown>;
    expect(stored).toMatchObject({ sent: STALE_CAP });
    expect(stored).not.toHaveProperty("fails");
    await h.advanceTo(h.at(200));
    expect(h.f.sent).toHaveLength(1);
  });
  it("round 5 M-c: a legacy episode with sent 0 and no notified field is not 'notified' while its first send is blocked", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    h.host.updatedAt = Date.now() - 20 * min;
    h.f.kv.set(K.routeStalePrefix + "d1", { projectId: "proj_test", turn: 1, since: Date.now() - 20 * min, tasks: 1, sent: 0, lastAt: 0 });
    const g = gate(), send = vi.mocked(h.f.a.sendUserMessage), original = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args: Parameters<typeof original>) => { g.enter(); await g.opened; return original(...args); });
    const view = async () => (await h.f.p.router.taskView({ ...h.f.rows.get("d1")! })).route?.staleBackground;
    const pass = h.stale.maintain("proj_test");
    await Promise.race([pass, g.entered]); // the pass reads real storage: wait for it, not the fake clock
    await h.reach(g, h.at(16));
    expect(g.hit).toBe(true);
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
    expect(await view()).toMatchObject({ notified: false });
    g.open(); await pass; await h.f.p.maintenance.drain();
    expect(await view()).toMatchObject({ notified: true });
  });
  it("round 5 M-b: an episode left by a failed drop is over once the observed quiet clock is later than its own", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    await h.idle();
    expect(await h.noticeAt(STALE_CAP, h.at(80))).not.toBeNull(); // capped
    let fail = true;
    const kvSet = vi.mocked(h.f.a.kvSet), set0 = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { if (fail && k === K.routeStalePrefix + "d1" && v === null) { fail = false; throw new Error("kv write failed"); } return set0(k, v); });
    const change = Date.now() + 60_000;
    await h.advanceTo(change);
    h.counts.agents = 2; h.signal(2); // a new quiet period starts here; its drop of the capped episode fails
    await h.advanceTo(change + 2000);
    expect(fail).toBe(false);
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: STALE_CAP });
    const notice = await h.noticeAt(STALE_CAP + 1, change + LIMIT + min);
    expect(notice).not.toBeNull(); // the new period gets its own notice
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 1 });
  });
  it("round 5 M-c: a failed write of the notified mark is retried once in the same step", async () => {
    const h = await harness("d1", "pi");
    h.counts.commands = 0; h.counts.agents = 1;
    let fail = true;
    const kvSet = vi.mocked(h.f.a.kvSet), set0 = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { if (fail && k === K.routeStalePrefix + "d1" && (v as StaleEpisode | null)?.notified === true) { fail = false; throw new Error("kv write failed"); } return set0(k, v); });
    await h.idle();
    expect(await h.noticeAt(1, h.at(16))).not.toBeNull();
    await h.f.p.maintenance.drain();
    expect(fail).toBe(false);
    expect(h.f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ notified: true });
  });
});

describe("round 3 M2a: send counts are recorded before delivery", () => {
  it("in one message, a thread whose count write fails is left out and retried; its neighbour is sent and recorded", async () => {
    const f = await fixture();
    f.quiet("d1", 20); f.quiet("d2", 20);
    let fail = true;
    const kvSet = vi.mocked(f.a.kvSet), set0 = kvSet.getMockImplementation()!;
    kvSet.mockImplementation(async (k: string, v: unknown) => { if (fail && k === K.routeStalePrefix + "d1" && (v as StaleEpisode | null)?.sent === 1) { fail = false; throw new Error("kv write failed"); } return set0(k, v); });
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.text).toContain("@thread:d2");
    expect(f.sent[0]!.text).not.toContain("@thread:d1");
    expect(f.kv.get(K.routeStalePrefix + "d2")).toMatchObject({ sent: 1 });
    expect(f.kv.get(K.routeStalePrefix + "d1")).toMatchObject({ sent: 0 });
    await f.tick();
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.text).toContain("@thread:d1");
    expect(f.sent[1]!.text).not.toContain("@thread:d2");
  });
});
