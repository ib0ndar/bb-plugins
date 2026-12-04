import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsProtocol, type FakeModels } from "./catalog-contract-fixture";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BrainStore } from "./brain";
import { ProfilesStore, catalogKey } from "./legacy-profiles-fixture";
import type { CatalogSnapshot } from "./profiles";
import { Protocol } from "./protocol";
import { CatalogLoop, CATALOG_TICK_MS, type CatalogLoopDeps } from "./catalog-loop";
import { Maintenance } from "./maintenance";
import type { CatalogProvider, Profile, ProfilesFile } from "../profiles-types";
import type { ProjectConfig, ServerAdapter, ThreadInfo } from "../types";
import type { WorkOutcomePort } from "./work-outcome-port";

// P4: one host-level provider catalog read per catalog pass; a pass publishes only real diffs, and the recovery
// tick (plus every effective change) kicks each project with pending queue work.
const T = CATALOG_TICK_MS, MIN = 60_000;
const model = (id: string) => ({ model: id, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "normal"].map(reasoningEffort => ({ reasoningEffort })) });
const catalog = (codex: string[], claude: string[], patch: Partial<CatalogProvider> = {}): CatalogProvider[] => [
  { id: "codex", available: true, state: "ready", permissionModes: ["full", "accept-edits"], models: codex.map(model), ...patch },
  { id: "claude-code", available: true, state: "ready", permissionModes: ["full", "accept-edits"], models: claude.map(model) },
];
const row = (providerId: string, modelId: string, id = "a"): Profile => ({ id, name: id, recommendedUse: "Routine", providerId, model: modelId,
  effort: { min: "low", default: "low", max: "low" }, enabled: true, fallback: [], autoFallback: false, explicitOnly: false, permissionMode: "full" });
const file = (profile: Profile): ProfilesFile => ({ version: 1, profiles: [profile], default: profile.id, presets: [], minted: {} });
const deferred = <T,>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const models = (providers: CatalogProvider[]) => providers[0]!.models.map(m => m.model);
const thread = (id: string, parentThreadId: string | null = null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_0", title: id, providerId: "codex", model: "gpt-a", permissionMode: "full", status: "idle", environmentId: "env", turn: 10 });

const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const fn of cleanup.splice(0).reverse()) await fn(); });

/** Store-level and real-Protocol fixture. Every project uses one codex or claude profile; `proj_0` has a project chat. */
async function fixture(projects: { id: string; profile: Profile }[], protocol = false) {
  const dir = await mkdtemp(join(tmpdir(), "p4-loop-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let current = catalog(["gpt-a", "gpt-b"], ["opus"]);
  const kv = new Map<string, unknown>(), threads = new Map([["coordinator", thread("coordinator")]]);
  let spawned = 0;
  const adapter = {
    providerCatalog: vi.fn(async () => structuredClone(current)), publishStateChanged: vi.fn(),
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))), kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
    writeBrainFile: vi.fn(async (_root: string, path: string, text: string, expected: string | null) => {
      if (createHash("sha256").update(await readFile(path, "utf8")).digest("hex") !== expected) return false;
      await writeFile(path, text); return true;
    }),
    outcomeHost: vi.fn(async () => ({ seq: 0 })),
    getThread: vi.fn(async (id: string) => threads.get(id) ?? null), isDescendant: vi.fn(async () => false),
    getMetadata: vi.fn(async () => ({ projectChild: true, coordinatorThreadId: "coordinator" })),
    metadataBatch: vi.fn(async () => ({})), listChildren: vi.fn(async () => []), threadGraph: vi.fn(async () => [...threads.values()]),
    spawnChild: vi.fn(async () => { const child = thread(`spawned-${++spawned}`, "coordinator"); threads.set(child.id, child); return child; }),
    sendUserMessage: vi.fn(async () => {}), idleSignals: vi.fn(async () => ({ pending: false, busy: false })), sendToThread: vi.fn(async () => {}),
    pendingRequests: vi.fn(async () => []), recentInputs: vi.fn(async () => []), patchMetadata: vi.fn(async () => {}),
    workOutcomes: { readOutcome: async () => undefined, hasAnyOutcome: async () => false, latestWorkOutcome: async () => ({ running: false, state: "none" }), latestTerminal: async () => undefined } as unknown as WorkOutcomePort,
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, adapter); cleanup.push(() => brain.dispose()); await brain.init();
  const configs: ProjectConfig[] = [];
  for (const [n, p] of projects.entries()) {
    await brain.enable(p.id, { providerId: "codex", model: "gpt-a", effort: "low" });
    const config = await brain.read(p.id, false);
    if (n === 0) { config.coordinatorThreadId = "coordinator"; config.caps = { maxSpawns: 20 }; await brain.save(config); }
    configs.push(await brain.read(p.id, false));
    await writeFile(join(brain.path(p.id), "profiles.json"), JSON.stringify(file(p.profile)));
  }
  const owner = protocol ? modelsProtocol(adapter, brain, async () => null) : undefined;
  if (owner) cleanup.push(() => owner.dispose());
  const store = owner?.profiles ?? new ProfilesStore(brain, adapter);
  const reads = vi.mocked(adapter.providerCatalog), publishes = vi.mocked(adapter.publishStateChanged);
  // With a Protocol, `published` counts the catalog loop's own publishes: the brain watcher may still report the
  // fixture's profiles.json writes at any time.
  const loopPublish = owner ? vi.spyOn((owner.catalog as unknown as { d: CatalogLoopDeps }).d, "publish") : undefined;
  // Queue traffic: every KV call on a `dq:` key or prefix (listings, row reads, writes).
  const dq = () => ([adapter.kvList, adapter.kvGet, adapter.kvSet] as unknown as { mock: { calls: unknown[][] } }[]).flatMap(fn => fn.mock.calls).filter(([k]) => String(k).startsWith("dq:")).length;
  const settle = async () => { for (let i = 0; i < 3; i++) { await owner?.maintenance.drain(); await owner?.queues.drain(); } };
  return { store, configs, reads, publishes, adapter, owner, kv, dq, settle, brain,
    setCatalog: (next: CatalogProvider[]) => { current = next; },
    published: () => (loopPublish ?? publishes).mock.calls.map(([id]) => id).sort(),
    clearPublishes: () => { publishes.mockClear(); loopPublish?.mockClear(); },
    hold: () => { const d = deferred<CatalogProvider[]>(); reads.mockImplementationOnce(() => d.promise); return d; } };
}
const seven = Array.from({ length: 7 }, (_, i) => ({ id: `proj_${i}`, profile: i === 6 ? row("claude-code", "opus") : row("codex", "gpt-a") }));

