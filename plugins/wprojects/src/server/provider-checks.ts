// Provider-generic checks of a provider, model, effort and permission mode against the catalog bb lists
// (any-provider-spawn D2–D5). Pure: no storage, SDK or selection policy, so it can move with model selection later.
import type { CatalogModel, CatalogProvider, ExclusionCode } from "../profiles-types";

/** bb's standard reasoning levels (`packages/domain/src/shared-types.ts`): the host refuses one that is off the provider's
 * ladder with 400 and passes any other level on. */
export const STANDARD_LEVELS = ["none", "low", "medium", "high", "xhigh", "ultracode", "max", "ultra"];

/** A refusal with its reason code. `transient`: the provider's model read failed or timed out, so a retry may succeed. */
export class CatalogRefusal extends Error {
  constructor(readonly code: ExclusionCode, message: string, readonly suggestion?: string) { super(message); }
  get transient(): boolean { return isTransient(this.code); }
}

/** A failed or timed-out model read: the only custom-spawn refusals a retry may heal (task-profiles § Validated custom overrides). */
export const isTransient = (code: ExclusionCode | undefined): boolean => code === "models-failed:timeout" || code === "models-failed:failed";
/** A provider-level failure (missing, unavailable, any failed model read: auth, host, plugin reload) heals without a profile
 * change, so a profile or queue item waits on it; a model-level verdict (model, effort, permission, tier) does not (D2). */
export const isProviderLevel = (code: ExclusionCode | undefined): boolean =>
  code === "provider-missing" || code === "provider-unavailable" || !!code?.startsWith("models-failed:");
/** A level the host would refuse: standard and absent from a declared ladder. */
const offLadder = (p: CatalogProvider, level: string) => !!p.reasoningLevels?.length && !p.reasoningLevels.includes(level) && STANDARD_LEVELS.includes(level);
/** The model's listed efforts minus standard levels off the provider's ladder (D4). */
export const allowedEfforts = (p: CatalogProvider, m: CatalogModel): string[] => m.supportedReasoningEfforts.map(e => e.reasoningEffort).filter(e => !offLadder(p, e));
/** `unknown` discovery with no listed efforts: bb has not discovered them yet. */
export const undiscovered = (m: CatalogModel): boolean => m.reasoningDiscovery === "unknown" && m.supportedReasoningEfforts.length === 0;
/** How effort applies to a model: `levels` orders the levels that may be sent; `none` means no effort control. */
export type EffortControl = { kind: "levels"; levels: string[] } | { kind: "undiscovered"; levels: string[] | null } | { kind: "none" };
export function effortControl(p: CatalogProvider, m: CatalogModel): EffortControl {
  if (undiscovered(m)) return { kind: "undiscovered", levels: p.reasoningLevels?.length ? p.reasoningLevels : null };
  if (!m.supportedReasoningEfforts.length) return { kind: "none" };
  return { kind: "levels", levels: allowedEfforts(p, m) };
}
/** Whether `level` may be sent for this model: listed and allowed, or, while undiscovered, not refused by the host. */
export function effortAllowed(p: CatalogProvider, m: CatalogModel, level: string): boolean {
  const control = effortControl(p, m);
  return control.kind === "levels" ? control.levels.includes(level) : control.kind === "undiscovered" ? !offLadder(p, level) : false;
}

/** Appended to a spawn refusal: the fix stays on the managed path (thread-spawn § Delegation stays on the managed path). */
export const SPAWN_FIX = "Choose a listed provider, model, effort and permission mode in wprojects_spawn, or a profile from wprojects_profiles.";
/** The provider entry, refused with its state's code when it cannot host a spawn. */
export function readyProvider(providers: CatalogProvider[], id: string): CatalogProvider {
  const p = providers.find(p => p.id === id);
  if (!p) throw new CatalogRefusal("provider-missing", `Provider ${id} is not listed by bb.`);
  if (p.available && p.state === "models-failed") {
    const code = p.loadError?.code ?? "failed";
    throw new CatalogRefusal(`models-failed:${code}`, `Provider ${id} model read failed: ${code}${p.loadError?.message && p.loadError.message !== code ? ` (${p.loadError.message})` : ""}.`);
  }
  if (!p.available || p.state !== "ready") throw new CatalogRefusal("provider-unavailable", `Provider ${id} is unavailable in bb.`);
  return p;
}
/** The listed model, or `model-not-listed` with the closest listed id (D3). */
export function listedModel(p: CatalogProvider, model: string): CatalogModel {
  const m = p.models.find(m => m.model === model);
  if (m) return m;
  const suggestion = closestModel(model, p.models.map(m => m.model));
  throw new CatalogRefusal("model-not-listed", `Model ${model} is not listed by ${p.id}${suggestion ? `; provider lists ${suggestion}` : ""}.`, suggestion);
}
/** `inherited`: the mode is the project default, not the caller's; the refusal says so and asks for an explicit mode. */
export function checkPermission(p: CatalogProvider, mode: string | undefined, inherited = false): void {
  if (mode === undefined || p.permissionModes.includes(mode)) return;
  throw new CatalogRefusal("permission-unsupported", `${inherited ? "project default " : ""}permission mode ${mode} is not supported by ${p.id}; supported: ${p.permissionModes.join(", ") || "none"}${p.permissionEnforcement === "agent-enforced" ? " (agent-enforced: bb sees only the permission requests the agent sends)" : ""}.${inherited ? " The mode came from the project defaults; pass permissionMode explicitly." : ""}`);
}
export function effortRefusal(p: CatalogProvider, m: CatalogModel, level: string): CatalogRefusal {
  const control = effortControl(p, m);
  const supported = control.kind === "levels" ? control.levels.join(", ") || "none" : control.kind === "undiscovered" ? (control.levels?.join(", ") ?? "any") : "none (no effort control)";
  return new CatalogRefusal("effort-unsupported", `Effort ${level} is not supported by ${p.id}/${m.model}; supported: ${supported}.`);
}

/** What a spawn result may claim about effort (receipt rule, D4): the level bb recorded only when the model lists it;
 * `sent` is the level passed to bb (null: none), `called` the effort the caller passed in this call. */
export function effortReceipt(m: CatalogModel | undefined, sent: string | null, recorded: string | null | undefined, called: string | undefined):
  { effort: string | null; effortRequested?: string; effortIgnored?: string; effortUnverified?: true } {
  const effort = recorded && m?.supportedReasoningEfforts.some(e => e.reasoningEffort === recorded) ? recorded : null;
  return { effort, ...(sent !== null && sent !== effort ? { effortRequested: sent } : {}),
    ...(sent !== null && m && undiscovered(m) ? { effortUnverified: true as const } : {}),
    ...(sent === null && called !== undefined && m && !undiscovered(m) ? { effortIgnored: called } : {}) };
}

const tokens = (id: string) => id.split(/[-.:]/);
const words = (id: string) => tokens(id).filter(t => !/^\d+$/.test(t)).join("\0");
/** Display-only hint, never auto-applied: among listed ids whose non-numeric tokens equal the requested id's, the one
 * with the longest common prefix. A tie or no candidate gives no suggestion. */
export function closestModel(model: string, listed: readonly string[]): string | undefined {
  const key = words(model), prefix = (a: string) => { let i = 0; while (i < a.length && a[i] === model[i]) i++; return i; };
  const ranked = listed.filter(id => id !== model && words(id) === key).map(id => ({ id, n: prefix(id) })).sort((a, b) => b.n - a.n);
  return ranked.length && (ranked.length === 1 || ranked[0]!.n > ranked[1]!.n) ? ranked[0]!.id : undefined;
}
