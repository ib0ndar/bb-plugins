// any-provider-spawn: managed spawns on every provider bb lists, ACP included (tasks 1.1, 1.4, 2.1–2.4).
import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsProtocol } from "./catalog-contract-fixture";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BrainStore } from "./brain";
import { profileExclusion, validateProfile } from "./profiles";
import { closestModel, effortReceipt } from "./provider-checks";
import { Protocol } from "./protocol";
import type { CatalogModel, CatalogProvider, Profile, ProfilesFile } from "../profiles-types";
import type { ServerAdapter } from "../types";

const levels = (...names: string[]) => names.map(reasoningEffort => ({ reasoningEffort }));
const SONNET = "custom:mwapi:claude-sonnet-5-5", PLAIN = "custom:mwapi:plain", LATER = "custom:mwapi:later";
const assistant = (models: CatalogModel[]): CatalogProvider => ({ id: "acp-assistant", available: true, state: "ready", reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
  permissionModes: ["accept-edits", "full"], permissionEnforcement: "agent-enforced", models });
const catalog = (): CatalogProvider[] => [
  { id: "codex", available: true, state: "ready", permissionModes: ["accept-edits", "full"], models: [
    { model: "cheap", isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: levels("low", "medium", "high") },
    { model: "gpt-6-astra", defaultReasoningEffort: "low", supportedReasoningEfforts: levels("low") },
  ] },
  assistant([
    // `ultra` is listed by the model but off the provider's ladder: the host would refuse it (D4).
    { model: SONNET, isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: levels("low", "medium", "high", "ultra"), reasoningDiscovery: "known" },
    { model: PLAIN, defaultReasoningEffort: "", supportedReasoningEfforts: [], reasoningDiscovery: "known" },
    { model: LATER, defaultReasoningEffort: "", supportedReasoningEfforts: [], reasoningDiscovery: "unknown" },
  ]),
];
const row = (id = "a", patch: Partial<Profile> = {}): Profile => ({ id, name: id, recommendedUse: "Routine", providerId: "codex", model: "cheap",
  effort: { min: "low", default: "low", max: "high" }, enabled: true, fallback: [], autoFallback: false, explicitOnly: false, permissionMode: "accept-edits", ...patch });
const acpRow = (id = "assistant", patch: Partial<Profile> = {}) => row(id, { providerId: "acp-assistant", model: SONNET, effort: { min: "low", default: "medium", max: "high" }, permissionMode: "full", ...patch });
const file = (profiles: Profile[]): ProfilesFile => ({ version: 1, profiles, default: profiles[0]!.id, presets: [], minted: {} });

const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
/** `recorded`: the reasoning level bb's readback reports for the created child (undefined: echo what was sent). */
/** `threads`: project execution defaults a custom spawn inherits for what the caller leaves out. */
async function fixture(profiles: Profile[] = [row()], recorded?: (sent: string | null) => string | null, threads: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "any-provider-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const kv = new Map<string, unknown>();
  const adapter = {
    writeBrainFile: vi.fn(async (_root: string, path: string, text: string, expected: string | null) => {
      let current: string | null = null; try { current = await readFile(path, "utf8"); } catch { /* new file */ }
      if ((current === null ? null : createHash("sha256").update(current).digest("hex")) !== expected) return false;
      await writeFile(path, text); return true;
    }),
    kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))), kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
    providerCatalog: vi.fn(async () => catalog()), publishStateChanged: vi.fn(),
    getThread: vi.fn(async () => ({ id: "coord", projectId: "proj_test" })), listChildren: vi.fn(async () => []),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(ids.map(id => [id, {}]))), getMetadata: vi.fn(async () => ({})),
    spawnChild: vi.fn(async (a: { effort: string | null }) => ({ id: "spawned", title: "Child", effort: recorded ? recorded(a.effort) : a.effort }) as never),
    restartCoordinator: vi.fn(async () => {}),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, adapter); cleanup.push(() => brain.dispose()); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; config.caps.maxSpawns = 10; Object.assign(config.threads, threads); await brain.save(config);
  const protocol = modelsProtocol(adapter, brain, async () => null); cleanup.push(() => protocol.dispose());
  await writeFile(protocol.profiles.file(config.projectId), JSON.stringify(file(profiles)));
  return { kv, adapter, protocol, config,
    read: () => protocol.profiles.read(config),
    invoke: (args: object) => protocol.invoke("wprojects_spawn", { role: "builder", prompt: "Work", ...args }, { projectId: config.projectId, threadId: "coord" }) as Promise<Record<string, unknown>>,
    sent: () => vi.mocked(adapter.spawnChild).mock.calls.map(([a]) => a.effort) };
}

