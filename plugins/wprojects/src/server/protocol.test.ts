import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsProtocol } from "./catalog-contract-fixture";
import { deviationsHash } from "./deviations";
import { RpcRefusal } from "./rpc-refusal";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { BrainStore, brainPointer } from "./brain";
import { OWNER_TURN_REOPEN, Protocol, toolSchemas } from "./protocol";
import { CLOSE_RECEIPT, cleanCustody } from "./close-custody-fixture";
import { TOOL_NAMES, type ServerAdapter, type ThreadInfo, type ProjectConfig, type ToolContext } from "../types";
import type {WorkOutcomePort} from "./work-outcome-port";
import {Outcomes} from "./outcomes";
import { withToolDeadline, beginToolCommit } from './tool-deadline';

const dirs: string[] = [];
const stores: BrainStore[] = [];
afterEach(async () => { stores.forEach(s => s.dispose()); stores.length = 0; for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
const thread = (id: string, parentThreadId: string | null = null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_test", title: id, providerId: "codex", model: "cheap", permissionMode: "full", status: "idle", environmentId: "env", turn: 10 });
it('expires a queued mutation without releasing the active lock or executing it later', async () => {
  const f = await fixture();
  let release!: () => void;
  const held = f.protocol.mutate('proj_test',() => new Promise<void>(resolve => { release = resolve; }));
  await Promise.resolve();
  const queued = withToolDeadline('wprojects_pause', { projectId: 'proj_test', threadId: 'coordinator' },
    ctx => f.protocol.invoke(TOOL_NAMES.pause, {}, ctx), 20);
  await expect(queued).rejects.toThrow('queue wait');
  expect(f.config.paused).toBe(false);
  release(); await held;
  await f.protocol.mutate('proj_test',async () => {});
  expect((await f.brain.read('proj_test', false)).paused).toBe(false);
});
async function fixture(logError?: (error: unknown) => void) {
  const dir = await mkdtemp(join(tmpdir(), "wprojects-test-")); dirs.push(dir);
  const kv = new Map<string, unknown>();
  const threads = new Map([ ["coordinator", thread("coordinator")], ["child", thread("child", "coordinator")], ["grandchild", thread("grandchild", "child")], ["foreign", thread("foreign")] ]);
  const adapter = {
    writeBrainFile: vi.fn(async (_root: string, file: string, text: string, expected: string | null) => {
      const current = await readFile(file, "utf8");
      if (createHash("sha256").update(current).digest("hex") !== expected) return false;
      await writeFile(file, text); return true;
    }),
    kvList: vi.fn(async(prefix:string)=>[...kv.keys()].filter(k=>k.startsWith(prefix))),
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))),
    kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
    kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
    outcomeHost: vi.fn(async () => ({ seq: 0 })),
    getThread: vi.fn(async (id: string) => threads.get(id) ?? null),
    isDescendant: vi.fn(async (id: string, ancestor: string) => {
      const seen = new Set<string>();
      while (!seen.has(id)) { seen.add(id); const parent = threads.get(id)?.parentThreadId; if (!parent) return false; if (parent === ancestor) return true; id = parent; }
      return false;
    }),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await adapter.getMetadata(id)])))),
    listChildren: vi.fn(async () => []),
    threadGraph: vi.fn(async () => [...threads.values()]), custodyFacts: vi.fn(cleanCustody),
    providerCatalog: vi.fn(async () => [{ id: "codex", available: true, state: "ready", permissionModes: ["full", "accept-edits"], models: [{ model: "override", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }]),
    spawnChild: vi.fn(async () => thread("spawned", "coordinator")),
    sendUserMessage: vi.fn(async () => {}), idleSignals: vi.fn(async () => ({pending:false,busy:false})),
    sendToThread: vi.fn(async () => {}), forwardToChild: vi.fn(async () => ({ delivery: "sent" as const })), restartCoordinator: vi.fn(async () => {}),
    // A helper names its owning direction in its metadata, as spawn writes it.
    getMetadata: vi.fn(async (id?: string) => id === "grandchild" ? { projectChild: true, coordinatorThreadId: "coordinator", parentRole: "direction", directionThreadId: "child" } : { projectChild: true, coordinatorThreadId: "coordinator" }),
    pendingRequests: vi.fn(async () => []), recentInputs: vi.fn(async () => []),
    patchMetadata: vi.fn(async () => {}), markResolved: vi.fn(async () => {}), prepareReopen: vi.fn(async () => {}), publishStateChanged: vi.fn(),
  } as unknown as ServerAdapter;
  const reload = async () => {
    const brain = new BrainStore(dir, adapter); stores.push(brain); await brain.init();
    return { brain, protocol: modelsProtocol(adapter, brain, async () => "report".repeat(1000), undefined, logError) };
  };
  const initial = await reload();
  await initial.brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
  const config = await initial.brain.read("proj_test"); config.coordinatorThreadId = "coordinator"; config.caps = { maxSpawns: 1, }; config.baseBranch = "m2/base";
  await initial.brain.save(config);
  return { ...initial, adapter, kv, threads, reload, config };
}
function queueProtocol(f: Awaited<ReturnType<typeof fixture>>, port: WorkOutcomePort) {
  f.adapter.workOutcomes = port;
  return modelsProtocol(f.adapter, f.brain, async () => null);
}
const ctx = { projectId: "proj_test", threadId: "coordinator" };
it('checks spawn capacity from fresh status facts without enriching idle descendants', async () => {
  const f = await fixture(); await setupExplicit(f);
  f.adapter.listChildFacts = vi.fn(async () => [
    ...Array.from({length:150},(_,i)=>thread(`idle-${i}`,'coordinator')),
    {...thread('busy','coordinator'),status:'active' as const},
  ]);
  f.config.caps.maxChildren=1; await f.brain.save(f.config);
  vi.mocked(f.adapter.listChildren).mockClear();
  const result=await f.protocol.invoke(TOOL_NAMES.spawn,spawn,ctx);
  expect(result).toMatchObject({ok:false,refusal:'cap-reached'});
  expect(f.adapter.listChildFacts).toHaveBeenCalled();
  expect(f.adapter.listChildren).not.toHaveBeenCalled();
  expect(f.adapter.spawnChild).not.toHaveBeenCalled();
});
/** Advance fake time, then let the real file I/O behind a fired timer settle. */
/** Real file I/O does not settle under fake timers: yield to the event loop for a real 100 ms (performance.now is not faked). */
async function advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); const end = performance.now() + 100; while (performance.now() < end) await new Promise(resolve => setImmediate(resolve)); }
const spawn = { role: "builder", prompt: "Echo" };
async function setupExplicit(f: Awaited<ReturnType<typeof fixture>>) {
  await writeFile(f.protocol.profiles.file(ctx.projectId), JSON.stringify({ version: 1, default: "general", presets: [], minted: {}, profiles: [{ id: "general", name: "General", recommendedUse: "Routine", providerId: "codex", model: "override", permissionMode: "full", effort: { min: "low", default: "low", max: "low" }, enabled: true, fallback: [], autoFallback: false, explicitOnly: false }] }));
}

it.each([TOOL_NAMES.spawn, TOOL_NAMES.send])('preserves the definitive %s receipt when host commit takes thirty seconds', async name => {
  const f = await fixture(); await setupExplicit(f);
  let release!: () => void;
  const committed = new Promise<void>(resolve => { release = resolve; });
  const host = name === TOOL_NAMES.spawn ? vi.mocked(f.adapter.spawnChild) : vi.mocked(f.adapter.forwardToChild);
  if (name === TOOL_NAMES.spawn) vi.mocked(f.adapter.spawnChild).mockImplementation(async () => { beginToolCommit(name); await committed; return thread('spawned', 'coordinator'); });
  else vi.mocked(f.adapter.forwardToChild).mockImplementation(async () => { beginToolCommit(name); await committed; return { delivery: 'queued' }; });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const action = withToolDeadline(name, ctx, scoped => f.protocol.invoke(name, name === TOOL_NAMES.spawn ? spawn : { threadId: 'child', text: 'One message' }, scoped));
  let settled = false; void action.then(() => { settled = true; }, () => { settled = true; });
  try {
    await vi.waitFor(() => expect(host).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);
    release();
    expect(await action).toMatchObject(name === TOOL_NAMES.spawn ? { ok: true, threadId: 'spawned' } : { ok: true, delivery: 'queued' });
    expect(host).toHaveBeenCalledTimes(1);
  } finally { release(); await action.catch(() => {}); vi.useRealTimers(); }
});

it('does not create a thread when spawn preflight finishes after its deadline', async () => {
  const f = await fixture(); await setupExplicit(f);
  let release!: () => void;
  vi.mocked(f.adapter.listChildren).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const action = withToolDeadline(TOOL_NAMES.spawn, ctx, scoped => f.protocol.invoke(TOOL_NAMES.spawn, spawn, scoped));
  const rejected = expect(action).rejects.toThrow('timed out');
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    await vi.advanceTimersByTimeAsync(8_000); await rejected;
    release(); await f.protocol.mutate('proj_test',async () => {});
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    expect((await f.protocol.counters('proj_test')).spawnsUsed).toBe(0);
  } finally { release?.(); vi.useRealTimers(); }
});

it('retains a send receipt while post-acceptance bookkeeping is slow', async () => {
  const f = await fixture(); await setupExplicit(f);
  vi.mocked(f.adapter.forwardToChild).mockImplementationOnce(async () => { beginToolCommit(TOOL_NAMES.send); return { delivery: 'sent' }; });
  let release!: () => void;
  vi.mocked(f.adapter.patchMetadata).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const action = withToolDeadline(TOOL_NAMES.send, ctx, scoped => f.protocol.invoke(TOOL_NAMES.send, { threadId: 'child', text: 'One message' }, scoped));
  let settled = false; void action.then(() => { settled = true; }, () => { settled = true; });
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    await vi.advanceTimersByTimeAsync(30_000); expect(settled).toBe(false);
    release(); expect(await action).toMatchObject({ ok: true, delivery: 'sent' });
    expect(f.adapter.forwardToChild).toHaveBeenCalledTimes(1);
  } finally { release?.(); await action.catch(() => {}); vi.useRealTimers(); }
});

it('keeps a late-created thread accounted for after native caller cancellation', async () => {
  const f = await fixture(); await setupExplicit(f);
  let release!: () => void;
  vi.mocked(f.adapter.spawnChild).mockImplementationOnce(async () => { beginToolCommit(TOOL_NAMES.spawn); await new Promise<void>(resolve => { release = resolve; }); return thread('spawned', 'coordinator'); });
  const controller = new AbortController();
  const action = withToolDeadline(TOOL_NAMES.spawn, { ...ctx, signal: controller.signal }, scoped => f.protocol.invoke(TOOL_NAMES.spawn, spawn, scoped));
  await vi.waitFor(() => expect(release).toBeDefined());
  const cancelled = expect(action).rejects.toThrow('stopped');
  controller.abort(new Error('stopped')); await cancelled;
  release(); await f.protocol.mutate('proj_test',async () => {});
  expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  expect((await f.protocol.counters('proj_test')).spawnsUsed).toBe(1);
});


