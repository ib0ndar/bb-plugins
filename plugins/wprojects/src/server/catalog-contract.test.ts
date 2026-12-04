// model-catalog-plugin tasks 3.4 and 3.5: WProjects reads the catalog through `models.v1` only. Every contract failure
// refuses transiently in preparation, before any capacity is reserved; adoption follows the catalog triggers without a
// reload and without retry loops; once Models owns the catalog the old editor writes no profile file.
import { afterEach, describe, expect, it, vi } from "vitest";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BrainStore } from "./brain";
import { profilesCli } from "./profiles-cli";
import { refusalProposal } from "./catalog";
import { selectionReasonKind } from "./profiles-choice";
import { Protocol } from "./protocol";
import { CATALOG_NOT_ADOPTED, ModelsRpcError } from "./catalog-contract";
import { installFakeModels, type FakeModels } from "./catalog-contract-fixture";
import type { CatalogProvider, Profile, ProfilesFile } from "../profiles-types";
import type { ServerAdapter } from "../types";

const providers: CatalogProvider[] = ["codex", "claude-code"].map(id => ({ id, available: true, state: "ready", permissionModes: ["accept-edits", "full"],
  models: [{ model: "cheap", isDefault: true, defaultReasoningEffort: "normal", supportedReasoningEfforts: ["tiny", "normal", "deep"].map(reasoningEffort => ({ reasoningEffort })) }] }));
const row = (id = "a", patch: Partial<Profile> = {}): Profile => ({ id, name: id, recommendedUse: "Routine", providerId: "codex", model: "cheap",
  effort: { min: "tiny", default: "normal", max: "normal" }, enabled: true, fallback: [], autoFallback: false, explicitOnly: false, permissionMode: "accept-edits", ...patch });
const file = (profiles = [row()]): ProfilesFile => ({ version: 1, profiles, default: profiles[0]!.id, presets: [], minted: {} });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

/** A project with one explicit profile `a`; `models` installs the fake (omit for a host without the Models plugin). */
async function fixture(models?: Parameters<typeof installFakeModels>[2] | false) {
  const dir = await mkdtemp(join(tmpdir(), "s3b1-contract-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const kv = new Map<string, unknown>();
  const adapter = {
    writeBrainFile: vi.fn(async (_root: string, path: string, text: string, expected: string | null) => {
      let current: string | null = null;
      try { current = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if ((current === null ? null : sha(current)) !== expected) return false;
      await writeFile(path, text); return true;
    }),
    kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))), kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
    providerCatalog: vi.fn(async () => structuredClone(providers)), publishStateChanged: vi.fn(),
    getThread: vi.fn(async () => ({ id: "coord", projectId: "proj_test" })), listChildren: vi.fn(async () => []),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(ids.map(id => [id, {}]))),
    getMetadata: vi.fn(async () => ({})), spawnChild: vi.fn(async (a: { effort: string | null }) => ({ id: "spawned", title: "Child", effort: a.effort }) as never), restartCoordinator: vi.fn(async () => {}),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, adapter); cleanup.push(async () => brain.dispose()); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "tiny" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coord"; config.caps.maxSpawns = 10; await brain.save(config);
  const fake = models === false ? undefined : installFakeModels(adapter, brain, models ?? {});
  const protocol = new Protocol(adapter, brain, async () => null); cleanup.push(async () => protocol.dispose());
  const legacy = join(brain.path(config.projectId), "profiles.json");
  await writeFile(legacy, JSON.stringify(file()));
  const ctx = { projectId: config.projectId, threadId: "coord" };
  const spawn = async (args: object = {}) => await protocol.invoke("wprojects_spawn", { role: "echo", prompt: "Echo", ...args }, ctx) as { ok: boolean; message?: string } & Record<string, unknown>;
  /** Nothing reserved, nothing created: the refusal came before capacity. */
  const untouched = async () => {
    expect(adapter.spawnChild).not.toHaveBeenCalled();
    expect(await protocol.counters(config.projectId)).toEqual({ spawnsUsed: 0, reportsSent: 0 });
  };
  return { dir, adapter, brain, config, protocol, fake, legacy, ctx, spawn, untouched };
}
const methods = (fake: FakeModels, name: string) => fake.calls.filter(c => c.method === name).length;
const header = (mode: "mirror" | "authoritative" = "authoritative") => ({ contract: "models.v1", mode, revision: 1 });

