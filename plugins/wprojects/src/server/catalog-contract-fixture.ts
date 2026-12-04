// Test fixture: a `models.v1` provider over WProjects' own profile files (model-catalog-plugin task 3.5). It answers as the
// Models plugin does in shape, computing each verdict with WProjects' legacy selection code, so the existing profile
// tests keep their verdicts through the contract. `mode`, the import receipt and per-call failures are test knobs.
import { createHash } from "node:crypto";
import type { ModelsRpc, ServerAdapter, SpawnArgs } from "../types";
import type { ProfilesView } from "../profiles-types";
import type { BrainStore } from "./brain";
import { customChoice, ProfilesStore } from "./legacy-profiles-fixture";
import { choices, resolveChoice } from "./profiles-choice";
import { CatalogRefusal } from "./provider-checks";
import { applyPromote, forkProfile, requestPromote, revertProfile } from "./profiles-sync";
import { CONTRACT } from "./catalog-contract";
import { Protocol } from "./protocol";
import { PRESET_NAMES } from "./profiles-presets";

export interface FakeModels extends ModelsRpc {
  mode: "mirror" | "authoritative";
  /** The confirmed import, if any: `adopt` needs its fingerprint and a receipt that is neither released nor stale. */
  imported?: { fingerprint: string; released?: true; stale?: true };
  /** Every call, in order. */
  calls: { method: string; input: Record<string, unknown> }[];
  /** Replace an answer (or throw) for a method: the 3.4 failure cases. */
  override?: (method: string, input: Record<string, unknown>) => unknown;
  /** The legacy store the fake reads and writes. */
  store: ProfilesStore;
  /** Host provider reads made on Models' side (the fake's own store); a test of WProjects' read budget subtracts them. */
  providerReads: number;

}

const ok = { ok: true as const };
const refusal = (code: string, reason: string) => ({ ok: false as const, code, reason });

