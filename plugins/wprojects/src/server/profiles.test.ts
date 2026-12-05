import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainStore } from "./brain";
import { ProfilesStore, profileHash, profileSchema, profilesSchema, validateProfile, profileExclusion, clampEffort, walkProfiles } from "./legacy-profiles-fixture";
import { profilesCli } from "./profiles-cli";
import { PRESET_NAMES, presetProfiles } from "./profiles-presets";
import { Protocol, restartPrompt } from "./protocol";
import { installFakeModels } from "./catalog-contract-fixture";
import type { CatalogProvider, Profile, ProfilesFile } from "../profiles-types";
import { POINTER_MAX_CHARS, type ServerAdapter, type ThreadInfo } from "../types";

// Nonstandard effort names prove ordering is provider-defined.
const providers: CatalogProvider[] = ["codex", "claude-code"].map(id => ({ id, available: true, state: "ready", permissionModes: ["accept-edits", "full"],
  models: [{ model: "cheap", isDefault: true, defaultReasoningEffort: "normal", supportedReasoningEfforts: ["tiny", "normal", "deep"].map(reasoningEffort => ({ reasoningEffort })) }] }));
const row = (id = "a", patch: Partial<Profile> = {}): Profile => ({ id, name: id, recommendedUse: "Routine", providerId: "codex", model: "cheap",
  effort: { min: "tiny", default: "normal", max: "normal" }, enabled: true, fallback: [], autoFallback: false, explicitOnly: false, permissionMode: "accept-edits", ...patch });
const file = (profiles = [row()]): ProfilesFile => ({ version: 1, profiles, default: profiles[0]!.id, presets: [], minted: {} });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture(profiles = [row()]) {
  const dir = await mkdtemp(join(tmpdir(), "m3-profiles-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const kv = new Map<string, unknown>();
  const adapter = {
    writeBrainFile: vi.fn(async (_root: string, path: string, text: string, expected: string | null) => {
      let current: string | null;
      try { current = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; current = null; }
      const actual = current === null ? null : (await import("node:crypto")).createHash("sha256").update(current).digest("hex");
      if (actual !== expected) return false;
      await writeFile(path, text); return true;
    }),
    kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))), kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
    providerCatalog: vi.fn(async () => structuredClone(providers)), publishStateChanged: vi.fn(),
    getThread: vi.fn(async () => ({ id: "coord", projectId: "proj_test" })), listChildren: vi.fn(async () => []),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await adapter.getMetadata(id)])))),
    getMetadata: vi.fn(async () => ({})), spawnChild: vi.fn(async (a: { effort: string | null }) => ({ id: "spawned", title: "Child", effort: a.effort }) as never), restartCoordinator: vi.fn(async () => {}),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, adapter); cleanup.push(async () => brain.dispose()); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "tiny" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; config.caps.maxSpawns = 10; await brain.save(config);
  const models = installFakeModels(adapter, brain);
  const protocol = new Protocol(adapter, brain, async () => null); const store = new ProfilesStore(brain,adapter); Object.defineProperty(protocol,"profiles",{value:store});
  const legacyWrite = async (value: ProfilesFile) => writeFile(store.file(config.projectId), JSON.stringify(value));
  await legacyWrite(file(profiles));
  return { dir, kv, adapter, brain, config, protocol, store, models, legacyWrite, read: () => store.read(config), invoke: (args: object) => protocol.invoke("wprojects_spawn", { role: "echo", prompt: "Echo", ...args }, { projectId: config.projectId, threadId: "coord" }) };
}

describe("profile schema and live verdicts", () => {
  it("returns a content version that changes when the catalog is edited on disk", async () => {
    const f = await fixture();
    const before = await f.read() as unknown as { version?: string };
    expect(before.version).toMatch(/^[a-f0-9]{64}$/);
    await writeFile(f.store.file(f.config.projectId), JSON.stringify(file([row("changed")])));
    const after = await f.read() as unknown as { version?: string };
    expect(after.version).not.toBe(before.version);
  });
  it("bounds profiles, ids, recommendations, concurrency and duplicates; defaults both flags off", () => {
    expect(profileSchema.parse({ ...row(), autoFallback: undefined, explicitOnly: undefined })).toMatchObject({ autoFallback: false, explicitOnly: false });
    for (const patch of [{ id: "../x" }, { recommendedUse: "x".repeat(601) }, { maxConcurrent: -1 }, { effort: { min: "tiny" } }]) expect(profileSchema.safeParse({ ...row(), ...patch }).success).toBe(false);
    expect(profilesSchema.safeParse(file(Array.from({ length: 21 }, (_, i) => row(`a${i}`)))).success).toBe(false);
    expect(profilesSchema.safeParse(file([row(), row()])).success).toBe(false);
    const { profiles, ...envelope } = file();
    expect(profilesSchema.safeParse({ ...envelope, rows: profiles }).success).toBe(false);
  });
  it("validates support, availability, model, ordered effort bounds, permissions, fallback references, each with its code", () => {
    expect(validateProfile(row(), [row()], providers)).toBeNull();
    for (const [patch, reason, code] of [
      [{ providerId: "pi" }, "Provider pi is not listed by bb", "provider-missing"], [{ model: "missing" }, "Model missing is not listed by codex", "model-not-listed"],
      [{ effort: { min: "unknown", default: "normal", max: "normal" } }, "Effort unknown is not supported", "effort-unsupported"],
      [{ effort: { min: "deep", default: "normal", max: "tiny" } }, "provider order", "effort-unsupported"], [{ permissionMode: "auto" }, "permission mode auto is not supported by codex; supported: accept-edits, full", "permission-unsupported"],
      [{ fallback: ["missing"] }, "does not exist", undefined],
    ] as [Partial<Profile>, string, string | undefined][]) {
      expect(validateProfile(row("a", patch), [row()], providers)).toContain(reason);
      expect(profileExclusion(row("a", patch), [row()], providers)?.code).toBe(code);
    }
    expect(profileExclusion(row(), [row()], providers.map(p => ({ ...p, available: false })))).toMatchObject({ code: "provider-unavailable" });
    expect(profileExclusion(row(), [row()], providers.map(p => ({ ...p, state: "unavailable" as const })))).toMatchObject({ code: "provider-unavailable" });
    // A failed model read while bb reports the provider available (live: acp-mwapi).
    expect(profileExclusion(row(), [row()], providers.map(p => ({ ...p, state: "models-failed" as const, loadError: { code: "failed", message: "failed" }, models: [] }))))
      .toMatchObject({ code: "models-failed:failed", reason: "Provider codex model read failed: failed." });
    expect(profileExclusion(row(), [row()], providers.map(p => ({ ...p, state: "models-failed" as const, loadError: { code: "auth_required", message: "Sign in with assistant login" }, models: [] }))))
      .toMatchObject({ code: "models-failed:auth_required", reason: "Provider codex model read failed: auth_required (Sign in with assistant login)." });
    expect(validateProfile(row("a", { fallback: ["b"] }), [row(), row("b", { explicitOnly: true })], providers)).toBeNull();
  });
  it("rereads file edits, recomputes verdicts; caches provider data until a catalog pass; validate bypasses", async () => {
    const f = await fixture(); expect((await f.read()).excluded).toEqual([]);
    await f.legacyWrite(file([row("a", { model: "missing" })]));
    expect((await f.read()).excluded[0]).toMatchObject({ code: "model-not-listed", reason: "Model missing is not listed by codex." }); expect(f.adapter.providerCatalog).toHaveBeenCalledTimes(1);
    await f.store.read(f.config, true); expect(f.adapter.providerCatalog).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
    try { await f.read(); expect(f.adapter.providerCatalog).toHaveBeenCalledTimes(2); } finally { vi.restoreAllMocks(); }
    await f.store.passRead(f.config.projectId); await f.read(); expect(f.adapter.providerCatalog).toHaveBeenCalledTimes(3);
  });
  it("excludes a malformed row without hiding healthy profiles; invalid JSON and absent default explained", async () => {
    const f = await fixture();
    await writeFile(f.store.file(f.config.projectId), JSON.stringify({ ...file(), profiles: [row(), { ...row("b"), maxConcurrent: -1 }] }));
    expect((await f.read()).excluded.map(e => e.id)).toEqual(["b"]);
    await writeFile(f.store.file(f.config.projectId), "{"); expect((await f.read()).excluded[0]?.id).toBe("catalog");
    await f.legacyWrite({ ...file(), default: "missing" }); expect((await f.read()).excluded[0]?.reason).toContain("default profile");
  });
});