describe("profiles and persisted state", () => {
  it("refuses every tool outside enabled project without mutation", async () => {
    const f = await fixture(); const before = structuredClone([...f.kv]);
    for (const name of Object.values(TOOL_NAMES)) expect(await f.protocol.invoke(name, {}, { projectId: "proj_other", threadId: "any" })).toMatchObject({ ok: false, refusal: "not-enabled" });
    expect([...f.kv]).toEqual(before); expect(f.adapter.spawnChild).not.toHaveBeenCalled(); expect(f.adapter.sendToThread).not.toHaveBeenCalled();
  });
  it("rejects wrong caller, non-descendant and coordinator-self targets; permits a grandchild", async () => {
    const f = await fixture(); const before = structuredClone([...f.kv]);
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, { ...ctx, threadId: "grandchild" })).toMatchObject({ refusal: "not-executor" });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, { ...ctx, threadId: "foreign" })).toMatchObject({ refusal: "not-coordinator" });
    for (const id of ["foreign", "coordinator"]) expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: id, text: "No" }, ctx)).toMatchObject({ refusal: "not-descendant" });
    expect([...f.kv]).toEqual(before);
    expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "grandchild", text: "Yes" }, ctx)).toMatchObject({ ok: true });
    expect(f.adapter.forwardToChild).toHaveBeenCalledWith("grandchild", "Yes", "coordinator", undefined, undefined, expect.any(Function));
  });
  it("reserves a spawn cap before side effects, survives reload and concurrent calls", async () => {
    const f = await fixture(); await setupExplicit(f); f.config.caps.spawnsPerWindow = 1; await f.brain.save(f.config);
    const results = await Promise.all([f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx), f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ ok: true }), expect.objectContaining({ refusal: "cap-reached" })]));
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    const loaded = await f.reload();
    expect(await loaded.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "cap-reached" });
    expect(await loaded.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 1, spawnTimes: [expect.any(Number)] });
  });
  describe("owner-created direction (New direction)", () => {
    it("marks createdBy owner on a coordinator child; the agent tool path never sets it", async () => {
      const f = await fixture(); await setupExplicit(f);
      await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx, "owner");
      await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
      const calls = vi.mocked(f.adapter.spawnChild).mock.calls.map(c => c[0]);
      expect(calls[0]!.metadata).toMatchObject({ projectChild: true, createdBy: "owner" });
      expect(calls[0]!.directionThreadId).toBeUndefined();
      expect(calls[1]!.metadata).not.toHaveProperty("createdBy");
    });
    it("sends the owner's own prompt sender-less and starts the direction held; every other spawn names the coordinator and is not held", async () => {
      const f = await fixture(); await setupExplicit(f);
      vi.mocked(f.adapter.spawnChild).mockResolvedValueOnce(thread("held", "coordinator")).mockResolvedValueOnce(thread("plain", "coordinator"));
      await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx, "owner");
      await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
      await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, direction: "child" }, ctx);
      const calls = vi.mocked(f.adapter.spawnChild).mock.calls.map(c => c[0]);
      expect(calls[0]).toMatchObject({ ownerPrompt: true });
      expect(calls[1]).not.toHaveProperty("ownerPrompt"); expect(calls[2]).not.toHaveProperty("ownerPrompt");
      expect(f.kv.has("route-hold:held")).toBe(false);
      expect(f.kv.has("route-hold:plain")).toBe(false);
      f.threads.set("held",thread("held","coordinator"));
      const episode={requestId:"owner-request",seq:1,turnId:"owner-turn",closed:false};
      f.adapter.outcomeHost=async()=>({seq:1,ownerEpisode:episode});
      expect(await f.protocol.router.ownerTurnOpen("held")).toBe(true);
      expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
      episode.closed=true;expect(await f.protocol.router.ownerTurnOpen("held")).toBe(false);
    });
  });
  describe("spawn into a direction", () => {
    it("parents the helper under the direction, sends as the coordinator and marks the role", async () => {
      const f = await fixture(); await setupExplicit(f);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, direction: "child" }, ctx)).toMatchObject({ ok: true });
      expect(f.adapter.spawnChild).toHaveBeenCalledWith(expect.objectContaining({ directionThreadId: "child", coordinatorThreadId: "coordinator", metadata: expect.objectContaining({ projectChild: true, parentRole: "direction" }) }), expect.any(Function));
    });
    it("without direction keeps the coordinator as parent and sets no parentRole", async () => {
      const f = await fixture(); await setupExplicit(f);
      await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
      const call = vi.mocked(f.adapter.spawnChild).mock.calls[0]![0];
      expect(call.directionThreadId).toBeUndefined(); expect(call.metadata).not.toHaveProperty("parentRole");
    });
    it.each([
      ["resolved", "child", "resolved", { projectChild: true, coordinatorThreadId: "coordinator", resolved: true }],
      ["foreign", "foreign", "not-descendant", { projectChild: true, coordinatorThreadId: "coordinator" }],
      ["helper (grandchild)", "grandchild", "not-descendant", { projectChild: true, coordinatorThreadId: "coordinator" }],
      ["unknown", "missing", "not-descendant", { projectChild: true, coordinatorThreadId: "coordinator" }],
    ])("refuses a %s direction before reserving capacity or spawning", async (_, direction, refusal, meta) => {
      const f = await fixture(); await setupExplicit(f); vi.mocked(f.adapter.getMetadata).mockResolvedValue(meta as never);
      const before = structuredClone([...f.kv]);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, direction }, ctx)).toMatchObject({ ok: false, refusal });
      expect(f.adapter.spawnChild).not.toHaveBeenCalled();
      expect(await f.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 0 });
      expect([...f.kv].filter(([k]) => k.startsWith("counters"))).toEqual(before.filter(([k]) => k.startsWith("counters")));
    });
  });
  describe("one executor, one helper level", () => {
    const kinds = ["coordinator", "child", "grandchild", "moved", "unmanaged", "foreign"];
    const directions = [undefined, ...kinds, "missing"];
    it.each(kinds.flatMap(caller => directions.map(direction => ({ caller, direction }))))("safe parent for $caller targeting $direction", async ({ caller, direction }) => {
      const f = await fixture(); await setupExplicit(f);
      f.threads.set("moved", thread("moved", "coordinator"));
      f.threads.set("unmanaged", thread("unmanaged", "coordinator"));
      f.threads.set("foreign", { ...thread("foreign", "coordinator"), projectId: "other" });
      vi.mocked(f.adapter.getMetadata).mockImplementation(async id => id === "unmanaged" ? {} : ({ projectChild: true, coordinatorThreadId: id === "foreign" ? "other-coordinator" : "coordinator", ...(["grandchild", "moved"].includes(id!) ? { parentRole: "direction", directionThreadId: "child" } : {}) }));
      const before = structuredClone([...f.kv]);
      const result = await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, profile: "general", ...(direction === undefined ? {} : { direction }) }, { ...ctx, threadId: caller });
      const allowed = caller === "coordinator" ? direction === undefined || direction === "child" : caller === "child" && (direction === undefined || direction === "child");
      expect(result.ok).toBe(allowed);
      if (caller === "unmanaged") expect(result).toMatchObject({ refusal: "not-coordinator" });
      if (allowed) {
        expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
        const args = vi.mocked(f.adapter.spawnChild).mock.calls[0]![0];
        expect(["coordinator", "child"]).toContain(args.directionThreadId ?? args.coordinatorThreadId);
      } else {
        expect(f.adapter.spawnChild).not.toHaveBeenCalled();
        expect([...f.kv]).toEqual(before);
      }
    });
    it("refuses a moved helper target before counters and catalog reads", async () => {
      const f = await fixture(); await setupExplicit(f);
      f.threads.set("grandchild", thread("grandchild", "coordinator"));
      const before = structuredClone([...f.kv]);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, direction: "grandchild" }, ctx)).toMatchObject({ ok: false, refusal: "not-descendant" });
      expect(f.adapter.spawnChild).not.toHaveBeenCalled(); expect([...f.kv]).toEqual(before);
    });
    it("preserves helper-permitted tools", async () => {
      const f = await fixture(); await setupExplicit(f);
      const helper = { ...ctx, threadId: "grandchild" };
      expect(await f.protocol.invoke(TOOL_NAMES.profiles, {}, helper)).toMatchObject({ ok: true });
      expect(await f.protocol.invoke(TOOL_NAMES.remember, { text: "A durable project fact" }, helper)).toMatchObject({ ok: true });
      f.adapter.scheduleSend = vi.fn(async () => {});
      expect(await f.protocol.invoke(TOOL_NAMES.wake, { inMinutes: 1 }, helper)).toMatchObject({ ok: true });
    });
  });
  describe("direction subtree tools (direction-leads)", () => {
    const dir = { ...ctx, threadId: "child" }, helper = { ...ctx, threadId: "grandchild" }, dirSpawn = { ...spawn, profile: "general" };
    it("a direction spawns a helper under itself: parent and sender are the direction, the coordinator stays the owner of the metadata", async () => {
      const f = await fixture(); await setupExplicit(f);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, dirSpawn, dir)).toMatchObject({ ok: true });
      expect(f.adapter.spawnChild).toHaveBeenCalledWith(expect.objectContaining({ directionThreadId: "child", senderThreadId: "child", coordinatorThreadId: "coordinator",
        metadata: expect.objectContaining({ projectChild: true, coordinatorThreadId: "coordinator", parentRole: "direction", directionThreadId: "child" }) }), expect.any(Function));
      expect(vi.mocked(f.adapter.spawnChild).mock.calls[0]![0]).not.toHaveProperty("ownerPrompt");
      expect(f.kv.has("route-hold:spawned")).toBe(false);
    });
    it("a direction spawns by profile only: raw overrides and a missing profile are refused", async () => {
      const f = await fixture(); await setupExplicit(f);
      for (const raw of [{ providerId: "codex" }, { model: "cheap" }, { permissionMode: "full" }])
        expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...dirSpawn, ...raw }, dir)).toMatchObject({ ok: false, refusal: "invalid-args" });
      const { profile: _unused, ...noProfile } = spawn as Record<string, unknown>;
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, noProfile, dir)).toMatchObject({ ok: false, refusal: "invalid-args" });
      expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    });
    it("a direction cannot pick a service tier or an explicitOnly profile", async () => {
      const f = await fixture(); await setupExplicit(f);
      const catalog = JSON.parse(await readFile(f.protocol.profiles.file(ctx.projectId), "utf8"));
      catalog.profiles.push({ ...catalog.profiles[0], id: "arch", explicitOnly: true });
      await writeFile(f.protocol.profiles.file(ctx.projectId), JSON.stringify(catalog));
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...dirSpawn, serviceTier: "fast" }, dir)).toMatchObject({ ok: false, refusal: "invalid-args" });
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...dirSpawn, profile: "arch" }, dir)).toMatchObject({ ok: false, refusal: "invalid-args" });
      expect(f.adapter.spawnChild).not.toHaveBeenCalled();
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...dirSpawn, profile: "arch" }, ctx)).toMatchObject({ ok: true }); // the Project chat may, on the owner's request
    });
    it("a helper moved under the coordinator stays a helper, and a direction reaches only helpers that name it", async () => {
      const f = await fixture(); await setupExplicit(f);
      f.threads.set("grandchild", thread("grandchild", "coordinator")); // `bb thread update --parent-thread` by the helper itself
      for (const name of [TOOL_NAMES.spawn, TOOL_NAMES.restart]) expect(await f.protocol.invoke(name, name === TOOL_NAMES.restart ? { text: "x" } : dirSpawn, helper)).toMatchObject({ ok: false, refusal: "not-executor" });
      f.threads.set("grandchild", thread("grandchild", "child"));
      f.threads.set("stolen", thread("stolen", "child")); // adopted under this direction but spawned by another one
      vi.mocked(f.adapter.getMetadata).mockImplementation(async (id?: string) => ({ projectChild: true, coordinatorThreadId: "coordinator", ...(id === "stolen" ? { parentRole: "direction", directionThreadId: "other-direction" } : {}) }) as never);
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "stolen", text: "x" }, dir)).toMatchObject({ ok: false, refusal: "not-descendant" });
      expect(await f.protocol.invoke(TOOL_NAMES.report, { threadId: "stolen" }, dir)).toMatchObject({ ok: false, refusal: "not-descendant" });
      expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
    });
    it("a direction may name itself as `direction` but no other thread", async () => {
      const f = await fixture(); await setupExplicit(f);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...dirSpawn, direction: "child" }, dir)).toMatchObject({ ok: true });
      for (const direction of ["grandchild", "foreign", "coordinator"]) expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...dirSpawn, direction }, dir)).toMatchObject({ ok: false, refusal: "not-descendant" });
      expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    });
    it("a direction's spawns share the project window with the coordinator", async () => {
      const f = await fixture(); await setupExplicit(f); f.config.caps.spawnsPerWindow = 1; await f.brain.save(f.config);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, dirSpawn, dir)).toMatchObject({ ok: false, refusal: "cap-reached" });
      expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    });
    it("a helper gets no executor tool; a direction gets no resolve, pause or post", async () => {
      const f = await fixture(); await setupExplicit(f); const before = structuredClone([...f.kv]);
      for (const [name, args] of [[TOOL_NAMES.spawn, spawn], [TOOL_NAMES.send, { threadId: "grandchild", text: "x" }], [TOOL_NAMES.report, { threadId: "grandchild" }], [TOOL_NAMES.restart, { text: "handoff" }]] as const)
        expect(await f.protocol.invoke(name, args, helper)).toMatchObject({ ok: false, refusal: "not-executor" });
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "grandchild" }, dir)).toMatchObject({ ok: false }); // coordinator authorization applies without an owner turn
      f.protocol.ownerTurn.input({ threadId: dir.threadId, ownerInput: true, turn: "start", texts: ["Reopen it"] });
      f.protocol.ownerTurn.signal({ kind: "active", threadId: dir.threadId });
      for (const [name, args] of [[TOOL_NAMES.resolve, { threadId: "grandchild", resolved: false }], [TOOL_NAMES.pause, {}], [TOOL_NAMES.post, { text: "hi" }], [TOOL_NAMES.applyPack, { pack: "default" }]] as const)
        expect(await f.protocol.invoke(name, args, dir)).toMatchObject({ ok: false, refusal: "not-coordinator" });
      expect(f.adapter.restartCoordinator).not.toHaveBeenCalled();
      expect([...f.kv]).toEqual(before); expect(f.adapter.spawnChild).not.toHaveBeenCalled(); expect(f.adapter.forwardToChild).not.toHaveBeenCalled(); expect(f.adapter.markResolved).not.toHaveBeenCalled();
    });
    it("send and report reach the direction's own descendants only", async () => {
      const f = await fixture();
      for (const threadId of ["foreign", "coordinator", "child"]) {
        expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId, text: "No" }, dir)).toMatchObject({ ok: false, refusal: "not-descendant" });
        expect(await f.protocol.invoke(TOOL_NAMES.report, { threadId }, dir)).toMatchObject({ ok: false, refusal: "not-descendant" });
      }
      expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "grandchild", text: "Fix it" }, dir)).toMatchObject({ ok: true });
      expect(f.adapter.forwardToChild).toHaveBeenCalledWith("grandchild", "Fix it", "child", undefined, undefined, expect.any(Function));
      expect(await f.protocol.invoke(TOOL_NAMES.report, { threadId: "grandchild" }, dir)).toMatchObject({ ok: true, threadId: "grandchild" });
    });
    it("authorization is rechecked from the current parent chain: a reparented or resolved direction loses it", async () => {
      const f = await fixture();
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "grandchild", text: "a" }, dir)).toMatchObject({ ok: true });
      vi.mocked(f.adapter.getMetadata).mockResolvedValue({ projectChild: true, coordinatorThreadId: "coordinator", resolved: true } as never);
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "grandchild", text: "b" }, dir)).toMatchObject({ ok: false, refusal: "resolved" });
      vi.mocked(f.adapter.getMetadata).mockResolvedValue({ projectChild: true, coordinatorThreadId: "coordinator" } as never);
      f.threads.set("child", thread("child", "foreign"));
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "grandchild", text: "c" }, dir)).toMatchObject({ ok: false, refusal: "not-coordinator" });
      expect(f.adapter.forwardToChild).toHaveBeenCalledTimes(1);
    });
    it("a direction restarts itself only with a handoff text, inside the shared send window, without touching the coordinator label", async () => {
      const f = await fixture(); f.config.caps.sendsPerWindow = 2; await f.brain.save(f.config);
      await mkdir(join(f.brain.path("proj_test"),"handoff"),{recursive:true});await writeFile(join(f.brain.path("proj_test"),"handoff/now.md"),"Continue");
      expect(await f.protocol.invoke(TOOL_NAMES.restart, {}, dir)).toMatchObject({ ok: false, refusal: "invalid-args" });
      expect(await f.protocol.invoke(TOOL_NAMES.restart, { handoff: "handoff/now.md", text: "Continue" }, dir)).toMatchObject({ ok: true });
      expect(JSON.parse(vi.mocked(f.adapter.restartCoordinator).mock.calls[0]![1])).toMatchObject({schema:"wprojects.restart/1",note:"Continue"});
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "grandchild", text: "b" }, dir)).toMatchObject({ ok: true });
      expect(await f.protocol.invoke(TOOL_NAMES.restart, { handoff:"handoff/now.md", text: "again" }, dir)).toMatchObject({ ok: false, refusal: "cap-reached" });
    });
  });
  it("ignores the legacy lifetime cap and enforces the default window of 60", async () => {
    const f = await fixture(); await setupExplicit(f);
    const now = Date.now();
    f.kv.set("counters:proj_test", { spawnsUsed: 200, spawnTimes: Array(59).fill(now), reportsSent: 0 });
    const result = await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    expect(result).toMatchObject({ ok: true, spawnsUsed: 201 });
    expect(result).not.toHaveProperty("spawnCap");
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "cap-reached" });
  });
  it("refuses implicit profiles without spending or normalizing window capacity", async () => {
    const f = await fixture();
    const before = { spawnsUsed: 1, spawnTimes: [Date.now() + 86400000] };
    f.kv.set("counters:proj_test", structuredClone(before));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "setup-required" });
    expect(f.kv.get("counters:proj_test")).toEqual(before);
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
  });
  it("enforces a sliding spawn window and releases capacity at its boundary", async () => {
    const f = await fixture(); await setupExplicit(f); f.config.caps = { maxSpawns: 10, spawnsPerWindow: 1, windowMs: 1000 }; await f.brain.save(f.config);
    vi.useFakeTimers(); vi.setSystemTime(100000);
    try {
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "cap-reached", message: expect.stringContaining("rate") });
      vi.setSystemTime(101000);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    } finally { vi.useRealTimers(); }
  });
  it("serializes overlapping spawns at the rate window limit", async () => {
    const f = await fixture(); await setupExplicit(f); f.config.caps = { maxSpawns: 10, spawnsPerWindow: 1 }; await f.brain.save(f.config);
    const results = await Promise.all([f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx), f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ ok: true }), expect.objectContaining({ refusal: "cap-reached", message: expect.stringContaining("rate") })]));
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  });
  it("persists clock rollback normalization and expires within one window", async () => {
    const f = await fixture(); await setupExplicit(f); f.config.caps = { maxSpawns: 10, spawnsPerWindow: 1, windowMs: 1000 }; await f.brain.save(f.config);
    vi.useFakeTimers(); vi.setSystemTime(100000000);
    try {
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
      vi.setSystemTime(13600000);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "cap-reached" });
      expect(f.kv.get("counters:proj_test")).toMatchObject({ spawnTimes: [13600000] });
      vi.setSystemTime(13601000);
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    } finally { vi.useRealTimers(); }
  });
  it("refuses spawn visibly when its rate state cannot be read", async () => {
    const f = await fixture(); await setupExplicit(f);
    vi.mocked(f.adapter.kvGet).mockImplementation(async key => {
      if (key === "counters:proj_test") throw new Error("unavailable");
      return structuredClone(f.kv.get(key));
    });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false, message: expect.stringContaining("rate state") });
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
  });
  it("refuses spawn visibly when rollback normalization cannot be saved", async () => {
    const f = await fixture(); await setupExplicit(f); f.config.caps = { maxSpawns: 10, spawnsPerWindow: 1, windowMs: 1000 }; await f.brain.save(f.config);
    vi.useFakeTimers(); vi.setSystemTime(100000000);
    try {
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
      vi.setSystemTime(13600000);
      vi.mocked(f.adapter.kvSet).mockRejectedValueOnce(new Error("storage"));
      expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false, message: expect.stringContaining("rate state") });
      expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it("does not claim a refund when its persistence fails", async () => {
    const f = await fixture(); await setupExplicit(f); f.config.caps = { maxSpawns: 10, spawnsPerWindow: 1 }; await f.brain.save(f.config);
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(new Error("pre-creation"));
    let writes = 0;
    vi.mocked(f.adapter.kvSet).mockImplementation(async (key, value) => {
      if (key === "counters:proj_test" && ++writes === 2) throw new Error("disk");
      f.kv.set(key, structuredClone(value));
    });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false });
    expect(f.kv.get("counters:proj_test")).toMatchObject({ spawnsUsed: 1, spawnTimes: [expect.any(Number)] });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "cap-reached" });
  });
  it("pause refuses spawns without consuming counters; resume survives reload", async () => {
    const f = await fixture(); await f.protocol.invoke(TOOL_NAMES.pause, {}, ctx);
    const loaded = await f.reload(); const before = structuredClone([...f.kv]);
    expect(await loaded.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: "paused" });
    expect([...f.kv]).toEqual(before);
    await loaded.protocol.invoke(TOOL_NAMES.resume, {}, ctx);
    expect((await loaded.brain.read(ctx.projectId)).paused).toBe(false);
  });
  it("applies defaults, role file, base branch and overrides", async () => {
    const f = await fixture(); await setupExplicit(f);
    await writeFile(join(f.brain.path(ctx.projectId), "roles/builder.md"), "Build carefully.");
    await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, model: "override" }, ctx);
    expect(f.adapter.spawnChild).toHaveBeenCalledWith(expect.objectContaining({ model: "override", effort: "low", providerId: "codex", baseBranch: "m2/base", prompt: "Echo", metadata: expect.objectContaining({ projectChild: true }) }), expect.any(Function));
    expect(await f.brain.role(ctx.projectId, "../../outside")).toBeNull();
  });
  it("bounds read reports", async () => {
    const f = await fixture();
    const result = await f.protocol.invoke(TOOL_NAMES.report, { threadId: "child" }, ctx);
    expect(result).toMatchObject({ ok: true, truncated: true, text: expect.any(String) });
    expect((result as unknown as { text: string }).text).toHaveLength(4000);
  });
  it("reports the target's recent inputs, newest first, bounded", async () => {
    const f = await fixture(); const rows = [{ at: 9, initiator: "agent", senderThreadId: "coordinator", state: "accepted", text: "newer" }, { at: 3, initiator: "user", senderThreadId: null, state: "queued", text: "older" }];
    f.adapter.recentInputs = vi.fn(async () => rows) as never;
    expect(await f.protocol.invoke(TOOL_NAMES.report, { threadId: "child" }, ctx)).toMatchObject({ ok: true, recentInputs: rows });
    expect(f.adapter.recentInputs).toHaveBeenCalledWith("child", ctx.threadId, 5);
  });
  it("a failed recent-inputs read leaves the report intact and says so", async () => {
    const f = await fixture(); f.adapter.recentInputs = vi.fn(async () => { throw new Error("events unavailable"); }) as never;
    expect(await f.protocol.invoke(TOOL_NAMES.report, { threadId: "child" }, ctx)).toMatchObject({ ok: true, threadId: "child", recentInputs: null });
  });
  const ownerStart = (f: Awaited<ReturnType<typeof fixture>>, threadId: string) => {
    f.protocol.ownerTurn.input({ threadId, ownerInput: true, turn: "start", texts: ["Resolve it"] });
    f.protocol.ownerTurn.signal({ kind: "active", threadId });
  };
  it.each([{ threadId: "child", ...CLOSE_RECEIPT }, { threadId: "child", resolved: true, ...CLOSE_RECEIPT }])("background coordinator closes descendants first using ordinary metadata: %j", async args => {
    const f = await fixture();
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, args, ctx)).toMatchObject({ ok: true });
    expect(vi.mocked(f.adapter.markResolved).mock.calls).toEqual([["grandchild", true, "tool"], ["child", true, "tool", { closeCustodyId: expect.stringMatching(/^child\/\d+$/) }]]);
    expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
    expect([...f.kv.keys()].some(k => k.startsWith("resolution-audit:"))).toBe(false);
  });
  it("a managed child cannot close a direction without an owner turn", async () => {
    const f = await fixture();
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "grandchild" }, { projectId: "proj_test", threadId: "child" })).toMatchObject({ ok: false, refusal: "not-coordinator" });
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
  });
  describe("reopening a recent verified close without an owner turn", () => {
    const reopen = { threadId: "child", resolved: false, reason: "UI bug found in the accepted build" };
    it("reopens with the reason recorded before the write, and withdraws the record when the reopen fails", async () => {
      const f = await fixture();
      const recent = vi.spyOn(f.protocol.verifiedClose, "recentVerifiedClose").mockResolvedValue("op");
      const note = vi.spyOn(f.protocol.verifiedClose, "noteRecentReopen").mockResolvedValue();
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, reopen, ctx)).toMatchObject({ ok: true });
      expect(recent).toHaveBeenCalledWith(ctx, "child");
      expect(note).toHaveBeenCalledWith(ctx, "op", reopen.reason);
      expect(f.adapter.markResolved).toHaveBeenCalledWith("child", false, "tool");
      note.mockClear(); f.adapter.markResolved = vi.fn(async () => { throw new Error("host down"); }) as never;
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, reopen, ctx)).toMatchObject({ ok: false });
      expect(note.mock.calls.map(c => c[2])).toEqual([reopen.reason, undefined]);
    });
    it("refuses when the close is not a recent verified close, and writes nothing", async () => {
      const f = await fixture();
      vi.spyOn(f.protocol.verifiedClose, "recentVerifiedClose").mockResolvedValue(undefined);
      const note = vi.spyOn(f.protocol.verifiedClose, "noteRecentReopen").mockResolvedValue();
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, reopen, ctx)).toMatchObject({ ok: false, refusal: "failed", message: OWNER_TURN_REOPEN });
      expect(note).not.toHaveBeenCalled(); expect(f.adapter.markResolved).not.toHaveBeenCalled();
    });
    it("a reopen without a reason, and a reason on a close, never reach the exception", async () => {
      const f = await fixture();
      const recent = vi.spyOn(f.protocol.verifiedClose, "recentVerifiedClose").mockResolvedValue("op");
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", resolved: false }, ctx)).toMatchObject({ ok: false, message: OWNER_TURN_REOPEN });
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", resolved: true, reason: "x" }, ctx)).toMatchObject({ ok: false });
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", reason: "x" }, ctx)).toMatchObject({ ok: false });
      expect(recent).not.toHaveBeenCalled(); expect(f.adapter.markResolved).not.toHaveBeenCalled();
    });
    it("a refusal while reading the close facts leaves the owner-turn refusal", async () => {
      const f = await fixture();
      vi.spyOn(f.protocol.verifiedClose, "recentVerifiedClose").mockRejectedValue(new RpcRefusal("conflict", "Verified close refused: current coordinator required"));
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, reopen, ctx)).toMatchObject({ ok: false, message: OWNER_TURN_REOPEN });
    });
    it("a reopen in an owner turn ignores the reason and records nothing on the audit", async () => {
      const f = await fixture(); ownerStart(f, "coordinator");
      const note = vi.spyOn(f.protocol.verifiedClose, "noteRecentReopen").mockResolvedValue();
      expect(await f.protocol.invoke(TOOL_NAMES.resolve, reopen, ctx)).toMatchObject({ ok: true });
      expect(note).not.toHaveBeenCalled();
    });
  });
  it("routes a verification-bearing call without an owner latch and never falls back to manual resolution", async () => {
    const f = await fixture();
    const sha = "a".repeat(40);
    const verification = { outcomeId:"o", latestWorkTurn:"t", revision:"b".repeat(64), subject:{kind:"git",digest:sha}, review:{status:"PASS",threadId:"reviewer",subject:sha,href:"/review.md"}, gates:{class:"logic",receipts:["unit","typecheck","build"].map(name=>({name,status:"PASS",subject:sha,command:name,href:"/checks.log"}))}, release:{required:false,reason:"DoD requires no release"} };
    const verified = vi.spyOn(f.protocol.verifiedClose, "close").mockResolvedValue({ok:true,status:"complete",operationId:"op",auditKey:"audit",members:[]});
    expect(await f.protocol.invoke(TOOL_NAMES.resolve,{threadId:"child",verification,...CLOSE_RECEIPT},ctx)).toMatchObject({ok:true,status:"complete"});
    expect(verified).toHaveBeenCalledOnce();expect(f.adapter.markResolved).not.toHaveBeenCalled();
    ownerStart(f,"coordinator");
    expect(await f.protocol.invoke(TOOL_NAMES.resolve,{threadId:"child",verification:{...verification,revision:"invalid"},...CLOSE_RECEIPT},ctx)).toMatchObject({ok:false});
    expect(await f.protocol.invoke(TOOL_NAMES.resolve,{threadId:"child",resolved:false,verification},ctx)).toMatchObject({ok:false});
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
  });
  it.each([{ threadId: "child", ...CLOSE_RECEIPT }, { threadId: "child", resolved: true, ...CLOSE_RECEIPT }])("the coordinator in an owner turn resolves and the cascade records the tool: %j", async args => {
    const f = await fixture(); ownerStart(f, "coordinator");
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, args, ctx)).toMatchObject({ ok: true });
    expect(f.adapter.markResolved).toHaveBeenCalledWith("child", true, "tool", { closeCustodyId: expect.any(String) });
    expect(f.adapter.markResolved).toHaveBeenCalledWith("grandchild", true, "tool");
  });
  it("a managed child is refused with not-coordinator even when its own latch is set, and writes nothing", async () => {
    const f = await fixture(); ownerStart(f, "child");
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "grandchild" }, { projectId: "proj_test", threadId: "child" })).toMatchObject({ ok: false, refusal: "not-coordinator" });
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
    expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
  });
  it("the coordinator can close after the owner turn ends", async () => {
    const f = await fixture(); ownerStart(f, "coordinator");
    f.protocol.ownerTurn.idle("coordinator", Date.now() + 1000);
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", ...CLOSE_RECEIPT }, ctx)).toMatchObject({ ok: true });
    expect(f.adapter.markResolved).toHaveBeenCalledWith("child", true, "tool", { closeCustodyId: expect.any(String) });
  });
  it.each([{ threadId: "child" }, { threadId: "child", resolved: true }])("a disabled project cannot close: %j", async args => {
    const f = await fixture();
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, args, { projectId: "proj_other", threadId: "any" })).toMatchObject({ ok: false, refusal: "not-enabled" });
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
  });
  it("background tool reopen is refused without writes", async () => {
    const f = await fixture();
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", resolved: false }, ctx)).toMatchObject({ ok: false, message: OWNER_TURN_REOPEN });
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
    expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
  });
  it("rechecks owner authorization after waiting for serialization", async () => {
    const f = await fixture(); ownerStart(f, "coordinator");
    let release!: () => void;
    const barrier = f.protocol.mutate('proj_test',() => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    const reopen = f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", resolved: false }, ctx);
    f.protocol.ownerTurn.idle("coordinator", Date.now() + 1000);
    release(); await barrier;
    expect(await reopen).toMatchObject({ ok: false, message: OWNER_TURN_REOPEN });
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
  });
  it("tool resolve with resolved false reopens and records the tool as the caller", async () => {
    const f = await fixture(); ownerStart(f, "coordinator"); vi.mocked(f.adapter.getMetadata).mockResolvedValue({ resolved: true });
    expect(await f.protocol.invoke(TOOL_NAMES.resolve, { threadId: "child", resolved: false }, ctx)).toMatchObject({ ok: true });
    expect(f.adapter.markResolved).toHaveBeenCalledWith("child", false, "tool");
  });
  it("owner resolve cascades to descendants", async () => {
    const f = await fixture();
    await f.protocol.setResolved("child", true, "proj_test", "coordinator");
    expect(f.adapter.markResolved).toHaveBeenCalledWith("grandchild", true, undefined);
  });
  it("shares the send window between forwarding and restarting", async () => {
    const f = await fixture(); f.config.caps.sendsPerWindow = 1; await f.brain.save(f.config);
    expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: "hello" }, ctx)).toMatchObject({ok:true});
    await mkdir(join(f.brain.path("proj_test"),"handoff"),{recursive:true});await writeFile(join(f.brain.path("proj_test"),"handoff/now.md"),"Continue");
    expect(await f.protocol.invoke(TOOL_NAMES.restart, {handoff:"handoff/now.md"}, ctx)).toMatchObject({ok:false, refusal:"cap-reached"});
  });
  it("stamps the Deviations section hash only on the owner's Brain save, and a save without the section clears it", async () => {
    const f = await fixture();
    const text = "## Deviations\n- `ui-no-review`: UI\n## Owner\nx";
    const read = await f.brain.readContext(ctx.projectId, "instructions");
    const saved = await f.protocol.mutate("proj_test", () => f.brain.saveInstructions(ctx.projectId, read.version, text));
    expect(f.kv.get("deviations-stamp:" + ctx.projectId)).toBe(deviationsHash(text));
    await f.protocol.mutate("proj_test", () => f.brain.saveInstructions(ctx.projectId, saved.version, "# none"));
    expect(f.kv.get("deviations-stamp:" + ctx.projectId)).toBeNull();
  });
  it("clears the stamp when it cannot be rewritten, so an older stamp cannot revive a removed entry", async () => {
    const f = await fixture();
    const text = "## Deviations\n- `ui-no-review`: UI\n";
    const read = await f.brain.readContext(ctx.projectId, "instructions");
    const saved = await f.protocol.mutate("proj_test", () => f.brain.saveInstructions(ctx.projectId, read.version, text));
    const set = f.adapter.kvSet.bind(f.adapter); let calls = 0;
    f.adapter.kvSet = vi.fn(async (k: string, v: unknown) => { if (k.startsWith("deviations-stamp:") && v !== null && ++calls) throw new Error("kv down"); return set(k, v); }) as never;
    await f.protocol.mutate("proj_test", () => f.brain.saveInstructions(ctx.projectId, saved.version, "## Deviations\n"));
    expect(f.kv.get("deviations-stamp:" + ctx.projectId)).toBeNull();
  });
  it("expires the send window independently of spawn reservations", async () => {
    const f = await fixture(); f.config.caps = { maxSpawns: 10, sendsPerWindow: 1, windowMs: 1000 }; await f.brain.save(f.config);
    vi.useFakeTimers(); vi.setSystemTime(100000);
    try {
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: "one" }, ctx)).toMatchObject({ok:true});
      expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: "two" }, ctx)).toMatchObject({refusal:"cap-reached"});
      vi.setSystemTime(101001);
      const loaded = await f.reload();
      expect(await loaded.protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: "three" }, ctx)).toMatchObject({ok:true});
      expect((await loaded.protocol.counters(ctx.projectId)).spawnTimes).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it("records idle results without sending and ignores old report counters", async () => {
    const f = await fixture();
    f.kv.set("counters:" + ctx.projectId, { spawnsUsed: 2, reportsSent: 4, reportTimes: [1], reportDeferred: { reason: "fuse", nextAt: null, notified: true } });
    expect(await f.protocol.counters(ctx.projectId)).toEqual({ spawnsUsed: 2, reportsSent: 0 });
    await f.protocol.idle({ thread: f.threads.get("child")!, lastAssistantText: "Finished work" });
    expect(f.adapter.sendToThread).not.toHaveBeenCalled();
    expect(f.kv.get("lastresult:child")).toBeUndefined();
  });
  it("keeps pause and resume working when oversized instructions block other tools with an explanation", async () => {
    const f = await fixture(); await writeFile(join(f.brain.path(ctx.projectId), "instructions.md"), "x".repeat(16001));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false, message: expect.stringContaining("16,000") });
    expect(await f.protocol.invoke(TOOL_NAMES.pause, {}, ctx)).toMatchObject({ ok: true, paused: true });
    expect(await f.protocol.invoke(TOOL_NAMES.resume, {}, ctx)).toMatchObject({ ok: true, paused: false });
    expect(await f.protocol.counters(ctx.projectId)).toEqual({ spawnsUsed: 0, reportsSent: 0 });
  });
  it("saves goals with hash conflicts, size bounds, symlink refusal and serialized concurrent writes", async () => {
    const f = await fixture(); const file = join(f.brain.path(ctx.projectId), "goal.md");
    const original = await f.brain.readContext(ctx.projectId, "goal");
    await expect(f.protocol.mutate('proj_test',() => f.brain.saveGoal(ctx.projectId, original.version, "x".repeat(8001)))).rejects.toThrow(/8,000/);
    const attempts = await Promise.allSettled(["first", "second"].map(text => f.protocol.mutate('proj_test',() => f.brain.saveGoal(ctx.projectId, original.version, text))));
    expect(attempts.map(row=>row.status)).toEqual(["fulfilled","rejected"]);
    expect(await readFile(file,"utf8")).toBe("first");
    const current = await f.brain.readContext(ctx.projectId,"goal");
    await writeFile(file,"external");
    await expect(f.protocol.mutate('proj_test',()=>f.brain.saveGoal(ctx.projectId,current.version,"draft"))).rejects.toThrow(/changed/i);
    const {unlink} = await import("node:fs/promises");
    await unlink(file); await symlink(join(f.brain.path(ctx.projectId),"instructions.md"),file);
    await expect(f.protocol.mutate('proj_test',()=>f.brain.saveGoal(ctx.projectId,current.version,"draft"))).rejects.toThrow(/symlink/i);
  });
  it("preserves an external instruction edit on stale save and rejects oversized drafts", async () => {
    const f = await fixture(); const file = join(f.brain.path(ctx.projectId), "instructions.md");
    const read = await f.brain.readContext(ctx.projectId, "instructions");
    await writeFile(file, "external edit");
    await expect(f.protocol.mutate('proj_test',() => f.brain.saveInstructions(ctx.projectId, read.version, "draft"))).rejects.toThrow(/changed/i);
    expect(await readFile(file, "utf8")).toBe("external edit");
    const current = await f.brain.readContext(ctx.projectId, "instructions");
    await expect(f.protocol.mutate('proj_test',() => f.brain.saveInstructions(ctx.projectId, current.version, "x".repeat(16001)))).rejects.toThrow(/16,000/);
    const saved = await f.protocol.mutate('proj_test',() => f.brain.saveInstructions(ctx.projectId, current.version, "Owner instructions"));
    expect(saved.text).toBe("Owner instructions");
    expect(await readFile(file, "utf8")).toBe("Owner instructions");
  });
  it("rejects traversal, unlisted topics and symlinked memory files", async () => {
    const f = await fixture(); const path = f.brain.path(ctx.projectId);
    await writeFile(join(path, "memory/MEMORY.md"), "[Topic](topic.md)\n[Link](link.md)");
    await writeFile(join(path, "memory/topic.md"), "topic");
    await symlink(join(path, "goal.md"), join(path, "memory/link.md"));
    expect((await f.brain.readContext(ctx.projectId, "memory", "topic.md")).text).toBe("topic");
    for (const name of ["../goal.md", "not-listed.md", "link.md"]) {
      await expect(f.brain.readContext(ctx.projectId, "memory", name)).rejects.toThrow();
    }
  });
  it("pointer remains under 4096 including failure wording and long paths", () => {
    for (const path of ["/lab/projects/proj_test", "/" + "x".repeat(10000)]) {
      const text = brainPointer(path, true);
      expect(text.length).toBeLessThan(4096);
      for (const fragment of ["goal.md", "instructions.md", "memory/MEMORY.md", "unless you are the coordinator", "do not work around", "do not retry", "Project brain unreadable:", "full permissions", "unavailable"]) expect(text).toContain(fragment);
    }
  });
  it("enable is idempotent, disable retains files and counters, reload retains enable", async () => {
    const f = await fixture(); const file = join(f.brain.path(ctx.projectId), "goal.md"); await writeFile(file, "Goal preserved");
    expect(await f.brain.enable(ctx.projectId, { providerId: "x", model: "y", effort: "z" })).toBe(false);
    const loaded = await f.reload(); expect(loaded.brain.pointer(ctx.projectId)).toContain(f.brain.path(ctx.projectId)); expect(loaded.brain.pointer(ctx.projectId)).toContain("wprojects_remember");
    await loaded.brain.disable(ctx.projectId); expect(loaded.brain.pointer(ctx.projectId)).toBeNull(); expect(await readFile(file, "utf8")).toBe("Goal preserved");
    expect((await f.reload()).brain.isEnabled(ctx.projectId)).toBe(false);
  });
  it("rejects oversized instructions and invalid project config", async () => {
    const f = await fixture(); const path = f.brain.path(ctx.projectId);
    await writeFile(join(path, "instructions.md"), "x".repeat(16001));
    await expect(f.brain.read(ctx.projectId)).rejects.toThrow("16,000");
    await f.brain.refresh(ctx.projectId); expect(f.brain.pointer(ctx.projectId)).toContain("unavailable");
    await writeFile(join(path, "instructions.md"), "");
    await writeFile(join(path, "project.json"), JSON.stringify({ ...f.config, caps: { maxSpawns: -1, } } satisfies Partial<ProjectConfig>));
    await expect(f.brain.read(ctx.projectId)).rejects.toThrow();
  });
});