describe("provider-generic catalog", () => {
  it("an ACP profile validates against a catalog that lists the ACP provider", async () => {
    expect(validateProfile(acpRow(), [acpRow()], catalog())).toBeNull();
    const f = await fixture([acpRow(), row()]);
    const view = await f.read();
    expect(view.excluded).toEqual([]);
    expect(view.providers.map(p => p.id)).toContain("acp-assistant");
  });
  it("suggests the closest listed id only when one candidate is closest (D3)", () => {
    expect(closestModel("gpt-6.2-astra", ["cheap", "gpt-6-astra", "claude-opus"])).toBe("gpt-6-astra");
    expect(closestModel("gpt-6.2-astra", ["gpt-6-astra", "gpt-7-astra"])).toBe("gpt-6-astra"); // longer common prefix wins
    expect(closestModel("gpt-6.2-astra", ["gpt-5-astra", "gpt-7-astra"])).toBeUndefined(); // tie
    expect(closestModel("gpt-6.2-astra", ["claude-opus", "cheap"])).toBeUndefined(); // unrelated
    expect(profileExclusion(row("a", { model: "gpt-6.2-astra" }), [row()], catalog())).toEqual({
      code: "model-not-listed", reason: "Model gpt-6.2-astra is not listed by codex; provider lists gpt-6-astra.", suggestion: "gpt-6-astra" });
  });
});

describe("custom and profile spawn choices", () => {
  it("accepts the observed ACP custom spawn (acp-assistant, custom:mwapi:claude-sonnet-5-5) when the catalog lists it", async () => {
    const f = await fixture();
    expect(await f.invoke({ providerId: "acp-assistant", model: SONNET, effort: "high", permissionMode: "full" }))
      .toMatchObject({ ok: true, profile: "custom", providerId: "acp-assistant", model: SONNET, effort: "high", permissionMode: "full" });
  });
  it("refuses an unlisted model as model-not-listed, not as a transient catalog outage", async () => {
    const f = await fixture();
    const custom = await f.invoke({ providerId: "codex", model: "gpt-6.2-astra" });
    expect(custom).toMatchObject({ ok: false, refusal: "invalid-args", message: expect.stringContaining("Model gpt-6.2-astra is not listed by codex; provider lists gpt-6-astra.") });
    expect(String(custom.message)).not.toMatch(/catalog|retry/i);
    const g = await fixture([row("a", { model: "missing" })]);
    const outcome = await g.protocol.spawnManaged(g.config, await g.read(), { role: "builder", prompt: "Work", profile: "a" }, { projectId: g.config.projectId, threadId: "coord" });
    expect(outcome).toMatchObject({ kind: "refused", scope: "item" });
    expect(g.adapter.spawnChild).not.toHaveBeenCalled();
  });
});