describe("preset owner custody", () => {
  it("exposes the four owner-selected presets and their exact fallback chains", async () => {
    expect(PRESET_NAMES).toEqual(["low-cost", "default", "claude", "gpt"]);
    for (const [name, ids, model] of [
      ["low-cost", ["code", "general", "quick"], "gpt-6-luna"],
      ["default", ["architect", "code-heavy", "design", "general", "quick"], "gpt-6-luna"],
      ["claude", ["architect", "main", "quick"], "claude-haiku-5-5"],
      ["gpt", ["architect", "code-heavy", "general", "quick"], "gpt-6-luna"],
    ] as const) {
      const rows = await presetProfiles(name);
      expect(rows.map(r => r.id)).toEqual(ids);
      expect(rows.find(r => r.id === "quick")?.model).toBe(model);
      expect(rows.filter(r => r.explicitOnly).map(r => r.id)).toEqual(name === "low-cost" ? [] : ["architect"]);
      expect(rows.every(r => r.permissionMode === "accept-edits" && !r.autoFallback)).toBe(true);
    }
    expect((await presetProfiles("low-cost")).map(r => r.fallback)).toEqual([["general"], ["quick"], []]);
    expect((await presetProfiles("default")).map(r => r.fallback)).toEqual([["code-heavy"], ["general"], ["general"], ["quick"], []]);
  });
  it("previews replacement without a write and uses the Claude catch-all as default", async () => {
    const f = await fixture();
    const before = await readFile(f.store.file(f.config.projectId), "utf8");
    const version = (await f.read()).version;
    const preview = await (f.store.apply as any)(f.config, "claude", "replace", { baseVersion: version, dryRun: true });
    expect(preview).toMatchObject({ default: "main", dryRun: true });
    expect(await readFile(f.store.file(f.config.projectId), "utf8")).toBe(before);
    await (f.store.apply as any)(f.config, "claude", "replace", { baseVersion: version });
    expect((await f.read()).default).toBe("main");
    expect(await readFile(f.store.file(f.config.projectId) + ".pre-global", "utf8")).toBe(before);
  });
  it("does not alias legacy balanced receipts when applying a new preset", async () => {
    const f = await fixture();
    const old = file([row("a")]);
    old.minted.a = { preset: "balanced", hash: profileHash(old.profiles[0]!) };
    await f.legacyWrite(old);
    const before = await readFile(f.store.file(f.config.projectId), "utf8");
    await expect(f.store.apply(f.config, "default")).rejects.toThrow(/not minted/);
    expect(await readFile(f.store.file(f.config.projectId), "utf8")).toBe(before);
  });
  it("refuses unminted/edited profiles; merge preserves them, both receipts and minted union", async () => {
    const f = await fixture(); await expect(f.store.apply(f.config, "default")).rejects.toThrow("unminted");
    await f.store.apply(f.config, "default", "replace");
    let current = (await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).value!; expect(current.local).toHaveLength(5);
    current.local.find(r => r.id === "quick")!.recommendedUse = "Owner custom";
    await f.store.storage.writeLayer(f.store.projectPath(f.config.projectId), current, (await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).version);
    await expect(f.store.apply(f.config, "default")).rejects.toThrow("Owner-edited");
    expect(await f.store.apply(f.config, "low-cost", "merge")).toMatchObject({ kept: ["general", "quick"] });
    current = (await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).value!;
    expect(current.local.find(r => r.id === "quick")!.recommendedUse).toBe("Owner custom");
    expect(current.presets!.map(p => p.id)).toEqual(["default", "low-cost"]); expect(Object.keys(current.minted!)).toHaveLength(6);
    expect(current.minted!.quick!.hash).not.toBe(profileHash(current.local.find(r => r.id === "quick")!));
  });
  it("refuses another preset's untouched minted profiles without a flag; same preset may refresh", async () => {
    const f = await fixture(); await f.store.apply(f.config, "default", "replace");
    const before = await readFile(join(f.store.projectPath(f.config.projectId), "profile-layer.json"), "utf8");
    await expect(f.store.apply(f.config, "low-cost")).rejects.toThrow("not minted by preset low-cost");
    expect(await readFile(join(f.store.projectPath(f.config.projectId), "profile-layer.json"), "utf8")).toBe(before);
    expect(await f.store.apply(f.config, "default")).toMatchObject({ kept: [], written: ["architect", "code-heavy", "design", "general", "quick"] });
    const refreshed = (await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).value!;
    expect(refreshed.local).toEqual(JSON.parse(before).local);
    expect(Object.values(refreshed.minted!).every(m => m.preset === "default")).toBe(true);
  });
  it("refreshes unchanged profiles; normalized hash ignores key order; replace and reset back up", async () => {
    const f = await fixture(); const before = await readFile(f.store.file(f.config.projectId), "utf8");
    await f.store.apply(f.config, "default", "replace"); expect(await readFile(f.store.file(f.config.projectId) + ".pre-global", "utf8")).toBe(before);
    expect(await f.store.apply(f.config, "default")).toMatchObject({ kept: [], written: expect.arrayContaining(["quick"]) });
    expect(profileHash(row())).toBe(profileHash(Object.fromEntries(Object.entries(row()).reverse()) as unknown as Profile));
    await expect(f.store.apply(f.config, "claude-like")).rejects.toThrow("Unknown preset");
    await f.store.reset(f.config.projectId); expect(await readFile(f.store.file(f.config.projectId), "utf8")).toBe(before); expect((await f.read()).implicit).toBe(true);
  });
  it("refuses the removed subscription preset", async () => {
    const f = await fixture();
    await expect(f.store.apply(f.config, "from-subscriptions", "replace")).rejects.toThrow("Unknown preset");
  });
});