it("a late watcher refresh cannot overwrite a saved coordinator identity or revive disabled context", async () => {
  const f = await fixture();
  let release!: (config: ProjectConfig) => void;
  let started!: () => void;
  let entered = new Promise<void>(resolve => { started = resolve; });
  const stale = structuredClone(f.config);
  const read = vi.spyOn(f.brain, "read").mockImplementationOnce(() => new Promise(resolve => { release = resolve; started(); }));
  const pending = f.brain.refresh(ctx.projectId);
  await entered;
  const updated = { ...f.config, coordinatorThreadId: "replacement" };
  await f.brain.save(updated); release(stale); await pending;
  expect(f.brain.cachedConfig(ctx.projectId)?.coordinatorThreadId).toBe("replacement");
  entered = new Promise<void>(resolve => { started = resolve; });
  read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; started(); }));
  const disabling = f.brain.refresh(ctx.projectId);
  await entered;
  await f.brain.disable(ctx.projectId); release(updated); await disabling;
  expect(f.brain.cachedConfig(ctx.projectId)).toBeUndefined();
  expect(f.brain.pointer(ctx.projectId)).toBeNull();
});

describe('acknowledged resolved input contract (M45)', () => {
  it('refuses resolved forwarding before reservation, marker or send', async () => {
    const f = await fixture(); vi.mocked(f.adapter.getMetadata).mockResolvedValue({ resolved: true });
    const before = structuredClone([...f.kv]);
    expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: 'child', text: 'No' }, ctx)).toMatchObject({ ok: false, refusal: 'resolved', message: 'Thread is resolved. Reopen first.' });
    expect([...f.kv]).toEqual(before); expect(f.adapter.patchMetadata).not.toHaveBeenCalled(); expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
  });
  it('fails closed on unreadable metadata before reservation', async () => {
    const f = await fixture(); vi.mocked(f.adapter.getMetadata).mockRejectedValue(new Error('unavailable'));
    expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: 'child', text: 'No' }, ctx)).toMatchObject({ ok: false });
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
  });
});

