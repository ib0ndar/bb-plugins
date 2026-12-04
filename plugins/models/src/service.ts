// The Models core: the catalog of the current mode (the WProjects files in mirror mode, the plugin database after
// `adopt`), the provider cache, statuses, resolution, the revision and every catalog write (import, adopt, release,
// coordinator mutations, owner edits), behind the methods every surface (RPC, agent tools, CLI, page) calls. No SDK
// imports.
import { createHash } from "node:crypto";
import {
  cardStatuses,
  resolveCard,
  resolveCustom,
  type CardStatus,
  type Resolution,
} from "./catalog";
import { isProviderLevel, isTransient } from "./provider-checks";
import {
  CONTRACT,
  type CatalogResult,
  type EffectiveInput,
  type EffectiveResult,
  type ImportConfirmResult,
  type ImportPreviewResult,
  type MutationResult,
  type OwnerOpInput,
  type PromoteResult,
  type RefusalCode,
  type RefusalResult,
  type ResolveResult,
  type ResolveRpcInput,
  type RevisionResult,
} from "./contract";
import {
  packOf,
  scopeCatalog,
  stateDigest,
  stateSources,
  UnknownPack,
  type CatalogState,
} from "./catalog-state";
import {
  applyCounts,
  applyDiff,
  applyTarget,
  type ApplyDiff,
  type ApplyFile,
  type ApplyWarning,
} from "./apply";
import {
  applyCoordinator,
  applyOwner,
  EditRefusal,
  promoteProposal,
  TEMPLATES,
  validate,
  type OwnerOp,
} from "./editor";
import {
  blockers,
  compare,
  fromSources,
  invalidSource,
  Unresolved,
  type Choice,
  type Comparison,
} from "./importer";
import { Mirror, type MirrorSources, type Sources } from "./mirror";
import {
  GLOBAL,
  ProviderCache,
  type ProviderSource,
  type ProviderView,
} from "./provider-cache";
import type { Revision } from "./revision";
import { Store, type Mode } from "./store";
import { importPlan } from "./views";
import type { CatalogProvider, ScopeCatalog } from "./types";

export const PACK = "all";
export const MIRROR_REFUSAL =
  "Models is in mirror mode: the WProjects profile files are the catalog until cutover. Change cards in Project settings → Profiles (or bb wprojects profiles); nothing was written.";

/** The caller as the RPC host verified it. */
export type Caller =
  { kind: "plugin"; pluginId: string } | { kind: "client" } | undefined;
/** How an owner write was confirmed, for the audit (spec § Confirmation audit: responder and source stay unknown). */
export interface Confirmed {
  interactionId: string | null;
  via: "cli" | "page";
}
export type CoordinatorMethod =
  "fork" | "revert" | "applyPack" | "acknowledgeGlobalChange";
const OWNER: Caller = { kind: "client" };

export class ModelsService {
  readonly cache: ProviderCache;
  readonly store: Store;
  private mirror: Mirror;
  /** WProjects adopted in this load (release then warns that managed spawns refuse until a new import is adopted, design D2). */
  private adoptedInLoad = false;
  constructor(
    dataDir: string,
    source: ProviderSource,
    private revisionStore: Revision,
    private now: () => Date = () => new Date(),
  ) {
    this.mirror = new Mirror(dataDir);
    this.cache = new ProviderCache(source, now);
    this.store = new Store(revisionStore.db, now);
  }

  mode(): Mode {
    return this.store.mode();
  }