describe("provider catalog scope (any-provider-spawn D7)", () => {
  // A workspace-scoped provider lists per project root; host-scoped providers list the same models for every project.
  const scoped = (projectId: string, only?: readonly string[]): CatalogProvider[] => ([
    ...catalog(["gpt-a"], ["opus"]),
    { id: "acp-opencode", available: true, state: "ready", scope: "workspace", permissionModes: ["full"], models: [model(`oc-${projectId}`)] },
    { id: "pi", available: true, state: "ready", permissionModes: ["full"], models: [model("pi-model")] },
  ] as CatalogProvider[]).filter(p => !only || only.includes(p.id));
  it("reads host providers once and each workspace provider per project", async () => {
    const f = await fixture([{ id: "proj_0", profile: row("codex", "gpt-a") }, { id: "proj_1", profile: row("acp-opencode", "oc-proj_1") }]);
    f.reads.mockImplementation(async (id, only) => scoped(id, only));
    const [first, second] = [await f.store.read(f.configs[0]!), await f.store.read(f.configs[1]!)];
    expect(f.reads.mock.calls.map(([id, only]) => [id, [...(only ?? [])].sort()])).toEqual([["proj_0", ["acp-opencode", "codex"]], ["proj_1", ["acp-opencode"]]]);
    expect(first.providers.find(p => p.id === "acp-opencode")?.models.map(m => m.model)).toEqual(["oc-proj_0"]);
    expect(second.providers.find(p => p.id === "acp-opencode")?.models.map(m => m.model)).toEqual(["oc-proj_1"]);
    expect(second.excluded).toEqual([]);
    expect(second.providers.find(p => p.id === "codex")).toBe(first.providers.find(p => p.id === "codex")); // one shared host part
    await f.store.read(f.configs[0]!); await f.store.read(f.configs[1]!);
    expect(f.reads).toHaveBeenCalledTimes(2);
  });
  it("a pass reads only the providers enabled projects reference, and its snapshot carries each project's workspace part", async () => {
    const f = await fixture([{ id: "proj_0", profile: row("codex", "gpt-a") }, { id: "proj_1", profile: row("acp-opencode", "oc-proj_1") }]);
    f.reads.mockImplementation(async (id, only) => scoped(id, only));
    const snapshot = await f.store.passRead("proj_0");
    for (const [, only] of f.reads.mock.calls) { expect(only).toBeDefined(); expect(only).not.toContain("pi"); expect(only).not.toContain("claude-code"); }
    expect(snapshot.providers.map(p => p.id)).toEqual(["codex"]);
    expect(snapshot.projects?.proj_1?.find(p => p.id === "acp-opencode")?.models.map(m => m.model)).toEqual(["oc-proj_1"]);
    // A fresh read for the profile tools lists every provider bb has.
    expect((await f.store.catalog("proj_0", true)).map(p => p.id).sort()).toEqual(["acp-opencode", "claude-code", "codex", "pi"]);
    expect(f.reads.mock.lastCall?.[1]).toBeUndefined();
  });
});

