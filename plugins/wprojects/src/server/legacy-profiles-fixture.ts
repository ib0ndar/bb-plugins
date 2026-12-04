// Frozen evaluator for Models golden and synthetic contract fixtures only. Never imported at runtime.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { readTextCached } from "./file-cache";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { ProjectConfig, ServerAdapter, SpawnArgs, ThreadMetadata } from "../types";
import type { CatalogProvider, Exclusion, ProfileChoice, Profile, CatalogProfile, ProfilesFile, ProfilesView } from "../profiles-types";
import type { BrainStore } from "./brain";
import { fileError, parseFile } from "./file-errors";
import { loadProjectLayer, saveProjectLayer } from "./profiles-sync";
import { classifyLegacy } from "./profiles-migration";
import { ProfilesStorage } from "./profiles-storage";
import { effectiveProfiles } from "./profiles-layer";
import { tierError } from "./execution";
import { CatalogRefusal, checkPermission, effortAllowed, effortControl, effortRefusal, listedModel, readyProvider } from "./provider-checks";
import { presetProfiles, PRESET_NAMES, PRESET_DEFAULTS } from "./profiles-presets";

export { slug, profileSchema, profilesSchema, profileHash } from "./profile-schema";
import { slug, profileSchema, profilesSchema, profileHash, envelopeSchema } from "./profile-schema";
export * from "./profiles";
import { profileExclusion } from "./profiles";
/** Frozen rollback files never participate in selection; explain semantic differences only. */
function inactiveLegacyWarnings(text: string, active: ProfilesFile | null, legacyPath: string, layerPath: string): string[] {
  let legacy: ProfilesFile | null = null;
  try { const parsed = profilesSchema.safeParse(JSON.parse(text)); if (parsed.success) legacy = parsed.data; }
  catch { /* An invalid inactive file must not damage the active catalog. */ }
  const rows = active?.profiles ?? [];
  const changed = legacy ? [...new Set([...legacy.profiles.map(p => p.id), ...rows.map(p => p.id)])].filter(id => {
    const old = legacy.profiles.find(p => p.id === id), current = rows.find(p => p.id === id);
    return !old || !current || profileHash(old) !== profileHash(current);
  }) : rows.map(p => p.id);
  if (legacy && legacy.default === active?.default && !changed.length) return [];
  const values = changed.map(id => {
    const row = rows.find(p => p.id === id);
    return row ? `${id}: ${row.providerId}/${row.model} (${row.effort.default})` : `${id}: absent`;
  });
  return [`Legacy ${legacyPath} is ${legacy ? 'different and ' : 'invalid and '}inactive. Active catalog resolves through ${layerPath}; default: ${active?.default ?? 'implicit'}. Active values: ${values.join('; ') || 'unchanged'}. Edit profiles through the project Profiles settings or profiles CLI; Fork copies the active global row, not this legacy file.`];
}

/** One pass read of the catalog. `providers` is the host part, `projects` each enabled project's composed catalog; `key`
 * identifies the whole result (`rejected` when the read failed). */
export interface CatalogSnapshot { generation: number; providers: CatalogProvider[]; key: string; projects?: Record<string, CatalogProvider[]> }
/** A catalog read result as its readers were given it (`rejected` with no providers when the read failed). */
export interface Shown { key: string; providers: CatalogProvider[] }
const keys = new WeakMap<CatalogProvider[], string>();
/** Memoized per array: display reads of the cached catalog share one array, so they hash it once. */
export const catalogKey = (providers: CatalogProvider[]): string => {
  let key = keys.get(providers);
  if (key === undefined) { key = createHash("sha256").update(JSON.stringify(providers)).digest("hex"); keys.set(providers, key); }
  return key;
};

