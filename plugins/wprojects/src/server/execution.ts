import type { ModelChoice } from "../types";
import type { CatalogProvider } from "../profiles-types";
import { CatalogRefusal, checkPermission, effortAllowed, effortControl, effortRefusal, listedModel, readyProvider, undiscovered } from "./provider-checks";

/** Provider-advertised ids are the source of truth; do not hardcode tier aliases. */
export function tierError(choice: Pick<ModelChoice, "providerId" | "model" | "serviceTier">, providers: CatalogProvider[]): string | null {
  if (choice.serviceTier === undefined) return null;
  const provider = providers.find(p => p.id === choice.providerId && p.available && p.state === "ready");
  if (!provider?.serviceTiers?.some(t => t.id === choice.serviceTier)) return `Service tier ${choice.serviceTier} is not supported by ${choice.providerId}. Choose one of: ${provider?.serviceTiers?.map(t => t.id).join(", ") || "none (omit serviceTier)"}`;
  return null;
}
/** Validates a Project chat execution choice for any provider bb lists, with the custom-spawn checks
 * (any-harness-coordinator D1–D2). A refusal is a `CatalogRefusal` carrying its reason code. */
export function validateExecution(choice: ModelChoice, providers: CatalogProvider[]): void {
  const p = readyProvider(providers, choice.providerId);
  const m = listedModel(p, choice.model);
  if (effortControl(p, m).kind === "none") throw new CatalogRefusal("effort-unsupported", `Model ${p.id}/${m.model} has no effort control; a Project chat needs one. Choose another model.`);
  if (!effortAllowed(p, m, choice.effort)) throw effortRefusal(p, m, choice.effort);
  if (p.permissionEnforcement === "agent-enforced" && !choice.permissionMode)
    throw new CatalogRefusal("permission-unsupported", `A Project chat on ${p.id} needs an explicit permission mode: ${p.permissionModes.join(" or ") || "none"} (agent-enforced: bb sees only the requests the agent sends). In accept-edits bb denies those requests in turns the plugin starts, so the Project chat cannot run commands that ask.`);
  checkPermission(p, choice.permissionMode);
  const reason = tierError(choice, providers); if (reason) throw new CatalogRefusal("tier-unsupported", reason);
}
/** The catalog marks the model's efforts as not discovered yet: an effort readback may differ from the level sent (D3). */
export function effortUnverified(choice: Pick<ModelChoice, "providerId" | "model">, providers: CatalogProvider[]): boolean {
  const m = providers.find(p => p.id === choice.providerId)?.models.find(m => m.model === choice.model);
  return !!m && undiscovered(m);
}