describe('serialized owner/request resolution', () => {
  it('acknowledges one request once across concurrent readers without sending', async () => {
    const f=await fixture();let metadata={resolved:true} as import('../types').ThreadMetadata;
    vi.mocked(f.adapter.getMetadata).mockImplementation(async()=>({...metadata}));
    vi.mocked(f.adapter.pendingRequests).mockResolvedValue([{id:'req_one',kind:'approval'}]);
    vi.mocked(f.adapter.patchMetadata).mockImplementation(async(_id,set)=>{metadata={...metadata,...set};});
    const read=()=>f.protocol.mutate('proj_test',()=>f.protocol.resolution.read('child'));
    const results=await Promise.all([read(),read()]);
    expect(results.every(r=>!r.resolved&&r.notice==='reopened by a request')).toBe(true);
    expect(f.adapter.patchMetadata).toHaveBeenCalledTimes(1);
    expect(metadata).toMatchObject({resolved:false,reopenRequestId:'req_one'});
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
  });
  it('retains resolved gating when request acknowledgment fails, then retries', async () => {
    const f=await fixture();vi.mocked(f.adapter.getMetadata).mockResolvedValue({resolved:true});
    vi.mocked(f.adapter.pendingRequests).mockResolvedValue([{id:'req_one',kind:'approval'}]);
    vi.mocked(f.adapter.patchMetadata).mockRejectedValueOnce(new Error('disk'));
    expect(await f.protocol.mutate('proj_test',()=>f.protocol.resolution.read('child'))).toMatchObject({resolved:true,error:expect.any(String)});
    expect(await f.protocol.mutate('proj_test',()=>f.protocol.resolution.read('child'))).toMatchObject({resolved:false,notice:'reopened by a request'});
  });
  it('validates scope and disallows Resolve while a request or execution is active', async () => {
    const f=await fixture();
    await expect(f.protocol.resolution.read('child','proj_other')).rejects.toThrow();
    await expect(f.protocol.resolution.read('foreign')).resolves.toMatchObject({ resolved: false, coordinatorId: '' }); // root Chat gate (chat-resolve-auto-archive)
    await expect(f.protocol.resolution.set('coordinator', true)).rejects.toThrow();
    f.threads.get('child')!.status='active';
    await expect(f.protocol.resolution.set('child',true)).rejects.toThrow();
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
  });
  it('refuses a send after UI Resolve and allows a fresh send after explicit reopen', async () => {
    const f=await fixture();let resolved=false;
    vi.mocked(f.adapter.getMetadata).mockImplementation(async()=>({resolved}));
    vi.mocked(f.adapter.markResolved).mockImplementation(async(_id,value)=>{resolved=value;});
    // Send preparation is unkeyed: await the close to exercise its metadata refusal.
    await f.protocol.mutate('proj_test',()=>f.protocol.resolution.set('child',true));
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'No'},ctx)).toMatchObject({ok:false,refusal:'resolved',delivery:'not-sent'});
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
    f.protocol.ownerTurn.input({ threadId: 'coordinator', ownerInput: true, turn: 'start', texts: ['Reopen it'] });
    f.protocol.ownerTurn.signal({ kind: 'active', threadId: 'coordinator' });
    expect(await f.protocol.invoke(TOOL_NAMES.resolve,{threadId:'child',resolved:false},ctx)).toMatchObject({ok:true});
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'Yes'},ctx)).toMatchObject({ok:true});
    expect(f.adapter.forwardToChild).toHaveBeenCalledTimes(1);
  });
  it('fences a send that reads unresolved metadata while UI Resolve holds the project', async () => {
    const f=await fixture();let resolved=false,closingChild=false;
    let beginMark!:()=>void,readTarget!:()=>void;
    const marking=new Promise<void>(r=>{beginMark=r;}),read=new Promise<void>(r=>{readTarget=r;});
    vi.mocked(f.adapter.getMetadata).mockImplementation(async id=>{
      const snapshot={resolved:id==='child'&&resolved};
      if(id==='child'&&closingChild)readTarget();
      return snapshot;
    });
    vi.mocked(f.adapter.markResolved).mockImplementation(async(id,value)=>{
      if(id==='child'){closingChild=true;beginMark();await read;resolved=value;}
    });
    const closing=f.protocol.mutate('proj_test',()=>f.protocol.resolution.set('child',true));
    try {
      await marking; // The revocation is active, but the child's mark has not committed.
      const sending=f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'No'},ctx);
      await closing; // The send read the old metadata; its claim must reject that snapshot.
      expect(await sending).toMatchObject({ok:false,refusal:'failed',delivery:'not-sent',phase:'reserve',message:'target or Project chat changed before the send; nothing was sent, resend'});
      expect(resolved).toBe(true);
      expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
      expect((await f.protocol.counters('proj_test')).sendTimes).toEqual([]);
    } finally { readTarget();await closing; }
  });
});