describe("selection, limits and durable reservations", () => {
  it("clamps using catalog order, rejects unknown effort", () => {
    expect(clampEffort(row(), "deep", providers)).toEqual({ effort: "normal", clamped: { requested: "deep", effective: "normal" } });
    expect(clampEffort(row("a", { effort: { min: "normal", default: "deep", max: "deep" } }), "tiny", providers).effort).toBe("normal");
    expect(() => clampEffort(row(), "invented", providers)).toThrow("not supported");
  });
  it("unused fallback with different effort names does not block a valid selected profile", async () => {
    const f = await fixture([row("a", { autoFallback: true, fallback: ["b"] }), row("b", { providerId: "claude-code", effort: { min: "alien", default: "alien", max: "alien" } })]);
    vi.mocked(f.adapter.providerCatalog).mockResolvedValue([providers[0]!, { ...providers[1]!, models: [{ model: "cheap", defaultReasoningEffort: "alien", supportedReasoningEfforts: [{ reasoningEffort: "alien" }] }] }]);
    expect(await f.invoke({ profile: "a", effort: "normal" })).toMatchObject({ ok: true, profile: "a", effort: "normal" });
  });
  it.each([false,true])("returns disabled Fast preflight refusal to caller without fallback (chain=%s)", async withFallback => {
    const f = await fixture([row("a", {serviceTier:"fast",autoFallback:withFallback,fallback:withFallback?["b"]:[]}),row("b")]);
    vi.mocked(f.adapter.providerCatalog).mockResolvedValue(providers.map(p=>({...p,serviceTiers:[{id:"default",label:"Default"},{id:"fast",label:"Fast"}]})));
    const message="Fast service tier is disabled in bb settings (Allow Fast Service Tier); enable it or remove serviceTier from profile a";
    const error=Object.assign(new Error(message),{spawnPreflightRefusal:true as const});
    vi.mocked(f.adapter.spawnChild).mockRejectedValueOnce(error);
    expect(await f.invoke({profile:"a"})).toMatchObject({ok:false,refusal:"failed",message});
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    expect(f.kv.get("counters:proj_test")).toMatchObject({spawnsUsed:0});
    vi.mocked(f.adapter.spawnChild).mockClear().mockRejectedValueOnce(error);
    expect(await f.protocol.spawnManaged(await f.brain.read("proj_test"),await f.read(),{profile:"a",role:"echo",prompt:"Echo"},{projectId:"proj_test",threadId:"coord"})).toMatchObject({kind:"refused",scope:"item",code:"failed",message});
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  });
  it("skips effort mismatch and explicitOnly fallback, then attempts the next eligible profile", async () => {
    const f = await fixture([row("a", { autoFallback: true, fallback: ["b", "explicit", "c"] }),
      row("b", { providerId: "claude-code", effort: { min: "alien", default: "alien", max: "alien" } }),
      row("explicit", { explicitOnly: true }), row("c")]);
    vi.mocked(f.adapter.providerCatalog).mockResolvedValue([providers[0]!, { ...providers[1]!, models: [{ model: "cheap", defaultReasoningEffort: "alien", supportedReasoningEfforts: [{ reasoningEffort: "alien" }] }] }]);
    vi.mocked(f.adapter.spawnChild).mockRejectedValueOnce(new Error("before creation"));
    expect(await f.invoke({ effort: "normal" })).toMatchObject({ ok: true, profile: "c", fallbackFrom: "a",
      attempts: [{ profile: "a" }, { profile: "b", reason: expect.stringContaining("not supported") }] });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.adapter.spawnChild).mock.calls.map(([a]) => a.metadata.profileId)).toEqual(["a", "c"]);
  });
  it.each([{ createdThreadId: "exists" }, { spawnOutcomeUnknown: true }])("keeps failed spawn reservation across reload and refuses at window limit: %j", async outcome => {
    const f = await fixture([row("a", { autoFallback: true, fallback: ["b"] }), row("b")]);
    f.config.caps.maxSpawns = 1; f.config.caps.spawnsPerWindow = 1; await f.brain.save(f.config);
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(Object.assign(new Error("readback or stop"), outcome));
    expect(await f.invoke({})).toMatchObject({ ok: false, refusal: "failed" });
    const loaded = new Protocol(f.adapter, f.brain, async () => null);
    expect(await loaded.invoke("wprojects_spawn", { role: "echo", prompt: "No" }, { projectId: f.config.projectId, threadId: "coord" })).toMatchObject({ refusal: "cap-reached" });
    expect((await loaded.counters(f.config.projectId)).spawnsUsed).toBe(1);
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  });
  it("walks only the direct list once, ignoring target flags and target lists", async () => {
    const f = await fixture([row("a", { autoFallback: true, fallback: ["a", "b", "b", "c"] }), row("b", { fallback: ["d"] }), row("c", { explicitOnly: true }), row("d")]);
    expect(walkProfiles(await f.read(), "a").map(r => r.id)).toEqual(["a", "b", "c"]);
    expect((await f.read()).excluded).toEqual([]);
  });
  it("row cap triggers fallback, result and metadata explain profile, clamp and permissions", async () => {
    const f = await fixture([row("a", { maxConcurrent: 1, autoFallback: true, fallback: ["b"] }), row("b", { providerId: "claude-code" })]);
    vi.mocked(f.adapter.listChildren).mockResolvedValue([{ id: "busy", status: "pending", providerId: "codex" } as ThreadInfo]);
    vi.mocked(f.adapter.getMetadata).mockResolvedValue({ profileId: "a", providerId: "codex" });
    expect(await f.invoke({ profile: "a", effort: "deep" })).toMatchObject({ ok: true, profile: "b", fallbackFrom: "a", effort: "normal", permissionMode: "accept-edits", clamped: { requested: "deep" } });
    expect(f.adapter.spawnChild).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ profileId: "b", providerId: "claude-code", model: "cheap", effort: "normal", fallbackFrom: "a" }) }), expect.any(Function));
  });
  it("autoFallback off permits a healthy default; explicitOnly requires an explicit choice", async () => {
    const f = await fixture([row()]);
    expect(await f.invoke({})).toMatchObject({ ok: true, profile: "a" });
    await f.legacyWrite(file([row("a", { explicitOnly: true })]));
    expect((await f.read()).excluded).toEqual([{ id: "default", reason: expect.stringContaining("explicitOnly") }]);
    expect(await f.invoke({})).toMatchObject({ ok: false, refusal: "invalid-args", message: expect.stringContaining("Usable profiles: a") });
    expect(await f.invoke({ profile: "a" })).toMatchObject({ ok: true, profile: "a" });
  });
  it("autoFallback-off refuses with complete diagnostics, returns reservation and preserves counters", async () => {
    const f = await fixture([row("a", { maxConcurrent: 0, fallback: ["b", "off", "missing", "b"] }), row("b", { explicitOnly: true }), row("off", { enabled: false }), row("c"), row("d", { explicitOnly: true })]);
    const before = await f.protocol.counters(f.config.projectId);
    expect(await f.invoke({ profile: "a" })).toMatchObject({ ok: false, refusal: "unavailable", profile: "a", reason: expect.stringContaining("fallback missing"), message: expect.stringContaining("Profile a unavailable"),
      chain: [{ id: "b", usable: true, explicitOnly: true }, { id: "off", usable: false, explicitOnly: false, reason: "profile disabled" }, { id: "missing", usable: false, explicitOnly: false, reason: "profile does not exist" }, { id: "b", usable: true, explicitOnly: true }],
      usable: [{ id: "c", explicitOnly: false }, { id: "d", explicitOnly: true }] });
    expect(await f.protocol.counters(f.config.projectId)).toEqual(before); expect(f.adapter.spawnChild).not.toHaveBeenCalled();
  });
  it("an excluded profile literally named default obeys autoFallback rather than a default-setting error", async () => {
    const f = await fixture([row("default", { model: "missing", autoFallback: true, fallback: ["b"] }), row("b")]);
    expect(await f.invoke({})).toMatchObject({ ok: true, profile: "b", fallbackFrom: "default" });
    await f.legacyWrite(file([row("default", { maxConcurrent: 0, fallback: ["b"] }), row("b")]));
    const before = await f.protocol.counters(f.config.projectId);
    expect(await f.invoke({})).toMatchObject({ ok: false, refusal: "unavailable", profile: "default", reason: expect.stringContaining("concurrency cap"), chain: [{ id: "b", usable: true, explicitOnly: false }] });
    expect(await f.protocol.counters(f.config.projectId)).toEqual(before);
  });
  it("a capped source walks once, skips explicitOnly, ignores target flags and never follows target lists", async () => {
    const f = await fixture([row("a", { maxConcurrent: 0, autoFallback: true, fallback: ["a", "e", "b", "b", "c"] }), row("e", { explicitOnly: true }), row("b", { maxConcurrent: 0, fallback: ["d"] }), row("c"), row("d")]);
    expect(await f.invoke({})).toMatchObject({ ok: true, profile: "c", fallbackFrom: "a" });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    await f.legacyWrite(file([row("a", { maxConcurrent: 0, autoFallback: true, fallback: ["e", "b"] }), row("e", { explicitOnly: true }), row("b", { maxConcurrent: 0, fallback: ["d"] }), row("d")]));
    expect(await f.invoke({})).toMatchObject({ ok: false, refusal: "unavailable", usable: [{ id: "d", explicitOnly: false }] });
    expect(await f.invoke({ profile: "e" })).toMatchObject({ ok: true, profile: "e" });
  });
  it("per-provider cap counts custom descendants; idle children do not count", async () => {
    const f = await fixture([row("a", { autoFallback: true, fallback: ["b"] }), row("b", { providerId: "claude-code" })]);
    f.config.limits = { perProvider: { codex: 1 } }; await f.brain.save(f.config);
    vi.mocked(f.adapter.listChildren).mockResolvedValue([{ id: "busy", status: "starting", providerId: "codex" }, { id: "idle", status: "idle", providerId: "claude-code" }] as ThreadInfo[]);
    vi.mocked(f.adapter.getMetadata).mockResolvedValue({ profileId: "custom", providerId: "codex" });
    expect(await f.invoke({ profile: "a" })).toMatchObject({ ok: true, profile: "b" }); expect(f.adapter.getMetadata).toHaveBeenCalledTimes(1);
  });
  it("validates custom; conflicts, unknown/disabled profiles, invalid overrides refund; provider cap includes custom", async () => {
    const f = await fixture([row(), row("off", { enabled: false })]);
    for (const args of [{ profile: "a", model: "cheap" }, { profile: "no" }, { profile: "off" }, { model: "missing" }, { providerId: "pi" }, { model: "cheap", effort: "bad" }]) {
      expect(await f.invoke(args)).toMatchObject({ ok: false }); expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(0);
    }
    expect(await f.invoke({ model: "cheap", effort: "deep" })).toMatchObject({ ok: true, profile: "custom", effort: "deep" });
    f.config.limits = { perProvider: { codex: 0 } }; await f.brain.save(f.config);
    expect(await f.invoke({ model: "cheap" })).toMatchObject({ ok: false, message: expect.stringContaining("cap") }); expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(1);
  });
  it("implicit task defaults remain inspectable but cannot start tasks", async () => {
    const f = await fixture(); await f.store.reset(f.config.projectId);
    f.config.threads = { providerId: "legacy-provider", model: "not-listed", effort: "unbounded" }; await f.brain.save(f.config);
    expect(await f.invoke({ effort: "outside" })).toMatchObject({ ok: false, refusal: "setup-required" });
    expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(0);
  });
  it("invalid source falls back; all-invalid refusal returns reservation", async () => {
    const f = await fixture([row("a", { model: "missing", autoFallback: true, fallback: ["b"] }), row("b")]);
    expect(await f.invoke({})).toMatchObject({ ok: true, profile: "b", fallbackFrom: "a" });
    await f.legacyWrite(file([row("a", { model: "missing" })]));
    expect(await f.invoke({})).toMatchObject({ ok: false, message: expect.stringContaining("Usable profiles: none") }); expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(1);
  });
  it("includes a created child's failure message in the spawn caller refusal", async () => {
    const f = await fixture();
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(Object.assign(new Error("Service tier readback mismatch"), {createdThreadId:"child"}));
    expect(await f.invoke({})).toMatchObject({ok:false, message:expect.stringContaining("Service tier readback mismatch")});
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["refresh_token=fixture-value", "Spawn failure message withheld (possible credentials)"],
    ["x".repeat(500), "x".repeat(299) + "…"],
    ["Readback failed\nstack must not leak", "Readback failed"],
  ])("filters the failure message at the caller refusal boundary", async (message, expected) => {
    const f = await fixture();
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(Object.assign(new Error(message), {createdThreadId:"child"}));
    const result = await f.invoke({}) as {ok:boolean; message:string};
    expect(result).toMatchObject({ok:false, refusal:"failed"});
    expect(result.message).toBe("Spawn created a thread but the attempt failed; the adapter attempted to stop it. No retry. " + expected);
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
  });
  it("spawn pre-creation error tries fallback once, refunds total failure, never retries created failure", async () => {
    const f = await fixture([row("a", { autoFallback: true, fallback: ["b"] }), row("b", { fallback: ["a"] })]);
    vi.mocked(f.adapter.spawnChild).mockRejectedValueOnce(new Error("not created"));
    expect(await f.invoke({})).toMatchObject({ ok: true, profile: "b", fallbackFrom: "a", attempts: [{ profile: "a" }] });
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(new Error("not created")); expect(await f.invoke({})).toMatchObject({ ok: false }); expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(1);
    const before = vi.mocked(f.adapter.spawnChild).mock.calls.length;
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(Object.assign(new Error("readback"), { createdThreadId: "exists" }));
    expect(await f.invoke({})).toMatchObject({ ok: false, message: expect.stringContaining("No retry") }); expect(vi.mocked(f.adapter.spawnChild).mock.calls.length).toBe(before + 1);
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(Object.assign(new Error("unknown outcome"), { spawnOutcomeUnknown: true }));
    expect(await f.invoke({})).toMatchObject({ ok: false, message: expect.stringContaining("unknown; no retry") });
    expect(vi.mocked(f.adapter.spawnChild).mock.calls.length).toBe(before + 2);
    expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(3);
  });
  it("coordinator-only pointer is bounded, language file edits refresh it without restart", async () => {
    const f = await fixture(); await f.brain.refresh(f.config.projectId);
    const config = structuredClone(f.config); config.coordinator.language = "English";
    await writeFile(join(f.brain.path(config.projectId), "project.json"), JSON.stringify(config));
    await vi.waitFor(() => expect(f.brain.pointer(config.projectId, "coord")).toContain("Reply in English"));
    const pointer = f.brain.pointer(config.projectId, "coord")!;
    expect(pointer).toContain("Set effort only when the task calls for it."); expect(pointer).toContain("wprojects_profiles"); expect(pointer).toContain("Never choose an explicitOnly"); expect(pointer).toContain("first usable profile in its chain that is not explicitOnly"); expect(pointer).toContain("Wait for the owner\'s yes"); expect(pointer.length).toBeLessThanOrEqual(POINTER_MAX_CHARS);
    const longPath = join(f.dir, ...Array(10).fill("x".repeat(190)));
    await mkdir(longPath, { recursive: true }); await writeFile(join(longPath, "project.json"), JSON.stringify(config));
    await writeFile(join(longPath, "instructions.md"), "Long path fixture");
    const path = vi.spyOn(f.brain, "path").mockReturnValue(longPath);
    await f.brain.refresh(config.projectId);
    expect(f.brain.pointer(config.projectId, "coord")!.length).toBeLessThanOrEqual(POINTER_MAX_CHARS);
    expect(f.brain.pointer(config.projectId, "coord")).toContain("Wait for the owner\'s yes");
    expect(f.brain.pointer(config.projectId, "coord")).toContain("Set effort only when the task calls for it.");
    path.mockRestore();
    expect(f.brain.pointer(config.projectId, "child")).not.toContain("Set effort only when the task calls for it.");
    expect(f.brain.pointer(config.projectId, "child")).not.toContain("wprojects_profiles"); expect(restartPrompt(config)).toContain("Reply in English");
    expect(f.adapter.restartCoordinator).not.toHaveBeenCalled();
  });
});