/** Provider ids a catalog read must cover; `"all"`: every provider bb lists. */
export type Need = ReadonlySet<string> | "all";
const NONE: Need = new Set<string>();
const covered = (have: Need, need: Need): boolean => have === "all" || (need !== "all" && [...need].every(id => have.has(id)));
const union = (a: Need, b: Need): Need => a === "all" || b === "all" ? "all" : new Set([...a, ...b]);
const referencedBy = (config: ProjectConfig, rows: readonly Profile[], extra: readonly string[] = []): Need => new Set([config.threads.providerId, ...rows.map(r => r.providerId), ...extra]);
/** A failed model read is shared by its joiners but never served from the cache: the next read retries that provider. */
const failing = (providers: CatalogProvider[]): boolean => providers.some(p => p.state === "models-failed");
/** What a host part settles: `settled` minus the ids whose model read failed, so only those are read again (review m5). */
const healthy = (providers: CatalogProvider[], settled: Need): Need => {
  const failed = new Set(providers.filter(p => p.state === "models-failed").map(p => p.id));
  if (!failed.size) return settled;
  return new Set([...(settled === "all" ? providers.map(p => p.id) : settled)].filter(id => !failed.has(id)));
};
/** A cached catalog part and the ids it has settled (listed, or found missing). */
interface Part { providers: CatalogProvider[]; covers: Need }
/** One host-scope read for `projectId`: its host-scoped entries, and its workspace-scoped entries for that project. */
interface HostRead { host: CatalogProvider[]; projectId?: string; workspace: CatalogProvider[] }
const composed = new WeakMap<CatalogProvider[], WeakMap<CatalogProvider[], CatalogProvider[]>>();
/** The project's catalog: the shared host part plus its own workspace part. Memoized, so `catalogKey` hashes it once. */
const compose = (host: CatalogProvider[], workspace: CatalogProvider[]): CatalogProvider[] => {
  if (!workspace.length) return host;
  let byWorkspace = composed.get(host); if (!byWorkspace) composed.set(host, byWorkspace = new WeakMap());
  let providers = byWorkspace.get(workspace); if (!providers) byWorkspace.set(workspace, providers = [...host, ...workspace]);
  return providers;
};