it('checks 80 managed task gates with one metadata batch, project read and graph walk',async()=>{
  const f=await fixture();const ids=Array.from({length:80},(_,i)=>'task'+i);
  f.adapter.metadataBatch=vi.fn(async()=>Object.fromEntries(ids.map(id=>[id,{coordinatorThreadId:'coordinator',resolved:false}])));
  f.adapter.threadGraph=vi.fn(async()=>ids.map(id=>({id,projectId:'proj_test',parentThreadId:'coordinator'})));
  f.brain.dispose();await f.brain.refresh(ctx.projectId); // isolate batch reads from the fixture's fs watcher
  const read=vi.spyOn(f.brain,'read');
  const result=await f.protocol.mutate('proj_test',()=>f.protocol.resolution.batch(ids));
  expect(result.errors).toEqual([]);expect(Object.keys(result.gates)).toHaveLength(80);
  expect(f.adapter.metadataBatch).toHaveBeenCalledTimes(1);expect(f.adapter.threadGraph).toHaveBeenCalledTimes(1);expect(read).toHaveBeenCalledTimes(1);
  expect(f.adapter.getThread).toHaveBeenCalledTimes(1);expect(f.adapter.isDescendant).not.toHaveBeenCalled();expect(f.adapter.pendingRequests).not.toHaveBeenCalled();
});

it('distinguishes absent namespace metadata from a malformed batch row',async()=>{
  const f=await fixture();f.adapter.metadataBatch=vi.fn(async()=>({grandchild:null}));
  f.adapter.threadGraph=vi.fn(async()=>[...f.threads.values()].map(t=>({id:t.id,projectId:t.projectId,parentThreadId:t.parentThreadId})));
  const result=await f.protocol.mutate('proj_test',()=>f.protocol.resolution.batch(['child','grandchild']));
  expect(result.gates.child).toMatchObject({resolved:false});expect(result.errors).toEqual(['grandchild']);
});

it('keeps an archived task resolved if environment restore fails and retries before opening input', async()=>{
  const f=await fixture(); let resolved=false; let archived=true; const events:string[]=[];
  vi.mocked(f.adapter.getThread).mockImplementation(async id=>id==='child'?{...thread('child','coordinator'),archivedAt:archived?123:null}:f.threads.get(id)??null);
  let reopenPending=false;
  vi.mocked(f.adapter.getMetadata).mockImplementation(async()=>({resolved,reopenPending}));
  vi.mocked(f.adapter.patchMetadata).mockImplementation(async(_id,set)=>{resolved=set.resolved??resolved;reopenPending=set.reopenPending??reopenPending;events.push('mark:true')});
  vi.mocked(f.adapter.markResolved).mockImplementation(async(_id,value)=>{resolved=value;events.push(`mark:${value}`)});
  (f.adapter as any).prepareReopen=vi.fn(async()=>{events.push('prepare');archived=false;if(events.filter(x=>x==='prepare').length===1)throw Error('restore refused')});
  await expect(f.protocol.resolution.set('child',false)).rejects.toThrow();
  expect(resolved).toBe(true);expect(events).toEqual(['mark:true','prepare']);
  await f.protocol.resolution.set('child',false);
  expect(resolved).toBe(false);expect(events).toEqual(['mark:true','prepare','prepare','mark:false']);
});

it('does not auto-reopen a partially restored task for a pending request',async()=>{
  const f=await fixture();
  vi.mocked(f.adapter.getMetadata).mockResolvedValue({resolved:true,reopenPending:true} as any);
  vi.mocked(f.adapter.pendingRequests).mockResolvedValue([{id:'req_one',kind:'approval'}]);
  expect(await f.protocol.resolution.read('child')).toMatchObject({resolved:true});
  expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
});

it('reopens an ordinary resolved task without touching its environment',async()=>{
  const f=await fixture();vi.mocked(f.adapter.getMetadata).mockResolvedValue({resolved:true});
  await f.protocol.resolution.set('child',false);
  expect(f.adapter.prepareReopen).not.toHaveBeenCalled();
  expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
  expect(f.adapter.markResolved).toHaveBeenCalledWith('child',false,undefined);
});

it('does not erase a pending restore receipt when Resolve is repeated',async()=>{
  const f=await fixture();vi.mocked(f.adapter.getMetadata).mockResolvedValue({resolved:true,reopenPending:true});
  await expect(f.protocol.resolution.set('child',true)).rejects.toThrow('Finish reopening');
  expect(f.adapter.markResolved).not.toHaveBeenCalled();
});


it('types queued and new work as conflict once protocol disposal starts', async () => {
  const f = await fixture();
  let release!: () => void;
  const barrier = new Promise<void>(resolve=>{release=resolve;});
  let started!: () => void;
  const entered=new Promise<void>(resolve=>{started=resolve;});
  const first=f.protocol.mutate('proj_test',()=>{started(); return barrier;});
  await entered;
  const queued=f.protocol.mutate('proj_test',async()=>true).catch(e=>e);
  const disposing=f.protocol.dispose();
  release(); await first; await disposing;
  expect(await queued).toMatchObject({code:'conflict',message:'WProjects is unloading'});
  await expect(f.protocol.mutate('proj_test',async()=>true)).rejects.toMatchObject({code:'conflict'});
});

it.each(['missing','outside','symlink','size'])('2g review H1 returns a structured handoff refusal for %s',async reason=>{
 const f=await fixture(),root=f.brain.path(ctx.projectId);await mkdir(join(root,'handoff'),{recursive:true});
 let path=join(root,'handoff','missing.md');
 if(reason==='outside'){path=join(root,'outside.md');await writeFile(path,'outside');}
 if(reason==='symlink'){await writeFile(join(root,'handoff','valid.md'),'valid');path=join(root,'handoff','link.md');await symlink(join(root,'handoff','valid.md'),path);}
 if(reason==='size'){path=join(root,'handoff','large.md');await writeFile(path,'x'.repeat(16001));}
 const result=await f.protocol.invoke(TOOL_NAMES.restart,{handoff:path},ctx);
 expect(result).toMatchObject({ok:false,refusal:'invalid-args',message:expect.stringMatching(/handoff/i)});
 if(result.ok)throw Error('Expected a handoff refusal');
 const diagnosis:Record<string,RegExp>={missing:/ENOENT|not found|no such/i,outside:/inside.*handoff/i,symlink:/symlink/i,size:/nonempty bounded|size/i};
 expect(result.message).toMatch(diagnosis[reason]!);
 expect(result.message).not.toContain('WProjects operation failed');expect(f.adapter.restartCoordinator).not.toHaveBeenCalled();
});
it('2g review M2 wake send failure preserves its counter and returns the diagnosis',async()=>{
 const f=await fixture(),key='route-wake:grandchild';f.kv.set(key,{count:2,dueAt:123});
 f.adapter.scheduleSend=vi.fn(async()=>{throw Error('Hidden service turns v1 unavailable; delivery remains pending');});
 expect(await f.protocol.invoke(TOOL_NAMES.wake,{inMinutes:1},{...ctx,threadId:'grandchild'})).toMatchObject({ok:false,refusal:'failed',message:expect.stringContaining('Hidden service turns v1 unavailable')});
 expect(f.kv.get(key)).toEqual({count:2,dueAt:123});
});

describe('direction queue tool',()=>{
 it('returns the committed queue receipt when post-create fill cannot read metadata',async()=>{
  const f=await fixture();await setupExplicit(f);
  f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));
  f.adapter.metadataBatch=async()=>{throw Error('metadata unavailable');};
  const protocol=queueProtocol(f,{readOutcome:async()=>undefined,hasAnyOutcome:async()=>false,latestWorkOutcome:async()=>({running:false,state:'none'}),latestTerminal:async()=>undefined});
  const created=await protocol.invoke(TOOL_NAMES.queue,{action:'create',name:'Retained'},ctx) as any;
  expect(created).toMatchObject({ok:true,queueId:expect.any(String),pass:{started:[],stopped:{scope:'project',code:'failed'}}});
  expect(await protocol.queues.queues(ctx.projectId)).toMatchObject([{id:created.queueId,name:'Retained'}]);
  await protocol.dispose();
 });

 const q=(action:Record<string,unknown>)=>({action:'list',...action});
 it('refuses direction/helper/unmanaged callers and raw overrides',async()=>{
  const f=await fixture();await setupExplicit(f);vi.mocked(f.adapter.kvGet);f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));
  for(const threadId of ['child','grandchild','foreign'])expect(await f.protocol.invoke(TOOL_NAMES.queue,q({}),{...ctx,threadId})).toMatchObject({ok:false,refusal:'not-coordinator'});
  expect(await f.protocol.invoke(TOOL_NAMES.queue,q({action:'add',queueId:'q',items:[{title:'T',role:'builder',prompt:'P',profile:'general',providerId:'codex'}]}),ctx)).toMatchObject({ok:false,refusal:'invalid-args'});
  expect(await f.protocol.invoke(TOOL_NAMES.queue,q({action:'concurrency',value:21}),ctx)).toMatchObject({ok:false,refusal:'invalid-args'});
 });
 it('dispatches with a fake port, stamps claims and fills only after work ends',async()=>{
  const f=await fixture();await setupExplicit(f);f.config.caps={maxSpawns:500,maxChildren:10,spawnsPerWindow:60};await f.brain.save(f.config);
  f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));const metadata=new Map<string,any>();let count=0;let done=false;
  f.adapter.metadataBatch=async ids=>Object.fromEntries(ids.map(id=>[id,metadata.get(id)??{}]));
  vi.mocked(f.adapter.spawnChild).mockImplementation(async args=>{const t=thread(`qchild${++count}`,'coordinator');f.threads.set(t.id,t);metadata.set(t.id,args.metadata);return t;});
  const protocol=queueProtocol(f,{readOutcome:async()=>undefined,hasAnyOutcome:async()=>done,latestWorkOutcome:async()=>({running:false,state:'none'}),latestTerminal:async(_p,id)=>done&&id==='qchild1'?{outcomeId:'r',kind:'result',createdAt:1}:undefined});
  const created=await protocol.invoke(TOOL_NAMES.queue,{action:'create',name:'Build'},ctx) as any;expect(created.ok).toBe(true);
  const added=await protocol.invoke(TOOL_NAMES.queue,{action:'add',queueId:created.queueId,items:Array.from({length:7},(_,i)=>({title:`Task ${i}`,role:'builder',prompt:'Work',profile:'general'}))},ctx) as any;
  expect(added.pass.started).toHaveLength(5);expect(count).toBe(5);expect(metadata.get('qchild1').directionQueue).toMatchObject({queueId:created.queueId,claimId:expect.any(String)});
  done=true;protocol.queues.kick(ctx.projectId);await protocol.queues.drain();expect(count).toBe(6);
  const list=await protocol.invoke(TOOL_NAMES.queue,{action:'list'},ctx) as any;expect(list.concurrency).toMatchObject({occupied:5,free:0});await protocol.dispose();
 });
});

