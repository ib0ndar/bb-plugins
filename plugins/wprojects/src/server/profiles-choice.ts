import { tierError } from "./execution";
import { RUNNING_CHILD_STATUSES } from "../types";
import { repairCatalog } from "./file-errors";
import type { ProjectConfig, ServerAdapter, SpawnArgs } from "../types";
import type { ContractResolution, CatalogProfile, ProfileChoice, ProfilesView } from "../profiles-types";
import { CatalogRefusal, isProviderLevel, SPAWN_FIX } from "./provider-checks";
import { clampEffort, customChoice, underCaps, usableIds, walkProfiles, type RunningChild } from "./profiles";

export interface UnavailableProfile {
  ok: false;
  refusal: "unavailable";
  message: string;
  profile: string;
  reason: string;
  chain: { id: string; usable: boolean; explicitOnly: boolean; reason?: string }[];
  usable: { id: string; explicitOnly: boolean }[];
}
export type ReasonKind='capacity'|'transient'|'unavailable';
export class CapacityError extends Error {readonly reasonKind='capacity';}
export class TransientProfileError extends Error {readonly reasonKind='transient';}
export class UnavailableProfileError extends Error {
  constructor(readonly result: UnavailableProfile,readonly reasonKind:ReasonKind='unavailable') { super(result.message); }
}
export function profileReasonKind(p:CatalogProfile|undefined,view:ProfilesView,running:RunningChild[],config:ProjectConfig):ReasonKind {
  if(!p||!p.enabled)return 'unavailable';
  // A provider-level failure heals without a profile change (re-login, reload, host back): the queue waits.
  // A model-level verdict is a configuration fact and refuses the item (D2).
  if(view.catalogReadFailed||isProviderLevel(view.excluded.find(e=>e.id===p.id)?.code))return 'transient';
  if(!underCaps(p,running,config))return 'capacity';
  return 'unavailable';
}
export function selectionReasonKind(config:ProjectConfig,a:SpawnArgs,view:ProfilesView,running:RunningChild[]):ReasonKind {
 if(a.providerId!==undefined||a.model!==undefined||a.permissionMode!==undefined)return 'unavailable';
 const id=a.profile??view.default,source=view.profiles.find(p=>p.id===id);
 return (source?.autoFallback?walkProfiles(view,id):[source]).filter(p=>!p||p.id===id||!p.explicitOnly).map(p=>profileReasonKind(p,view,running,config)).find(k=>k!=='unavailable')??'unavailable';
}
export async function runningChildren(adapter: ServerAdapter, coordinatorId: string): Promise<RunningChild[]> {
  // Capacity needs current status/provider and only running members' metadata.
  // Execution defaults and completed turns of idle descendants are unrelated.
  const children = (await (adapter.listChildFacts?.(coordinatorId) ?? adapter.listChildren(coordinatorId)))
    .filter(c => RUNNING_CHILD_STATUSES.includes(c.status));
  return Promise.all(children.map(async c => ({ providerId: c.providerId, metadata: await adapter.getMetadata(c.id) })));
}
/** A contract candidate as WProjects' choice (`refused`: the attempt Models skipped at attempt time, tier or effort). */
const contractChoice = (r: ContractResolution, profile: string): ProfileChoice => {
  const c = r.candidates.find(c => c.card === profile);
  if (!c) return { profile, providerId: "", model: "", effort: null, refused: r.skipped.find(s => s.card === profile)?.reason ?? "not resolved by the Models catalog" };
  return { profile, providerId: c.providerId, model: c.model, effort: c.effort, ...(c.serviceTier !== undefined ? { serviceTier: c.serviceTier } : {}),
    ...(c.permissionMode !== null ? { permissionMode: c.permissionMode as ProfileChoice["permissionMode"] } : {}), ...(c.fallbackFrom ? { fallbackFrom: c.fallbackFrom } : {}), ...(c.clamped ? { clamped: c.clamped } : {}) };
};
/** The contract's custom answer: its candidate, or its one skip refused as WProjects words it (an inherited permission
 * names the project defaults). */