/** Install the fake as `adapter.models` (default: adopted). */
export function installFakeModels(adapter: ServerAdapter, brain: BrainStore, options: { mode?: FakeModels["mode"]; imported?: FakeModels["imported"] } = {}): FakeModels {
  // The fake's store reads providers through the same host adapter, counted apart as Models' reads.
  const host = Object.create(adapter, { providerCatalog: { value: (...args: Parameters<NonNullable<ServerAdapter["providerCatalog"]>>) => { fake.providerReads++; return adapter.providerCatalog!(...args); } } }) as ServerAdapter;
  const store = new ProfilesStore(brain, host);
  const fake: FakeModels = {
    providerReads: 0,
    mode: options.mode ?? "authoritative",
    ...(options.imported ? { imported: options.imported } : options.mode === "mirror" ? {} : { imported: { fingerprint: "fp-1" } }),
    calls: [],
    store,
    async call(method, input) {
      fake.calls.push({ method, input });
      if (fake.override) { const answer = await fake.override(method, input); if (answer !== undefined) return answer; }
      const header = async () => ({ contract: CONTRACT, mode: fake.mode, revision: await revision() });
      const config = async () => brain.read(String(input.projectId), false);
      switch (method) {
        case "revision": return header();
        case "catalog": return { ...await header(), defaultPack: "default", packs: PRESET_NAMES.map(id => ({ id, name: id[0]!.toUpperCase() + id.slice(1), description: "", cards: [], default: id === "default" })) };
        case "effective": { const c = await config(); return { ...await header(), ...effectiveOf(await store.read(c, true, input.fresh ? "all" : undefined), c.projectId) }; }
        case "resolve": return { ...await header(), ...await resolve(input) };
        case "importPreview": return { ...await header(), fingerprint: fake.imported?.stale ? "fp-changed" : fake.imported?.fingerprint ?? "fp-none", defaultPack: "wprojects", scopes: [],
          ...(fake.imported ? { imported: { at: "2026-11-28T00:00:00.000Z", fingerprint: fake.imported.fingerprint, sourceUnchanged: !fake.imported.stale, ...(fake.imported.released ? { released: true } : {}) } } : {}) };
        case "adopt": {
          if (fake.mode === "authoritative") return { ...await header(), ...ok };
          const i = fake.imported;
          const r = !i ? refusal("import-missing", "no import yet") : i.released ? refusal("import-released", "authority was released after this import")
            : i.stale || input.importFingerprint !== i.fingerprint ? refusal("import-stale", "the source files changed after the import") : undefined;
          if (r) return { ...await header(), ...r };
          fake.mode = "authoritative";
          return { ...await header(), ...ok };
        }
        case "fork": case "revert": case "promoteRequest": case "applyPack": {
          if (fake.mode === "mirror") return { ...await header(), ...refusal("mirror-mode", "Models is in mirror mode") };
          try { return { ...await mutate(method, input), ...await header() }; }
          catch (error) { return { ...await header(), ...refusal("invalid", error instanceof Error ? error.message : String(error)) }; }
        }
      }
      throw Object.assign(new Error(`unknown method ${method}`), { code: "unknown_method" });
    },
  };
  /** One integer per state of every enabled project's files, as Models' revision moves on each write. */
  const revision = async (): Promise<number> => {
    const versions = await Promise.all(brain.enabledIds().map(id => store.sourceVersion(id).catch(() => "pending")));
    return parseInt(createHash("sha256").update(JSON.stringify([fake.mode, versions])).digest("hex").slice(0, 8), 16);
  };
  const resolve = async (input: Record<string, unknown>) => {
    const c = await brain.read(String(input.projectId), false), custom = input.custom as Record<string, string> | undefined;
    const view = await store.read(c, true, custom ? [custom.providerId!] : undefined);
    const card = custom ? "custom" : String(input.card ?? (view.implicit ? "default" : view.default));
    if (unreadable(view) && !custom) return { scope: c.projectId, card, candidates: [], skipped: [{ card, code: "source-unreadable", reason: unreadable(view)!, transient: false }] };
    if (view.implicit && !custom) return { scope: c.projectId, card, candidates: [], skipped: [{ card, code: "catalog-implicit", reason: "No profile catalog in this scope", transient: false }] };
    if (custom) {
      try {
        const x = customChoice({ role: "", prompt: "", ...custom, ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}) } as SpawnArgs, c, view);
        return { scope: c.projectId, card, candidates: [{ card, providerId: x.providerId, model: x.model, effort: x.effort, permissionMode: x.permissionMode ?? null, ...(x.serviceTier !== undefined ? { serviceTier: x.serviceTier } : {}) }], skipped: [] };
      } catch (error) {
        if (!(error instanceof CatalogRefusal)) throw error;
        return { scope: c.projectId, card, candidates: [], skipped: [{ card, code: error.code, reason: error.message, transient: error.transient }] };
      }
    }
    const a = { role: "", prompt: "", ...(input.card !== undefined ? { profile: input.card } : {}), ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}) } as SpawnArgs;
    const candidates: unknown[] = [], skipped: unknown[] = [];
    let list: ReturnType<typeof choices> = [];
    try { list = choices(c, a, view, []); } catch { /* The refusal is WProjects' own, recomputed from the effective view. */ }
    for (const choice of list) {
      try {
        const r = resolveChoice(choice, view, input.effort as string | undefined);
        candidates.push({ card: r.profile, providerId: r.providerId, model: r.model, effort: r.effort, permissionMode: r.permissionMode ?? null,
          ...(r.serviceTier !== undefined ? { serviceTier: r.serviceTier } : {}), ...(r.fallbackFrom ? { fallbackFrom: r.fallbackFrom } : {}), ...(r.clamped ? { clamped: r.clamped } : {}) });
      } catch (error) { skipped.push({ card: choice.profile, code: "effort-unsupported", reason: (error as Error).message, transient: false }); }
    }
    return { scope: c.projectId, card, candidates, skipped };
  };
  const mutate = async (method: string, input: Record<string, unknown>): Promise<object> => {
    const projectId = String(input.projectId), id = String(input.id);
    if (method === "fork") { await forkProfile(store, projectId, id); return ok; }
    if (method === "revert") { await revertProfile(store, projectId, id); return ok; }
    if (method === "applyPack") {
      const c = await brain.read(projectId, false);
      if (!(await store.read(c, true)).implicit) return refusal("pack-already-set", "the project already has an explicit pack");
      await store.apply(c, String(input.pack)); return ok;
    }
    const proposal = await requestPromote(store, projectId, id), confirmation = input.confirmation as { globalHash: string; forkHash: string } | undefined;
    if (!confirmation) return { ...ok, proposal };
    if (proposal.outcome === "conflict") return refusal("conflict", "the global card changed since the fork");
    if (confirmation.globalHash !== proposal.globalHash || confirmation.forkHash !== proposal.forkHash) return refusal("stale", "the hashes no longer match");
    await applyPromote(store, projectId, proposal); return { ...ok, promoted: true };
  };
  adapter.models = fake;
  return fake;
}

