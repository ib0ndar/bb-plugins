// Bounded read views shared by the agent tools and the CLI.
import type { EffectiveResult, ResolveResult } from "./contract";
import { PROJECT_ID } from "./mirror";
import type { MirrorSources } from "./mirror";

/** The scope a thread or CLI call reads: its bb project when that id is a project id, else the global catalog. */
export const scopeOf = (projectId: string | undefined): string | undefined =>
  projectId && PROJECT_ID.test(projectId) ? projectId : undefined;

const cut = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1) + "…" : text;

/** The catalog without long prose: what an agent needs to choose a card. */
export function catalogView(result: EffectiveResult) {
  return {
    contract: result.contract,
    mode: result.mode,
    revision: result.revision,
    scope: result.scope,
    pack: result.pack,
    default: result.default,
    implicit: result.implicit,
    ...(result.sourceError ? { sourceError: result.sourceError } : {}),
    cards: result.cards.map((c) => ({
      id: c.id,
      name: c.name,
      recommendedUse: cut(c.recommendedUse, 300),
      providerId: c.providerId,
      model: c.model,
      effort: c.effort ?? null,
      permissionMode: c.permissionMode,
      ...(c.serviceTier ? { serviceTier: c.serviceTier } : {}),
      enabled: c.enabled,
      explicitOnly: c.explicitOnly,
      ...(c.autoFallback ? { autoFallback: true, fallback: c.fallback } : {}),
      source: c.source,
      ...(c.globalChanged ? { globalChanged: true } : {}),
      status: c.status,
      ...(c.code
        ? { code: c.code, reason: c.reason, transient: c.transient }
        : {}),
      ...(c.suggestion ? { suggestion: c.suggestion } : {}),
      ...(c.effortUnverified ? { effortUnverified: true } : {}),
    })),
    providers: result.providers.map((p) => ({
      id: p.id,
      state: p.state,
      ...(p.loadError ? { loadError: p.loadError } : {}),
      models: p.models.length,
    })),
    providerList: result.providerList,
    warnings: result.warnings,
  };
}

/** bb's native spawn flags for a candidate. */
export function nativeFlags(c: ResolveResult["candidates"][number]): string {
  return [
    `--provider ${c.providerId}`,
    `--model ${c.model}`,
    ...(c.effort !== null ? [`--reasoning-level ${c.effort}`] : []),
    ...(c.permissionMode !== null
      ? [`--permission-mode ${c.permissionMode}`]
      : []),
    ...(c.serviceTier !== undefined ? [`--service-tier ${c.serviceTier}`] : []),
  ].join(" ");
}

/** The import a cutover would make, per scope; writes nothing (design D4). */
export function importPlan(sources: MirrorSources) {
  const scopes = [undefined, ...sources.projects].map((projectId) => {
    const catalog = sources.catalog(projectId);
    // A fork of a hidden card: not effective, but the import carries its body (it shows again when unhidden).
    const layer = catalog.sourceError ? null : sources.raw(projectId).layer;
    const hiddenForks = layer
      ? layer.hidden.filter((id) => id in layer.forks)
      : [];
    const ids = (source: "synced" | "forked" | "local") =>
      catalog.cards
        .filter((c) => (catalog.states[c.id]?.source ?? "synced") === source)
        .map((c) => c.id);
    return {
      scope: projectId ?? "global",
      ...(catalog.sourceError ? { sourceError: catalog.sourceError } : {}),
      implicit: catalog.implicit,
      default: catalog.default,
      pack: "all",
      synced: ids("synced"),
      forked: ids("forked"),
      local: ids("local"),
      hidden: catalog.hidden,
      ...(hiddenForks.length ? { hiddenForks } : {}),
    };
  });
  return {
    dryRun: true as const,
    fingerprint: sources.fingerprint,
    defaultPack: "all",
    scopes,
  };
}