  async effective(input: EffectiveInput): Promise<EffectiveResult> {
    const authoritative = this.store.mode() === "authoritative";
    if (!authoritative && input.pack !== undefined && input.pack !== PACK)
      throw new UnknownPack(
        `pack ${input.pack} does not exist; mirror mode has only pack ${PACK}`,
      );
    const state = authoritative ? this.store.read() : undefined;
    const sources = state ? stateSources(state) : await this.mirror.read(),
      scope = input.projectId ?? GLOBAL,
      catalog = sources.catalog(input.projectId, input.pack);
    const view = input.fresh
      ? await this.cache.fresh(scope, named(catalog))
      : await this.cache.view(scope, named(catalog));
    const statuses = cardStatuses(catalog, view);
    return {
      ...this.header(sources),
      providerList: this.listInfo(view, !!input.fresh),
      scope: input.projectId ?? "global",
      // Authoritative: the pack read; "" when the catalog has no pack (an implicit scope).
      pack: state ? (input.pack ?? packOf(state, input.projectId) ?? "") : PACK,
      default: catalog.default,
      implicit: catalog.implicit,
      ...(catalog.sourceError ? { sourceError: catalog.sourceError } : {}),
      cards: catalog.cards.map((card) => ({
        ...card,
        source: catalog.states[card.id]?.source ?? "synced",
        globalChanged: catalog.states[card.id]?.globalChanged ?? false,
        ...withTransient(statuses.get(card.id)!),
      })),
      providers: view.providers.map(publicProvider),
      warnings: catalog.warnings,
    };
  }

  async resolve(input: ResolveRpcInput): Promise<ResolveResult> {
    const sources = await this.current(),
      scope = input.projectId ?? GLOBAL;
    let card: string,
      resolution: Resolution,
      transient = cardTransient;
    if (input.custom) {
      const custom = {
        ...input.custom,
        effort: input.custom.effort ?? input.effort,
        serviceTier: input.serviceTier,
      };
      card = "custom";
      // A project whose catalog cannot be read refuses a custom choice as well, transiently, as WProjects does (S1 review).
      const e = sources.catalog(input.projectId).sourceError;
      transient = (code) => isTransient(code) || code === "source-unreadable";
      resolution = e
        ? {
            candidates: [],
            skipped: [
              {
                card,
                code: "source-unreadable",
                reason: `${e.file}: ${e.field}: ${e.reason}`,
              },
            ],
          }
        : resolveCustom(
            await this.cache.one(scope, custom.providerId),
            strip(custom),
          );
    } else {
      const catalog = sources.catalog(input.projectId),
        view = await this.cache.view(scope, named(catalog));
      card = input.card ?? catalog.default ?? "default";
      resolution = resolveCard(
        catalog,
        cardStatuses(catalog, view),
        view,
        strip({
          card: input.card,
          effort: input.effort,
          serviceTier: input.serviceTier,
        }),
      );
    }
    return {
      ...this.header(sources),
      scope: input.projectId ?? "global",
      card,
      candidates: resolution.candidates,
      skipped: resolution.skipped.map((s) => ({
        ...s,
        transient: transient(s.code),
      })),
    };
  }

  async revision(): Promise<RevisionResult> {
    return this.header(await this.current());
  }

  /** The import dry run for the page: what a cutover import would take, per scope, and for a re-import what the owner's
   * current `choices` keep, take and break (the page asks again on every choice). Writes nothing. */
  async importPreview(input?: {
    choices?: Record<string, Choice>;
  }): Promise<ImportPreviewResult> {
    const plan = await this.importPlan(input?.choices);
    return { ...this.header(await this.current()), ...plan };
  }
  /** The dry run without the header (CLI `import --dry-run`): the plan, the last import and the three-way comparison. */
  async importPlan(choices: Record<string, Choice> = {}) {
    const mirror = await this.mirror.read(),
      receipt = this.store.receipt();
    const comparison = receipt ? this.compare(mirror) : undefined;
    const invalid = invalidSource(mirror);
    return {
      ...importPlan(mirror),
      ...(invalid
        ? { blocked: { code: "invalid" as const, reason: invalid } }
        : {}),
      ...(receipt
        ? {
            imported: {
              at: receipt.importedAt,
              fingerprint: receipt.fingerprint,
              sourceUnchanged: receipt.fingerprint === mirror.fingerprint,
              ...(receipt.released ? { released: true as const } : {}),
            },
          }
        : {}),
      ...(comparison
        ? {
            reimport: {
              ...comparison.check(choices),
              conflicts: comparison.conflicts,
            },
          }
        : {}),
    };
  }

  /** The row keys a re-import choice may name now (conflicts and rows changed only in WProjects); empty before the
   * first import or while a source file is unreadable. */
  async importChoosable(): Promise<string[]> {
    if (!this.store.receipt()) return [];
    return this.compare(await this.mirror.read())?.choosable ?? [];
  }