/** Synthetic legacy files back the fake Models contract; no production WProjects writer exists. */
export function withFakeModels(protocol: { adapter: ServerAdapter; brain: BrainStore; profiles: ProfilesStore }, options: Parameters<typeof installFakeModels>[2] = {}): FakeModels {
  const fake = installFakeModels(protocol.adapter, protocol.brain, options);
  Object.defineProperty(protocol,"profiles",{value:fake.store,configurable:true});
  fake.store.onChanged=id=>protocol.adapter.publishStateChanged(id);
  return fake;
}

/** `new Protocol(...)` on the fake Models catalog (adopted), for fixtures that predate the contract. The fake is
 * `protocol.adapter.models`; a fixture that builds a second Protocol on the same adapter gets a fresh fake. */
export function modelsProtocol(...args: ConstructorParameters<typeof Protocol>): Protocol {
  const protocol = new Protocol(...args);
  withFakeModels(protocol);
  return protocol;
}

/** WProjects' view in the `effective` shape Models answers (the inverse of `viewOf`). */
/** As Models parses each file whole, any schema error (a broken row too) makes the whole scope unreadable. */
const unreadable = (view: ProfilesView) => view.catalogError ?? view.schemaErrors?.[0];
function effectiveOf(view: ProfilesView, projectId: string) {
  const exclusion = (id: string) => view.excluded.find(e => e.id === id);
  return {
    scope: projectId, pack: "wprojects", default: view.implicit ? null : view.default, implicit: view.implicit,
    ...(unreadable(view) ? { sourceError: { file: unreadable(view)!, field: "", reason: "" } } : {}),
    cards: unreadable(view) ? [] : view.profiles.map(p => {
      const e = exclusion(p.id);
      const status = !p.enabled ? { status: "excluded", code: "disabled", reason: "profile disabled" }
        : e ? { status: "excluded", code: e.code ?? "fallback-missing", reason: e.reason, ...(e.suggestion ? { suggestion: e.suggestion } : {}) } : { status: "ready" };
      return { ...p, source: view.states?.[p.id]?.source ?? "synced", globalChanged: view.states?.[p.id]?.globalChanged ?? false, ...status };
    }),
    providers: view.providers.map(p => ({ id: p.id, displayName: p.id, family: null, state: p.state, ...(p.loadError ? { loadError: p.loadError } : {}), permissionModes: p.permissionModes,
      permissionEnforcement: p.permissionEnforcement === "agent-enforced" ? "agent" : "host", serviceTiers: p.serviceTiers ?? [], reasoningLevels: p.reasoningLevels ?? [],
      modelCatalogScope: p.scope ?? "host", models: p.models.map(m => ({ model: m.model, label: m.model, reasoningDiscovery: m.reasoningDiscovery ?? "known", efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort) })),
      readAt: "2026-11-28T00:00:00.000Z" })),
    providerList: { source: "cache" },
    warnings: [...view.excluded.filter(e => e.id === "default").map(e => ({ code: "default-missing", message: e.reason })), ...(view.warnings ?? []).map(message => ({ code: "legacy-inactive", message })),
],
  };
}