export class ProfilesStore {
  private prepared = new AsyncLocalStorage<{id:string;providers:CatalogProvider[]}>();
  withCatalog<T>(id:string,providers:CatalogProvider[],run:()=>Promise<T>):Promise<T>{return this.prepared.run({id,providers},run);}
  // The host part is shared: host-scoped providers (`modelCatalogScope: host`) list the same models for every project.
  // Workspace-scoped providers are read per project (D7). No TTL: the catalog loop (`catalog-loop.ts`) invalidates both
  // on every signal and every tick.
  private host?: Part;
  private loading?: { read: Promise<HostRead>; covers: Promise<Need> };
  private workspace = new Map<string, Part>();
  private workspaceWritten = new Map<string, number>();
  private workspaceShown = new Map<string, string>();
  /** Scope of every provider a read returned; routes a project's ids to the host or its workspace part. */
  private scopes = new Map<string, CatalogProvider["scope"]>();
  private coverage: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private requested = 0;
  private written = 0;
  /** The newest host-part read result, whatever path read it (pass, cached, fresh); request order decides "newest". Before
   * the first kept result, a dropped one stands in, so every result a reader was given is current or reported stale. */
  private current?: Shown;
  get latest(): Shown | undefined { return this.current; }
  /** A host-part result some reader was given that is not the current one: the one replaced by a newer different result,
   * or a different result that lost the request order. The catalog loop publishes the projects whose view differs.
   * A workspace part that changes publishes its own project directly. */
  onStale?: (stale: Shown) => void;
  readonly storage: ProfilesStorage;
  constructor(private brain: BrainStore, private adapter: ServerAdapter,  ) { this.storage = new ProfilesStorage(brain.dataDir, (root, path, text, version) => adapter.writeBrainFile(root, path, text, version)); }
  enabledProjects(): string[] { return this.brain.enabledIds(); }
  dataDir(): string { return this.brain.dataDir; }
  onChanged?: (id:string)=>void;
  /** A profile file changed: every project's view may differ. The provider catalog itself is unchanged. */
  publishAll(): void { for (const id of this.brain.enabledIds()) this.publishProject(id); }
  publishProject(id: string): void { this.adapter.publishStateChanged(id);this.onChanged?.(id); }
  /** Bumped by every pass read; a snapshot of an older generation is no longer the current catalog. */
  get catalogGeneration(): number { return this.generation; }
  private invalidate(): void { this.generation++; this.host = undefined; this.loading = undefined; this.workspace.clear(); }
  /** A catalog pass: drop the cached catalog and read the providers that enabled projects name, the host part once and
   * each workspace part per project. Every consumer of the pass shares this one result, whether it succeeds, carries
   * provider errors or rejects. */
  async passRead(id: string): Promise<CatalogSnapshot> {
    this.invalidate();
    const generation = this.generation, reading = this.hostRead(id, false, NONE);
    try {
      const first = await reading, needs = await this.referencedAll(id), projects: Record<string, CatalogProvider[]> = {};
      for (const [project, need] of needs)
        projects[project] = compose(first.host, project === first.projectId ? first.workspace : await this.workspaceRead(project, this.workspaceIds(need)));
      const own = Object.entries(projects).filter(([, providers]) => providers !== first.host);
      const key = own.length ? createHash("sha256").update(JSON.stringify([catalogKey(first.host), ...own.map(([p, providers]) => [p, catalogKey(providers)])])).digest("hex") : catalogKey(first.host);
      return { generation, providers: first.host, key, projects };
    } catch { return { generation, providers: [], key: "rejected" }; }
  }
  /** The project's profile view under the host part `providers` and its cached workspace part, without the provider list.
   * Disk reads only. */
  async projectView(id: string, providers: CatalogProvider[]): Promise<string> {
    try {
      const project = await this.brain.read(id, false);
      const { providers: _shared, ...own } = await this.withCatalog(id, compose(providers, this.workspace.get(id)?.providers ?? []), () => this.read(project));
      return JSON.stringify(own);
    } catch (error) { return "error:" + (error instanceof Error ? error.message : String(error)); }
  }
  projectPath(id: string): string { return this.brain.path(id); }
  file(id: string): string { return join(this.brain.path(id), "profiles.json"); }
  /** The project's catalog covering `need` (fresh default: every provider bb lists). A cached read returns the cached
   * parts or joins a covering host read in flight; `fresh` reads the host part, with the project's workspace part, in
   * one adapter call. */
  async catalog(id: string, fresh = false, need: Need = fresh ? "all" : NONE): Promise<CatalogProvider[]> {
    const prepared=this.prepared.getStore();if(prepared?.id===id)return prepared.providers;
    const read = await this.hostRead(id, fresh, need);
    return compose(read.host, read.projectId === id ? read.workspace : await this.workspaceRead(id, this.workspaceIds(need)));
  }
  private workspaceIds(need: Need): Set<string> {
    return new Set([...this.scopes].filter(([id, scope]) => scope === "workspace" && (need === "all" || need.has(id))).map(([id]) => id));
  }
  /** What each enabled project (and `id`) references; a project whose files cannot be read references nothing. */
  private async referencedAll(id?: string): Promise<Map<string, Need>> {
    const needs = new Map<string, Need>();
    for (const project of new Set([...(id ? [id] : []), ...this.brain.enabledIds()])) needs.set(project, await this.referenced(project).catch(() => NONE));
    return needs;
  }
  private async hostRead(id: string, fresh: boolean, need: Need): Promise<HostRead> {
    if (!fresh) {
      if (this.host && covered(this.host.covers, need) && !failing(this.host.providers)) return { host: this.host.providers, workspace: [] };
      const loading = this.loading;
      if (loading && covered(await loading.covers, need)) return loading.read;
    }
    return this.startHostRead(id, fresh, need);
  }
  /** Every host read covers what enabled projects reference plus `need`, so one read serves every project's cached
   * view. Registered synchronously; results are written in request order within a generation, so an older read never
   * replaces a newer one. */
  private startHostRead(id: string, fresh: boolean, need: Need): Promise<HostRead> {
    const generation = this.generation, order = ++this.requested;
    // Chained, so adapter calls leave in request order even though each coverage reads project files first.
    const covers = this.coverage.then(() => this.referencedAll(id)).then(needs => [...needs.values()].reduce(union, need));
    this.coverage = covers.catch(() => undefined);
    // The single write point of the shared host part: every host read result passes here, kept or not.
    const keep = (providers: CatalogProvider[] | undefined, settled: Need) => {
      const result: Shown = providers ? { key: catalogKey(providers), providers } : { key: "rejected", providers: [] };
      if (generation !== this.generation || order < this.written) {
        // Not kept, yet its reader holds it: with nothing current it stands in as provisional `current`, so the
        // kept result that follows reports it if it differs; otherwise a differing result is reported now.
        if (!this.current) this.current = result; else if (result.key !== this.current.key) this.onStale?.(result);
        return;
      }
      this.written = order;
      this.host = providers ? { providers, covers: healthy(providers, settled) } : undefined;
      const before = this.current; this.current = result;
      if (before && before.key !== result.key) this.onStale?.(before);
    };
    const read: Promise<HostRead> = covers.then(settled => {
      // A cached read keeps the healthy host entries of this generation and reads only the host ids they do not cover,
      // such as one failing ACP provider; its workspace part is then read separately (`catalog`, `workspaceRead`).
      const base = !fresh && settled !== "all" && this.host ? this.host : undefined;
      const retry = base?.providers.filter(p => p.state === "models-failed").map(p => p.id) ?? [];
      const missing = base && settled !== "all" ? [...new Set([...retry, ...[...settled].filter(p => this.scopes.get(p) !== "workspace" && !covered(base.covers, new Set([p])))])] : undefined;
      if (base && missing && !missing.length) return { host: base.providers, workspace: [] };
      return this.adapter.providerCatalog(id, settled === "all" ? undefined : missing ?? [...settled]).then(
        all => {
          for (const p of all) this.scopes.set(p.id, p.scope ?? "host");
          const fetched = all.filter(p => p.scope !== "workspace"), workspace = all.filter(p => p.scope === "workspace");
          if (!missing) { keep(fetched, settled); this.keepWorkspace(id, generation, order, settled, workspace); return { host: fetched, projectId: id, workspace }; }
          // Merged onto the part current now, so a newer full read in between is not replaced by older entries.
          const now = generation === this.generation ? this.host : undefined, read = new Set(missing);
          const merged = [...(now?.providers ?? []).map(p => read.has(p.id) ? fetched.find(f => f.id === p.id) : p).filter((p): p is CatalogProvider => !!p),
            ...fetched.filter(f => !now?.providers.some(p => p.id === f.id))];
          keep(merged, union(now?.covers ?? NONE, read));
          return { host: merged, workspace: [] };
        },
        error => { keep(undefined, settled); throw error; },
      );
    }).finally(() => { if (this.loading?.read === read) this.loading = undefined; });
    if (!fresh) this.loading = { read, covers };
    return read;
  }
  /** The project's workspace part covering `ids`, read when the cached part does not cover them. */
  private async workspaceRead(id: string, ids: Set<string>): Promise<CatalogProvider[]> {
    const cached = this.workspace.get(id);
    if (!ids.size) return [];
    if (cached && covered(cached.covers, ids)) return cached.providers;
    const generation = this.generation, order = ++this.requested, covers = union(cached?.covers ?? NONE, ids);
    const all = await this.adapter.providerCatalog(id, covers === "all" ? [...this.workspaceIds("all")] : [...covers]);
    for (const p of all) this.scopes.set(p.id, p.scope ?? "host");
    const workspace = all.filter(p => p.scope === "workspace");
    this.keepWorkspace(id, generation, order, covers, workspace);
    return workspace;
  }
  /** The single write point of a project's workspace part. A result that differs from the one last given publishes the
   * project, so its view and queue follow the change. */
  private keepWorkspace(id: string, generation: number, order: number, covers: Need, providers: CatalogProvider[]): void {
    const key = catalogKey(providers), shown = this.workspaceShown.get(id);
    this.workspaceShown.set(id, key);
    if (generation === this.generation && order >= (this.workspaceWritten.get(id) ?? 0)) {
      this.workspaceWritten.set(id, order);
      if (failing(providers)) this.workspace.delete(id); else this.workspace.set(id, { providers, covers });
    }
    if (shown !== undefined && shown !== key) this.publishProject(id);
  }
  async raw(id: string): Promise<unknown | null> {
    try { return JSON.parse(await readFile(this.file(id), "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw fileError(this.file(id), e); }
  }
  async content(id: string, cached = false): Promise<{ text: string | null; version: string }> {
    try {
      const text = cached ? await readTextCached(this.file(id)) : await readFile(this.file(id), "utf8");
      return { text, version: createHash("sha256").update(text).digest("hex") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: null, version: "absent" };
      throw fileError(this.file(id), error);
    }
  }
  /** Disk-only commit token: provider discovery is preparation, never lock work. */
  async sourceVersion(projectId:string):Promise<string>{
    await this.storage.assertNoPending();
    return JSON.stringify([(await this.content(projectId)).version,(await this.storage.readGlobal()).version,
      await this.storage.layerVersion(this.brain.path(projectId))]);
  }
  /** The project's profile view. The catalog read covers the providers its rows and task defaults name plus `extra`;
   * `"all"` reads every provider bb lists (explicit reads: `wprojects_profiles`, CLI `providers`). */
  async read(config: ProjectConfig, fresh = false, extra?: readonly string[] | "all"): Promise<ProfilesView> {
    const loaded = await this.load(config, fresh);
    if (loaded.view) return loaded.view;
    const { base, warnings, states, catalog, conflicts, envelope, profiles, excluded, schemaErrors } = loaded;
    let providers: CatalogProvider[] = [], catalogReadFailed = false;
    try { providers = await this.catalog(config.projectId, fresh, extra === "all" ? "all" : referencedBy(config, profiles, extra)); }
    catch { catalogReadFailed = true; /* A catalog transport failure excludes real profiles, never silently chooses stale verdicts. */ }
    for (const row of profiles) {
      const exclusion = profiles.filter(r => r.id === row.id).length > 1 ? { reason: "duplicate profile id" }
        : catalogReadFailed ? { reason: "Provider catalog read failed", code: "models-failed:failed" as const } : profileExclusion(row, profiles, providers);
      if (exclusion) excluded.push({ id: row.id, ...exclusion });
    }
    if (!profiles.some(r => r.id === envelope.default)) excluded.push({ id: "default", reason: "default profile does not exist" });
    if (profiles.find(r => r.id === envelope.default)?.explicitOnly) excluded.push({ id: "default", reason: "default profile must not be explicitOnly" });
    for (const id of conflicts) excluded.push({ id, reason: "Local profile conflicts with global profile" });
    return { ...base, ...(warnings.length ? { warnings } : {}), implicit: false, schemaErrors, default: envelope.default, presets: envelope.presets.map(p => p.id), profiles, excluded, providers, ...(catalogReadFailed ? { catalogReadFailed } : {}), ...(states ? { states, catalog } : {}) };
  }
  /** The disk part of `read`: the parsed rows, or a finished view when the files leave nothing to check against the catalog. */
  private async load(config: ProjectConfig, fresh: boolean) {
    const base = { version: "unavailable", default: "default", profiles: [] as Profile[], excluded: [] as ProfilesView["excluded"], providers: [] as CatalogProvider[], legacy: config.threads };
    try { await this.storage.assertNoPending(); }
    catch (error) {
      const catalogError = error instanceof Error ? error.message : "Profile seed recovery unavailable";
      return { view: { ...base, implicit: false, catalogError, schemaErrors: [catalogError], excluded: [{ id: "catalog", reason: catalogError }] } as ProfilesView };
    }
    let warnings: string[] = [];
    let raw; let states: ProfilesView["states"]; let catalog: ProfilesView["catalog"]; let conflicts: string[] = [];
    try {
      const content = await this.content(config.projectId, !fresh);
      const global = await this.storage.readGlobal(!fresh);
      base.version = await this.storage.layerVersion(this.brain.path(config.projectId), !fresh);
      const layer = await this.storage.readLayer(this.brain.path(config.projectId), !fresh);
      if (!layer.value) base.version = content.version;
      raw = layer.value || content.text === null ? null : JSON.parse(content.text);
      if ((global.value && (layer.value || content.text === null)) || (!global.value && layer.value)) {
        const effectiveBase = global.value ?? { version: 1 as const, profiles: [], default: layer.value?.default ?? "default", presets: [], minted: {} };
        const effective = effectiveProfiles(effectiveBase, layer.value ?? { version: 1, hidden: [], forks: {}, local: [] });
        raw = { ...effectiveBase, profiles: effective.profiles, default: effective.default, presets: layer.value?.presets ?? effectiveBase.presets, minted: layer.value?.minted ?? effectiveBase.minted };
        if (!global.value && layer.value && !layer.value.default && layer.value.local.length === 0 && Object.keys(layer.value.forks).length === 0) raw = null;
        if (layer.value && content.text !== null) warnings = inactiveLegacyWarnings(content.text, raw, this.file(config.projectId), this.storage.layerPath(this.brain.path(config.projectId)));
        base.version = layer?.version ?? "absent";
        states = effective.states; conflicts = effective.conflicts;
        catalog = { global: global.version, layer: layer?.version ?? "absent" };
      }
    }
    catch (error) { const catalogError = fileError(this.file(config.projectId), error).message; return { view: { ...base, implicit: false, catalogError, schemaErrors: [catalogError], excluded: [{ id: "catalog", reason: catalogError }] } as ProfilesView }; }
    if (raw === null) return { view: { ...base, ...(warnings.length ? { warnings } : {}), implicit: true, ...(catalog ? { catalog } : {}) } as ProfilesView };
    const envelope = envelopeSchema.safeParse(raw);
    if (!envelope.success) {
      const catalogError = fileError(this.file(config.projectId), envelope.error).message;
      return { view: { ...base, implicit: false, catalogError, schemaErrors: [catalogError], excluded: [{ id: "catalog", reason: catalogError }] } as ProfilesView };
    }
    const schemaErrors: string[] = [];
    const profiles: Profile[] = []; const excluded: ProfilesView["excluded"] = [];
    for (const [index, candidate] of envelope.data.profiles.entries()) {
      const parsed = profileSchema.safeParse(candidate);
      if (parsed.success) profiles.push(parsed.data);
      else {
        const reason = fileError(this.file(config.projectId), parsed.error, ["profiles", index]).message;
        schemaErrors.push(reason);
        excluded.push({ id: typeof (candidate as any)?.id === "string" ? (candidate as any).id : `row-${index}`, reason });
      }
    }
    return { base, warnings, states, catalog, conflicts, envelope: envelope.data, profiles, excluded, schemaErrors };
  }
  /** Providers the project's rows (enabled or not) and task defaults name: what its view checks (D7). */
  private async referenced(id: string): Promise<Need> {
    const config = await this.brain.read(id, false), loaded = await this.load(config, false);
    return referencedBy(config, loaded.view ? [] : loaded.profiles);
  }
  async reset(id: string, baseVersion?: string): Promise<object> {
    const global = await this.storage.readGlobal();
    const layerVersion = await this.storage.layerVersion(this.brain.path(id));
    const legacy = await this.content(id);
    const state = { root: this.brain.path(id), globalVersion: global.version };
    const expected = layerVersion !== "absent" ? layerVersion : legacy.version;
    if (baseVersion !== undefined && expected !== baseVersion) throw new Error("Catalog changed on disk. Reload saved version before saving.");
    await this.storage.resetLayer(state.root, layerVersion);
    this.publishProject(id);
    return { ok: true, implicit: state.globalVersion === "absent", backedUp: layerVersion !== "absent" };
  }
  async apply(config: ProjectConfig, name: string, mode?: "merge" | "replace", options?: { baseVersion?: string; dryRun?: boolean }): Promise<object> {
    if (!PRESET_NAMES.some(preset => preset === name)) throw new Error(`Unknown preset. Available: ${PRESET_NAMES.join(", ")}`);
    const id = config.projectId;
    const state = await loadProjectLayer(this, id, mode === "replace");
    const legacy = await this.content(id);
    const snapshot = { version: state.snapshot.value ? state.snapshot.version : legacy.version, text: state.snapshot.text ?? legacy.text };
    const baseVersion = options?.baseVersion ?? snapshot.version;
    if (snapshot.version !== baseVersion) throw new Error("Catalog changed on disk. Reload saved version before saving.");
    const profiles = await presetProfiles(name);
    let current: ProfilesFile | null = null;
    if (mode !== "replace") {
      if (!(await this.read(config)).implicit) {
        const effective = effectiveProfiles(state.global, state.layer);
        current = parseFile(profilesSchema, { version: 1, profiles: effective.profiles, default: effective.default, presets: state.layer.presets ?? state.global.presets, minted: state.layer.minted ?? state.global.minted }, this.file(id));
      }
    }
    const edited = current?.profiles.filter(r => !current!.minted[r.id] || profileHash(r) !== current!.minted[r.id]!.hash).map(r => r.id) ?? [];
    if (!mode && edited.length) throw new Error(`Owner-edited or unminted profiles: ${edited.join(", ")}. Use --merge to keep them or --replace to back up and replace the catalog.`);
    const foreign = current?.profiles.filter(r => current.minted[r.id]?.preset !== name).map(r => r.id) ?? [];
    if (!mode && foreign.length) throw new Error(`Rows not minted by preset ${name}: ${foreign.join(", ")}. Use --merge to keep them or --replace to back up and replace the catalog.`);
    const file: ProfilesFile = current ? structuredClone(current) : { version: 1, profiles: [], default: PRESET_DEFAULTS[name]!, presets: [], minted: {} };
    const kept: string[] = [];
    for (const row of profiles) {
      const index = file.profiles.findIndex(r => r.id === row.id);
      if (index >= 0 && (mode === "merge" || edited.includes(row.id))) { kept.push(row.id); continue; }
      if (index >= 0) file.profiles[index] = row; else file.profiles.push(row);
      file.minted[row.id] = { preset: name, hash: profileHash(row) };
    }
    file.presets = file.presets.filter(p => p.id !== name);
    file.presets.push({ id: name, version: 1, appliedAt: new Date().toISOString() });
    profilesSchema.parse(file);
    const result = { preset: name, written: profiles.filter(r => !kept.includes(r.id)).map(r => r.id), kept, default: file.default, backedUp: mode === "replace" && snapshot.text !== null };
    if (options?.dryRun) return { ...result, dryRun: true };
    state.layer = classifyLegacy(file, state.global);
    if (state.globalVersion === "absent") state.layer.default = file.default;
    state.layer.presets = file.presets; state.layer.minted = file.minted;
    await saveProjectLayer(this, id, state); return result;
  }
}