describe("3.4 contract client: every failure is transient and refused before capacity", () => {
  it("a host without the Models plugin refuses catalog-unavailable", async () => {
    const f = await fixture(false);
    for (const args of [{}, { profile: "a" }, { providerId: "codex", model: "cheap" }])
      expect(await f.spawn(args)).toMatchObject({ ok: false, refusal: "failed", code: "catalog-unavailable", transient: true, message: expect.stringMatching(/^catalog-unavailable: the Models plugin is not running \(bb plugin list\)/) });
    await f.untouched();
  });
  it("a missing or failing plugin RPC refuses catalog-unavailable with the RPC code", async () => {
    const f = await fixture();
    f.fake!.override = method => { throw new ModelsRpcError("not_found", `plugin models has no method ${method}`); };
    expect(await f.spawn()).toMatchObject({ ok: false, transient: true, message: expect.stringContaining("catalog-unavailable") });
    expect((await f.spawn()).message).toContain("not_found");
    await f.untouched();
  });
  it("an answer under another contract, or outside models.v1, refuses catalog-unavailable", async () => {
    const f = await fixture();
    f.fake!.override = method => method === "resolve" || method === "effective" ? { ...header(), contract: "models.v2" } : undefined;
    expect(await f.spawn()).toMatchObject({ ok: false, transient: true, message: expect.stringMatching(/catalog-unavailable.*answered contract models\.v2, not models\.v1/) });
    f.fake!.override = method => method === "resolve" ? { ...header(), card: "a" } : undefined;
    expect(await f.spawn()).toMatchObject({ ok: false, transient: true, message: expect.stringMatching(/catalog-unavailable.*answered outside models\.v1/) });
    await f.untouched();
  });
  it("mirror mode after cutover refuses catalog-not-adopted with the adopt refusal, after one adopt attempt", async () => {
    const f = await fixture({ mode: "mirror", imported: { fingerprint: "fp-1", stale: true } });
    const result = await f.spawn();
    expect(result).toMatchObject({ ok: false, refusal: "failed", code: "catalog-not-adopted", transient: true, message: expect.stringContaining(CATALOG_NOT_ADOPTED) });
    expect(result.message).toContain("import-stale");
    // One attempt per spawn (startup may add its own), never a loop.
    const adopts = methods(f.fake!, "adopt");
    await f.spawn();
    expect(methods(f.fake!, "adopt")).toBe(adopts + 1);
    await f.untouched();
  });
  it("a provider read failure inside Models is a transient (provider-level) refusal", async () => {
    const f = await fixture();
    vi.mocked(f.adapter.providerCatalog).mockRejectedValue(new Error("provider list timed out"));
    // The released any-provider-spawn verdict: a direct spawn answers `unavailable` with the provider-level code, and its
    // reason kind is transient, so a queue waits instead of refusing the item (design D2's transient row).
    expect(await f.spawn({ profile: "a" })).toMatchObject({ ok: false, refusal: "unavailable", catalog: { excluded: [{ id: "a", code: expect.stringMatching(/^models-failed:/) }] } });
    expect(selectionReasonKind(f.config, { role: "", prompt: "", profile: "a" }, await f.protocol.models.read(f.config), [])).toBe("transient");
    await f.untouched();
  });
  it("an adopted catalog spawns on the card Models resolved", async () => {
    const f = await fixture();
    expect(await f.spawn({ profile: "a" })).toMatchObject({ ok: true, profile: "a" });
    expect(methods(f.fake!, "resolve")).toBeGreaterThan(0);
    expect(f.fake!.calls.find(c => c.method === "resolve")!.input).toMatchObject({ projectId: f.config.projectId, card: "a" });
  });
});