describe("host-level provider catalog", () => {
  it("concurrent cached reads of N projects join one host read in flight, then reuse it with no TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await fixture(seven), held = f.hold();
    const builds = f.configs.map(c => f.store.read(c));
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 0));
    expect(f.reads).toHaveBeenCalledTimes(1);
    held.resolve(catalog(["gpt-a"], ["opus"]));
    for (const view of await Promise.all(builds)) expect(models(view.providers)).toEqual(["gpt-a"]);
    vi.advanceTimersByTime(24 * 60 * MIN); for (const c of f.configs) await f.store.read(c);
    expect(f.reads).toHaveBeenCalledTimes(1);
    await f.store.passRead("proj_0"); for (const c of f.configs) await f.store.read(c);
    expect(f.reads).toHaveBeenCalledTimes(2); // only a pass drops the cache
  });

  it.each([["newer first", true], ["older first", false]] as const)("an older read never replaces a newer one: cold then fresh, %s", async (_name, newerFirst) => {
    const f = await fixture(seven.slice(0, 2));
    const cold = f.hold(), fresh = f.hold();
    const a = f.store.catalog("proj_0"), b = f.store.catalog("proj_1", true);
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(2));
    const old = catalog(["gpt-old"], ["opus"]), next = catalog(["gpt-new"], ["opus"]);
    if (newerFirst) { fresh.resolve(next); await b; cold.resolve(old); } else { cold.resolve(old); await a; fresh.resolve(next); }
    expect(models(await a)).toEqual(["gpt-old"]); expect(models(await b)).toEqual(["gpt-new"]);
    expect(models(await f.store.catalog("proj_0"))).toEqual(["gpt-new"]);
    expect(f.reads).toHaveBeenCalledTimes(2);
  });

  it("a read started before a pass settles while the pass read is pending: cached readers wait for the pass read", async () => {
    const f = await fixture(seven.slice(0, 1));
    const before = f.hold(), replacement = f.hold();
    const stale = f.store.catalog("proj_0");
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(1));
    const pass = f.store.passRead("proj_0");
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(2));
    before.resolve(catalog(["gpt-old"], ["opus"])); expect(models(await stale)).toEqual(["gpt-old"]);
    const reader = f.store.catalog("proj_0");
    replacement.resolve(catalog(["gpt-new"], ["opus"]));
    expect(models((await pass).providers)).toEqual(["gpt-new"]);
    expect(models(await reader)).toEqual(["gpt-new"]); expect(f.reads).toHaveBeenCalledTimes(2);
  });

  it("two overlapping fresh reads: the later request wins whatever order they finish in", async () => {
    const f = await fixture(seven.slice(0, 1));
    const first = f.hold(), second = f.hold();
    const a = f.store.catalog("proj_0", true), b = f.store.catalog("proj_0", true);
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(2));
    second.resolve(catalog(["gpt-new"], ["opus"])); await b; first.resolve(catalog(["gpt-old"], ["opus"])); await a;
    expect(models(await f.store.catalog("proj_0"))).toEqual(["gpt-new"]);
  });

  it("error-bearing and rejected results are shared with waiters, keyed, and never cached", async () => {
    const f = await fixture(seven.slice(0, 2));
    let held = f.hold();
    const waiters = [f.store.catalog("proj_0"), f.store.catalog("proj_1")];
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(1));
    held.resolve(catalog([], ["opus"], { state: "models-failed", loadError: { code: "failed", message: "failed" } }));
    for (const providers of await Promise.all(waiters)) expect(providers[0]!.state).toBe("models-failed");
    expect((await f.store.catalog("proj_0"))[0]!.state).toBe("ready"); expect(f.reads).toHaveBeenCalledTimes(2);
    held = f.hold();
    const pass = f.store.passRead("proj_0"), joined = f.store.catalog("proj_1").catch((e: Error) => e.message);
    await vi.waitFor(() => expect(f.reads).toHaveBeenCalledTimes(3));
    held.reject(new Error("host down"));
    expect(await pass).toMatchObject({ key: "rejected", providers: [] }); expect(await joined).toBe("host down");
    expect(f.reads).toHaveBeenCalledTimes(3);
    expect((await f.store.read(f.configs[0]!)).excluded).toEqual([]); expect(f.reads).toHaveBeenCalledTimes(4);
  });
});