function contractCustom(r: ContractResolution): ProfileChoice {
  if (r.candidates[0]) return contractChoice(r, "custom");
  const s = r.skipped[0];
  if (!s) throw new TransientProfileError("The Models catalog resolved no custom choice. Retry the spawn.");
  const reason = r.permissionInherited && s.code === "permission-unsupported" ? `project default ${s.reason} The mode came from the project defaults; pass permissionMode explicitly.` : s.reason;
  if (s.transient) throw new TransientProfileError(reason);
  throw new Error(`${reason} ${SPAWN_FIX}`);
}
export function choices(config: ProjectConfig, a: SpawnArgs, view: ProfilesView, running: RunningChild[]): ProfileChoice[] {
  const reason = (profile: CatalogProfile | undefined): string | undefined => {
    if (!profile) return "profile does not exist";
    if (!profile.enabled) return "profile disabled";
    const excluded = view.excluded.find(e => e.id === profile.id);
    if (excluded) return excluded.reason;
    if (!underCaps(profile, running, config)) return "profile or provider concurrency cap reached";
    return undefined;
  };
  const ids = usableIds(view).filter(id => !reason(view.profiles.find(r => r.id === id)));
  const hint = `Usable profiles: ${view.implicit ? "default" : ids.join(", ") || "none"}`;
  if (view.catalogError) throw new TransientProfileError(repairCatalog(view.catalogError));
  if (a.profile && (a.providerId !== undefined || a.model !== undefined || a.permissionMode !== undefined)) throw new Error("profile cannot be combined with providerId, model or permissionMode. " + hint);
  if (!a.profile && (a.providerId !== undefined || a.model !== undefined || a.permissionMode !== undefined)) {
    let custom: ProfileChoice;
    try { custom = view.resolution?.custom ? contractCustom(view.resolution) : customChoice(a, config, view); }
    catch (error) {
      if (!(error instanceof CatalogRefusal)) throw error;
      if (error.transient) throw new TransientProfileError(error.message);
      throw new Error(`${error.message} ${SPAWN_FIX}`);
    }
    if (!underCaps({ id: "custom", providerId: custom.providerId }, running, config)) throw new CapacityError("Custom provider is at its cap. " + hint);
    return [custom];
  }
  if (view.implicit) {
    if (a.profile && a.profile !== "default") throw new Error("Unknown profile. " + hint);
    if (!underCaps({ id: "default", providerId: config.threads.providerId }, running, config)) throw new CapacityError("Default provider is at its cap. " + hint);
    const tier = tierError({ ...config.threads, serviceTier: a.serviceTier ?? config.threads.serviceTier }, view.providers); if (tier) throw new Error(tier);
    return [{ ...config.threads, serviceTier: a.serviceTier ?? config.threads.serviceTier, effort: a.effort ?? config.threads.effort, profile: "default" }];
  }
  const id = a.profile ?? view.default;
  const source = view.profiles.find(r => r.id === id);
  if (!source || !source.enabled){
    const message=(view.excluded.find(e=>e.id===id)?.reason??'Unknown or disabled profile.')+' '+hint;
    const kind=selectionReasonKind(config,a,view,running);
    if(kind==='capacity')throw new CapacityError(message);
    if(kind==='transient')throw new TransientProfileError(message);
    throw new Error(message);
  }
  if (!a.profile && source.explicitOnly) throw new Error("Invalid project default; choose a profile explicitly. " + hint);
  const result: ProfileChoice[] = [];
  for (const profile of source.autoFallback ? walkProfiles(view, id) : [source]) {
    if ((profile.id !== id && profile.explicitOnly) || reason(profile)) continue;
    if (view.resolution && !view.resolution.custom) { result.push(contractChoice(view.resolution, profile.id)); continue; }
    result.push({ profile: profile.id, providerId: profile.providerId, model: profile.model, serviceTier: a.serviceTier ?? profile.serviceTier, permissionMode: profile.permissionMode,
      effort: profile.effort?.default??null, ...(profile.id !== id ? { fallbackFrom: id } : {}) });
  }
  if (!result.length) {
    const sourceReason = reason(source) ?? "no usable automatic candidate";
    const chain = source.fallback.map(id => {
      const target = view.profiles.find(r => r.id === id);
      const why = reason(target);
      return { id, usable: !why, explicitOnly: target?.explicitOnly ?? false, ...(why ? { reason: why } : {}) };
    });
    throw new UnavailableProfileError({ ok: false, refusal: "unavailable", profile: id, reason: sourceReason,
      message: `Profile ${id} unavailable: ${sourceReason}. ${hint}`, chain,
      usable: view.profiles.filter(p => p.id !== id && !source.fallback.includes(p.id) && !reason(p)).map(p => ({ id: p.id, explicitOnly: p.explicitOnly })) }, selectionReasonKind(config,a,view,running));
  }
  return result;
}

/** Resolve effort only for the candidate actually attempted, not unused fallback models. */
export function resolveChoice(choice: ProfileChoice, view: ProfilesView, requested?: string): ProfileChoice {
  // The contract resolved every candidate already (tier, then clamped effort); a skipped one fails this attempt.
  if (view.resolution && !view.implicit) { if (choice.refused !== undefined) throw new Error(choice.refused); return choice; }
  const reason = tierError(choice, view.providers); if (reason) throw new Error(reason);
  if (view.implicit || choice.profile === "custom") return choice;
  const profile = view.profiles.find(r => r.id === choice.profile)!;
  return { ...choice, ...clampEffort(profile, requested, view.providers) };
}