  /** The stored catalog (the editor's read and `bb models export --json`). */
  async catalog(): Promise<CatalogResult> {
    const header = this.header(await this.current()),
      state = this.store.read(),
      receipt = this.store.receipt();
    return {
      ...header,
      defaultPack: state.defaultPack,
      cards: state.cards as unknown as CatalogResult["cards"],
      packs: state.packs,
      projects: state.projects as CatalogResult["projects"],
      ...(receipt
        ? {
            imported: {
              at: receipt.importedAt,
              fingerprint: receipt.fingerprint,
            },
          }
        : {}),
      adoptedInLoad: this.adoptedInLoad,
      templates: Object.entries(TEMPLATES).map(([id, t]) => ({
        id,
        cards: t.cards.map((c) => c.id),
        default: t.default,
      })),
    };
  }

  // ---- Writes ----------------------------------------------------------------------------------------------------

  /** The confirmed import (design D4): only for the dry run whose fingerprint the owner confirmed, never with an
   * unreadable scope, and with a choice for every row changed on both sides. Allowed in either mode; in mirror mode it
   * changes no read (the files stay the catalog until `adopt`). */
  async importConfirm(
    input: { fingerprint: string; choices?: Record<string, Choice> },
    caller: Caller,
    confirmed?: Confirmed,
  ): Promise<ImportConfirmResult> {
    if (!isOwner(caller))
      return this.refusal("caller-refused", OWNER_ONLY("importConfirm"));
    const mirror = await this.mirror.read();
    if (input.fingerprint !== mirror.fingerprint)
      return this.refusal(
        "import-stale",
        "The WProjects files changed after this dry run; run the dry run again and confirm the new fingerprint. Nothing was written.",
      );
    const blocked = blockers(mirror);
    if (blocked.length)
      return this.refusal(
        "source-unreadable",
        `Cannot import while a source file is unreadable (${blocked.join(", ")}); fix it in Project settings → Profiles. Nothing was written.`,
        { scopes: blocked },
      );
    const invalid = invalidSource(mirror);
    if (invalid)
      return this.refusal("invalid", `${invalid} Nothing was written.`);
    const theirs = fromSources(mirror),
      at = this.now().toISOString();
    try {
      return this.store.transaction(() => {
        const receipt = this.store.receipt();
        let next: CatalogState = theirs,
          kept = 0,
          taken = 0;
        if (receipt || !this.store.empty()) {
          const comparison = compare(
            receipt?.snapshot ?? EMPTY_STATE,
            this.store.read(),
            theirs,
          );
          const choices = input.choices ?? {};
          next = comparison.merge(choices);
          const check = comparison.check(choices),
            open = check.problems;
          if (open.length)
            throw new EditRefusal(
              "conflicts-unresolved",
              `The import would break ${open.length === 1 ? "a reference" : `${open.length} references`}: ${open.map((p) => p.message).join(" ")} Nothing was written.`,
              { problems: open },
            );
          kept = check.keptModels;
          taken = check.takenSource;
        }
        validate(next);
        this.store.write(next);
        // The base of the next re-import is what the source defined now, so rows kept from Models stay "changed only in
        // Models" and a second re-import of unchanged files is clean.
        this.store.setReceipt({
          fingerprint: mirror.fingerprint,
          importedAt: at,
          snapshot: theirs,
        });
        this.bumpIfAuthoritative();
        this.store.audit("import", {
          fingerprint: mirror.fingerprint,
          keptModels: kept,
          takenSource: taken,
          choices: input.choices ?? {},
          ...audited(confirmed),
        });
        return {
          ...this.quickHeader(),
          ok: true as const,
          importedAt: at,
          fingerprint: mirror.fingerprint,
          keptModels: kept,
          takenSource: taken,
        };
      });
    } catch (error) {
      if (error instanceof Unresolved)
        return this.refusal(
          "conflicts-unresolved",
          `${error.message}. Nothing was written.`,
          { conflicts: error.keys },
        );
      return this.refused(error);
    }
  }

