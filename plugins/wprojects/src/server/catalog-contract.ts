// The Models plugin's catalog contract `models.v1` as WProjects reads it (model-catalog-plugin D2, D4). The adapter
// (`bb-adapter-server.ts`) makes the call; this module validates every answer, maps failures onto WProjects refusals,
// adopts the imported catalog and turns `effective` into the `ProfilesView` the selection code reads. There is no
// fallback catalog: a missing plugin, an unknown contract or a failed call refuses as `catalog-unavailable`.
import { z } from "zod";
import type { ModelsRpc, ProjectConfig, SpawnArgs } from "../types";
import type { CatalogProvider, ContractResolution, Exclusion, ExclusionCode, Profile, CatalogProfile, ProfilesView } from "../profiles-types";
import { TransientProfileError } from "./profiles-choice";

export const MODELS_PLUGIN = "models";
export const CONTRACT = "models.v1";
/** Design D2 refusal texts: each names the fix. */
export const CATALOG_UNAVAILABLE = "catalog-unavailable: the Models plugin is not running (bb plugin list)";
export const CATALOG_NOT_ADOPTED = "catalog-not-adopted: re-import in Models (bb models import)";

/** A failed Models call, thrown by the adapter: `code` is the SDK's RPC error code. */
export class ModelsRpcError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
/** Transient: the Models plugin is absent, disabled, failing or answers another contract. */
export class CatalogUnavailableError extends TransientProfileError {
  readonly catalogCode = "catalog-unavailable";
  constructor(detail: string) { super(`${CATALOG_UNAVAILABLE}; ${detail}`); }
}
/** Transient: Models is still in mirror mode (adopt refused or not yet possible). */
export class CatalogNotAdoptedError extends TransientProfileError {
  readonly catalogCode = "catalog-not-adopted";
  constructor(readonly adopt?: { code: string; reason: string }) { super(CATALOG_NOT_ADOPTED + (adopt ? `; adopt refused ${adopt.code}: ${adopt.reason}` : "")); }
}

const mode = z.enum(["mirror", "authoritative"]);
const header = { contract: z.literal(CONTRACT), mode, revision: z.number().int().nonnegative() };
const effort = z.object({ min: z.string(), default: z.string(), max: z.string() });
const card = z.object({
  id: z.string(), name: z.string(), recommendedUse: z.string(), providerId: z.string(), model: z.string(), effort: effort.optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]), serviceTier: z.string().optional(), enabled: z.boolean(), fallback: z.array(z.string()),
  autoFallback: z.boolean(), explicitOnly: z.boolean(), maxConcurrent: z.number().int().nonnegative().optional(),
  source: z.enum(["synced", "forked", "local"]), globalChanged: z.boolean(), status: z.enum(["ready", "excluded"]),
  code: z.string().optional(), reason: z.string().optional(), transient: z.boolean().optional(), suggestion: z.string().optional(),
});
const provider = z.object({
  id: z.string(), state: z.enum(["ready", "unavailable", "models-failed"]), loadError: z.object({ code: z.string(), message: z.string() }).optional(),
  permissionModes: z.array(z.string()), permissionEnforcement: z.enum(["host", "agent"]), serviceTiers: z.array(z.object({ id: z.string(), label: z.string() })),
  reasoningLevels: z.array(z.string()), modelCatalogScope: z.enum(["host", "workspace"]),
  models: z.array(z.object({ model: z.string(), reasoningDiscovery: z.enum(["known", "unknown"]), efforts: z.array(z.string()) })),
});
const effectiveSchema = z.object({
  ...header, scope: z.string(), pack: z.string(), default: z.string().nullable(), implicit: z.boolean(),
  sourceError: z.object({ file: z.string(), field: z.string(), reason: z.string() }).optional(),
  cards: z.array(card), providers: z.array(provider), warnings: z.array(z.object({ code: z.string(), message: z.string(), card: z.string().optional() })),
});
const resolveSchema = z.object({
  ...header, card: z.string(),
  candidates: z.array(z.object({
    card: z.string(), providerId: z.string(), model: z.string(), effort: z.string().nullable(), permissionMode: z.string().nullable(), serviceTier: z.string().optional(),
    fallbackFrom: z.string().optional(), clamped: z.object({ requested: z.string(), effective: z.string() }).optional(), effortIgnored: z.string().optional(), effortUnverified: z.literal(true).optional(),
  })),
  skipped: z.array(z.object({ card: z.string(), code: z.string(), reason: z.string(), transient: z.boolean() })),
});
const revisionSchema = z.object(header);
const catalogSchema = z.object({ ...header, defaultPack: z.string().nullable(), packs: z.array(z.object({ id: z.string(), name: z.string() })) });
const previewSchema = z.object({ ...header, fingerprint: z.string(), imported: z.object({ fingerprint: z.string(), sourceUnchanged: z.boolean(), released: z.literal(true).optional() }).optional() });
/** Every mutation answer: `ok: true` with method-specific fields, or a refusal with its code. */
const mutationSchema = z.union([
  z.object({ ...header, ok: z.literal(false), code: z.string(), reason: z.string(), detail: z.record(z.string(), z.unknown()).optional() }),
  z.looseObject({ ...header, ok: z.literal(true) }),
]);
export type Effective = z.infer<typeof effectiveSchema>;
export type Resolve = z.infer<typeof resolveSchema>;
export type Mutation = z.infer<typeof mutationSchema>;
export type CoordinatorMethod = "fork" | "revert" | "promoteRequest" | "applyPack";

