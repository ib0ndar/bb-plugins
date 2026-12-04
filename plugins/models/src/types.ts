// Plain data shared by the Models modules. No SDK imports: `server.ts` is the only SDK boundary.

export type PermissionMode = "accept-edits" | "auto" | "full";

/** A model card. Today's WProjects `Profile` with `effort` optional (design D3): no effort means "provider default". */
export interface Card {
  serviceTier?: string;
  id: string;
  name: string;
  recommendedUse: string;
  providerId: string;
  model: string;
  effort?: { min: string; default: string; max: string };
  permissionMode: PermissionMode;
  enabled: boolean;
  fallback: string[];
  autoFallback: boolean;
  explicitOnly: boolean;
  maxConcurrent?: number;
}

export interface CatalogModel {
  model: string;
  label?: string;
  supportedReasoningEfforts: {
    reasoningEffort: string;
    description?: string;
  }[];
  defaultReasoningEffort: string;
  isDefault?: boolean;
  /** bb's discovery state for the efforts (default `known`): `unknown` with no efforts means "not discovered yet". */
  reasoningDiscovery?: "known" | "unknown";
}

/** `ready`: models read; `unavailable`: bb lists the provider as unavailable; `models-failed`: the model read failed. */
export type ProviderState = "ready" | "unavailable" | "models-failed";

/** One provider as the checks see it (the shape WProjects' `provider-checks.ts` uses, plus display fields). */
export interface CatalogProvider {
  id: string;
  displayName: string;
  family?: string;
  available: boolean;
  state: ProviderState;
  /** bb's `modelLoadError`: its code and one line of at most 200 characters. */
  loadError?: { code: string; message: string };
  /** Model catalog scope in bb: `workspace` catalogs are read per project. */
  scope: "host" | "workspace";
  /** The provider's standard reasoning ladder; a standard level off it is refused by the host. */
  reasoningLevels?: string[];
  /** Permission modes offered for spawns, clamped to the host ceiling. */
  permissionModes: string[];
  /** `agent-enforced`: bb sees only the permission requests the agent chooses to send (ACP). */
  permissionEnforcement?: "host" | "agent-enforced";
  serviceTiers?: { id: string; label: string }[];
  models: CatalogModel[];
  /** When this entry was read (ISO time). */
  readAt: string;
}

/** Card status reason codes (design D5). */
export type ExclusionCode =
  | "provider-missing"
  | "provider-unavailable"
  | `models-failed:${string}`
  | "model-not-listed"
  | "effort-unsupported"
  | "permission-unsupported"
  | "tier-unsupported"
  | "fallback-missing"
  | "local-conflict"
  | "disabled";

export interface Exclusion {
  code: ExclusionCode;
  reason: string;
  suggestion?: string;
}

/** Where a card in a project scope comes from (Synced, Forked, Local). */
export interface CardState {
  source: "synced" | "forked" | "local";
  globalChanged: boolean;
}

/** A source file the mirror could not use: file (relative to the bb data directory), field path and reason. */
export interface SourceError {
  code: "source-unreadable";
  file: string;
  field: string;
  reason: string;
}

export interface Warning {
  code:
    | "default-missing"
    | "default-explicit-only"
    | "local-conflict"
    | "legacy-inactive"
    | "pack-missing";
  message: string;
  card?: string;
}

/** The scope's catalog as the source files define it, before provider checks. */
export interface ScopeCatalog {
  projectId?: string;
  /** No catalog at all: WProjects falls back to its project task defaults, which Models does not own. */
  implicit: boolean;
  default: string | null;
  cards: Card[];
  states: Record<string, CardState>;
  /** Local rows that collide with a global row of the same id. */
  conflicts: string[];
  /** Global ids the project layer hides. */
  hidden: string[];
  sourceError?: SourceError;
  warnings: Warning[];
}
