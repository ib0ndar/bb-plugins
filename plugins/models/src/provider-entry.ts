// One provider's catalog entry from bb's list row and its one model read. Copied from WProjects `catalogEntry`
// (`plugins/projects/src/bb-adapter-server.ts` at 01c95ba0, any-provider-spawn D1–D2) plus display fields and `readAt`.
// Structural SDK shapes keep `server.ts` the only SDK import.
import type { CatalogProvider } from "./types";

/** The fields of a `bb.sdk.providers.list()` row this module reads. */
export interface ProviderRow {
  id: string;
  available: boolean;
  displayName: string;
  family?: string;
  capabilities: {
    modelCatalogScope: "host" | "workspace";
    permissionModes: string[];
  };
  reasoningLevels?: { id: string; label: string }[];
  serviceTiers?: { id: string; label: string }[];
}
interface RawModel {
  model: string;
  displayName?: string;
  isDefault?: boolean;
  defaultReasoningEffort: string;
  reasoningDiscovery?: "known" | "unknown";
  supportedReasoningEfforts: {
    reasoningEffort: string;
    description?: string;
    label?: string;
  }[];
}
/** The fields of a `bb.sdk.providers.models()` result this module reads. */
export interface ModelsResult {
  modelLoadError: { code: string; detail?: string | null } | null;
  permissionCeiling: string;
  models: RawModel[];
  selectedOnlyModels: RawModel[];
}
export type ModelsRead = () => Promise<ModelsResult>;

const PERMISSION_RANK = ["accept-edits", "auto", "full"];

/** A read that throws is `models-failed:failed`; `selectedOnlyModels` are agent models outside the configured list, which
 * the host accepts on create, so they count as listed. `read` undefined: bb lists the provider as unavailable. */
export async function catalogEntry(
  p: ProviderRow,
  read: ModelsRead | undefined,
  now: () => Date,
): Promise<CatalogProvider> {
  const base = {
    id: p.id,
    displayName: p.displayName,
    ...(p.family ? { family: p.family } : {}),
    available: p.available,
    scope: p.capabilities.modelCatalogScope,
    ...(p.reasoningLevels?.length
      ? { reasoningLevels: p.reasoningLevels.map((l) => l.id) }
      : {}),
    ...(p.family === "acp"
      ? { permissionEnforcement: "agent-enforced" as const }
      : {}),
    ...(p.serviceTiers
      ? {
          serviceTiers: p.serviceTiers.map((t) => ({
            id: t.id,
            label: t.label,
          })),
        }
      : {}),
  };
  if (!read)
    return {
      ...base,
      state: "unavailable",
      permissionModes: [],
      models: [],
      readAt: now().toISOString(),
    };
  let options: ModelsResult;
  try {
    options = await read();
  } catch {
    return failed(base, "failed", "provider model read failed", now);
  }
  if (options.modelLoadError) {
    const detail = (
      options.modelLoadError.detail ?? options.modelLoadError.code
    )
      .replace(/\s+/g, " ")
      .trim();
    return failed(
      base,
      options.modelLoadError.code,
      detail.length > 200 ? detail.slice(0, 199) + "…" : detail,
      now,
    );
  }
  const ceiling = PERMISSION_RANK.indexOf(options.permissionCeiling);
  const permissionModes = p.capabilities.permissionModes.filter(
    (mode) => PERMISSION_RANK.indexOf(mode) <= ceiling,
  );
  const listed = [
    ...options.models,
    ...options.selectedOnlyModels.filter(
      (m) => !options.models.some((x) => x.model === m.model),
    ),
  ];
  const models = listed.map((m) => ({
    model: m.model,
    ...(m.displayName ? { label: m.displayName } : {}),
    isDefault: m.isDefault,
    defaultReasoningEffort: m.defaultReasoningEffort,
    reasoningDiscovery: m.reasoningDiscovery,
    supportedReasoningEfforts: m.supportedReasoningEfforts.map((e) => ({
      reasoningEffort: e.reasoningEffort,
      description: e.description,
    })),
  }));
  return {
    ...base,
    state: "ready",
    permissionModes,
    models,
    readAt: now().toISOString(),
  };
}

function failed(
  base: Omit<
    CatalogProvider,
    "state" | "permissionModes" | "models" | "readAt"
  >,
  code: string,
  message: string,
  now: () => Date,
): CatalogProvider {
  return {
    ...base,
    state: "models-failed",
    loadError: { code, message },
    permissionModes: [],
    models: [],
    readAt: now().toISOString(),
  };
}
