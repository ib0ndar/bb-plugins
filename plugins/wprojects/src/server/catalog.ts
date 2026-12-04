import { createHash } from "node:crypto";
import type { ProjectConfig, ServerAdapter, SpawnArgs } from "../types";
import type { CatalogProvider, ProfilesView } from "../profiles-types";
import { choices, resolveChoice, runningChildren } from "./profiles-choice";
import { usableIds, walkProfiles } from "./profiles";

/** The catalog reads a refusal proposal needs: the Models contract (`ModelsCatalog`). */
export interface CatalogReader { read(config: ProjectConfig): Promise<ProfilesView>; providers(projectId: string): Promise<CatalogProvider[]>; spawnView(config:ProjectConfig,args:SpawnArgs):Promise<ProfilesView> }

export function catalogSnapshot(view: ProfilesView) {
  const profiles = view.implicit ? [{ id: "default", name: "Default", recommendedUse: "Project task defaults (M2 compatibility)", ...view.legacy, autoFallback: false, explicitOnly: false, fallback: [] }] : view.profiles.map(row => ({ ...row, ...(view.states?.[row.id] ?? {}) }));
  const data = { ...(view.warnings?.length ? { warnings: view.warnings } : {}), implicit: view.implicit, default: view.default, profiles, excluded: view.excluded, providers: view.providers, ...(view.catalog ? { catalog: view.catalog } : {}) };
  return { ...data, revision: createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16) };
}
export async function refusalProposal(config: ProjectConfig, args: SpawnArgs, store: CatalogReader, adapter: ServerAdapter, prepared?:ProfilesView) {
  // The prepared resolution answers the refused request only: each alternative needs its own Models resolution.
  const { resolution: _refused, ...view } = prepared ?? await store.read(config);
  if (view.implicit) view.providers = await store.providers(config.projectId);
  const catalog = catalogSnapshot(view);
  const running = await runningChildren(adapter, config.coordinatorThreadId!);
  const ids = view.implicit ? ["default"] : [...new Set([...walkProfiles(view, args.profile ?? view.default).map(p => p.id), ...usableIds(view)])];
  let proposal: object = { requiresConsent: true, text: "No eligible alternative. Repair the current catalog or raise the project cap, then list wprojects_profiles again.", action: "wprojects_profiles" };
  for (const profile of ids) {
    if (view.profiles.find(p => p.id === profile)?.explicitOnly) continue;
    const retry = { role: args.role, prompt: args.prompt, ...(args.title ? { title: args.title } : {}), profile, ...(args.baseBranch ? { baseBranch: args.baseBranch } : {}) };
    try {
      const resolved=await store.spawnView(config,retry);
      const candidate = choices(config, retry, resolved, running)[0];
      if (!candidate) continue;
      const choice = resolveChoice(candidate, resolved);
      proposal = { requiresConsent: true, text: `May I use ${choice.profile} (${choice.providerId}/${choice.model}, ${choice.effort}) for this task? Wait for the owner's yes before calling wprojects_spawn.`, args: retry };
      break;
    } catch { /* Excluded or capped alternatives cannot be proposed as eligible. */ }
  }
  return { catalog, proposal, view };
}