/** Drops undefined values so optional inputs stay absent (the contract's inputs are strict). */
const defined = (value: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
const raw = (a: Pick<SpawnArgs, "providerId" | "model" | "permissionMode">) => a.providerId !== undefined || a.model !== undefined || a.permissionMode !== undefined;

/** The contract client: one per load. `adopted` is what this load last saw; Models is the authority on its mode. */
export class ModelsCatalog {
  /** The last adopt refusal, named in `catalog-not-adopted`; cleared by an authoritative answer. */
  private refused?: { code: string; reason: string };
  private adopting?: Promise<boolean>;
  private mode?: "mirror" | "authoritative";
  constructor(private rpc: () => ModelsRpc | undefined) {}
  /** Models answered authoritative in this load, and nothing since said otherwise. */
  get adopted(): boolean { return this.mode === "authoritative"; }
  /** Why Models is not authoritative yet, for the Profiles reads; absent once adopted. */
  get adoption(): { mode: "mirror"; message: string; code?: string } | undefined {
    return this.mode === "mirror" ? { mode: "mirror", code: this.refused?.code, message: new CatalogNotAdoptedError(this.refused).message } : undefined;
  }

  private async call<S extends z.ZodType<{ mode: "mirror" | "authoritative" }>>(method: string, input: Record<string, unknown>, schema: S, signal?: AbortSignal): Promise<z.infer<S>> {
    const rpc = this.rpc();
    if (!rpc) throw new CatalogUnavailableError("this host offers no plugin RPC");
    let answer: unknown;
    try { answer = await rpc.call(method, input, signal); }
    catch (error) {
      if (signal?.aborted) throw error;
      throw new CatalogUnavailableError(error instanceof ModelsRpcError ? `${method}: ${error.code}: ${error.message}` : `${method}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const contract = (answer as { contract?: unknown } | null)?.contract;
    if (contract !== CONTRACT) throw new CatalogUnavailableError(`${method} answered contract ${typeof contract === "string" ? contract : "none"}, not ${CONTRACT}`);
    const parsed = schema.safeParse(answer);
    if (!parsed.success) throw new CatalogUnavailableError(`${method} answered outside ${CONTRACT}: ${parsed.error.issues[0]?.path.join(".") ?? ""}`);
    this.mode = parsed.data.mode;
    if (this.mode === "authoritative") this.refused = undefined;
    return parsed.data;
  }

  /** One adopt attempt (design D4), shared by concurrent callers and never repeated in a loop: after a released import
   * only a new confirmed import helps, so it is not even asked. True when Models is authoritative after it. */
  adopt(): Promise<boolean> {
    return this.adopting ??= this.adoptOnce().finally(() => { this.adopting = undefined; });
  }
  private async adoptOnce(): Promise<boolean> {
    const preview = await this.call("importPreview", {}, previewSchema);
    if (preview.mode === "authoritative") return true;
    if (preview.imported?.released) { this.refused = { code: "import-released", reason: "authority was released after the last import; confirm a new import in Models" }; return false; }
    const result = await this.call("adopt", { importFingerprint: preview.fingerprint }, mutationSchema);
    if (result.ok) return this.adopted;
    this.refused = { code: result.code, reason: result.reason };
    return false;
  }
  /** Adopt while not adopted, on a catalog trigger (startup, `host:changed`, the tick); a failure stays for the next one. */
  async adoptIfNeeded(): Promise<void> {
    if (!this.adopted) await this.adopt().catch(() => false);
  }
  /** `read`, made authoritative: in mirror mode one adopt attempt, then the read again or `catalog-not-adopted`. */
  private async authoritative<T extends { mode: string }>(read: () => Promise<T>): Promise<T> {
    let result = await read();
    if (result.mode === "mirror" && await this.adopt()) result = await read();
    if (result.mode === "mirror") throw new CatalogNotAdoptedError(this.refused);
    return result;
  }

  effective(projectId: string, fresh = false, signal?: AbortSignal): Promise<Effective> {
    return this.call("effective", defined({ projectId, fresh: fresh || undefined }), effectiveSchema, signal);
  }
  /** The commit token of a prepared spawn: the catalog revision and mode (no provider reads). */
  async sourceVersion(): Promise<string> {
    const r = await this.call("revision", {}, revisionSchema);
    return `${r.mode}:${r.revision}`;
  }
  /** The project's profiles as Models computes them, in any mode (reads continue in mirror mode). `"all"` reads every
   * provider bb lists; otherwise Models serves the providers its cards name from its cache. */
  async read(config: ProjectConfig, extra?: readonly string[] | "all"): Promise<ProfilesView> {
    const view = viewOf(await this.effective(config.projectId, extra === "all"), config);
    return { ...view, ...(this.adoption?.code ? { adoptionCode: this.adoption.code } : {}) };
  }
  /** Every provider bb lists, read now (an implicit project's Profiles read). */
  async providers(projectId: string): Promise<CatalogProvider[]> {
    return (await this.effective(projectId, true)).providers.map(providerOf);
  }

  /** The view a managed spawn decides on: authoritative, with the contract's resolution of this request attached
   * (design D2: `resolve` on every spawn). Read in preparation, before any key or capacity. A revision that moves between
   * the two reads is read once more; a second move refuses transiently. */
  async spawnView(config: ProjectConfig, a: SpawnArgs, signal?: AbortSignal): Promise<ProfilesView> {
    // A profile combined with raw values resolves nothing: `choices` refuses it with the usable profiles.
    const resolves = !(raw(a) && a.profile !== undefined);
    for (let pass = 0; pass < 2; pass++) {
      const resolution = resolves ? await this.authoritative(() => this.resolve(config, a, signal)) : undefined;
      const effective = await this.authoritative(() => this.effective(config.projectId, false, signal));
      if (!resolution || resolution.revision === effective.revision) return { ...viewOf(effective, config), ...(resolution ? { resolution: resolution.value } : {}) };
    }
    throw new TransientProfileError("Catalog changed during preparation. Re-read before retrying.");
  }
  /** The contract's resolution for a spawn request. A custom choice carries WProjects' project-default inheritance: the
   * task defaults fill what the caller left out, and an inherited effort the model does not allow is dropped rather
   * than refused (task-profiles § Validated custom overrides). */
  private async resolve(config: ProjectConfig, a: SpawnArgs, signal?: AbortSignal): Promise<{ mode: "mirror" | "authoritative"; revision: number; value: ContractResolution }> {
    const t = config.threads;
    if (!raw(a)) {
      const r = await this.call("resolve", defined({ projectId: config.projectId, card: a.profile, effort: a.effort, serviceTier: a.serviceTier }), resolveSchema, signal);
      return { mode: r.mode, revision: r.revision, value: { custom: false, candidates: r.candidates, skipped: r.skipped } };
    }
    const custom = (effort?: string) => this.call("resolve", defined({ projectId: config.projectId, serviceTier: a.serviceTier ?? t.serviceTier,
      custom: defined({ providerId: a.providerId ?? t.providerId, model: a.model ?? t.model, effort, permissionMode: a.permissionMode ?? t.permissionMode }) }), resolveSchema, signal);
    let r = await custom(a.effort ?? t.effort);
    if (a.effort === undefined && r.skipped[0]?.code === "effort-unsupported") r = await custom(undefined);
    const candidates = a.effort === undefined ? r.candidates.map(({ effortIgnored: _ignored, ...c }) => c) : r.candidates;
    return { mode: r.mode, revision: r.revision, value: { custom: true, permissionInherited: a.permissionMode === undefined, candidates, skipped: r.skipped } };
  }

  /** The stored packs (`catalog`): what `wprojects_apply_pack` may name. */
  async packs(): Promise<{ id: string; name: string; recommended?: true }[]> {
    const catalog = await this.call("catalog", {}, catalogSchema);
    return catalog.packs.map(({ id, name }) => ({ id, name, ...(id === catalog.defaultPack ? { recommended: true as const } : {}) }));
  }
  /** A coordinator mutation (task 3.8): forwarded as `plugin:wprojects`; Models refuses it in mirror mode. */
  mutate(method: CoordinatorMethod, input: Record<string, unknown>): Promise<Mutation> {
    return this.call(method, input, mutationSchema);
  }
}

/** A card as WProjects' profile row: the card's values without the status Models adds. */
// Cards with provider-default effort keep it absent; Models resolves their execution values.
const profileOf = (c: Effective["cards"][number]): CatalogProfile => ({
  id: c.id, name: c.name, recommendedUse: c.recommendedUse, providerId: c.providerId, model: c.model, ...(c.effort ? { effort: c.effort } : {}),
  permissionMode: c.permissionMode, ...(c.serviceTier !== undefined ? { serviceTier: c.serviceTier } : {}), enabled: c.enabled, fallback: c.fallback,
  autoFallback: c.autoFallback, explicitOnly: c.explicitOnly, ...(c.maxConcurrent !== undefined ? { maxConcurrent: c.maxConcurrent } : {}),
});
/** The public provider shape back in WProjects' catalog entry (the inverse of the Models golden mapping). The contract
 * carries no model default effort: only the old editor's new-row form read it. */
export const providerOf = (p: Effective["providers"][number]): CatalogProvider => ({
  id: p.id, available: p.state !== "unavailable", state: p.state, ...(p.loadError ? { loadError: p.loadError } : {}), scope: p.modelCatalogScope,
  ...(p.reasoningLevels.length ? { reasoningLevels: p.reasoningLevels } : {}), ...(p.serviceTiers.length ? { serviceTiers: p.serviceTiers } : {}),
  permissionModes: p.permissionModes, permissionEnforcement: p.permissionEnforcement === "agent" ? "agent-enforced" : "host",
  models: p.models.map(m => ({ model: m.model, reasoningDiscovery: m.reasoningDiscovery, defaultReasoningEffort: "", supportedReasoningEfforts: m.efforts.map(reasoningEffort => ({ reasoningEffort })) })),
});
/** `effective` as the view WProjects' selection, caps and Profiles reads use. A disabled card is not an exclusion there
 * (its `enabled` says it); a default warning stands for the `default` entry WProjects listed. */
export function viewOf(e: Effective, config: ProjectConfig): ProfilesView {
  const excluded: Exclusion[] = e.cards.filter(c => c.status === "excluded" && c.code !== "disabled").map(c => ({ id: c.id, reason: c.reason ?? c.code ?? "excluded",
    ...(c.code && c.code !== "fallback-missing" && c.code !== "local-conflict" ? { code: c.code as ExclusionCode } : {}), ...(c.suggestion ? { suggestion: c.suggestion } : {}) }));
  for (const w of e.warnings) if (w.code === "default-missing" || w.code === "default-explicit-only") excluded.push({ id: "default", reason: w.message });
  const warnings = e.warnings.filter(w => w.code !== "default-missing" && w.code !== "default-explicit-only").map(w => w.message);
  // An unreadable source reaches the coordinator as the legacy view did: one `catalog` exclusion and a configuration error.
  const catalogError = e.sourceError ? [e.sourceError.file, e.sourceError.field, e.sourceError.reason].filter(Boolean).join(": ") : undefined;
  if (catalogError) excluded.push({ id: "catalog", reason: catalogError });
  return {
    readyCount: e.cards.filter(c=>c.enabled && c.status === "ready").length, excludedCount: e.cards.filter(c=>c.enabled && c.status === "excluded").length, adoption: e.mode === "mirror",
    version: `${e.mode}:${e.revision}`, implicit: e.implicit, default: e.default ?? "default", profiles: e.cards.map(profileOf), excluded,
    states: Object.fromEntries(e.cards.map(c => [c.id, { source: c.source, globalChanged: c.globalChanged }])), providers: e.providers.map(providerOf),
    ...(catalogError ? { catalogError, schemaErrors: [catalogError] } : {}),
    ...(warnings.length ? { warnings } : {}), pack: e.pack, legacy: config.threads,
  };
}