it('typed spawn distinguishes catalog, provider, capacity, deterministic and pre-creation refusals',async()=>{
 const f=await fixture();await setupExplicit(f);const config=await f.brain.read(ctx.projectId);const view=await f.protocol.profiles.read(config);const args={role:'builder',profile:'general',prompt:'Work'};
 expect(await f.protocol.spawnManaged(config,{...view,catalogError:'catalog read failed'},args,ctx)).toMatchObject({kind:'refused',scope:'project'});
 expect(await f.protocol.spawnManaged(config,{...view,providers:view.providers.map(p=>({...p,state:'models-failed' as const,loadError:{code:'timeout',message:'timeout'},models:[]})),excluded:[{id:'general',reason:'arbitrary',code:'models-failed:timeout'}]},args,ctx)).toMatchObject({kind:'refused',scope:'project'});
 // A provider-level failure (unavailable, e.g. a lapsed login) can heal: it stops the project pass, not this item (any-provider-spawn D2, review M1).
 expect(await f.protocol.spawnManaged(config,{...view,providers:view.providers.map(p=>({...p,available:false,state:'unavailable' as const})),excluded:[{id:'general',reason:'arbitrary',code:'provider-unavailable'}]},args,ctx)).toMatchObject({kind:'refused',scope:'project'});
 expect(await f.protocol.spawnManaged(config,{...view,profiles:view.profiles.map(p=>({...p,enabled:false}))},args,ctx)).toMatchObject({kind:'refused',scope:'item'});
 expect(await f.protocol.spawnManaged(config,{...view,profiles:view.profiles.map(p=>({...p,maxConcurrent:0}))},args,ctx)).toMatchObject({kind:'refused',scope:'project'});
 vi.mocked(f.adapter.spawnChild).mockRejectedValue(Error('precreate failed'));
 expect(await f.protocol.spawnManaged(config,view,args,ctx)).toMatchObject({kind:'refused',scope:'project'});
 vi.mocked(f.adapter.spawnChild).mockRejectedValue(Object.assign(new Error('Service tier readback mismatch'),{createdThreadId:'broken'}));
 expect(await f.protocol.spawnManaged(config,view,args,ctx)).toMatchObject({kind:'created-failed',threadId:'broken',message:expect.stringContaining('Service tier readback mismatch')});
});

it('queue mutations return the pass refusal and explicit release retains its warning',async()=>{
 const f=await fixture();await setupExplicit(f);f.config.paused=true;await f.brain.save(f.config);
 f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));f.adapter.metadataBatch=async()=>({});
 const port={readOutcome:async()=>undefined,hasAnyOutcome:async()=>false,latestWorkOutcome:async()=>({running:false,state:'none' as const}),latestTerminal:async()=>undefined};
 const protocol=queueProtocol(f,port);
 try{
  const invoke=(args:unknown)=>protocol.invoke(TOOL_NAMES.queue,args,ctx) as Promise<any>;
  const created=await invoke({action:'create',name:'Paused work'});expect(created.pass.stopped).toMatchObject({scope:'project'});
  const added=await invoke({action:'add',queueId:created.queueId,items:[0,1].map(i=>({title:`T${i}`,role:'builder',profile:'general',prompt:'P'}))});expect(added.pass.stopped.scope).toBe('project');
  expect(await invoke({action:'cancel',queueId:created.queueId,itemId:added.itemIds[0]})).toMatchObject({ok:true,pass:{stopped:{scope:'project'}}});
  const record=(await protocol.queues.queues(ctx.projectId))[0]!;record.items[1]!.start={claimId:'unbound',claimedAt:1,unconfirmed:{at:2,why:'absent'}};f.kv.set(`dq:${ctx.projectId}:${record.id}`,record);
  const list=await invoke({action:'list',queueId:record.id});expect(list.queues[0].items[1]).toMatchObject({status:'starting',unconfirmedDetail:{at:2,why:'absent'}});
  expect(await invoke({action:'release',queueId:record.id,itemId:added.itemIds[1]})).toMatchObject({ok:true,warning:expect.stringContaining('created later'),pass:{stopped:{scope:'project'}}});
  expect(await invoke({action:'concurrency',value:2})).toMatchObject({ok:true,concurrency:2,pass:{stopped:{scope:'project'}}});expect(f.adapter.spawnChild).not.toHaveBeenCalled();
 }finally{await protocol.dispose();}
});

it('queue validates every action and the full add before writing briefs',async()=>{
 const f=await fixture();await setupExplicit(f);f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));
 const valid={title:'T',role:'builder',profile:'general',prompt:'P'};const invalid=[
  {action:'create',name:''},{action:'list',extra:true},{action:'cancel',queueId:'missing'},
  {action:'release',queueId:'missing',itemId:'missing'},{action:'concurrency',value:0},
  {action:'add',queueId:'missing',items:[{title:'T',role:'builder',prompt:'P'}]},
  {action:'add',queueId:'missing',items:[valid,{...valid,profile:'missing'}]},
  ...['providerId','model','permissionMode','serviceTier'].map(field=>({action:'add',queueId:'missing',items:[{...valid,[field]:'override'}]})),
 ];const before=structuredClone([...f.kv]);
 for(const args of invalid)expect(await f.protocol.invoke(TOOL_NAMES.queue,args,ctx)).toMatchObject({ok:false});
 expect([...f.kv]).toEqual(before);expect(f.adapter.spawnChild).not.toHaveBeenCalled();
});

it('queue rechecks the current profile when a paused item starts',async()=>{
 const f=await fixture();await setupExplicit(f);f.config.paused=true;await f.brain.save(f.config);f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));f.adapter.metadataBatch=async()=>({});
 const protocol=queueProtocol(f,{readOutcome:async()=>undefined,hasAnyOutcome:async()=>false,latestWorkOutcome:async()=>({running:false,state:'none'}),latestTerminal:async()=>undefined});
 try{
  const created=await protocol.invoke(TOOL_NAMES.queue,{action:'create',name:'Q'},ctx) as any;
  expect(await protocol.invoke(TOOL_NAMES.queue,{action:'add',queueId:created.queueId,items:[{title:'T',role:'builder',profile:'general',prompt:'P'}]},ctx)).toMatchObject({ok:true});
  const path=protocol.profiles.file(ctx.projectId),raw=JSON.parse(await readFile(path,'utf8'));raw.profiles[0].enabled=false;await writeFile(path,JSON.stringify(raw));
  expect(await protocol.invoke(TOOL_NAMES.resume,{},ctx)).toMatchObject({ok:true});await protocol.queues.drain();
  expect((await protocol.queues.queues(ctx.projectId))[0]!.items[0]!.refusal?.scope).toBe('item');expect(f.adapter.spawnChild).not.toHaveBeenCalled();
 }finally{await protocol.dispose();}
});

it('applying a pack retries a persisted queue blocked by setup-required',async()=>{
 const f=await fixture();const {presetProfiles}=await import('./profiles-presets');const profiles=await presetProfiles('gpt');
 vi.mocked(f.adapter.providerCatalog).mockResolvedValue([{id:'codex',available:true,state:"ready",permissionModes:['full','accept-edits'],models:profiles.map(p=>({model:p.model,defaultReasoningEffort:p.effort.default,supportedReasoningEfforts:[...new Set([p.effort.min,p.effort.default,p.effort.max])].map(reasoningEffort=>({reasoningEffort}))}))}]);
 vi.mocked(f.adapter.writeBrainFile).mockImplementation(async(_root,path,text,expected)=>{let current:string|null=null;try{current=await readFile(path,'utf8');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}if((current===null?null:createHash('sha256').update(current).digest('hex'))!==expected)return false;await mkdir(join(path,'..'),{recursive:true});await writeFile(path,text);return true;});
 f.adapter.kvList=async p=>[...f.kv.keys()].filter(k=>k.startsWith(p));f.adapter.metadataBatch=async()=>({});
 const protocol=queueProtocol(f,{readOutcome:async()=>undefined,hasAnyOutcome:async()=>false,latestWorkOutcome:async()=>({running:false,state:'none'}),latestTerminal:async()=>undefined});
 try{
  const queue=await protocol.queues.create(ctx.projectId,'Persisted');await protocol.queues.add(ctx.projectId,queue.id,[{title:'T',role:'builder',profile:'general',prompt:'P'}]);
  expect((await protocol.queues.fillUnlocked(ctx.projectId)).stopped).toMatchObject({scope:'project'});expect(f.adapter.spawnChild).not.toHaveBeenCalled();
  expect(await protocol.invoke(TOOL_NAMES.applyPack,{pack:'gpt'},ctx)).toMatchObject({ok:true});await protocol.queues.drain();expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
 }finally{await protocol.dispose();}
});

it.each(['result','failure','question','scope-change'] as const)('real 2a %s releases a queue slot only for a terminal report after work ends',async kind=>{
 const f=await fixture();await setupExplicit(f);f.config.caps={maxSpawns:500,maxChildren:10,spawnsPerWindow:60};await f.brain.save(f.config);
 const metadata=new Map<string,any>();let count=0,running=true;
 f.adapter.metadataBatch=async ids=>Object.fromEntries(ids.map(id=>[id,metadata.get(id)??{}]));
 const getMetadata=f.adapter.getMetadata;f.adapter.getMetadata=async id=>metadata.get(id)??getMetadata(id);
 vi.mocked(f.adapter.spawnChild).mockImplementation(async args=>{const t=thread(`qchild${++count}`,'coordinator');f.threads.set(t.id,t);metadata.set(t.id,args.metadata);return t;});
 vi.mocked(f.adapter.outcomeHost).mockImplementation(async id=>id==='qchild1'?{seq:3,active:running?{id:'work',kind:'work',seq:1,running}:undefined,latestWork:{id:'work',kind:'work',seq:1,running}}:{seq:0});
 const protocol=queueProtocol(f,new Outcomes(f.adapter,Date.now));
 try{
  await protocol.invoke(TOOL_NAMES.queue,{action:'concurrency',value:1},ctx);
  const created=await protocol.invoke(TOOL_NAMES.queue,{action:'create',name:'Real outcomes'},ctx) as any;
  const added=await protocol.invoke(TOOL_NAMES.queue,{action:'add',queueId:created.queueId,items:[0,1].map(i=>({title:`Task ${i}`,role:'builder',prompt:'Work',profile:'general'}))},ctx) as any;
  expect(added.pass.started).toHaveLength(1);expect(count).toBe(1);
  const report=await protocol.invoke(TOOL_NAMES.outcome,{kind,summary:'Reported',...(kind==='question'?{question:'Choose?'}:{})},{...ctx,threadId:'qchild1',turnId:'work'});
  expect(report).toMatchObject({ok:true,outcomeId:expect.any(String)});
  protocol.queues.kick(ctx.projectId);await protocol.queues.drain();expect(count).toBe(1);
  running=false;
  await protocol.idle({thread:f.threads.get('qchild1')!,lastAssistantText:null});await protocol.queues.drain();
  const terminal=kind==='result'||kind==='failure';expect(count).toBe(terminal?2:1);
  const view=await protocol.invoke(TOOL_NAMES.queue,{action:'list'},ctx) as any;
  expect(view.queues[0].items[0].status).toBe(kind==='result'?'finished':kind==='failure'?'failed':'running');
 }finally{await protocol.dispose();}
});