describe("rename and nonautomatic failures", () => {
  it("ignores the old catalog, rejects the old tool and argument, reports implicit flags", async () => {
    const f = await fixture(); await f.store.reset(f.config.projectId);
    await writeFile(join(f.brain.path(f.config.projectId), ["rout", "ing.json"].join("")), "invalid old catalog");
    expect((await f.read()).implicit).toBe(true);
    expect(await f.protocol.invoke("wprojects_profiles", {}, { projectId: f.config.projectId, threadId: "coord" })).toMatchObject({ ok: true, implicit: true, profiles: [], setupRequired: true });
    expect(await f.invoke({ [["rou", "te"].join("")]: "a" })).toMatchObject({ ok: false, refusal: "invalid-args" });
    expect(await f.protocol.invoke("wprojects_routes" as any, {}, { projectId: f.config.projectId, threadId: "coord" })).toMatchObject({ ok: false, refusal: "invalid-args" });
    f.config.limits = { perProvider: { codex: 0 } }; await f.brain.save(f.config);
    expect(await f.invoke({})).toMatchObject({ ok: false, refusal: "setup-required" });
  });
  it("never walks unknown or disabled sources despite autoFallback", async () => {
    const f = await fixture([row("a", { enabled: false, autoFallback: true, fallback: ["b"] }), row("b")]);
    for (const profile of ["a", "unknown"]) expect(await f.invoke({ profile })).toMatchObject({ ok: false, refusal: "invalid-args", message: expect.stringContaining("Usable profiles: b") });
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
  });
  it("pre-creation failure with autoFallback off attempts only P and refunds", async () => {
    const f = await fixture([row("a", { fallback: ["b"] }), row("b")]);
    vi.mocked(f.adapter.spawnChild).mockRejectedValue(new Error("not created"));
    const before = await f.protocol.counters(f.config.projectId);
    expect(await f.invoke({})).toMatchObject({ ok: false, refusal: "failed" });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1); expect(await f.protocol.counters(f.config.projectId)).toEqual(before);
  });
});