  /** `adopt` (design D4): idempotent; authoritative only when an import exists, was not released, the supplied
   * fingerprint is its fingerprint and the source files still match it. The receipt is read again inside the write
   * transaction, so an import confirmed while the files were read cannot be adopted under the older fingerprint. */
  async adopt(
    input: { importFingerprint: string },
    caller: Caller,
  ): Promise<MutationResult> {
    if (!isWProjects(caller))
      return this.refusal("caller-refused", WPROJECTS_ONLY("adopt"));
    const check = (): MutationResult | undefined => {
      const receipt = this.store.receipt();
      if (!receipt)
        return this.refusal(
          "import-missing",
          "No import yet: the owner imports in Models (bb models import) before WProjects can adopt. Models stays in mirror mode.",
        );
      if (receipt.released)
        return this.refusal(
          "import-released",
          "The owner released Models' authority after this import: WProjects adopts again only after a new confirmed import (bb models import). Models stays in mirror mode.",
        );
      if (input.importFingerprint !== receipt.fingerprint)
        return this.refusal(
          "import-stale",
          "The import does not match these source hashes: re-import in Models (bb models import). Models stays in mirror mode.",
        );
      return undefined;
    };
    const early = check();
    if (early) return early;
    if (this.store.mode() === "authoritative") {
      this.adoptedInLoad = true;
      return { ...this.quickHeader(), ok: true };
    }
    const mirror = await this.mirror.read();
    if (mirror.fingerprint !== input.importFingerprint)
      return this.refusal(
        "import-stale",
        "The WProjects files changed after the import: re-import in Models (bb models import). Models stays in mirror mode.",
      );
    const result = this.store.transaction((): MutationResult => {
      const refused = check();
      if (refused) return refused;
      if (this.store.mode() === "authoritative")
        return { ...this.quickHeader(), ok: true };
      this.store.setMode("authoritative");
      this.revisionStore.bump(stateDigest(this.store.read()));
      this.store.audit("adopt", {
        fingerprint: input.importFingerprint,
        caller: "plugin:wprojects",
      });
      return { ...this.quickHeader(), ok: true };
    });
    if (result.ok) this.adoptedInLoad = true;
    return result;
  }

  /** Release of authority (owner, after the native confirmation): back to mirror mode, catalog data kept. */
  async releaseAuthority(
    caller: Caller,
    confirmed?: Confirmed,
  ): Promise<MutationResult> {
    if (!isOwner(caller))
      return this.refusal("caller-refused", OWNER_ONLY("releaseAuthority"));
    if (this.store.mode() === "mirror")
      return { ...this.quickHeader(), ok: true };
    const mirror = await this.mirror.read();
    this.store.transaction(() => {
      const receipt = this.store.receipt();
      // Release sticks: `adopt` refuses `import-released` until the owner confirms a new import (design D4).
      if (receipt) this.store.setReceipt({ ...receipt, released: true });
      this.store.setMode("mirror");
      this.revisionStore.bump(mirror.digest);
      this.store.audit("release", {
        adoptedInLoad: this.adoptedInLoad,
        ...audited(confirmed),
      });
    });
    this.adoptedInLoad = false;
    return { ...this.quickHeader(), ok: true };
  }

  /** The coordinator mutation set: only a host-verified `plugin:wprojects` caller, and never in mirror mode. */
  async coordinator(
    method: CoordinatorMethod,
    input: { projectId: string; id?: string; pack?: string },
    caller: Caller,
  ): Promise<MutationResult> {
    const refused = this.gate(method, caller);
    if (refused) return refused;
    const kind = method === "acknowledgeGlobalChange" ? "acknowledge" : method;
    const target = (method === "applyPack" ? input.pack : input.id)!;
    return this.write(
      method,
      { projectId: input.projectId, id: target, caller: "plugin:wprojects" },
      (state) => applyCoordinator(state, kind, input.projectId, target),
    );
  }