describe("honest wprojects_send result", () => {
  const SECRET = "secret-instruction-text";
  const http = (status: number, code: string | null = null) => Object.assign(new Error(`HTTP ${status}: rejected`), { name: "BbHttpError", status, code });
  async function honest() {
    const f = await fixture(); const log = vi.fn();
    const protocol = modelsProtocol(f.adapter, f.brain, async () => null, undefined, log);
    const slots = async () => (await protocol.counters(ctx.projectId)).sendTimes ?? [];
    const send = (extra: object = {}, call: ToolContext = ctx) => protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: SECRET, ...extra }, call);
    const forward = (impl: () => Promise<unknown>) => { f.adapter.forwardToChild = vi.fn(impl) as never; };
    return { ...f, protocol, log, slots, send, forward };
  }
  const oneLog = (log: ReturnType<typeof vi.fn>, phase: string) => {
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    expect(line).toContain("wprojects_send"); expect(line).toContain(`phase=${phase}`); expect(line).toContain("thread=child");
    expect(line).not.toContain(SECRET);
    return line;
  };

  it("reports sent and queued only from the host's answer", async () => {
    const f = await honest();
    f.forward(async () => ({ delivery: "queued" }));
    expect(await f.send()).toEqual({ ok: true, threadId: "child", delivery: "queued" });
    f.forward(async () => ({ delivery: "sent" }));
    expect(await f.send()).toEqual({ ok: true, threadId: "child", delivery: "sent" });
    expect(await f.slots()).toHaveLength(2); expect(f.log).not.toHaveBeenCalled();
  });
  it.each([400, 404, 409])("host status %i is not-sent: slot released, no mark, one log entry", async status => {
    const f = await honest();
    f.forward(async () => { throw http(status, "invalid_request"); });
    const result = await f.send();
    expect(result).toMatchObject({ ok: false, refusal: "failed", delivery: "not-sent", phase: "send" });
    expect((result as { message: string }).message).toContain(`HTTP ${status}`);
    expect((result as { message: string }).message).not.toContain("inspect the project configuration");
    expect(await f.slots()).toEqual([]); expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
    expect(oneLog(f.log, "send")).toContain(`status=${status}`);
  });
  it("the unknown advice names a field wprojects_report returns, and a send then report finds the text", async () => {
    const f = await honest(); const sent: string[] = [];
    f.forward(async () => { throw Object.assign(new Error("timed out"), { name: "BbRequestTimeoutError" }); });
    f.adapter.recentInputs = vi.fn(async () => sent.map(text => ({ at: 5, initiator: "agent", senderThreadId: "coordinator", state: "accepted", text }))) as never;
    const result = await f.send() as unknown as { delivery: string; message: string; attemptedAt: number };
    expect(result.delivery).toBe("unknown"); expect(result.message).toContain("recentInputs");
    expect(result.attemptedAt).toBeGreaterThan(0); expect(result.message).toContain("attemptedAt");
    sent.push(SECRET); // the host did deliver it after all
    const report = await f.protocol.invoke(TOOL_NAMES.report, { threadId: "child" }, ctx) as unknown as { recentInputs: { text: string }[] };
    expect(report.recentInputs.some(i => i.text.includes(SECRET))).toBe(true);
  });
  it("an invalid sender is not-sent and releases the slot", async () => {
    const f = await honest();
    f.forward(async () => { throw Object.assign(new Error("Sender thread is invalid"), { code: "invalid-sender" }); });
    expect(await f.send()).toMatchObject({ ok: false, delivery: "not-sent", phase: "send", message: expect.stringContaining("not a valid sender") });
    expect(await f.slots()).toEqual([]);
  });
  it.each([
    ["500", () => http(500)], ["408", () => http(408)], ["429", () => http(429)],
    ["request timeout", () => Object.assign(new Error("timed out"), { name: "BbRequestTimeoutError" })],
    ["connection loss", () => new TypeError("fetch failed")], ["no status", () => new Error("boom")],
  ])("%s is delivery unknown: slot stays spent, caller told to read first", async (_label, make) => {
    const f = await honest();
    f.forward(async () => { throw make(); });
    const result = await f.send() as { message: string };
    expect(result).toMatchObject({ ok: false, refusal: "delivery-unknown", delivery: "unknown", phase: "send" });
    expect(result.message).toContain("wprojects_report"); expect(result.message).not.toContain("inspect the project configuration");
    expect(await f.slots()).toHaveLength(1); expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
    oneLog(f.log, "send");
  });
  it("an unclassifiable error names the phase and the error name in one log entry", async () => {
    const f = await honest();
    f.forward(async () => { throw new RangeError(SECRET); });
    expect(await f.send()).toMatchObject({ delivery: "unknown" });
    expect(oneLog(f.log, "send")).toContain("error=RangeError");
  });
  it("refusals before the host call are not-sent with their phase and nothing was sent", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "sent" }));
    expect(await f.send({}, { ...ctx, threadId: "foreign" })).toMatchObject({ ok: false, refusal: "not-coordinator", delivery: "not-sent", phase: "gate" });
    f.threads.get("child")!.archivedAt = 1;
    expect(await f.send()).toMatchObject({ ok: false, refusal: "resolved", delivery: "not-sent", phase: "target" });
    f.threads.get("child")!.archivedAt = null as never;
    f.config.caps.sendsPerWindow = 0; await f.brain.save(f.config);
    expect(await f.send()).toMatchObject({ ok: false, refusal: "cap-reached", delivery: "not-sent", phase: "reserve" });
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled(); expect(await f.slots()).toEqual([]);
    expect(f.log).not.toHaveBeenCalled(); // typed refusals are answers, not exceptions
  });
  it("an unexpected failure in the target read or the slot write is not-sent, logged once", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "sent" }));
    const read = f.adapter.getMetadata; f.adapter.getMetadata = vi.fn(async () => { throw new Error("host read failed"); }) as never;
    expect(await f.send()).toMatchObject({ ok: false, delivery: "not-sent", phase: "target", message: expect.stringContaining("nothing was sent") });
    oneLog(f.log, "target"); f.log.mockClear(); f.adapter.getMetadata = read;
    const set = f.adapter.kvSet; f.adapter.kvSet = vi.fn(async () => { throw new Error("kv down"); }) as never;
    expect(await f.send()).toMatchObject({ ok: false, delivery: "not-sent", phase: "reserve" });
    oneLog(f.log, "reserve"); f.adapter.kvSet = set;
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled(); expect(await f.slots()).toEqual([]);
  });
  it("a failed mark after acceptance is a warning on a successful result, not a refusal", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "sent" }));
    f.adapter.patchMetadata = vi.fn(async () => { throw new Error("metadata write failed"); }) as never;
    expect(await f.send()).toEqual({ ok: true, threadId: "child", delivery: "sent", warnings: [{ phase: "mark", code: "Error" }] });
    expect(await f.slots()).toHaveLength(1); oneLog(f.log, "mark");
  });
  it("marks the child only after the host accepted", async () => {
    const f = await honest(); const order: string[] = [];
    f.forward(async () => { order.push("send"); return { delivery: "sent" }; });
    f.adapter.patchMetadata = vi.fn(async () => { order.push("mark"); }) as never;
    await f.send(); expect(order).toEqual(["send", "mark"]);
    expect(f.adapter.patchMetadata).toHaveBeenCalledWith("child", { forwarded: true });
  });
  it("a failed consultation-reply step after acceptance is a warning naming phase reply", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "queued" }));
    vi.spyOn(f.protocol.router, "replyAssociation").mockResolvedValue(); vi.spyOn(f.protocol.router, "reserveReply").mockResolvedValue({ outcomeId: "o1", token: "t1" });
    vi.spyOn(f.protocol.router, "finishReply").mockRejectedValue(Object.assign(new Error("kv"), { name: "KvError" }));
    expect(await f.send({ replyToOutcomeId: "o1" })).toEqual({ ok: true, threadId: "child", delivery: "queued", warnings: [{ phase: "reply", code: "KvError" }] });
    oneLog(f.log, "reply");
  });
  it("a call aborted before the host call sends nothing and keeps no slot", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "sent" }));
    expect(await f.send({}, { ...ctx, signal: AbortSignal.abort() })).toMatchObject({ ok: false, delivery: "not-sent", phase: "gate" });
    const controller = new AbortController(); const read = f.adapter.getThread;
    f.adapter.getThread = vi.fn(async (id: string) => { if (id === "child") controller.abort(); return read(id); }) as never;
    expect(await f.send({}, { ...ctx, signal: controller.signal })).toMatchObject({ ok: false, delivery: "not-sent", phase: "target" });
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled(); expect(await f.slots()).toEqual([]);
  });
  it("names the host's code in a not-sent message so the caller can fix the cause", async () => {
    const f = await honest();
    f.forward(async () => { throw http(409, "thread_not_writable"); });
    expect(await f.send()).toMatchObject({ delivery: "not-sent", message: expect.stringContaining("HTTP 409 thread_not_writable") });
  });
  it("a thrown null or undefined is classified, not a crash", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "sent" }));
    f.adapter.getMetadata = vi.fn(async () => { throw null; }) as never;
    expect(await f.send()).toMatchObject({ ok: false, delivery: "not-sent", phase: "target" });
    f.forward(async () => { throw undefined; });
    f.adapter.getMetadata = vi.fn(async () => ({ projectChild: true, coordinatorThreadId: "coordinator" })) as never;
    expect(await f.send()).toMatchObject({ ok: false, delivery: "unknown", phase: "send" });
  });
  it("hands the abort signal to the adapter so the check can sit next to the host call", async () => {
    const f = await honest(); f.forward(async () => ({ delivery: "sent" }));
    const signal = new AbortController().signal;
    await f.send({}, { ...ctx, signal });
    expect(f.adapter.forwardToChild).toHaveBeenCalledWith("child", SECRET, "coordinator", undefined, signal, expect.any(Function));
  });
  it("logs an unexpected failure of any other tool once, with the tool name and no message text", async () => {
    const f = await fixture(); const log = vi.fn();
    const protocol = modelsProtocol(f.adapter, f.brain, async () => { throw new RangeError(SECRET); }, undefined, log);
    expect(await protocol.invoke(TOOL_NAMES.report, { threadId: "child" }, ctx)).toMatchObject({ ok: false, refusal: "failed" });
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    expect(line).toContain("wprojects_report"); expect(line).toContain("error=RangeError"); expect(line).not.toContain(SECRET);
  });
  it("records a slow host call without claiming a project queue hold", async () => {
    const f = await fixture(); const log = vi.fn(); let clock = 1_000_000;
    f.adapter.forwardToChild = vi.fn(async () => { clock += 12_000; return { delivery: "sent" as const }; }) as never;
    const protocol = modelsProtocol(f.adapter, f.brain, async () => null, () => clock, log);
    expect(await protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: SECRET }, ctx)).toMatchObject({ ok: true });
    const lines = log.mock.calls.map(c => String(c[0]));
    expect(lines.filter(l => l.includes("slow host call"))).toHaveLength(1);
    expect(lines.filter(l => l.includes("held the queue"))).toHaveLength(0);
    for (const l of lines) { expect(l).toContain("wprojects_send"); expect(l).not.toContain(SECRET); }
    log.mockClear(); clock = 2_000_000; f.adapter.forwardToChild = vi.fn(async () => ({ delivery: "sent" as const })) as never;
    await protocol.invoke(TOOL_NAMES.send, { threadId: "child", text: SECRET }, ctx);
    expect(log).not.toHaveBeenCalled();
  });
  it("an adapter that returns nothing still counts as accepted (the call did not throw)", async () => {
    const f = await honest(); f.forward(async () => undefined);
    expect(await f.send()).toMatchObject({ ok: true, delivery: "sent" });
  });
});

it('P4 explicit sweep uses canonical reads without profile setup or any persistence, and is coordinator-only',async()=>{
 const f=await fixture();
 f.adapter.archiveObservation=read=>read();
 const child=f.threads.get('child')!;child.updatedAt=100;child.latestAttentionAt=100;
 f.adapter.archiveReadPage=vi.fn(async()=>({rows:[{id:'child',parentThreadId:'coordinator',archivedAt:null}],hasMore:false}));
 f.adapter.rootThread=vi.fn(async id=>{const t=f.threads.get(id);return t?{...t,archivedAt:null,updatedAt:100,pinned:false}:null;});
 f.adapter.workOutcomes={latestWorkOutcome:async()=>({state:'none',running:false}),hasAnyOutcome:async()=>false,readOutcome:async()=>undefined,latestTerminal:async()=>undefined};
 const kvBefore=structuredClone([...f.kv]);const configBefore=await f.brain.read('proj_test');
 for(const fn of [f.adapter.kvSet,f.adapter.kvDelete,f.adapter.patchMetadata,f.adapter.markResolved,f.adapter.sendUserMessage])vi.mocked(fn).mockClear();
 const result=await f.protocol.invoke(TOOL_NAMES.sweep,{section:'archiveCandidates'},{projectId:'proj_test',threadId:'coordinator'});
 expect(result).toMatchObject({ok:true,archive:{authority:'discovery-only',execution:{enabled:false},rows:[{id:'child',disposition:'retained'}],incomplete:expect.arrayContaining(['native-contract','native-closure','environment-users','review-custody','recovery'])}});
 expect([...f.kv]).toEqual(kvBefore);expect(await f.brain.read('proj_test')).toEqual(configBefore);
 for(const fn of [f.adapter.kvSet,f.adapter.kvDelete,f.adapter.patchMetadata,f.adapter.markResolved,f.adapter.sendUserMessage])expect(fn).not.toHaveBeenCalled();
 expect(await f.protocol.invoke(TOOL_NAMES.sweep,{section:'archiveCandidates'},{projectId:'proj_test',threadId:'child'})).toMatchObject({ok:false,refusal:'not-coordinator'});
});

it('reads profiles without waiting for a project mutation and isolates other projects',async()=>{
 const f=await fixture();let release!:()=>void;
 const held=f.protocol.mutate('proj_test',()=>new Promise<void>(r=>{release=r;}));
 try{
  await Promise.resolve();
  const result=await f.protocol.invoke(TOOL_NAMES.profiles,{},ctx);expect(result.ok).toBe(true);
  expect(await f.protocol.mutate('proj_other',async()=>42)).toBe(42);
 }finally{release();await held;}
});
it('queue preparation has no independent provider read',async()=>{
 const f=await fixture();const before=vi.mocked(f.adapter.providerCatalog).mock.calls.length;
 await f.protocol.profileWrite('proj_test',async()=>42);
 expect(vi.mocked(f.adapter.providerCatalog).mock.calls.length).toBe(before);
});
it('prepares host context outside ownership and validates it again at the spawn commit',async()=>{
 const f=await fixture();await setupExplicit(f);const events:string[]=[];
 const validate=vi.fn(async()=>{events.push('validate');});
 const prepare=vi.fn(async()=>{expect(await f.protocol.mutate('proj_test',async()=>42)).toBe(42);events.push('prepare');return {validate,run:<T>(job:()=>Promise<T>)=>job()};});
 (f.adapter as ServerAdapter & {prepareHostWrite:typeof prepare}).prepareHostWrite=prepare;
 const result=await f.protocol.invoke(TOOL_NAMES.spawn,{role:'builder',profile:'general',prompt:'Work'},ctx);
 expect(result.ok).toBe(true);expect(prepare).toHaveBeenCalledTimes(1);expect(events).toEqual(['prepare','validate']);
});
it('rechecks pause after provider preparation without reserving capacity',async()=>{
 const f=await fixture();await setupExplicit(f);const providers=await f.adapter.providerCatalog('proj_test');
 let started!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);
 f.adapter.providerCatalog=vi.fn(async()=>{started();await gate;return providers;});
 const spawn=f.protocol.invoke(TOOL_NAMES.spawn,{role:'builder',profile:'general',prompt:'Work'},ctx);await ready;
 expect(await f.protocol.invoke(TOOL_NAMES.pause,{},ctx)).toMatchObject({ok:true,paused:true});
 release();expect(await spawn).toMatchObject({ok:false,refusal:'paused'});expect(f.adapter.spawnChild).not.toHaveBeenCalled();expect((await f.protocol.counters('proj_test')).spawnsUsed).toBe(0);
});
it('two prepared spawns compete for one live slot without lost counters',async()=>{
 const f=await fixture();await setupExplicit(f);f.config.caps.maxChildren=1;await f.brain.save(f.config);const created:ThreadInfo[]=[];
 f.adapter.listChildren=vi.fn(async()=>created);
 f.adapter.spawnChild=vi.fn(async()=>{const t={...thread('new','coordinator'),status:'active' as const};created.push(t);return t;});
 const calls=await Promise.all([0,1].map(()=>f.protocol.invoke(TOOL_NAMES.spawn,{role:'builder',profile:'general',prompt:'Work'},ctx)));
 expect(calls.filter(r=>r.ok)).toHaveLength(1);expect(calls.filter(r=>!r.ok)).toMatchObject([{refusal:'cap-reached'}]);expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);expect((await f.protocol.counters('proj_test')).spawnsUsed).toBe(1);
});

it('catalog previews finish while a same-project host commit remains owned and never write files',async()=>{
 const f=await fixture();await setupExplicit(f);
 const {profileRpc}=await import('./rpc-profiles');
 const rpc=profileRpc({adapter:f.adapter,brain:f.brain,protocol:f.protocol} as never);
 const before=await readFile(f.protocol.profiles.file(ctx.projectId),'utf8');
 const view=await f.protocol.profiles.read(await f.brain.read(ctx.projectId,false));
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const held=f.protocol.mutate(ctx.projectId,()=>gate);
 try{
  expect(await rpc.profileRead({projectId:ctx.projectId})).toMatchObject({default:view.default});
  expect(await readFile(f.protocol.profiles.file(ctx.projectId),'utf8')).toBe(before);
 }finally{release();await held;}
});
// Protects cheap board reads from accidentally loading reports/routing or widening access.
it('compact board tools bypass diagnostics and retain authorization',async()=>{
 const f=await fixture();
 const derived=vi.spyOn(f.protocol.router,'derived'),task=vi.spyOn(f.protocol.router,'taskView');
 const report=await f.protocol.invoke(TOOL_NAMES.report,{threadId:'child',compact:true},ctx);
 expect(report).toMatchObject({ok:true,tasksBoard:{status:'unavailable',counts:null}});
 expect(report).not.toHaveProperty('text');expect(report).not.toHaveProperty('derived');expect(report).not.toHaveProperty('readSemantics');
 expect(derived).not.toHaveBeenCalled();expect(task).not.toHaveBeenCalled();expect(f.adapter.recentInputs).not.toHaveBeenCalled();
 const sweep=await f.protocol.invoke(TOOL_NAMES.sweep,{section:'tasksBoard',compact:true},ctx);
 expect(sweep).toMatchObject({ok:true,tasksBoard:{status:'unavailable',counts:null}});
 expect(sweep).not.toHaveProperty('sections');
 expect(await f.protocol.invoke(TOOL_NAMES.report,{threadId:'foreign',compact:true},ctx)).toMatchObject({ok:false,refusal:'not-descendant'});
 expect(await f.protocol.invoke(TOOL_NAMES.sweep,{section:'tasksBoard',compact:true},{...ctx,threadId:'child'})).toMatchObject({ok:false,refusal:'not-coordinator'});
});

