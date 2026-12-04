import type { ModelChoice, PermissionMode } from "./types";

export interface Profile {
  serviceTier?: string;
  id: string;
  name: string;
  recommendedUse: string;
  providerId: string;
  model: string;
  effort: { min: string; default: string; max: string };
  permissionMode: PermissionMode;
  enabled: boolean;
  fallback: string[];
  autoFallback: boolean;
  explicitOnly: boolean;
  maxConcurrent?: number;
}
export interface ProfilesFile {
  version: 1;
  profiles: Profile[];
  default: string;
  presets: { id: string; version: number; appliedAt: string }[];
  minted: Record<string, { preset: string; hash: string }>;
}
export interface CatalogModel {
  model: string;
  supportedReasoningEfforts: { reasoningEffort: string; description?: string }[];
  defaultReasoningEffort: string;
  isDefault?: boolean;
  /** bb's discovery state for the efforts (default `known`): `unknown` with no efforts means "not discovered yet". */
  reasoningDiscovery?: "known" | "unknown";
}
/** `ready`: models read; `unavailable`: bb lists the provider as unavailable; `models-failed`: bb returned a model load error. */
export type CatalogProviderState = "ready" | "unavailable" | "models-failed";
export interface CatalogProvider {
  serviceTiers?: { id: string; label: string }[];
  id: string;
  available: boolean;
  state: CatalogProviderState;
  /** bb's `modelLoadError` for `models-failed`: its code and one line of at most 200 characters. */
  loadError?: { code: string; message: string };
  /** Model catalog scope in bb: `workspace` catalogs are read per project. Absent: `host`. */
  scope?: "host" | "workspace";
  /** The provider's standard reasoning ladder; a standard level off it is refused by the host. Absent: no ladder declared. */
  reasoningLevels?: string[];
  /** Permission modes offered for spawns, clamped to the host ceiling. */
  permissionModes: string[];
  /** `agent-enforced`: bb sees only the permission requests the agent chooses to send (ACP). */
  permissionEnforcement?: "host" | "agent-enforced";
  models: CatalogModel[];
}
/** Reason codes of an excluded profile row (task-profiles § Visible profile mismatch). */
export type ExclusionCode = "provider-missing" | "provider-unavailable" | `models-failed:${string}` | "model-not-listed" | "effort-unsupported" | "permission-unsupported" | "tier-unsupported";
export interface Exclusion { id: string; reason: string; code?: ExclusionCode; suggestion?: string }
export type CatalogProfile = Omit<Profile,"effort"> & {effort?:Profile["effort"]};
export interface ProfilesView {
  warnings?: string[];
  version: string;
  states?: Record<string, { source: "synced" | "forked" | "local"; globalChanged: boolean }>;
  catalog?: { global: string; layer: string };
  presets?: string[];
  catalogError?: string;
  /** The provider catalog read itself failed: every provider check is a transient refusal. */
  catalogReadFailed?: boolean;
  schemaErrors?: string[];
  implicit: boolean;
  default: string;
  profiles: CatalogProfile[];
  excluded: Exclusion[];
  providers: CatalogProvider[];
  legacy: ModelChoice;
  /** The scope's pack as Models reports it (`models.v1` `effective`). */
  pack?: string;
  readyCount?: number;
  excludedCount?: number;
  adoption?: boolean;
  /** Last Models adopt refusal, for accurate mirror recovery copy. */
  adoptionCode?: string;
  /** The contract's `resolve` for the spawn this view was read for (model-catalog-plugin D2): `choices` and
   * `resolveChoice` take each candidate's values from it; WProjects keeps caps and refusal wording. */
  resolution?: ContractResolution;
}
/** One `models.v1` `resolve` answer, as `choices` reads it. */
export interface ContractResolution {
  custom: boolean;
  /** Custom only: the permission mode came from the project task defaults. */
  permissionInherited?: boolean;
  candidates: { card: string; providerId: string; model: string; effort: string | null; permissionMode: string | null; serviceTier?: string;
    fallbackFrom?: string; clamped?: { requested: string; effective: string }; effortIgnored?: string; effortUnverified?: true }[];
  skipped: { card: string; code: string; reason: string; transient: boolean }[];
}
export interface ProfileChoice extends Omit<ModelChoice, "effort"> {
  /** `null`: the model has no effort control; no reasoning level is sent. */
  effort: string | null;
  profile: string;
  fallbackFrom?: string;
  clamped?: { requested: string; effective: string };
  /** Contract candidates only: Models skipped this attempt with this reason; `resolveChoice` throws it. */
  refused?: string;
}