describe("profiles CLI", () => {
  it("reserves custom for raw overrides in the schema and file verdict", async () => {
    const parsed = profileSchema.safeParse(row("custom"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.message).toContain("reserved");
    const f = await fixture();
    await writeFile(f.store.file(f.config.projectId), JSON.stringify(file([row(), row("custom")])));
    expect((await f.read()).excluded).toEqual([{ id: "custom", reason: expect.stringContaining("reserved") }]);
  });
});

it("carries fast through profile/default/raw args and refuses unsupported tiers without capacity loss", async () => {
  const f = await fixture([row("a", { serviceTier: "fast" })]);
  vi.mocked(f.adapter.providerCatalog).mockResolvedValue(providers.map(p => ({ ...p, serviceTiers: p.id === "codex" ? [{ id: "fast", label: "Fast" }] : [] })));
  expect(await f.invoke({ profile: "a" })).toMatchObject({ ok: true, serviceTier: "fast", card: "\n\n::thread{id=spawned}\n\n" });
  expect(f.adapter.spawnChild).toHaveBeenLastCalledWith(expect.objectContaining({ serviceTier: "fast", metadata: expect.objectContaining({ serviceTier: "fast" }) }), expect.any(Function));
  const before = await f.protocol.counters(f.config.projectId);
  expect(await f.invoke({ providerId: "claude-code", model: "cheap", serviceTier: "fast" })).toMatchObject({ ok: false, catalog: expect.any(Object), proposal: expect.any(Object) });
  expect(await f.protocol.counters(f.config.projectId)).toEqual(before);
});
it("fresh refusal carries a consent proposal without revision notices", async () => {
  const f = await fixture([row("a", { maxConcurrent: 0, fallback: ["b"] }), row("b")]);
  f.adapter.sendToThread = vi.fn(async () => {});
  await f.protocol.invoke("wprojects_profiles", {}, { projectId: f.config.projectId, threadId: "coord" });
  await f.legacyWrite(file([row("a", { maxConcurrent: 0, fallback: ["b"] }), row("b", { name: "Fresh" })]));
  const result = await f.invoke({ profile: "a" });
  expect(result).toMatchObject({ ok: false, catalog: { profiles: expect.arrayContaining([expect.objectContaining({ name: "Fresh" })]) }, proposal: { requiresConsent: true, args: expect.objectContaining({ profile: "b", role: "echo", prompt: "Echo" }) } });
  expect(f.adapter.spawnChild).not.toHaveBeenCalled(); expect(await f.protocol.counters(f.config.projectId)).toEqual({ spawnsUsed: 0, reportsSent: 0 });
  expect(f.adapter.sendToThread).not.toHaveBeenCalled();
  // Provider reads are Models' now (the fake reads fresh on every call); the refusal reuses the prepared view.
});

describe("coordinator pack setup", () => {
  it("forwards an exact owner-selected pack to Models, only for an implicit catalog, and reports a repeat", async () => {
    const f = await fixture();
    await f.store.reset(f.config.projectId);
    const ctx = { projectId: f.config.projectId, threadId: "coord" };
    const invoke = (pack: string) => f.protocol.invoke("wprojects_apply_pack", { pack }, ctx);
    expect(await f.protocol.invoke("wprojects_apply_pack", { preset: "default" } as never, ctx)).toMatchObject({ ok: false, refusal: "invalid-args", message: expect.stringMatching(/pack id/) });
    expect(await invoke("Default")).toMatchObject({ ok: false, refusal: "failed", code: "invalid" });
    expect(await invoke("default")).toMatchObject({ ok: true });
    expect(f.models.calls.filter(c => c.method === "applyPack").at(-1)?.input).toEqual({ projectId: f.config.projectId, pack: "default" });
    expect((await f.read()).implicit).toBe(false);
    expect(await invoke("default")).toMatchObject({ ok: false, refusal: "failed", code: "pack-already-set" });
  });
});

it("rejects foreign callers and allows paused setup", async () => {
  const f = await fixture(); await f.store.reset(f.config.projectId);
  const ctx = { projectId: f.config.projectId, threadId: "coord" };
  const invoke = (threadId = "coord") => f.protocol.invoke("wprojects_apply_pack", { pack: "default" }, { ...ctx, threadId });
  expect(await invoke("child")).toMatchObject({ ok: false, refusal: "not-coordinator" });
  expect(f.models.calls.some(c => c.method === "applyPack")).toBe(false);
  const config = await f.brain.read(f.config.projectId); config.paused = true; await f.brain.save(config);
  await writeFile(join(f.brain.path(f.config.projectId), "instructions.md"), "x".repeat(16001));
  expect(await invoke()).toMatchObject({ ok: true });
});

it("passes a Models refusal of the pack through with its code and writes nothing itself", async () => {
  const f = await fixture(); await f.store.reset(f.config.projectId);
  const writes = vi.mocked(f.adapter.writeBrainFile).mock.calls.length;
  f.models.override = method => method === "applyPack" ? { contract: "models.v1", mode: "authoritative", revision: 1, ok: false, code: "conflict", reason: "the catalog changed; re-read it" } : undefined;
  const result = await f.protocol.invoke("wprojects_apply_pack", { pack: "default" }, { projectId: f.config.projectId, threadId: "coord" });
  expect(result).toMatchObject({ ok: false, refusal: "failed", code: "conflict", message: "conflict: the catalog changed; re-read it" });
  expect(vi.mocked(f.adapter.writeBrainFile).mock.calls.length).toBe(writes);
  expect((await f.read()).implicit).toBe(true);
});

it("refuses every managed spawn while profiles are implicit without reserving capacity or proposing default", async () => {
  const f = await fixture(); await f.store.reset(f.config.projectId);
  for (const args of [{}, { profile: "default" }, { providerId: "codex", model: "cheap" }]) {
    const result = await f.invoke(args);
    expect(result).toMatchObject({ ok: false, refusal: "setup-required" });
    expect(result).not.toHaveProperty("proposal");
  }
  expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(0);
  expect(f.adapter.spawnChild).not.toHaveBeenCalled();
});

it("preserves reply language and setup guidance in the bounded coordinator pointer", async () => {
  const f = await fixture();
  const config = await f.brain.read(f.config.projectId); config.coordinator.language = "English"; await f.brain.save(config);
  const pointer = f.brain.pointer(config.projectId, "coord")!;
  expect(pointer.length).toBeLessThanOrEqual(POINTER_MAX_CHARS);
  expect(pointer).toContain("Reply in English.");
  expect(pointer).toContain("wprojects_apply_pack");
  expect(pointer).toContain("owner");
});

it("blocks pack application during coordinator transition and for retired coordinators", async () => {
  const f = await fixture(); await f.store.reset(f.config.projectId);
  const ctx = {projectId: f.config.projectId, threadId: 'coord'};
  f.kv.set('coordinator-transition:' + f.config.projectId, { oldId: 'coord' });
  expect(await f.protocol.invoke('wprojects_apply_pack', {pack:'default'}, ctx)).toMatchObject({ok:false, refusal:'failed', message:expect.stringMatching(/replacement pending/)});
  f.kv.delete('coordinator-transition:' + f.config.projectId);
  const config = await f.brain.read(f.config.projectId); config.coordinatorThreadId = 'new'; await f.brain.save(config);
  expect(await f.protocol.invoke('wprojects_apply_pack', {pack:'default'}, ctx)).toMatchObject({ok:false, refusal:'not-coordinator'});
  expect((await f.read()).implicit).toBe(true);
});

it("an explicitly selected pack enables a subsequent managed spawn", async () => {
  const f = await fixture(); await f.store.reset(f.config.projectId);
  vi.mocked(f.adapter.providerCatalog).mockResolvedValue([
    {id:'codex',available:true,state:"ready",permissionModes:['accept-edits'],models:[{model:'gpt-6-luna',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}]}]},
    {id:'claude-code',available:true,state:"ready",permissionModes:['accept-edits'],models:[{model:'claude-haiku-5-5',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}]}]},
  ]);
  expect(await f.protocol.invoke('wprojects_apply_pack',{pack:'low-cost'},{projectId:f.config.projectId,threadId:'coord'})).toMatchObject({ok:true});
  expect(await f.invoke({})).toMatchObject({ok:true,profile:'general'});
  expect(f.adapter.spawnChild).toHaveBeenCalledOnce();
});

it("lists Models' exact pack IDs when setup is required", async () => {
  const f = await fixture(); await f.store.reset(f.config.projectId);
  expect(await f.protocol.invoke('wprojects_profiles', {}, {projectId:f.config.projectId,threadId:'coord'})).toMatchObject({ok:true,setupRequired:true,packs:PRESET_NAMES,packChoices:expect.arrayContaining([{id:'default',label:'Default',recommended:true}])});
});

describe('global profile effective view', () => {
  it('uses global rows for a new project and preserves a legacy catalog until conversion', async () => {
    const f = await fixture([row('legacy')]);
    await f.store.storage.writeGlobal(file([row('global')]), 'absent');
    expect((await f.read()).profiles.map(p => p.id)).toEqual(['legacy']);
    await (await import('node:fs/promises')).unlink(f.store.file(f.config.projectId));
    const view = await f.read();
    expect(view.profiles.map(p => p.id)).toEqual(['global']);
    expect(view.states).toEqual({ global: { source: 'synced', globalChanged: false } });
    expect(view.implicit).toBe(false);
  });
  it('fails closed for a damaged global catalog', async () => {
    const f = await fixture();
    await writeFile(join(f.dir, 'profiles.json'), '{');
    expect((await f.read()).catalogError).toBeTruthy();
  });
});