describe("3.5 adoption and the read path", () => {
  it("Models loading after WProjects: unavailable first, then adopted on the next spawn without a reload", async () => {
    const f = await fixture(false);
    expect(await f.spawn()).toMatchObject({ ok: false, transient: true, message: expect.stringContaining("catalog-unavailable") });
    const fake = installFakeModels(f.adapter, f.brain, { mode: "mirror", imported: { fingerprint: "fp-1" } });
    expect(await f.spawn()).toMatchObject({ ok: true, profile: "a" });
    expect(fake.mode).toBe("authoritative");
    expect(f.fake).toBeUndefined();
  });
  it("a catalog trigger adopts once Models has a current import; nothing retries in between", async () => {
    const f = await fixture({ mode: "mirror" });
    await f.protocol.catalog.signal("catalog");
    const previews = methods(f.fake!, "importPreview");
    expect(previews).toBeGreaterThan(0);
    expect(f.fake!.mode).toBe("mirror");
    await new Promise(r => setTimeout(r, 20));
    expect(methods(f.fake!, "importPreview")).toBe(previews);
    f.fake!.imported = { fingerprint: "fp-1" };
    await f.protocol.catalog.signal("catalog");
    expect(f.fake!.mode).toBe("authoritative");
    expect(f.fake!.calls.filter(c => c.method === "adopt").at(-1)!.input).toEqual({ importFingerprint: "fp-1" });
    expect(f.protocol.models.adopted).toBe(true);
  });
  it("a re-import after a refused adopt lets the next spawn adopt", async () => {
    const f = await fixture({ mode: "mirror", imported: { fingerprint: "fp-1", stale: true } });
    expect((await f.spawn()).message).toContain("import-stale");
    f.fake!.imported = { fingerprint: "fp-2" };
    expect(await f.spawn()).toMatchObject({ ok: true });
    expect(f.fake!.mode).toBe("authoritative");
  });
  it("a released import is not adopted again until a new import", async () => {
    const f = await fixture({ mode: "mirror", imported: { fingerprint: "fp-1", released: true } });
    expect((await f.spawn()).message).toContain("import-released");
    expect(methods(f.fake!, "adopt")).toBe(0);
    await f.untouched();
  });
  it.each([
    [undefined, "import-missing"],
    [{ fingerprint: "fp", stale: true as const }, "import-stale"],
    [{ fingerprint: "fp", released: true as const }, "import-released"],
  ])("Profiles reads preserve the mirror reason %s", async (imported, code) => {
    const f = await fixture({ mode: "mirror", imported });
    await f.protocol.models.adopt();
    expect(await f.protocol.models.read(f.config)).toMatchObject({ adoption: true, adoptionCode: code });
  });
  it("Profiles reads continue in mirror mode and carry the adoption notice", async () => {
    const f = await fixture({ mode: "mirror" });
    const result = await f.protocol.invoke("wprojects_profiles", {}, f.ctx);
    expect(result).toMatchObject({ ok: true, adoption: { mode: "mirror", message: expect.stringContaining(CATALOG_NOT_ADOPTED) } });
    expect((result as unknown as { profiles: { id: string }[] }).profiles.map(p => p.id)).toEqual(["a"]);
    f.fake!.imported = { fingerprint: "fp-1" };
    await f.protocol.models.adoptIfNeeded();
    expect(await f.protocol.invoke("wprojects_profiles", {}, f.ctx)).not.toHaveProperty("adoption");
  });
  it("coordinator mutations in mirror mode report catalog-not-adopted and write nothing", async () => {
    const f = await fixture({ mode: "mirror" });
    const writes = vi.mocked(f.adapter.writeBrainFile).mock.calls.length;
    for (const [name, args] of [["wprojects_profile_fork", { id: "a" }], ["wprojects_profile_revert", { id: "a" }], ["wprojects_apply_pack", { pack: "default" }]] as const)
      expect(await f.protocol.invoke(name, args, f.ctx)).toMatchObject({ ok: false, refusal: "failed", code: "mirror-mode", transient: true, message: CATALOG_NOT_ADOPTED });
    expect(vi.mocked(f.adapter.writeBrainFile).mock.calls.length).toBe(writes);
  });
  it("CLI mutations refuse in every mode without touching frozen files",async()=>{
    const f=await fixture({mode:"mirror"}); const before=await snapshot(f.dir);
    for(const op of ["add","disable","default","reset","preset"]){
      const result=await profilesCli(f.config,[op,"b"],f.protocol.models,f.adapter);
      expect(result.exitCode).toBe(2);expect(result.stderr).toContain("bb models");
    }
    expect(await snapshot(f.dir)).toEqual(before);
  });
  it("a moved Models revision publishes every enabled project on the next catalog pass", async () => {
    const f = await fixture();
    await f.protocol.catalog.signal("catalog");
    vi.mocked(f.adapter.publishStateChanged).mockClear();
    await f.protocol.catalog.signal("catalog");
    expect(f.adapter.publishStateChanged).not.toHaveBeenCalled();
    await writeFile(f.legacy, JSON.stringify(file([row("a", { name: "renamed" })])));
    await f.protocol.catalog.signal("catalog");
    expect(f.adapter.publishStateChanged).toHaveBeenCalledWith(f.config.projectId);
  });
});