/** Fake-dependency loop: the pass mechanics and the timer, isolated from queues. */
function loop(over: Partial<CatalogLoopDeps> = {}) {
  const maintenance = new Maintenance();
  let providers = catalog(["gpt-a"], ["opus"]), generation = 0, fail = false;
  const views = new Map<string, (p: CatalogProvider[]) => string>([["p0", p => models(p).join()], ["p1", p => p[1]!.models.length ? "ok" : "no claude"]]);
  const reads = vi.fn(async (): Promise<CatalogSnapshot> => {
    if (fail) throw new Error("pass bug");
    return { generation: ++generation, providers, key: catalogKey(providers), views: Object.fromEntries([...views].map(([id, view]) => [id, view(providers)])) };
  });
  const d = { enabled: () => ["p0", "p1"], read: reads, publish: vi.fn(),
    pending: vi.fn(async (ids: string[]) => ids.filter(id => id === "p1")), kick: vi.fn(), run: (k: string, job: () => Promise<void>) => maintenance.run(k, job),
    isUnload: (e: unknown) => maintenance.isUnload(e), logError: vi.fn() };
  const l: CatalogLoop = new CatalogLoop({ ...d, ...over });
  return { l, d, maintenance, reads, set: (p: CatalogProvider[]) => { providers = p; }, failNext: (v: boolean) => { fail = v; } };
}

describe("catalog loop pass", () => {
  it("unchanged signals read once each and publish, list or kick nothing; a real diff publishes only that project and kicks pending work", async () => {
    const x = loop();
    await x.l.signal("catalog"); // the first read after load: nothing was given before it, so nothing is stale
    expect(x.d.publish).not.toHaveBeenCalled(); expect(x.d.kick).toHaveBeenCalledTimes(1);
    x.d.publish.mockClear(); x.d.kick.mockClear(); x.d.pending.mockClear();
    for (let i = 0; i < 3; i++) await x.l.signal("catalog");
    expect(x.reads).toHaveBeenCalledTimes(4); expect(x.d.publish).not.toHaveBeenCalled(); expect(x.d.pending).not.toHaveBeenCalled(); expect(x.d.kick).not.toHaveBeenCalled();
    x.set(catalog(["gpt-a"], [])); await x.l.signal("catalog"); await x.maintenance.drain();
    expect(x.d.publish.mock.calls.map(c => c[0])).toEqual(["p1"]);
    expect(x.d.kick).toHaveBeenCalledTimes(1); expect(x.d.kick.mock.calls[0]![1]).toMatchObject({ generation: 5 });
  });

  it("a config pass publishes every project and kicks pending work even with an unchanged catalog", async () => {
    const x = loop(); await x.l.signal("catalog"); x.d.publish.mockClear(); x.d.kick.mockClear();
    await x.l.signal("config");
    expect(x.d.publish.mock.calls.map(c => c[0])).toEqual(["p0", "p1"]); expect(x.d.kick.mock.calls.map(c => c[0])).toEqual(["p1"]);
  });

  it("dispose during a Models read publishes and kicks nothing", async () => {
    const x = loop(); await x.l.signal("catalog"); x.d.kick.mockClear();
    const gate = deferred<void>(), read = x.reads.getMockImplementation()!;
    x.reads.mockImplementationOnce(async () => { await gate.promise; return read(); });
    const pass = x.l.signal("catalog"); await Promise.resolve();
    x.l.dispose(); gate.resolve(); await pass; await x.maintenance.drain();
    expect(x.d.publish).not.toHaveBeenCalled(); expect(x.d.kick).not.toHaveBeenCalled();
  });

  it("signals during a pass coalesce into exactly one more pass", async () => {
    const x = loop(); await x.l.signal("catalog");
    const gate = deferred<void>(), read = x.reads.getMockImplementation()!;
    x.reads.mockImplementationOnce(async () => { await gate.promise; return read(); });
    const first = x.l.signal("catalog"); await Promise.resolve();
    const more = Array.from({ length: 20 }, () => x.l.signal("catalog"));
    gate.resolve(); await Promise.all([first, ...more]);
    expect(x.reads).toHaveBeenCalledTimes(3);
  });

  it("timer: armed at construction, fires every T, re-armed after a pass error, never after dispose", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const x = loop(); x.l.start();
    await vi.advanceTimersByTimeAsync(T - 1); expect(x.reads).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1); expect(x.reads).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(T); expect(x.reads).toHaveBeenCalledTimes(2);
    expect(x.d.kick).toHaveBeenCalledTimes(2); // every tick kicks pending work, even with an unchanged catalog
    x.failNext(true); await vi.advanceTimersByTimeAsync(T); expect(x.reads).toHaveBeenCalledTimes(3); expect(x.d.logError).toHaveBeenCalledTimes(1);
    x.failNext(false); await vi.advanceTimersByTimeAsync(T); expect(x.reads).toHaveBeenCalledTimes(4);
    x.l.dispose(); await vi.advanceTimersByTimeAsync(10 * T); expect(x.reads).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("signals never move the timer: unchanged signals at 14, 28 and 42 minutes leave 15-minute ticks at 15, 30 and 45", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const x = loop({ periodMs: 15 * MIN }); x.l.start(); await x.l.signal("catalog"); x.d.kick.mockClear();
    const kicks: number[] = [];
    x.d.kick.mockImplementation(() => { kicks.push(now); });
    let now = 0;
    for (const at of [14, 15, 28, 30, 42, 45]) { const from = now; now = at; await vi.advanceTimersByTimeAsync((at - from) * MIN); if (at % 14 === 0) await x.l.signal("catalog"); }
    expect(kicks).toEqual([15, 30, 45]);
  });

  it("H1 a pass kept running by signals during every read does not delay the next tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const x = loop(); x.l.start(); await x.l.signal("catalog");
    const read = x.reads.getMockImplementation()!; const kicks: number[] = [];
    let minute = 0; x.d.kick.mockImplementation(() => { kicks.push(minute); });
    // Until minute 12 every read waits a minute and a signal arrives during it: Maintenance repeats the pass.
    x.reads.mockImplementation(async () => { if (minute < 12) { void x.l.signal("catalog"); await new Promise(r => setTimeout(r, MIN)); } return read(); });
    for (; minute < 16; minute++) await vi.advanceTimersByTimeAsync(MIN);
    // Ticks at 5 and 10 (and 15) each kick within one pass of firing; 9126c781 re-armed only after the chain ended.
    expect(kicks.filter(m => m >= 5 && m < 7).length).toBeGreaterThan(0);
    expect(kicks.filter(m => m >= 10 && m < 12).length).toBeGreaterThan(0);
    x.l.dispose(); x.reads.mockImplementation(read); await vi.advanceTimersByTimeAsync(MIN); await x.maintenance.drain();
  });

  it("a tick racing dispose: a pending pass is refused and caught; a running pass ends without effects", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const x = loop(); x.l.start();
    const gate = deferred<void>(), read = x.reads.getMockImplementation()!;
    x.reads.mockImplementationOnce(async () => { await gate.promise; return read(); });
    await vi.advanceTimersByTimeAsync(T); expect(x.reads).toHaveBeenCalledTimes(1); // a pass is reading
    const queued = x.l.signal("config"); // coalesced behind the running pass
    x.l.dispose(); x.maintenance.close();
    gate.resolve(); await queued; await x.maintenance.drain();
    expect(x.d.publish).not.toHaveBeenCalled(); expect(x.d.kick).not.toHaveBeenCalled(); expect(x.d.pending).not.toHaveBeenCalled();
    expect(x.d.logError).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    await x.l.signal("catalog"); expect(x.reads).toHaveBeenCalledTimes(1); // closed: no entry
  });
});