describe("effort by discovery state (D4)", () => {
  it("refuses ultra on acp-assistant: the model lists it but the provider ladder does not", async () => {
    const f = await fixture();
    expect(await f.invoke({ providerId: "acp-assistant", model: SONNET, effort: "ultra" }))
      .toMatchObject({ ok: false, message: expect.stringContaining("Effort ultra is not supported by acp-assistant/custom:mwapi:claude-sonnet-5-5; supported: low, medium, high.") });
    expect(validateProfile(acpRow("k", { effort: { min: "low", default: "medium", max: "ultra" } }), [], catalog())).toContain("Effort ultra is not supported");
  });
  it("a known model without efforts gets no level; a caller's effort is reported as ignored", async () => {
    const f = await fixture();
    expect(await f.invoke({ providerId: "acp-assistant", model: PLAIN, effort: "high" })).toMatchObject({ ok: true, effort: null, effortIgnored: "high" });
    expect(await f.invoke({ providerId: "acp-assistant", model: PLAIN })).not.toHaveProperty("effortIgnored"); // nothing requested, nothing ignored
    expect(f.sent()).toEqual([null, null]);
    // A profile needs effort levels, so a profile naming the model is excluded.
    expect(profileExclusion(acpRow("p", { model: PLAIN }), [], catalog())).toMatchObject({ code: "effort-unsupported" });
  });
  it("an unknown model sends the requested level and reports it unverified", async () => {
    const f = await fixture();
    const result = await f.invoke({ providerId: "acp-assistant", model: LATER, effort: "high" });
    expect(f.sent()).toEqual(["high"]);
    expect(result).toMatchObject({ ok: true, effort: null, effortRequested: "high", effortUnverified: true });
    expect(await f.invoke({ providerId: "acp-assistant", model: LATER, effort: "ultra" })).toMatchObject({ ok: false, message: expect.stringContaining("Effort ultra is not supported") });
  });
  it("an unrequested provider default is not reported as ignored", async () => {
    const f = await fixture([acpRow()]);
    const result = await f.invoke({});
    expect(result).toMatchObject({ ok: true, profile: "assistant", effort: "medium" });
    expect(result).not.toHaveProperty("effortIgnored"); expect(result).not.toHaveProperty("effortRequested");
  });
});

describe("permission modes (D5)", () => {
  it("refuses auto on ACP before any reservation: no counter or window change", async () => {
    const f = await fixture();
    const before = structuredClone([...f.kv]);
    const result = await f.invoke({ providerId: "acp-assistant", model: SONNET, permissionMode: "auto" });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("permission mode auto is not supported by acp-assistant; supported: accept-edits, full") });
    expect(String(result.message)).toContain("agent-enforced");
    expect([...f.kv]).toEqual(before);
    expect((await f.protocol.counters(f.config.projectId)).spawnsUsed).toBe(0);
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
  });
  it("marks the ACP provider agent-enforced in the profile view and the spawn tool description", async () => {
    const f = await fixture();
    expect((await f.read()).providers.find(p => p.id === "acp-assistant")).toMatchObject({ permissionEnforcement: "agent-enforced" });
    const { registerTools } = await import("./tools"), registered: { name: string; description: string }[] = [];
    registerTools({ registerTool: (def: { name: string; description: string }) => registered.push(def) } as never, {} as never, f.protocol);
    expect(registered.find(t => t.name === "wprojects_spawn")?.description).toContain("agent-enforced");
  });
});