it('C3 report omits captured lastText while retaining reminder metadata and stored text',async()=>{
 const f=await fixture();
 vi.mocked(f.adapter.outcomeHost!).mockResolvedValue({seq:1,latestWork:{id:'t',kind:'work',seq:1,running:false,endedAt:10}});
 const key=f.protocol.router.outcomes.reminderKey('child','t');
 const reminder={threadId:'child',turnId:'t',endedAt:10,state:'accepted',intentId:'reminder/t',lastText:'private captured final'};
 f.kv.set(key,reminder);
 try{
  const result=await f.protocol.invoke(TOOL_NAMES.report,{threadId:'child'},ctx) as Record<string,any>;
  expect(result.ok).toBe(true);
  expect(result.latestWork.reminder).toEqual({threadId:'child',turnId:'t',endedAt:10,state:'accepted',intentId:'reminder/t'});
  expect(JSON.stringify(result)).not.toContain('private captured final');
  expect(f.kv.get(key)).toEqual(reminder);
 }finally{await f.protocol.dispose();}
});

it('C2 S1 thread-owned outcome path refuses an absent active turn without storing a record',async()=>{
 const f=await fixture(),write=vi.spyOn(f.protocol,'write');
 vi.mocked(f.adapter.outcomeHost!).mockResolvedValue({seq:1,active:undefined});
 try{
  const result=await f.protocol.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'must not persist'},{projectId:'proj_test',threadId:'child',turnId:'ended'});
  expect(result).toMatchObject({ok:false,refusal:'failed',message:'Trusted active turn is missing, stale or ambiguous: no-running-turn'});
  // R2: the active turn is a host read, so it refuses in preparation before any key.
  expect(write).not.toHaveBeenCalled();
  expect([...f.kv.keys()].filter(k=>k.startsWith('route-outcome:'))).toEqual([]);
 }finally{await f.protocol.dispose();}
});

it.each(['report-summary','pause-summary','question'] as const)('D2b %s over 2000 is refused with a shortening hint without persistence',async variant=>{
 const f=await fixture(),field=variant==='question'?'question':'summary';
 const payload=variant==='pause-summary'?{action:'pause',summary:'x'.repeat(2001)}:
  variant==='question'?{kind:'question',summary:'short',question:'x'.repeat(2001)}:{kind:'result',summary:'x'.repeat(2001)};
 try{
  const result=await f.protocol.invoke(TOOL_NAMES.outcome,payload,{projectId:'proj_test',threadId:'child',turnId:'t'});
  expect(result).toMatchObject({ok:false,refusal:'invalid-args',message:field+' is longer than 2000 characters: rewrite it more concisely (at most 2000 characters), keep the meaning, and call wprojects_outcome again'});
  expect([...f.kv.keys()].filter(k=>k.startsWith('route-outcome'))).toEqual([]);
 }finally{await f.protocol.dispose();}
});
it.each(['report-summary','pause-summary','question'] as const)('D2b %s exactly 2000 is accepted intact',async variant=>{
 const f=await fixture(),text='x'.repeat(2000);
 vi.mocked(f.adapter.outcomeHost!).mockResolvedValue({seq:1,active:{id:'t',kind:'work',seq:1,running:true}});
 const payload=variant==='pause-summary'?{action:'pause',summary:text}:
  variant==='question'?{kind:'question',summary:'short',question:text}:{kind:'result',summary:text};
 try{
  const result=await f.protocol.invoke(TOOL_NAMES.outcome,payload,{projectId:'proj_test',threadId:'child',turnId:'t'}) as Record<string,any>;
  expect(result.ok).toBe(true);
  if(variant==='pause-summary')expect(result.paused).toBe(true);
  else expect(await f.protocol.router.outcomes.readOutcome('proj_test',result.outcomeId)).toMatchObject(variant==='question'?{question:text}:{summary:text});
 }finally{await f.protocol.dispose();}
});

describe('C6 decision tools',()=>{
  async function accepted(f:Awaited<ReturnType<typeof fixture>>,child='child',kind:'result'|'question'='result'){
    const id=`route-outcome:proj_test/${child}/turn/hash`;
    const record={version:1 as const,outcomeId:id,projectId:'proj_test',threadId:child,parentId:child==='grandchild'?'child':'coordinator',turnId:'turn',createdAt:100,kind,summary:'Done',evidence:[],implications:[],...(kind==='question'?{question:'question'}:{})};
    await f.protocol.router.outcomes.insert(record);await f.protocol.router.outcomes.settle(record,{state:'accepted',at:101});return id;
  }
  it('admits decide while a project write is held and re-reads custody inside thread admission',async()=>{
    const f=await fixture(),id=await accepted(f);let release!:()=>void,started!:()=>void;
    const began=new Promise<void>(r=>{started=r;});
    const held=f.protocol.mutate('proj_test',async()=>{started();await new Promise<void>(r=>{release=r;});});await began;
    try{
      expect(await withToolDeadline('wprojects_decide',ctx,c=>f.protocol.invoke(TOOL_NAMES.decide,{outcomeId:id,decision:'noted',note:'nothing remains'},c),1000)).toMatchObject({ok:true,decision:{decision:'noted'}});
    }finally{release();await held;}
    // A decision queued on the source thread must use the current relation at admission.
    const id2=id.replace('/hash','/other');const record=await f.protocol.router.outcomes.record(id);await f.protocol.router.outcomes.insert({...record!,outcomeId:id2});
    let free!:()=>void;const hold=f.protocol.write(['thread:child'],async()=>new Promise<void>(r=>{free=r;}),'test');
    await Promise.resolve();const queued=f.protocol.invoke(TOOL_NAMES.decide,{outcomeId:id2,decision:'noted',note:'nothing remains'},ctx);
    f.threads.get('child')!.parentThreadId='foreign';free();await hold;
    expect(await queued).toMatchObject({ok:false});expect(await f.protocol.router.outcomes.decision(id2)).toBeUndefined();
  });
  it('refuses wrong callers, helper without children, questions and missing note without writes',async()=>{
    const f=await fixture(),id=await accepted(f),q=await accepted(f,'grandchild','question');vi.mocked(f.adapter.kvSet).mockClear();
    for(const [outcomeId,caller,note] of [[id,'child','nothing remains'],[id,'grandchild','nothing remains'],[q,'child','nothing remains'],[id,'coordinator',undefined]] as const){
      expect(await f.protocol.invoke(TOOL_NAMES.decide,{outcomeId,decision:'noted',...(note?{note}:{})},{...ctx,threadId:caller})).toMatchObject({ok:false});
    }
    expect(f.adapter.kvSet).not.toHaveBeenCalled();
  });
  it('a direction can decide its helper result',async()=>{
    const f=await fixture(),id=await accepted(f,'grandchild');
    expect(await f.protocol.invoke(TOOL_NAMES.decide,{outcomeId:id,decision:'asked-owner',note:'native question card 42'},{...ctx,threadId:'child'})).toMatchObject({ok:true});
  });
  it('rework validates before send, writes no reply key and keeps first decision',async()=>{
    const f=await fixture(),id=await accepted(f);
    for(const args of [{threadId:'grandchild',reworksOutcomeId:id},{threadId:'child',reworksOutcomeId:id,replyDisposition:'answered'},{threadId:'child',reworksOutcomeId:id,replyToOutcomeId:id}]){
      expect(await f.protocol.invoke(TOOL_NAMES.send,{text:'Follow up',...args},ctx)).toMatchObject({ok:false});
    }
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'Follow up',reworksOutcomeId:id},ctx)).toMatchObject({ok:true});
    expect((await f.protocol.router.outcomes.decision(id))?.decision).toBe('reworked');
    expect([...f.kv.keys()].some(k=>k.startsWith('route-outcome-reply:'))).toBe(false);
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'More',reworksOutcomeId:id},ctx)).toMatchObject({ok:true});
    expect((await f.protocol.router.outcomes.decision(id))?.decision).toBe('reworked');
  });
  it('plain messages decide nothing; failure after acceptance returns warning and retains the row',async()=>{
    const f=await fixture(),id=await accepted(f);
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'FYI'},ctx)).toMatchObject({ok:true});
    expect(await f.protocol.router.outcomes.decision(id)).toBeUndefined();
    const set=f.adapter.kvSet.bind(f.adapter);f.adapter.kvSet=vi.fn(async(k,v)=>{if(k.startsWith('route-outcome-decision:'))throw Error('storage failed');await set(k,v);});
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'child',text:'Follow up',reworksOutcomeId:id},ctx)).toMatchObject({ok:true,warnings:[{phase:'decision'}]});
    expect((await f.protocol.router.outcomes.undecided('proj_test','coordinator')).total).toBe(1);
  });
  it('question rework and a caller targeting another parent are refused before send',async()=>{
    const f=await fixture(),q=await accepted(f,'grandchild','question'),id=await accepted(f);
    expect(await f.protocol.invoke(TOOL_NAMES.send,{threadId:'grandchild',text:'Follow up',reworksOutcomeId:q},{...ctx,threadId:'child'})).toMatchObject({ok:false});
    await expect(f.protocol.router.prepareRework('foreign','child',id)).rejects.toThrow();
    expect(f.adapter.forwardToChild).not.toHaveBeenCalled();
  });
  it('drops deleted sources without requesting metadata for them or deleting markers',async()=>{
    const f=await fixture();await accepted(f);f.threads.delete('child');
    const metadata=f.adapter.getMetadata.bind(f.adapter);
    f.adapter.getMetadata=vi.fn(async id=>{if(id==='child')throw Error('metadata of gone source');return metadata(id);});
    vi.mocked(f.adapter.kvDelete).mockClear();
    expect((await f.protocol.router.outcomes.undecided('proj_test','coordinator')).total).toBe(0);
    expect(f.adapter.getMetadata).not.toHaveBeenCalled();expect(f.adapter.kvDelete).not.toHaveBeenCalled();
  });
  it('isolates reader failures in reports and default sweeps, but errors on explicit pulls',async()=>{
    const log=vi.fn(),f=await fixture(log);await accepted(f);
    vi.spyOn(f.protocol.router.outcomes,'undecided').mockRejectedValue(Error('undecided read failure'));
    const report=await f.protocol.invoke(TOOL_NAMES.report,{threadId:'child'},ctx);
    expect(report).toMatchObject({ok:true,threadId:'child',undecided:null,text:expect.any(String)});
    expect(log).toHaveBeenCalled();log.mockClear();
    const sweep=await f.protocol.invoke(TOOL_NAMES.sweep,{},ctx);
    expect(sweep).toMatchObject({ok:true,omitted:expect.arrayContaining(['undecided'])});
    expect(sweep).not.toHaveProperty('sections.undecided');expect(sweep).not.toHaveProperty('counts.undecided');
    expect(log).toHaveBeenCalled();
    expect(await f.protocol.invoke(TOOL_NAMES.sweep,{section:'undecided'},ctx)).toMatchObject({ok:false});
  });
  it.each(['invalid','-1/id','12/','/id'])('refuses malformed report undecidedCursor %s as invalid-args',async undecidedCursor=>{
    const f=await fixture(),reader=vi.spyOn(f.protocol.router.outcomes,'undecided');
    expect(await f.protocol.invoke(TOOL_NAMES.report,{threadId:'child',undecidedCursor},ctx)).toMatchObject({ok:false,refusal:'invalid-args'});
    expect(reader).not.toHaveBeenCalled();
  });
  it('report remains complete when a concurrent decide removes a listed marker',async()=>{
    const f=await fixture(),id=await accepted(f,'grandchild'),o=f.protocol.router.outcomes;
    let entered!:()=>void,release!:()=>void;
    const began=new Promise<void>(resolve=>{entered=resolve;}),blocked=new Promise<void>(resolve=>{release=resolve;});
    const facts=o.undecidedFacts!;
    o.undecidedFacts=async threadId=>{const value=await facts(threadId);entered();await blocked;return value;};
    const report=f.protocol.invoke(TOOL_NAMES.report,{threadId:'child'},ctx);await began;
    try{expect(await f.protocol.invoke(TOOL_NAMES.decide,{outcomeId:id,decision:'noted',note:'nothing remains'},{...ctx,threadId:'child'})).toMatchObject({ok:true});}
    finally{release();}
    expect(await report).toMatchObject({ok:true,threadId:'child',undecided:{items:[],total:0}});
  });
  it('report and sweep share the page and cursor, with exact pull count',async()=>{
    const f=await fixture();await accepted(f);
    expect(await f.protocol.invoke(TOOL_NAMES.report,{threadId:'child'},ctx)).toHaveProperty('undecided');
    expect(await f.protocol.invoke(TOOL_NAMES.sweep,{section:'undecided'},ctx)).toMatchObject({ok:true,counts:{undecided:1},sections:{undecided:{total:1,rows:[{threadId:'child'}]}}});
  });
});

it('publishes committed send reservations/refunds, but not missing refunds or failed writes',async()=>{
 const f=await fixture(),notify=vi.mocked(f.adapter.publishStateChanged);notify.mockClear();
 const at=await f.protocol.reserveSend(f.config);expect(notify).toHaveBeenCalledTimes(1);
 await f.protocol['releaseSend']('proj_test',at);expect(notify).toHaveBeenCalledTimes(2);
 await f.protocol['releaseSend']('proj_test',at);expect(notify).toHaveBeenCalledTimes(2);
 vi.mocked(f.adapter.kvSet).mockRejectedValueOnce(Error('write failed'));
 await expect(f.protocol.reserveSend(f.config)).rejects.toThrow('write failed');expect(notify).toHaveBeenCalledTimes(2);
});