describe('spawn profile source regression', () => {
  it.each(['reviewer', 'custom-review'])('resolves %s from the active catalog before and after Fork', async id => {
    const codexRow = row(id, { model: 'gpt-6.1-sol', effort: { min: 'xhigh', default: 'xhigh', max: 'xhigh' } });
    const claudeRow = row(id, { providerId: 'claude-code', model: 'claude-sonnet-5-5', effort: { min: 'high', default: 'high', max: 'high' } });
    const f = await fixture([codexRow]);
    vi.mocked(f.adapter.providerCatalog).mockResolvedValue([codexRow, claudeRow].map(p => ({
      id: p.providerId, available: true, state: "ready", permissionModes: ['accept-edits'],
      models: [{ model: p.model, defaultReasoningEffort: p.effort.default, supportedReasoningEfforts: [{ reasoningEffort: p.effort.default }] }],
    })));
    await f.store.storage.writeGlobal(file([claudeRow]), 'absent');
    const root = f.store.projectPath(f.config.projectId);
    // A migrated project retains legacy bytes but its layer is authoritative.
    await f.store.storage.writeLayer(root, { version: 1, hidden: [], forks: {}, local: [] }, 'absent');
    const legacy = await readFile(f.store.file(f.config.projectId), 'utf8');
    const expected = (p: Profile) => ({ ok: true, providerId: p.providerId, model: p.model, effort: p.effort.default });
    const warning = expect.stringMatching(/legacy.*profiles\.json.*inactive.*profile-layer\.json/i);
    const catalog = await f.protocol.invoke('wprojects_profiles', {}, { projectId: f.config.projectId, threadId: 'coord' });
    expect(catalog).toMatchObject({ warnings: [warning] });
    expect(catalog).toMatchObject({ warnings: [expect.stringContaining(`${id}: claude-code/claude-sonnet-5-5 (high)`)] });
    expect(await f.invoke({ profile: id })).toMatchObject({ ...expected(claudeRow), warnings: [warning] });
    const { forkProfile } = await import('./profiles-sync');
    await forkProfile(f.store, f.config.projectId, id);
    expect(await f.invoke({ profile: id })).toMatchObject({ ...expected(claudeRow), warnings: [warning] });
    const layer = await f.store.storage.readLayer(root);
    layer.value!.forks[id]!.profile = codexRow;
    await f.store.storage.writeLayer(root, layer.value!, layer.version);
    const codexSpawn = await f.invoke({ profile: id });
    expect(codexSpawn).toMatchObject(expected(codexRow));
    expect(codexSpawn).not.toHaveProperty('warnings');
    expect(f.adapter.spawnChild).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: codexRow.providerId, model: codexRow.model, effort: 'xhigh', metadata: expect.objectContaining({ profileId: id }) }), expect.any(Function));
    expect(await readFile(f.store.file(f.config.projectId), 'utf8')).toBe(legacy);
  });
});

describe('inactive legacy profile warnings', () => {
  it('does not warn for equivalent rows with different formatting or bookkeeping', async () => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file(), 'absent');
    await f.store.storage.writeLayer(f.store.projectPath(f.config.projectId), { version: 1, hidden: [], forks: {}, local: [] }, 'absent');
    await f.legacyWrite({ ...file(), minted: { a: { preset: 'old', hash: 'a'.repeat(64) } } });
    expect((await f.read()).warnings).toBeUndefined();
    expect(await f.invoke({ profile: 'a' })).not.toHaveProperty('warnings');
  });
  it('warns for removed rows and a different default without reactivating legacy data', async () => {
    const f = await fixture([row('old'), row('a')]);
    await f.store.storage.writeGlobal(file(), 'absent');
    await f.store.storage.writeLayer(f.store.projectPath(f.config.projectId), { version: 1, hidden: [], forks: {}, local: [] }, 'absent');
    const view = await f.read();
    expect(view.warnings?.[0]).toContain('default: a');
    expect(view.warnings?.[0]).toContain('old: absent');
    expect(view.profiles.map(p => p.id)).toEqual(['a']);
  });
  it('warns for malformed inactive legacy JSON without blocking the active layer or echoing content', async () => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file(), 'absent');
    await f.store.storage.writeLayer(f.store.projectPath(f.config.projectId), { version: 1, hidden: [], forks: {}, local: [] }, 'absent');
    await writeFile(f.store.file(f.config.projectId), '{private-invalid');
    const result = await f.invoke({ profile: 'a' });
    expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining('invalid')] });
    expect(JSON.stringify(result)).not.toContain('private-invalid');
  });
  it('does not warn when legacy is active or absent', async () => {
    const f = await fixture();
    expect((await f.read()).warnings).toBeUndefined();
    await (await import('node:fs/promises')).unlink(f.store.file(f.config.projectId));
    await f.store.storage.writeGlobal(file(), 'absent');
    expect((await f.read()).warnings).toBeUndefined();
  });
});

describe('global profile operations', () => {
  // The fork tool takes only an id now and forwards to Models (task 3.8); fork overrides remain a shared-service feature
  // of WProjects' legacy editor until S3b2, so their checks call the service directly.
  const serviceFork = async (f: Awaited<ReturnType<typeof fixture>>, { id, ...overrides }: { id: string } & Record<string, unknown>) => {
    const { forkProfile } = await import('./profiles-sync');
    try { return await forkProfile(f.store, f.config.projectId, id, overrides as never); } catch (error) { return { ok: false as const, message: (error as Error).message }; }
  };
  it('forks with execution overrides in the shared service and returns persisted effective values', async () => {
    const original = row('a', { maxConcurrent: 2 });
    const f = await fixture([original]);
    await f.store.storage.writeGlobal(file([original]), 'absent');
    const before = (await f.store.storage.readGlobal()).text;
    const result = await serviceFork(f, { id: 'a', providerId: 'claude-code', model: 'cheap', effort: 'deep', permissionMode: 'full' });
    expect(result).toMatchObject({ ok: true, id: 'a', source: 'forked', providerId: 'claude-code', model: 'cheap', effort: 'deep', permissionMode: 'full' });
    const layer = await f.store.storage.readLayer(f.store.projectPath(f.config.projectId));
    expect(layer.value!.forks.a).toEqual({ base: profileHash(original), profile: {
      ...original, providerId: 'claude-code', effort: { min: 'deep', default: 'deep', max: 'deep' }, permissionMode: 'full',
    } });
    expect((await f.read()).excluded).toEqual([]);
    expect((await f.store.storage.readGlobal()).text).toBe(before);
    expect((await f.invoke({ profile: 'a' })).ok).toBe(true);
  });
  it('inherits omitted fields and keeps id-only fork compatible', async () => {
    const f = await fixture([row('a'), row('b')]);
    await f.store.storage.writeGlobal(file([row('a'), row('b')]), 'absent');
    const call = (args: { id: string } & Record<string, unknown>) => serviceFork(f, args);
    expect(await call({ id: 'a', effort: 'deep' })).toMatchObject({ ok: true, providerId: 'codex', model: 'cheap', effort: 'deep', permissionMode: 'accept-edits' });
    expect(await call({ id: 'b', providerId: undefined, model: undefined, permissionMode: undefined })).toMatchObject({ ok: true, providerId: 'codex', model: 'cheap', effort: 'normal', permissionMode: 'accept-edits' });
    const layer = await f.store.storage.readLayer(f.store.projectPath(f.config.projectId));
    expect(layer.value!.forks.b!.profile).toEqual(row('b'));
    expect((await call({ id: 'a', effort: 'tiny' })).ok).toBe(false);
  });
  it.each([
    { providerId: 'missing' }, { model: 'missing' }, { effort: 'unsupported' },
    { permissionMode: 'auto' }, { effort: '' }, { providerId: '' }, { model: '' },
    { permissionMode: 'invalid' }, { provider: 'codex' }, { effort: null },
  ])('the fork tool refuses any override without writes: %j', async patch => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file(), 'absent');
    const global = (await f.store.storage.readGlobal()).text;
    const layer = await f.store.storage.readLayer(f.store.projectPath(f.config.projectId));
    const result = await f.protocol.invoke('wprojects_profile_fork', { id: 'a', ...patch }, { projectId: f.config.projectId, threadId: 'coord' });
    expect(result.ok).toBe(false);
    expect((await f.store.storage.readGlobal()).text).toBe(global);
    expect(await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).toEqual(layer);
  });
  it('validates model changes and effort bounds in the shared service before writing', async () => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file(), 'absent');
    const catalog = structuredClone(providers);
    catalog[0]!.models.push({ model: 'other', isDefault: false, defaultReasoningEffort: 'new', supportedReasoningEfforts: [{ reasoningEffort: 'new' }] });
    vi.mocked(f.adapter.providerCatalog).mockResolvedValue(catalog);
    const { forkProfile } = await import('./profiles-sync');
    await expect(forkProfile(f.store, f.config.projectId, 'a', { model: 'other' })).rejects.toThrow(/effort/i);
    expect((await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).value).toBeNull();
    expect(await forkProfile(f.store, f.config.projectId, 'a', { model: 'other', effort: 'new' })).toMatchObject({ ok: true, model: 'other', effort: 'new' });
    expect((await f.read()).excluded).toEqual([]);
  });
  it('validates fallbacks against the effective catalog, including local rows', async () => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file([row('a', { fallback: ['local'] })]), 'absent');
    const root = f.store.projectPath(f.config.projectId);
    await f.store.storage.writeLayer(root, { version: 1, hidden: [], forks: {}, local: [row('local')] }, 'absent');
    const call = () => serviceFork(f, { id: 'a', effort: 'deep' });
    expect((await call()).ok).toBe(true);
    const layer = await f.store.storage.readLayer(root);
    await f.store.storage.writeLayer(root, { ...layer.value!, forks: {}, local: [] }, layer.version);
    const before = (await f.store.storage.readLayer(root)).text;
    expect(await call()).toMatchObject({ ok: false, message: expect.stringContaining('fallback local') });
    expect((await f.store.storage.readLayer(root)).text).toBe(before);
  });
  it('inherits partial execution values and refuses an incompatible inherited tier', async () => {
    const rows = [row('a'), row('b', { serviceTier: 'fast' })];
    const f = await fixture(rows);
    await f.store.storage.writeGlobal(file(rows), 'absent');
    const call = (args: { id: string } & Record<string, unknown>) => serviceFork(f, args);
    expect(await call({ id: 'a', providerId: 'claude-code' })).toMatchObject({ ok: true, model: 'cheap', effort: 'normal' });
    const root = f.store.projectPath(f.config.projectId);
    const before = (await f.store.storage.readLayer(root)).text;
    expect(await call({ id: 'b', providerId: 'claude-code' })).toMatchObject({ ok: false, message: expect.stringContaining('Service tier fast') });
    expect((await f.store.storage.readLayer(root)).text).toBe(before);
  });
  it('keeps id-only fork independent of provider availability', async () => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file(), 'absent');
    vi.mocked(f.adapter.providerCatalog).mockRejectedValue(new Error('offline'));
    expect(await f.protocol.invoke('wprojects_profile_fork', { id: 'a' }, { projectId: f.config.projectId, threadId: 'coord' })).toMatchObject({ ok: true });
    expect(f.models.calls.filter(c => c.method === 'fork').map(c => c.input)).toEqual([{ projectId: f.config.projectId, id: 'a' }]);
    expect((await f.read()).states?.a?.source).toBe('forked');
  });
  it('uses a fresh catalog for overrides and refuses a newly unavailable provider', async () => {
    const f = await fixture();
    await f.store.storage.writeGlobal(file(), 'absent');
    await f.read();
    vi.mocked(f.adapter.providerCatalog).mockResolvedValue(providers.map(p => ({ ...p, available: false })));
    const result = await serviceFork(f, { id: 'a', effort: 'deep' });
    expect(result.ok).toBe(false);
    expect((await f.store.storage.readLayer(f.store.projectPath(f.config.projectId))).value).toBeNull();
  });

  it('forks and reverts without changing legacy bytes', async () => {
    const f = await fixture([row('a')]);
    await f.store.storage.writeGlobal(file([row('a')]), 'absent');
    const before = await readFile(f.store.file(f.config.projectId), 'utf8');
    const { forkProfile, revertProfile } = await import('./profiles-sync');
    await forkProfile(f.store, f.config.projectId, 'a');
    expect((await f.read()).states?.a?.source).toBe('forked');
    await revertProfile(f.store, f.config.projectId, 'a');
    expect((await f.read()).states?.a?.source).toBe('synced');
    expect(await readFile(f.store.file(f.config.projectId), 'utf8')).toBe(before);
  });
});