  /** `promoteRequest`: the proposal (writes nothing), or with the owner's confirmation bound to both hashes, the apply. */
  async promoteRequest(
    input: {
      projectId: string;
      id: string;
      confirmation?: {
        globalHash: string;
        forkHash: string;
        interactionId: string;
      };
    },
    caller: Caller,
  ): Promise<PromoteResult> {
    const refused = this.gate("promoteRequest", caller);
    if (refused) return refused;
    try {
      if (!input.confirmation) {
        const proposal = promoteProposal(
          this.store.read(),
          input.projectId,
          input.id,
        );
        return { ...this.quickHeader(), ok: true, proposal: proposal as never };
      }
      const { globalHash, forkHash, interactionId } = input.confirmation;
      const out = this.write(
        "promote",
        {
          projectId: input.projectId,
          id: input.id,
          globalHash,
          forkHash,
          interactionId,
          responder: "unknown",
          source: "wprojects",
        },
        (state) =>
          applyOwner(state, {
            kind: "promote",
            projectId: input.projectId,
            id: input.id,
            globalHash,
            forkHash,
          }),
      );
      return out.ok ? { ...out, promoted: true } : out;
    } catch (error) {
      return this.refused(error);
    }
  }

  /** One owner edit, guarded by the revision it was drafted on. Only the owner's client; refused in mirror mode. */
  async edit(
    input: { revision: number; op: OwnerOpInput | ReplaceCatalog },
    caller: Caller,
    confirmed?: Confirmed,
  ): Promise<MutationResult> {
    if (!isOwner(caller))
      return this.refusal("caller-refused", OWNER_ONLY("edit"));
    if (this.store.mode() === "mirror")
      return this.refusal("mirror-mode", MIRROR_REFUSAL);
    const op = input.op as OwnerOp;
    // `apply` audits the file's sha256 and counts instead of the op (the whole catalog).
    const [action, body] =
      op.kind === "replaceCatalog"
        ? ["apply", { sha256: op.sha256, ...applyCounts(op.file) }]
        : [op.kind, { op: summary(op) }];
    return this.write(action, { ...body, ...audited(confirmed) }, (state) => {
      if (this.revisionStore.value !== input.revision)
        throw new EditRefusal(
          "revision-conflict",
          `The catalog changed (revision ${this.revisionStore.value}, this edit was drafted on ${input.revision}); reload and edit again.`,
        );
      return applyOwner(state, op);
    });
  }
  /** `bb models apply` before its confirmation: the state `file` means on the stored catalog, the diff, and cards that
   * would resolve `excluded` by the providers cached in this load (warnings, not refusals; a provider not read yet is not
   * checked). Throws `ApplyRefusal` for a file that cannot be applied. Writes nothing. Call it with no `await` between
   * it and the revision it is confirmed on. */
  applyPreview(file: ApplyFile): { next: CatalogState; diff: ApplyDiff } {
    const current = this.store.read(),
      next = applyTarget(current, file);
    validate(next);
    const warnings = new Map<string, ApplyWarning>();
    for (const projectId of [undefined, ...Object.keys(next.projects).sort()]) {
      const scope = projectId ?? GLOBAL,
        catalog = scopeCatalog(next, projectId);
      const read = new Set(
        [...named(catalog)].filter((id) =>
          this.cache.complete(scope, new Set([id])),
        ),
      );
      const statuses = cardStatuses(catalog, this.cache.peek(scope, read));
      for (const card of catalog.cards) {
        const status = statuses.get(card.id)!;
        if (
          !read.has(card.providerId) ||
          status.status !== "excluded" ||
          !status.code ||
          status.code === "disabled"
        )
          continue;
        const key = `${card.id}\0${status.code}`;
        const w = warnings.get(key) ?? {
          code: status.code,
          card: card.id,
          reason: status.reason ?? status.code,
          scopes: [],
        };
        w.scopes.push(projectId ?? "global");
        warnings.set(key, w);
      }
    }
    return {
      next,
      diff: applyDiff(
        current,
        next,
        file.projects === "reset-all" ? "reset-all" : "restore",
        [...warnings.values()],
      ),
    };
  }
  /** The promote proposal for the owner's confirmation (CLI and page). Throws `EditRefusal` when there is no fork. */
  proposal(projectId: string, id: string) {
    return promoteProposal(this.store.read(), projectId, id);
  }
  /** The proposal as a read for any caller (the page's Promote dialog); writes nothing. */
  promotePreview(input: { projectId: string; id: string }): PromoteResult {
    if (this.store.mode() === "mirror")
      return this.refusal("mirror-mode", MIRROR_REFUSAL);
    try {
      const proposal = this.proposal(input.projectId, input.id);
      return { ...this.quickHeader(), ok: true, proposal: proposal as never };
    } catch (error) {
      return this.refused(error);
    }
  }
  /** `bb models export --json`: the stored catalog, the import receipt summary and the audit log. */
  async exportAll() {
    return { ...(await this.catalog()), audit: this.store.auditLog(1000) };
  }