/** Real Protocol: queue item in `proj_0` with a persisted refusal, real `profileWrite`, coordinator and spawn. */
async function queue(f: Awaited<ReturnType<typeof fixture>>) {
  const p = f.owner!, prepare = vi.spyOn(p, "profileWrite");
  const q = await p.queues.create("proj_0", "Recovery");
  return { p, prepare, q, items: async () => (await p.queues.queues("proj_0")).find(r => r.id === q.id)!.items,
    add: () => p.queues.add("proj_0", q.id, [{ title: "Q", role: "builder", profile: "a", prompt: "P" }]),
    // Each queue preparation names the snapshot it was handed (undefined: main's fresh read).
    hints: () => prepare.mock.calls.filter(c => c[2] === "direction-queue").map(c => c[5]?.generation) };
}
// An outage is a failed model read: the one provider state a retry may heal (any-provider-spawn D2).
const down = (p: CatalogProvider[]) => p.map(x => ({ ...x, state: "models-failed" as const, loadError: { code: "timeout", message: "timeout" }, models: [] }));

describe("catalog loop with the real Protocol", () => {
  it("P4 Models budget: N projects never request fresh all-provider reads on passes or unchanged revisions", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture(seven, true);
    await f.settle();
    const fake = f.adapter.models as FakeModels;
    for (const signal of ["catalog", "catalog", "config"] as const) {
      fake.calls.length = 0;
      await f.owner!.catalog.signal(signal); await f.settle();
      const effective = fake.calls.filter(c => c.method === "effective");
      expect(effective).toHaveLength(seven.length);
      expect(effective.filter(c => c.input.fresh === true)).toHaveLength(0);
    }
    fake.calls.length = 0;
    await vi.advanceTimersByTimeAsync(T); await f.settle();
    expect(fake.calls.filter(c => c.method === "effective")).toHaveLength(seven.length);
    expect(fake.calls.filter(c => c.method === "effective" && c.input.fresh === true)).toHaveLength(0);
  });
  it.each(["write held across the outage signal", "write held across the recovery signal"] as const)(
    "a refusal persisted around an outage and recovery is started by the next effective pass or tick: %s", async order => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = await fixture(seven.slice(0, 2), true), x = await queue(f), healthy = catalog(["gpt-a", "gpt-b"], ["opus"]);
    await x.p.catalogSignal("catalog"); await f.settle();
    f.setCatalog(down(healthy));
    if (order === "write held across the outage signal") await x.p.catalog.signal("catalog");
    const set = vi.mocked(f.adapter.kvSet).getMockImplementation()!, gate = deferred<void>(), held = deferred<void>();
    vi.mocked(f.adapter.kvSet).mockImplementation(async (k: string, v: any) => { if (k.startsWith("dq:") && v.items?.[0]?.refusal) { held.resolve(); await gate.promise; } return set(k, v); });
    await x.add(); x.p.queues.kick("proj_0"); await held.promise; // refusal decided under the outage, its write held
    if (order === "write held across the outage signal") { f.setCatalog(healthy); await x.p.catalog.signal("catalog"); } // recovery pass sees only a starting claim
    else { await x.p.catalog.signal("catalog"); f.setCatalog(healthy); await x.p.catalog.signal("catalog"); }
    gate.resolve(); await f.settle();
    const started = () => vi.mocked(f.adapter.spawnChild).mock.calls.length;
    if (started() === 0) { expect((await x.items())[0]!.refusal?.scope).toBe("project"); await vi.advanceTimersByTimeAsync(T); await f.settle(); }
    expect(started()).toBe(1); // one automatic start by T + one pass
    expect((await x.items())[0]!.start?.executorThreadId).toBe("spawned-1");
  });

  it("100 closed queues + 1 refused item: identical outage signals make 0 queue calls; recovery makes one kick and one start on the pass snapshot", async () => {
    const f = await fixture(seven.slice(0, 2), true), x = await queue(f), healthy = catalog(["gpt-a", "gpt-b"], ["opus"]);
    for (let i = 0; i < 100; i++) f.kv.set(`dq:proj_0:closed${String(i).padStart(3, "0")}`, { schema: 1, id: `closed${i}`, projectId: "proj_0", name: "Done", createdAt: i, version: 1, closedAt: 1, items: [{ id: `i${i}`, title: "D", role: "r", profile: "a", addedAt: 0, cancelledAt: 1 }] });
    await x.p.catalogSignal("catalog"); await f.settle();
    f.setCatalog(down(healthy)); await x.p.catalog.signal("catalog"); await f.settle(); // the outage: one effective pass (no item yet)
    await x.add(); x.p.queues.kick("proj_0"); await f.settle();
    expect((await x.items())[0]!.refusal).toMatchObject({ scope: "project" });
    // WProjects' own host reads: the preparation's resolve/effective reads are Models' (counted by the fake) since S3b1.
    const own = () => f.reads.mock.calls.length - (x.p.adapter.models as FakeModels).providerReads;
    const kicks = vi.spyOn(x.p.queues, "kick"), dq = f.dq(), reads = own();
    for (let i = 0; i < 3; i++) { await x.p.catalog.signal("catalog"); await f.settle(); }
    expect(f.dq() - dq).toBe(0); expect(kicks).not.toHaveBeenCalled(); expect(own() - reads).toBe(0);
    const before = f.dq(), prepared = x.hints().length;
    f.setCatalog(healthy); await x.p.catalog.signal("catalog"); await f.settle();
    expect(kicks).toHaveBeenCalledTimes(1); expect(vi.mocked(f.adapter.spawnChild)).toHaveBeenCalledTimes(1);
    expect(x.hints().slice(prepared)).toEqual([undefined]); // Models resolves at preparation; WProjects supplies no legacy provider snapshot
    expect(own() - reads).toBe(0); // no fresh read by WProjects for the woken preparation
    const wake = f.dq() - before;
    console.log(`P4 real wake with 101 queues: dq calls=${wake} (listings and row reads in pending check, preparation, commit check and fill, plus writes)`);
    expect(wake).toBeGreaterThan(0);
  });

  it("H2 the pending check reads one queue row at a time, turning the event loop before each, and stops at the first pending row", async () => {
    const f = await fixture(seven.slice(0, 2), true), x = await queue(f);
    const closed = (i: number) => ({ schema: 1, id: `closed${i}`, projectId: "proj_1", name: "Done", createdAt: i, version: 1, closedAt: 1, items: [{ id: `i${i}`, title: "D", role: "r", profile: "a", addedAt: 0, cancelledAt: 1 }] });
    for (let i = 0; i < 100; i++) f.kv.set(`dq:proj_1:closed${String(i).padStart(3, "0")}`, closed(i));
    let turns = 0, stop = false; const spin = () => { if (stop) return; turns++; setImmediate(spin); }; setImmediate(spin);
    let inFlight = 0, most = 0; const get = vi.mocked(f.adapter.kvGet).getMockImplementation()!;
    vi.mocked(f.adapter.kvGet).mockImplementation(async (k: string) => { inFlight++; most = Math.max(most, inFlight); try { return await get(k); } finally { inFlight--; } });
    const rows = () => vi.mocked(f.adapter.kvGet).mock.calls.filter(([k]) => String(k).startsWith("dq:proj_1:")).length;
    expect(await x.p.queues.hasPendingWork("proj_1")).toBe(false); // closed history only
    stop = true;
    expect(rows()).toBe(100); expect(most).toBe(1); expect(turns).toBeGreaterThanOrEqual(100); // the loop turned between rows
    await x.add(); // proj_0: the pending queue is its only row
    for (let i = 0; i < 100; i++) f.kv.set(`dq:proj_0:z${String(i).padStart(3, "0")}`, { ...closed(i), projectId: "proj_0" });
    const before = vi.mocked(f.adapter.kvGet).mock.calls.length;
    expect(await x.p.queues.hasPendingWork("proj_0")).toBe(true);
    expect(vi.mocked(f.adapter.kvGet).mock.calls.length - before).toBe(1); // stopped at the first pending row
  });

  it("a recovery pass over 7 projects lists the queues once; an unreadable queue skips only its project", async () => {
    const f = await fixture(seven, true), x = await queue(f);
    await x.p.catalogSignal("catalog"); await f.settle();
    const listings = () => vi.mocked(f.adapter.kvList).mock.calls.filter(([k]) => String(k).startsWith("dq:")).length;
    let at = listings(); await x.p.catalog.signal("config"); await f.settle();
    expect(listings() - at).toBe(1); // nothing pending: the pending check is the pass's only queue listing
    f.kv.set("dq:proj_1:broken", { schema: 9 });
    f.kv.set("dq:proj_2:open", { schema: 1, id: "open", projectId: "proj_2", name: "Open", createdAt: 1, version: 1, items: [{ id: "o", title: "O", role: "r", profile: "a", addedAt: 0 }] });
    await x.add();
    const pending = await x.p.queues.pendingWork(f.configs.map(c => c.projectId));
    expect(pending).toEqual(["proj_0", "proj_2"]);
  });

  it("M3 a pass snapshot serves only the next preparation: an unhinted kick during it gets main's fresh read", async () => {
    const f = await fixture(seven.slice(0, 1), true), x = await queue(f);
    const snapshot = await x.p.profiles.passRead("proj_0");
    const serial: (CatalogSnapshot | undefined)[] = []; const gate = deferred<void>();
    const prepare = x.prepare.getMockImplementation();
    x.prepare.mockImplementation(async (_id: string, run: () => Promise<unknown>, _l?: string, _p?: unknown, _r?: boolean, hint?: CatalogSnapshot) => {
      serial.push(hint); if (serial.length === 1) await gate.promise; return { started: [] } as never;
    });
    x.p.queues.kick("proj_0", snapshot); await vi.waitFor(() => expect(serial).toHaveLength(1));
    x.p.queues.kick("proj_0"); // an ordinary kick (slot release) during the hinted attempt
    gate.resolve(); await f.settle();
    expect(serial.map(h => h?.generation)).toEqual([snapshot.generation, undefined]);
    if (prepare) x.prepare.mockImplementation(prepare); else x.prepare.mockRestore();
  });

  it("dispose during the pending check's event-loop turn stops reading the history", async () => {
    const f = await fixture(seven.slice(0, 2), true), p = f.owner!;
    for (let i = 0; i < 100; i++) f.kv.set(`dq:proj_1:closed${String(i).padStart(3, "0")}`, { schema: 1, id: `closed${i}`, projectId: "proj_1", name: "Done", createdAt: i, version: 1, closedAt: 1, items: [] });
    const rows = () => vi.mocked(f.adapter.kvGet).mock.calls.filter(([k]) => String(k).startsWith("dq:proj_1:")).length;
    const get = vi.mocked(f.adapter.kvGet).getMockImplementation()!;
    // Dispose lands while the third row is read: the next event-loop turn must end the scan.
    vi.mocked(f.adapter.kvGet).mockImplementation(async (k: string) => { const v = await get(k); if (String(k).startsWith("dq:proj_1:") && rows() === 3) p.queues.dispose(); return v; });
    expect(await p.queues.hasPendingWork("proj_1")).toBe(false);
    expect(rows()).toBe(3);
  });

  it("a legacy pass hint cannot supply provider verdicts: the queue resolves through Models", async () => {
    const f = await fixture(seven.slice(0, 1), true), x = await queue(f);
    await x.p.catalogSignal("catalog"); await f.settle();
    const stale = { generation: x.p.profiles.catalogGeneration - 1, providers: down(catalog(["gpt-a"], [])), key: "old" };
    const own = () => f.reads.mock.calls.length - (x.p.adapter.models as FakeModels).providerReads;
    await x.add(); const reads = own(), models = (x.p.adapter.models as FakeModels).providerReads;
    x.p.queues.kick("proj_0", stale); await f.settle();
    // Only Models owns provider reads; the obsolete hint cannot change the selected card.
    expect(own() - reads).toBe(0); expect((x.p.adapter.models as FakeModels).providerReads).toBeGreaterThan(models); expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  });

  it("a pass whose read is held across dispose ends with no publish, kick or queue call", async () => {
    const f = await fixture(seven.slice(0, 2), true), x = await queue(f);
    await x.p.catalogSignal("catalog"); await f.settle(); await x.add();
    const held = f.hold(), publishes = f.publishes.mock.calls.length, dq = f.dq(), kicks = vi.spyOn(x.p.queues, "kick");
    x.p.catalogSignal("config"); await vi.waitFor(() => expect(f.reads.mock.calls.length).toBeGreaterThan(1));
    const disposed = x.p.dispose();
    held.resolve(catalog(["gpt-b"], [])); await disposed;
    expect(f.publishes.mock.calls.length).toBe(publishes); expect(f.dq()).toBe(dq); expect(kicks).not.toHaveBeenCalled();
  });

  it("a claim without an executor keeps reconciling on ticks: the second probe binds the executor, no second spawn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = await fixture(seven.slice(0, 1), true), x = await queue(f);
    await x.p.catalogSignal("catalog"); await f.settle();
    vi.mocked(f.adapter.spawnChild).mockRejectedValueOnce(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    const unknown = vi.spyOn(x.p, "spawnManaged").mockResolvedValueOnce({ kind: "unknown-outcome", message: "lost reply" });
    await x.add(); x.p.queues.kick("proj_0"); await f.settle();
    expect((await x.items())[0]!.start).toMatchObject({ unconfirmed: { why: "unreadable" } }); unknown.mockRestore();
    let found: Record<string, string> = {};
    const probe = vi.fn(async () => ({ matches: found, complete: true })); (f.adapter as any).probeQueueClaims = probe;
    await vi.advanceTimersByTimeAsync(T); await f.settle(); expect(probe).toHaveBeenCalledTimes(1);
    expect((await x.items())[0]!.start?.executorThreadId).toBeUndefined();
    found = { [(await x.items())[0]!.start!.claimId]: "late-child" };
    await vi.advanceTimersByTimeAsync(T); await f.settle(); expect(probe).toHaveBeenCalledTimes(2);
    expect((await x.items())[0]!.start?.executorThreadId).toBe("late-child");
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(T); await f.settle(); expect(probe).toHaveBeenCalledTimes(2); // nothing pending any more
  });

  it("fake clock from construction: a transient refusal with no own event is retried by the first tick, not by an unchanged signal just before it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = await fixture(seven.slice(0, 1), true), t0 = Date.now(), x = await queue(f);
    const at = async (ms: number) => { await vi.advanceTimersByTimeAsync(t0 + ms - Date.now()); await f.settle(); };
    await x.p.catalogSignal("catalog"); await f.settle(); // baseline pass, nothing queued yet
    vi.mocked(f.adapter.spawnChild).mockRejectedValueOnce(new Error("spawn failed"));
    await x.add(); x.p.queues.kick("proj_0"); await f.settle();
    expect((await x.items())[0]!.refusal).toMatchObject({ scope: "project" });
    const spawns = () => vi.mocked(f.adapter.spawnChild).mock.calls.length;
    await at(T - MIN); x.p.catalogSignal("catalog"); await f.settle(); expect(spawns()).toBe(1);
    await at(T); expect(spawns()).toBe(2); expect((await x.items())[0]!.start?.executorThreadId).toBe("spawned-1");
    await at(2 * T - MIN); x.p.catalogSignal("catalog"); await at(2 * T); expect(spawns()).toBe(2);
  });
});
