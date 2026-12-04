// Provider-generic checks of a provider, model, effort and permission mode against the catalog bb lists.
// Copied from WProjects `plugins/projects/src/server/provider-checks.ts` at 01c95ba0 (any-provider-spawn D2–D5, with the
// review fix M1: provider-level failures are transient, model-level verdicts are permanent). S3 deletes the WProjects
// copy. Pure: no storage, SDK or selection policy.
import type { CatalogModel, CatalogProvider, ExclusionCode } from "./types";

/** bb's standard reasoning levels: the host refuses one that is off the provider's ladder and passes any other on. */
const STANDARD_LEVELS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
];

/** A refusal with its reason code. */
export class CatalogRefusal extends Error {
  constructor(
    readonly code: ExclusionCode,
    message: string,
    readonly suggestion?: string,
  ) {
    super(message);
  }
}

/** A failed or timed-out model read: the only custom-choice refusals a retry may heal. */
export const isTransient = (code: string | undefined): boolean =>
  code === "models-failed:timeout" || code === "models-failed:failed";
/** A provider-level failure (missing, unavailable, any failed model read) heals without a card change, so it is
 * transient for a card; a model-level verdict (model, effort, permission, tier) is permanent (review M1). */
export const isProviderLevel = (code: string | undefined): boolean =>
  code === "provider-missing" ||
  code === "provider-unavailable" ||
  !!code?.startsWith("models-failed:");
/** A level the host would refuse: standard and absent from a declared ladder. */
const offLadder = (p: CatalogProvider, level: string) =>
  !!p.reasoningLevels?.length &&
  !p.reasoningLevels.includes(level) &&
  STANDARD_LEVELS.includes(level);
/** The model's listed efforts minus standard levels off the provider's ladder (D4). */
export const allowedEfforts = (p: CatalogProvider, m: CatalogModel): string[] =>
  m.supportedReasoningEfforts
    .map((e) => e.reasoningEffort)
    .filter((e) => !offLadder(p, e));
/** `unknown` discovery with no listed efforts: bb has not discovered them yet. */
export const undiscovered = (m: CatalogModel): boolean =>
  m.reasoningDiscovery === "unknown" &&
  m.supportedReasoningEfforts.length === 0;
/** How effort applies to a model: `levels` orders the levels that may be sent; `none` means no effort control. */
export type EffortControl =
  | { kind: "levels"; levels: string[] }
  | { kind: "undiscovered"; levels: string[] | null }
  | { kind: "none" };
export function effortControl(
  p: CatalogProvider,
  m: CatalogModel,
): EffortControl {
  if (undiscovered(m))
    return {
      kind: "undiscovered",
      levels: p.reasoningLevels?.length ? p.reasoningLevels : null,
    };
  if (!m.supportedReasoningEfforts.length) return { kind: "none" };
  return { kind: "levels", levels: allowedEfforts(p, m) };
}
/** Whether `level` may be sent for this model: listed and allowed, or, while undiscovered, not refused by the host. */
export function effortAllowed(
  p: CatalogProvider,
  m: CatalogModel,
  level: string,
): boolean {
  const control = effortControl(p, m);
  return control.kind === "levels"
    ? control.levels.includes(level)
    : control.kind === "undiscovered"
      ? !offLadder(p, level)
      : false;
}

/** The provider entry, refused with its state's code when it cannot host a thread. */
export function readyProvider(
  providers: CatalogProvider[],
  id: string,
): CatalogProvider {
  const p = providers.find((p) => p.id === id);
  if (!p)
    throw new CatalogRefusal(
      "provider-missing",
      `Provider ${id} is not listed by bb.`,
    );
  if (p.available && p.state === "models-failed") {
    const code = p.loadError?.code ?? "failed";
    throw new CatalogRefusal(
      `models-failed:${code}`,
      `Provider ${id} model read failed: ${code}${p.loadError?.message && p.loadError.message !== code ? ` (${p.loadError.message})` : ""}.`,
    );
  }
  if (!p.available || p.state !== "ready")
    throw new CatalogRefusal(
      "provider-unavailable",
      `Provider ${id} is unavailable in bb.`,
    );
  return p;
}
/** The listed model, or `model-not-listed` with the closest listed id (D3). */
export function listedModel(p: CatalogProvider, model: string): CatalogModel {
  const m = p.models.find((m) => m.model === model);
  if (m) return m;
  const suggestion = closestModel(
    model,
    p.models.map((m) => m.model),
  );
  throw new CatalogRefusal(
    "model-not-listed",
    `Model ${model} is not listed by ${p.id}${suggestion ? `; provider lists ${suggestion}` : ""}.`,
    suggestion,
  );
}
export function checkPermission(
  p: CatalogProvider,
  mode: string | undefined,
): void {
  if (mode === undefined || p.permissionModes.includes(mode)) return;
  throw new CatalogRefusal(
    "permission-unsupported",
    `permission mode ${mode} is not supported by ${p.id}; supported: ${p.permissionModes.join(", ") || "none"}${p.permissionEnforcement === "agent-enforced" ? " (agent-enforced: bb sees only the permission requests the agent sends)" : ""}.`,
  );
}
export function effortRefusal(
  p: CatalogProvider,
  m: CatalogModel,
  level: string,
): CatalogRefusal {
  const control = effortControl(p, m);
  const supported =
    control.kind === "levels"
      ? control.levels.join(", ") || "none"
      : control.kind === "undiscovered"
        ? (control.levels?.join(", ") ?? "any")
        : "none (no effort control)";
  return new CatalogRefusal(
    "effort-unsupported",
    `Effort ${level} is not supported by ${p.id}/${m.model}; supported: ${supported}.`,
  );
}
/** A requested service tier the ready provider does not list (WProjects `execution.ts` `tierError`). */
export function tierError(
  choice: { providerId: string; serviceTier?: string },
  providers: CatalogProvider[],
): string | null {
  if (choice.serviceTier === undefined) return null;
  const provider = providers.find(
    (p) => p.id === choice.providerId && p.available && p.state === "ready",
  );
  if (!provider?.serviceTiers?.some((t) => t.id === choice.serviceTier))
    return `Service tier ${choice.serviceTier} is not supported by ${choice.providerId}. Choose one of: ${provider?.serviceTiers?.map((t) => t.id).join(", ") || "none (omit serviceTier)"}`;
  return null;
}

const tokens = (id: string) => id.split(/[-.:]/);
const words = (id: string) =>
  tokens(id)
    .filter((t) => !/^\d+$/.test(t))
    .join("\0");
/** Display-only hint, never auto-applied: among listed ids whose non-numeric tokens equal the requested id's, the one
 * with the longest common prefix. A tie or no candidate gives no suggestion. */
export function closestModel(
  model: string,
  listed: readonly string[],
): string | undefined {
  const key = words(model),
    prefix = (a: string) => {
      let i = 0;
      while (i < a.length && a[i] === model[i]) i++;
      return i;
    };
  const ranked = listed
    .filter((id) => id !== model && words(id) === key)
    .map((id) => ({ id, n: prefix(id) }))
    .sort((a, b) => b.n - a.n);
  return ranked.length && (ranked.length === 1 || ranked[0]!.n > ranked[1]!.n)
    ? ranked[0]!.id
    : undefined;
}