  /** The 5-minute pass and bb's provider signals: re-read the providers enabled cards name, in every scope. */
  async pass(): Promise<void> {
    const sources = await this.current(),
      needs = new Map<string, Set<string>>();
    for (const scope of [GLOBAL, ...sources.projects]) {
      const catalog = sources.catalog(scope === GLOBAL ? undefined : scope);
      needs.set(
        scope,
        new Set(
          catalog.cards.filter((c) => c.enabled).map((c) => c.providerId),
        ),
      );
    }
    await this.cache.refresh(needs);
    this.header(sources);
  }

  /** Every scope's catalog of the current mode (CLI `list --all`). */
  async sources(): Promise<Sources> {
    return this.current();
  }

  private async current(): Promise<Sources> {
    return this.store.mode() === "authoritative"
      ? stateSources(this.store.read())
      : this.mirror.read();
  }
  private compare(mirror: MirrorSources): Comparison | undefined {
    if (blockers(mirror).length) return undefined;
    return compare(
      this.store.receipt()?.snapshot ?? EMPTY_STATE,
      this.store.read(),
      fromSources(mirror),
    );
  }
  /** Caller first, then mode: refused before any read of the catalog. */
  private gate(method: string, caller: Caller): RefusalResult | undefined {
    if (!isWProjects(caller))
      return this.refusal("caller-refused", WPROJECTS_ONLY(method));
    if (this.store.mode() === "mirror")
      return this.refusal("mirror-mode", MIRROR_REFUSAL);
    return undefined;
  }
  /** One write: `apply` maps the stored catalog to the next one inside an immediate transaction with the revision bump
   * and the audit row; an `EditRefusal` rolls everything back. */
  private write(
    action: string,
    body: Record<string, unknown>,
    apply: (state: CatalogState) => CatalogState,
  ): MutationResult {
    try {
      return this.store.transaction(() => {
        this.store.write(apply(this.store.read()));
        this.bumpIfAuthoritative();
        this.store.audit(action, body);
        return { ...this.quickHeader(), ok: true as const };
      });
    } catch (error) {
      return this.refused(error);
    }
  }
  /** After a write in authoritative mode: the next revision, based on the digest the reads will now compute. */
  private bumpIfAuthoritative(): void {
    if (this.store.mode() === "authoritative")
      this.revisionStore.bump(stateDigest(this.store.read()));
  }
  private refused(error: unknown): RefusalResult {
    if (error instanceof EditRefusal)
      return this.refusal(error.code, error.message, error.detail);
    throw error;
  }
  /** A refusal answers the stored revision and mode: it observes nothing and writes nothing. */
  private refusal(
    code: RefusalCode,
    reason: string,
    detail?: Record<string, unknown>,
  ): RefusalResult {
    return {
      ...this.quickHeader(),
      ok: false,
      code,
      reason,
      ...(detail ? { detail } : {}),
    };
  }
  private quickHeader() {
    return {
      contract: CONTRACT,
      mode: this.store.mode(),
      revision: this.revisionStore.value,
    };
  }