describe('promote', () => {
  it('requires a matching proposal and refuses stale global edits without changing either file', async () => {
    const f = await fixture([row('a')]);
    await f.store.storage.writeGlobal(file([row('a')]), 'absent');
    const sync = await import('./profiles-sync');
    await sync.forkProfile(f.store, f.config.projectId, 'a');
    const root = f.store.projectPath(f.config.projectId);
    const layer = await f.store.storage.readLayer(root);
    layer.value!.forks.a!.profile.name = 'fork';
    await f.store.storage.writeLayer(root, layer.value!, layer.version);
    const proposal = await sync.requestPromote(f.store, f.config.projectId, 'a');
    expect(proposal.outcome).toBe('needs-confirmation');
    const global = await f.store.storage.readGlobal();
    await f.store.storage.writeGlobal(file([row('a', { name: 'remote' })]), global.version);
    const beforeGlobal = (await f.store.storage.readGlobal()).text;
    const beforeLayer = (await f.store.storage.readLayer(root)).text;
    expect((await sync.applyPromote(f.store, f.config.projectId, proposal)).outcome).toBe('conflict');
    expect((await f.store.storage.readGlobal()).text).toBe(beforeGlobal);
    expect((await f.store.storage.readLayer(root)).text).toBe(beforeLayer);
    expect((await sync.requestPromote(f.store, f.config.projectId, 'a')).outcome).toBe('conflict');
  });
});

it('lets verified project children read profiles but only the coordinator fork, revert or promote', async () => {
  const f = await fixture([row('a')]);
  await f.store.storage.writeGlobal(file([row('a')]), 'absent');
  vi.mocked(f.adapter.getThread).mockImplementation(async id => ({ id, projectId: 'proj_test' }) as ThreadInfo);
  vi.mocked(f.adapter.getMetadata).mockImplementation(async id => id === 'child' ? { projectChild: true, coordinatorThreadId: 'coord' } : {});
  f.adapter.isDescendant = vi.fn(async id => id === 'child');
  expect((await f.protocol.invoke('wprojects_profile_fork', { id: 'a' }, { projectId: 'proj_test', threadId: 'other' })).ok).toBe(false);
  expect((await f.protocol.invoke('wprojects_profiles', {}, { projectId: 'proj_test', threadId: 'other' })).ok).toBe(false);
  expect((await f.protocol.invoke('wprojects_profiles', {}, { projectId: 'proj_test', threadId: 'child' })).ok).toBe(true);
  const before = (await f.store.storage.readLayer(f.config.projectId)).text;
  for (const name of ['wprojects_profile_fork', 'wprojects_profile_revert', 'wprojects_profile_promote'] as const)
    expect(await f.protocol.invoke(name, { id: 'a' }, { projectId: 'proj_test', threadId: 'child' })).toMatchObject({ ok: false, refusal: 'not-coordinator' });
  expect((await f.store.storage.readLayer(f.config.projectId)).text).toBe(before);
  expect((await f.protocol.invoke('wprojects_profile_fork', { id: 'a' }, { projectId: 'proj_test', threadId: 'coord' })).ok).toBe(true);
});

it('promotes a confirmed matching fork and returns to Synced', async () => {
  const f = await fixture([row('a')]);
  await f.store.storage.writeGlobal(file([row('a')]), 'absent');
  const sync = await import('./profiles-sync'); await sync.forkProfile(f.store, f.config.projectId, 'a');
  const root = f.store.projectPath(f.config.projectId); const layer = await f.store.storage.readLayer(root);
  layer.value!.forks.a!.profile.name = 'new'; await f.store.storage.writeLayer(root, layer.value!, layer.version);
  const proposal = await sync.requestPromote(f.store, f.config.projectId, 'a');
  expect((await sync.applyPromote(f.store, f.config.projectId, proposal)).outcome).toBe('promoted');
  expect((await f.store.storage.readGlobal()).value!.profiles[0]!.name).toBe('new');
  expect((await f.read()).states?.a?.source).toBe('synced');
});

it('recovers a confirmed promotion interrupted between global and layer writes', async () => {
  const f = await fixture([row('a')]); await f.store.storage.writeGlobal(file([row('a')]), 'absent');
  const sync = await import('./profiles-sync'); await sync.forkProfile(f.store, f.config.projectId, 'a');
  const root = f.store.projectPath(f.config.projectId); const layer = await f.store.storage.readLayer(root);
  layer.value!.forks.a!.profile.name = 'new'; await f.store.storage.writeLayer(root, layer.value!, layer.version);
  const proposal = await sync.requestPromote(f.store, f.config.projectId, 'a');
  vi.spyOn(f.store.storage, 'writeLayer').mockRejectedValueOnce(new Error('interrupted'));
  await expect(sync.applyPromote(f.store, f.config.projectId, proposal)).rejects.toThrow('interrupted');
  expect((await f.read()).catalogError).toMatch(/pending recovery/);
  await expect(f.store.storage.writeGlobal(file([row('other')]), (await f.store.storage.readGlobal()).version)).rejects.toThrow(/pending recovery/);
  expect(await sync.resumePromotion(f.store)).toEqual({ ok: true, id: 'a' });
  expect((await f.read()).states?.a?.source).toBe('synced');
  expect((await f.store.storage.readGlobal()).value!.profiles[0]!.name).toBe('new');
});