describe("one failing provider and the shared host cache (review m5)", () => {
  it("keeps the healthy host entries and re-reads only the failing provider", async () => {
    const f = await fixture([row(), acpRow()]);
    const failed = () => catalog().map(p => p.id === "acp-assistant" ? { ...p, state: "models-failed" as const, loadError: { code: "failed", message: "failed" }, models: [] } : p);
    vi.mocked(f.adapter.providerCatalog).mockImplementation(async (_id: string, ids?: readonly string[]) => failed().filter(p => !ids || ids.includes(p.id)));
    const first = await f.read();
    expect(first.excluded.find(e => e.id === "assistant")).toMatchObject({ code: "models-failed:failed" });
    const calls = () => vi.mocked(f.adapter.providerCatalog).mock.calls.map(([, ids]) => ids);
    const before = calls().length;
    const second = await f.read();
    expect(calls().slice(before)).toEqual([["acp-assistant"]]);
    expect(second.providers.find(p => p.id === "codex")).toMatchObject({ state: "ready" });
    expect(second.excluded.find(e => e.id === "assistant")).toMatchObject({ code: "models-failed:failed" });
    vi.mocked(f.adapter.providerCatalog).mockImplementation(async (_id: string, ids?: readonly string[]) => catalog().filter(p => !ids || ids.includes(p.id)));
    const healed = await f.read();
    expect(healed.excluded.find(e => e.id === "assistant")).toBeUndefined();
    expect(healed.providers.map(p => p.id)).toEqual(["codex", "acp-assistant"]);
    const settled = calls().length; await f.read(); expect(calls().length).toBe(settled);
  });
});

describe("inherited project defaults on a custom spawn (review m6)", () => {
  it("drops an inherited effort the model does not allow: no level sent, no effortIgnored; a caller's own level is still refused", async () => {
    const f = await fixture([row()], undefined, { effort: "xhigh" });
    const result = await f.invoke({ providerId: "acp-assistant", model: SONNET, permissionMode: "full" });
    expect(result).toMatchObject({ ok: true, effort: null });
    expect(result).not.toHaveProperty("effortIgnored"); expect(result).not.toHaveProperty("effortRequested");
    expect(f.sent()).toEqual([null]);
    expect(await f.invoke({ providerId: "acp-assistant", model: SONNET, permissionMode: "full", effort: "xhigh" }))
      .toMatchObject({ ok: false, message: expect.stringContaining("Effort xhigh is not supported by acp-assistant") });
    expect(f.sent()).toEqual([null]);
  });
  it("refuses an inherited permission mode the provider lacks, naming the project default; never mapped", async () => {
    const f = await fixture([row()], undefined, { permissionMode: "auto" });
    const before = structuredClone([...f.kv]);
    const result = await f.invoke({ providerId: "acp-assistant", model: SONNET, effort: "high" });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("project default permission mode auto is not supported by acp-assistant; supported: accept-edits, full") });
    expect(String(result.message)).toContain("pass permissionMode explicitly");
    expect([...f.kv]).toEqual(before); expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    expect(await f.invoke({ providerId: "acp-assistant", model: SONNET, effort: "high", permissionMode: "full" })).toMatchObject({ ok: true, permissionMode: "full" });
  });
});

describe("effort receipt (D4)", () => {
  const model = (patch: Partial<CatalogModel>): CatalogModel => ({ model: "m", defaultReasoningEffort: "", supportedReasoningEfforts: [], ...patch });
  it("claims only a recorded level the model lists", () => {
    const listed = model({ supportedReasoningEfforts: levels("low", "medium") });
    expect(effortReceipt(listed, null, "medium", undefined)).toEqual({ effort: "medium" }); // recorded provider default the model lists
    expect(effortReceipt(listed, "low", "low", "low")).toEqual({ effort: "low" });
    expect(effortReceipt(listed, "low", null, "low")).toEqual({ effort: null, effortRequested: "low" });
    expect(effortReceipt(model({ reasoningDiscovery: "known" }), null, "high", "high")).toEqual({ effort: null, effortIgnored: "high" }); // known empty
    expect(effortReceipt(model({ reasoningDiscovery: "unknown" }), "high", "high", "high")).toEqual({ effort: null, effortRequested: "high", effortUnverified: true });
  });
  it("a spawn reports the recorded level the model lists, and null for a level recorded on a known empty model", async () => {
    const f = await fixture([row()], () => "medium");
    expect(await f.invoke({ providerId: "acp-assistant", model: SONNET })).toMatchObject({ ok: true, effort: "medium" });
    expect(await f.invoke({ providerId: "acp-assistant", model: PLAIN })).toMatchObject({ ok: true, effort: null });
  });
});