  /** `contract`, `mode` and the revision for the current sources and the statuses of every scope whose named providers
   * are all read in this load (a scope still cold is not observed, so a reload bumps nothing). */
  private header(sources: Sources) {
    const scopes: Record<string, string> = {};
    for (const scope of [GLOBAL, ...sources.projects]) {
      const catalog = sources.catalog(scope === GLOBAL ? undefined : scope),
        need = named(catalog);
      if (this.cache.complete(scope, need))
        scopes[scope] = digestStatuses(
          catalog,
          cardStatuses(catalog, this.cache.peek(scope, need)),
        );
    }
    return {
      contract: CONTRACT,
      mode: this.store.mode(),
      revision: this.revisionStore.observe(sources.digest, scopes),
    };
  }
  /** Where `providers` came from: a fresh read of every provider bb lists, or the cache (only providers read so far in
   * this load), with the age of its oldest entry. */
  private listInfo(view: ProviderView, fresh: boolean) {
    const oldest = view.providers.reduce<string | null>(
      (min, p) => (min === null || p.readAt < min ? p.readAt : min),
      null,
    );
    return {
      source: fresh ? ("fresh" as const) : ("cache" as const),
      oldestReadAt: oldest,
      ageSeconds:
        oldest === null
          ? null
          : Math.max(
              0,
              Math.round((this.now().getTime() - Date.parse(oldest)) / 1000),
            ),
    };
  }
}

export { UnknownPack };
type ReplaceCatalog = Extract<OwnerOp, { kind: "replaceCatalog" }>;
const EMPTY_STATE: CatalogState = {
  defaultPack: null,
  cards: [],
  packs: [],
  projects: {},
};
const isOwner = (caller: Caller) => caller?.kind === "client";
const isWProjects = (caller: Caller) =>
  caller?.kind === "plugin" && caller.pluginId === "wprojects";
const WPROJECTS_ONLY = (method: string) =>
  `${method} accepts only the WProjects plugin as a host-verified caller; the owner uses the Models page or bb models.`;
const OWNER_ONLY = (method: string) =>
  `${method} is an owner operation: only the Models page or bb models (a client caller); plugins use the coordinator mutations.`;
const audited = (confirmed?: Confirmed) => ({
  outcome: "confirmed",
  interactionId: confirmed?.interactionId ?? null,
  via: confirmed?.via ?? "page",
  responder: "unknown",
  source: "unknown",
});
/** The op as the audit keeps it: whole cards and packs by id only. */
const summary = (op: OwnerOp): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(op).map(([k, v]) => [
      k,
      v && typeof v === "object" && !Array.isArray(v)
        ? (v as { id?: unknown }).id
        : v,
    ]),
  );

/** Provider ids a scope's cards name (enabled or not): what its statuses check. */
const named = (catalog: ScopeCatalog): Set<string> =>
  new Set(catalog.cards.map((c) => c.providerId));
const digestStatuses = (
  catalog: ScopeCatalog,
  statuses: Map<string, CardStatus>,
) =>
  createHash("sha256")
    .update(
      JSON.stringify(catalog.cards.map((c) => [c.id, statuses.get(c.id)])),
    )
    .digest("hex");
/** Whether a card's skip or exclusion heals without a card change: a provider-level code, or a catalog that could not be
 * read (architecture-profiles-guidance.md § Reason codes). */
const cardTransient = (code: string): boolean =>
  isProviderLevel(code) || code === "source-unreadable";
const withTransient = (status: CardStatus) =>
  status.code ? { ...status, transient: cardTransient(status.code) } : status;
/** Drops undefined keys so optional inputs stay absent. */
const strip = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as T;

/** The public provider shape of design D2. */
export function publicProvider(
  p: CatalogProvider,
): EffectiveResult["providers"][number] {
  return {
    id: p.id,
    displayName: p.displayName,
    family: p.family ?? null,
    state: p.state,
    ...(p.loadError ? { loadError: p.loadError } : {}),
    permissionModes: p.permissionModes,
    permissionEnforcement:
      p.permissionEnforcement === "agent-enforced" ? "agent" : "host",
    serviceTiers: p.serviceTiers ?? [],
    reasoningLevels: p.reasoningLevels ?? [],
    modelCatalogScope: p.scope,
    models: p.models.map((m) => ({
      model: m.model,
      label: m.label ?? m.model,
      reasoningDiscovery: m.reasoningDiscovery ?? "known",
      efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    })),
    readAt: p.readAt,
  };
}
export type { ProviderView };