it('seed preview and apply preserve legacy bytes and effective rows', async () => {
  const f = await fixture([row('a'), row('b')]);
  const before = await readFile(f.store.file(f.config.projectId), 'utf8');
  const migration = await import('./profiles-migration');
  const plan = await migration.planSeed(f.store);
  expect(plan.projects[0]!.synced).toEqual(['a', 'b']);
  await expect(migration.applySeed(f.store, 'stale')).rejects.toThrow(/stale/);
  await migration.applySeed(f.store, plan.fingerprint);
  expect((await f.read()).profiles).toEqual([row('a'), row('b')]);
  expect(await readFile(f.store.file(f.config.projectId), 'utf8')).toBe(before);
});

it('guards hidden global profiles against default and fallback references', async () => {
  const f = await fixture([row('a', { fallback: ['b'] }), row('b')]);
  await f.store.storage.writeGlobal(file([row('a', { fallback: ['b'] }), row('b')]), 'absent');
  const sync = await import('./profiles-sync');
  await expect(sync.hideProfile(f.store, f.config.projectId, 'a', true)).rejects.toThrow(/default/);
  await expect(sync.hideProfile(f.store, f.config.projectId, 'b', true)).rejects.toThrow(/fallback/);
});

it('retains legacy effective rows if seed stops after publishing global', async () => {
  const f = await fixture([row('a'), row('b')]);
  const plan = await (await import('./profiles-migration')).planSeed(f.store);
  vi.spyOn(f.store.storage, 'writeLayer').mockRejectedValueOnce(new Error('synthetic write failure'));
  await expect((await import('./profiles-migration')).applySeed(f.store, plan.fingerprint)).rejects.toThrow('synthetic');
  expect((await f.read()).catalogError).toMatch(/pending recovery/);
  await (await import('./profiles-migration')).resumeSeed(f.store);
  expect((await f.read()).profiles).toEqual([row('a'), row('b')]);
});

it('requires a new confirmation after explicitly acknowledging the current global version', async () => {
  const f = await fixture([row('a')]); await f.store.storage.writeGlobal(file([row('a')]), 'absent');
  const sync = await import('./profiles-sync'); await sync.forkProfile(f.store, f.config.projectId, 'a');
  const global = await f.store.storage.readGlobal(); await f.store.storage.writeGlobal(file([row('a', { name: 'remote' })]), global.version);
  expect((await sync.requestPromote(f.store, f.config.projectId, 'a')).outcome).toBe('conflict');
  await sync.acknowledgeGlobalChange(f.store, f.config.projectId, 'a');
  const next = await sync.requestPromote(f.store, f.config.projectId, 'a');
  expect(next.outcome).toBe('needs-confirmation'); expect(next.diff).toContain('- name: "remote"');
});

it('recovers an interrupted seed before permitting further profile writes', async () => {
  const f = await fixture([row('a')]); const migration = await import('./profiles-migration');
  const plan = await migration.planSeed(f.store);
  vi.spyOn(f.store.storage, 'writeLayer').mockRejectedValueOnce(new Error('interrupted'));
  await expect(migration.applySeed(f.store, plan.fingerprint)).rejects.toThrow('interrupted');
  await expect(f.store.storage.writeGlobal(file([row('other')]), (await f.store.storage.readGlobal()).version)).rejects.toThrow(/pending recovery/);
  expect(await migration.resumeSeed(f.store)).toMatchObject({ ok: true, seeded: 1 });
  expect((await f.read()).profiles).toEqual([row('a')]);
});

it('seeds existing local layers without changing their effective profiles', async () => {
  const f = await fixture([row('a')]);
  await f.store.reset(f.config.projectId);
  await f.store.apply(f.config, 'low-cost', undefined, { baseVersion: (await f.read()).version });
  const before = await f.read();
  const migration = await import('./profiles-migration');
  const plan = await migration.planSeed(f.store); await migration.applySeed(f.store, plan.fingerprint);
  const after = await f.read();
  expect(after.profiles).toEqual(before.profiles); expect(after.default).toBe(before.default);
});

it('refuses promotion that breaks global fallback or default invariants', async () => {
  const f = await fixture([row('a')]); await f.store.storage.writeGlobal(file([row('a')]), 'absent');
  const sync = await import('./profiles-sync'); await sync.forkProfile(f.store, f.config.projectId, 'a');
  const root = f.store.projectPath(f.config.projectId); const layer = await f.store.storage.readLayer(root);
  layer.value!.forks.a!.profile.fallback = ['local']; await f.store.storage.writeLayer(root, layer.value!, layer.version);
  const before = (await f.store.storage.readGlobal()).text;
  await expect(sync.applyPromote(f.store, f.config.projectId, await sync.requestPromote(f.store, f.config.projectId, 'a'))).rejects.toThrow(/missing fallback/);
  expect((await f.store.storage.readGlobal()).text).toBe(before);
  const next = await f.store.storage.readLayer(root); next.value!.forks.a!.profile.fallback = []; next.value!.forks.a!.profile.enabled = false;
  await f.store.storage.writeLayer(root, next.value!, next.version);
  await expect(sync.applyPromote(f.store, f.config.projectId, await sync.requestPromote(f.store, f.config.projectId, 'a'))).rejects.toThrow(/Global default/);
});




it('prepares maintenance profile writes with fresh providers outside foreground catalog scope',async()=>{
  const f=await fixture();f.adapter.providerCatalog=vi.fn(async()=>providers);
  await f.store.withCatalog('proj_test',[],()=>f.protocol.profileWrite('proj_test',async()=>{
    expect(await f.store.catalog('proj_test',true)).toEqual(providers);
  },'maintenance-profile-test','maintenance'));
  expect(f.adapter.providerCatalog).toHaveBeenCalledTimes(1);
});

describe("visible profile mismatch in the CLI (any-provider-spawn 2.5)", () => {
  const renamed = () => providers.map(p => p.id === "codex" ? { ...p, models: [...p.models, { model: "gpt-6-astra", defaultReasoningEffort: "normal", supportedReasoningEfforts: [{ reasoningEffort: "normal" }] }] } : p);
  const setup = async () => {
    const f = await fixture([row("a"), row("astra", { model: "gpt-6.2-astra" }), row("off", { enabled: false })]);
    vi.mocked(f.adapter.providerCatalog).mockImplementation(async () => structuredClone(renamed()));
    return { ...f, cli: (args: string[]) => f.protocol.observe(() => profilesCli(f.config, args, f.protocol.models, f.adapter)) };
  };
  it("lists every row with its status; an excluded row keeps its code and suggestion, in JSON and text", async () => {
    const f = await setup();
    const json = await f.cli(["list", "--json"]), text = await f.cli(["list"]);
    expect(json.exitCode).toBe(0);
    const rows = JSON.parse(json.stdout).profiles as Record<string, unknown>[];
    expect(rows.map(r => [r.id, r.status])).toEqual([["a", "usable"], ["astra", "excluded"], ["off", "disabled"]]);
    expect(rows[1]).toMatchObject({ code: "model-not-listed", suggestion: "gpt-6-astra", reason: "Model gpt-6.2-astra is not listed by codex; provider lists gpt-6-astra." });
    expect(text.stdout).toContain('"status": "excluded"'); expect(text.stdout).toContain('"suggestion": "gpt-6-astra"');
    expect(JSON.parse(text.stdout)).toEqual(JSON.parse(json.stdout));
    expect((await f.read()).profiles.find(p => p.id === "astra")?.model).toBe("gpt-6.2-astra"); // never auto-repaired
  });
  it("validate exits 1 on an exclusion; providers lists every provider with its state", async () => {
    const f = await setup();
    const validate = await f.cli(["validate", "--json"]);
    expect(validate.exitCode).toBe(1); expect(JSON.parse(validate.stdout).excluded).toEqual([expect.objectContaining({ id: "astra", code: "model-not-listed" })]);
    const list = await f.cli(["providers", "--json"]);
    expect(list.exitCode).toBe(0);
    expect(JSON.parse(list.stdout).providers).toMatchObject([
      { id: "codex", state: "ready", permissionModes: ["accept-edits", "full"], models: ["cheap", "gpt-6-astra"] },
      { id: "claude-code", state: "ready", permissionModes: ["accept-edits", "full"], models: ["cheap"] }]);
    expect(vi.mocked(f.adapter.providerCatalog).mock.lastCall?.[1]).toBeUndefined(); // every provider bb lists, not only referenced ones
    vi.mocked(f.adapter.providerCatalog).mockRejectedValue(new Error("host down"));
    expect((await f.cli(["providers", "--json"])).exitCode).toBe(1);
  });
});
