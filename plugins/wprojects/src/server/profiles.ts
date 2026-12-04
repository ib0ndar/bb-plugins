import type { ProjectConfig, SpawnArgs, ThreadMetadata } from "../types";
import type { CatalogProvider, Exclusion, ProfileChoice, Profile, CatalogProfile, ProfilesView } from "../profiles-types";
import { tierError } from "./execution";
import { CatalogRefusal, checkPermission, effortAllowed, effortControl, effortRefusal, listedModel, readyProvider } from "./provider-checks";
export { slug, profileSchema, profilesSchema, profileHash } from "./profile-schema";
/** The row's exclusion with its reason code, or null when the row is valid on the provider bb lists (any-provider-spawn D2). */
export function profileExclusion(row: Profile, profiles: Profile[], providers: CatalogProvider[]): Omit<Exclusion, "id"> | null {
  try {
    const p = readyProvider(providers, row.providerId), m = listedModel(p, row.model), control = effortControl(p, m);
    // The profile schema requires effort, so a model without effort control cannot back a profile (design § Non-goals).
    if (control.kind === "none") throw new CatalogRefusal("effort-unsupported", `Model ${row.model} lists no efforts on ${p.id}; a profile needs effort levels`);
    const bounds = [row.effort.min, row.effort.default, row.effort.max];
    for (const level of bounds) if (!effortAllowed(p, m, level)) throw effortRefusal(p, m, level);
    // Undiscovered efforts are ordered by the provider ladder; without one (or for levels off it) the order is unknown.
    const order = control.levels, at = bounds.map(e => order?.indexOf(e) ?? -1);
    if (at.every(i => i >= 0) && (at[0]! > at[1]! || at[1]! > at[2]!)) throw new CatalogRefusal("effort-unsupported", "effort range must follow provider order");
    checkPermission(p, row.permissionMode);
    const tier = tierError(row, providers); if (tier) throw new CatalogRefusal("tier-unsupported", tier);
  } catch (error) {
    if (error instanceof CatalogRefusal) return { reason: error.message, code: error.code, ...(error.suggestion ? { suggestion: error.suggestion } : {}) };
    throw error;
  }
  for (const id of row.fallback) if (!profiles.some(r => r.id === id)) return { reason: `fallback ${id} does not exist` };
  return null;
}
export const validateProfile = (row: Profile, profiles: Profile[], providers: CatalogProvider[]): string | null => profileExclusion(row, profiles, providers)?.reason ?? null;
/** The default, or the requested level clamped to the row's bounds in provider order. A model whose efforts bb has not
 * discovered is ordered by the provider ladder; a requested level that cannot be ordered must be one of the bounds. */
export function clampEffort(row: CatalogProfile, requested: string | undefined, providers: CatalogProvider[]): Pick<ProfileChoice, "effort" | "clamped"> {
  if (!row.effort) return {effort:null};
  if (requested === undefined) return { effort: row.effort.default };
  const p = providers.find(p => p.id === row.providerId), m = p?.models.find(m => m.model === row.model);
  if (!p || !m || !effortAllowed(p, m, requested)) throw p && m ? effortRefusal(p, m, requested) : new Error(`Effort ${requested} is not supported by ${row.model}`);
  const control = effortControl(p, m), order = control.kind === "none" ? null : control.levels;
  const [i, min, max] = [requested, row.effort.min, row.effort.max].map(e => order?.indexOf(e) ?? -1) as [number, number, number];
  if (i < 0 || min < 0 || max < 0) {
    if ([row.effort.min, row.effort.default, row.effort.max].includes(requested)) return { effort: requested };
    throw effortRefusal(p, m, requested);
  }
  const effort = order![Math.max(min, Math.min(i, max))]!;
  return { effort, ...(effort !== requested ? { clamped: { requested, effective: effort } } : {}) };
}
export interface RunningChild { providerId: string; metadata: ThreadMetadata }
export function underCaps(row: Pick<Profile, "id" | "providerId" | "maxConcurrent">, running: RunningChild[], config: ProjectConfig): boolean {
  const providerCap = config.limits?.perProvider?.[row.providerId];
  return (row.maxConcurrent === undefined || running.filter(c => c.metadata.profileId === row.id).length < row.maxConcurrent) &&
    (providerCap === undefined || running.filter(c => (c.metadata.providerId ?? c.providerId) === row.providerId).length < providerCap);
}
export function walkProfiles(view: ProfilesView, id: string): CatalogProfile[] {
  const source = view.profiles.find(r => r.id === id);
  const seen = new Set<string>();
  return [id, ...(source?.fallback ?? [])].flatMap(next => {
    if (seen.has(next)) return [];
    seen.add(next);
    const profile = view.profiles.find(r => r.id === next);
    return profile ? [profile] : [];
  });
}
export const usableIds = (view: ProfilesView): string[] => view.profiles.filter(r => r.enabled && !view.excluded.some(e => e.id === r.id)).map(r => r.id);
/** A raw override on any provider bb lists. Throws `CatalogRefusal` with its code; `choices` maps a failed or timed-out
 * model read to a transient refusal and everything else to invalid arguments. */
export function customChoice(a: SpawnArgs, config: ProjectConfig, view: ProfilesView): ProfileChoice {
  const choice = { ...config.threads, providerId: a.providerId ?? config.threads.providerId, model: a.model ?? config.threads.model,
    serviceTier: a.serviceTier ?? config.threads.serviceTier, effort: a.effort ?? config.threads.effort, permissionMode: a.permissionMode ?? config.threads.permissionMode };
  if (view.catalogReadFailed) throw new CatalogRefusal("models-failed:failed", "Provider catalog read failed");
  const p = readyProvider(view.providers, choice.providerId), m = listedModel(p, choice.model);
  // A model without effort control gets no reasoning level (D4); the receipt reports a requested effort as ignored.
  // An inherited project default the model does not allow is not sent either: nothing was requested, so nothing is
  // refused or reported ignored. A caller's own level is refused. Neither is mapped to another level.
  let effort = effortControl(p, m).kind === "none" ? null : choice.effort;
  if (effort !== null && !effortAllowed(p, m, effort)) { if (a.effort !== undefined) throw effortRefusal(p, m, effort); effort = null; }
  checkPermission(p, choice.permissionMode, a.permissionMode === undefined);
  const tier = tierError(choice, view.providers); if (tier) throw new CatalogRefusal("tier-unsupported", tier);
  return { ...choice, effort, profile: "custom" };
}

/** One pass read of the catalog. `providers` is the host part, `projects` each enabled project's composed catalog; `key`
 * identifies the whole result (`rejected` when the read failed). */
export interface CatalogSnapshot { generation: number; providers: CatalogProvider[]; key: string; projects?: Record<string, CatalogProvider[]>; views?:Record<string,string> }
/** A catalog read result as its readers were given it (`rejected` with no providers when the read failed). */
export interface Shown { key: string; providers: CatalogProvider[] }