async function patchFile(dir: string, profile: Profile) {
  const path = join(dir, `${profile.id}.json`); await writeFile(path, JSON.stringify(profile)); return path;
}
/** Every profile file WProjects could write, by path. */
async function snapshot(dir: string) {
  const read = (path: string) => readFile(path, "utf8").catch(() => null);
  return { global: await read(join(dir, "profiles.json")), legacy: await read(join(dir, "projects", "proj_test", "profiles.json")), layer: await read(join(dir, "projects", "proj_test", "profile-layer.json")) };
}

it("catalog maintenance discovers providers only through Models",async()=>{
 const f=await fixture();
 vi.mocked(f.adapter.providerCatalog).mockClear(); const before=f.fake!.providerReads;
 await f.protocol.catalog.signal("catalog");
 expect(vi.mocked(f.adapter.providerCatalog).mock.calls.length).toBe(f.fake!.providerReads-before);
});
it("cards without effort remain absent in the effective view and resolve with null effort",async()=>{
 const f=await fixture();const effective=await f.fake!.call("effective",{projectId:f.config.projectId}) as any;
 delete effective.cards[0].effort;
 const resolved=await f.fake!.call("resolve",{projectId:f.config.projectId,card:"a"}) as any;
 resolved.candidates[0].effort=null;
 f.fake!.override=(method)=>method==="effective"?effective:method==="resolve"?resolved:undefined;
 const view=await f.protocol.models.spawnView(f.config,{role:"echo",prompt:"Echo",profile:"a"});
 expect(view.profiles[0]!.effort).toBeUndefined();expect(view.resolution!.candidates[0]!.effort).toBeNull();
});

// A locally usable card is insufficient: Models may exclude a particular request.
it("queue-add uses the Models resolution before writing any queued item", async () => {
  const f = await fixture();
  const add = vi.spyOn(f.protocol.queues, "add");
  f.fake!.override = method => method === "resolve" ? { ...header(), card: "a", candidates: [], skipped: [{ card: "a", code: "effort-unsupported", reason: "Denied by Models", transient: false }] } : undefined;
  const result = await f.protocol.invoke("wprojects_queue", { action: "add", queueId: "unused", items: [{ title: "Task", role: "echo", prompt: "Echo", profile: "a" }] }, f.ctx);
  expect(result).toMatchObject({ ok: false });
  expect(methods(f.fake!, "resolve")).toBeGreaterThan(0);
  expect(add).not.toHaveBeenCalled();
});
it("refusal alternatives never offer a locally usable card that Models refused", async () => {
  const f = await fixture();
  f.fake!.override = method => method === "resolve" ? { ...header(), card: "a", candidates: [], skipped: [{ card: "a", code: "model-not-listed", reason: "Denied by Models", transient: false }] } : undefined;
  const result = await refusalProposal(f.config, { role: "echo", prompt: "Echo", profile: "a" }, f.protocol.models, f.adapter);
  expect(result.proposal).not.toHaveProperty("args");
  expect(methods(f.fake!, "resolve")).toBeGreaterThan(0);
});

it("summary counts use the same enabled ready/excluded groups as Models", async () => {
  const f = await fixture();
  const effective = await f.fake!.call("effective", { projectId: f.config.projectId }) as any;
  effective.cards.push({ ...effective.cards[0], id: "excluded", status: "excluded", code: "model-not-listed" }, { ...effective.cards[0], id: "disabled", enabled: false, status: "excluded", code: "disabled" });
  f.fake!.override = method => method === "effective" ? effective : undefined;
  expect(await f.protocol.models.read(f.config)).toMatchObject({ readyCount: 1, excludedCount: 1 });
});

it("setup choices carry Models' default pack recommendation rather than the first pack", async () => {
  const f = await fixture();
  const effective = await f.fake!.call("effective", { projectId: f.config.projectId }) as any;
  f.fake!.override = method => method === "effective" ? { ...effective, implicit: true, cards: [], pack: "", default: null }
    : method === "catalog" ? { ...header(), defaultPack: "routing", packs: [{ id: "all", name: "All" }, { id: "routing", name: "Routing" }] } : undefined;
  const result = await f.protocol.invoke("wprojects_profiles", {}, f.ctx);
  expect(result).toMatchObject({ ok: true, setupRequired: true });
  expect(result).toHaveProperty("packChoices", [{ id: "all", label: "All" }, { id: "routing", label: "Routing", recommended: true }]);
});

it("the Models contract client requires its explicit release dependency marker", async () => {
  await access(new URL("./catalog-contract.ts", import.meta.url));
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  expect(manifest.wprojects?.requires).toBe("models.v1");
});
