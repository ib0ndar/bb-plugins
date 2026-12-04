// The authoritative catalog (design D3): global cards, packs and project scopes, their schemas and limits, and each
// scope's effective catalog computed by the same rule the mirror uses (`effectiveProfiles`), so an imported catalog reads
// exactly as its source files did (design D4 invariant). No SDK imports, no storage.
import { createHash } from "node:crypto";
import { z } from "zod";
import { defaultWarnings, type Sources } from "./mirror";
import { cardSchema, effectiveProfiles, slug } from "./source-schema";
import type { Card, ScopeCatalog, Warning } from "./types";

export const MAX_CARDS = 64;
export const MAX_PACKS = 16;
const hash = z.string().regex(/^[a-f0-9]{64}$/);

export const packSchema = z
  .object({
    id: slug,
    name: z.string().min(1).max(200),
    description: z.string().max(600),
    cards: z.array(slug).max(MAX_CARDS),
    default: slug,
  })
  .strict();
export type Pack = z.infer<typeof packSchema>;

/** A project's overrides: the selected pack and the layer rows (forks of whole cards, local cards, hidden ids, default,
 * order), in the shape of WProjects' `profile-layer.json`. */
export const scopeSchema = z
  .object({
    pack: slug.optional(),
    default: slug.optional(),
    order: z.array(slug).optional(),
    hidden: z.array(slug),
    forks: z.record(
      slug,
      z.object({ base: hash, profile: cardSchema }).strict(),
    ),
    local: z.array(cardSchema).max(MAX_CARDS),
  })
  .strict();
export type ProjectScope = z.infer<typeof scopeSchema>;

export interface CatalogState {
  /** The pack of the global scope and of every project without its own (null: no catalog, every scope implicit). */
  defaultPack: string | null;
  cards: Card[];
  packs: Pack[];
  projects: Record<string, ProjectScope>;
}
export const EMPTY: CatalogState = {
  defaultPack: null,
  cards: [],
  packs: [],
  projects: {},
};
export const emptyScope = (): ProjectScope => ({
  hidden: [],
  forks: {},
  local: [],
});

export class UnknownPack extends Error {}

export const stateDigest = (state: CatalogState): string =>
  createHash("sha256")
    .update("authoritative\0" + JSON.stringify(state))
    .digest("hex");

/** One scope's catalog from the stored state. `pack` reads another pack than the scope's own (it must exist). */
export function scopeCatalog(
  state: CatalogState,
  projectId?: string,
  packOverride?: string,
): ScopeCatalog {
  const scope = projectId ? state.projects[projectId] : undefined;
  const packId = packOverride ?? scope?.pack ?? state.defaultPack;
  const pack = packId ? state.packs.find((p) => p.id === packId) : undefined;
  if (packOverride !== undefined && !pack)
    throw new UnknownPack(`pack ${packOverride} does not exist`);
  const warnings: Warning[] =
    packId && !pack
      ? [
          {
            code: "pack-missing",
            message: `Pack ${packId} does not exist; this scope has no global cards. Choose a pack in Models.`,
          },
        ]
      : [];
  const members = new Set(pack?.cards ?? []);
  const inPack = state.cards.filter((c) => members.has(c.id));
  const empty = { conflicts: [], hidden: [], states: {} };
  const where = projectId ? { projectId } : {};
  if (!projectId) {
    if (!pack)
      return {
        ...empty,
        implicit: true,
        default: null,
        cards: [],
        warnings,
      };
    return {
      ...empty,
      implicit: false,
      default: pack.default,
      cards: inPack,
      states: Object.fromEntries(
        inPack.map((c) => [c.id, { source: "synced", globalChanged: false }]),
      ),
      warnings: [...warnings, ...defaultWarnings(inPack, pack.default)],
    };
  }
  const layer = scope ?? emptyScope();
  if (
    !pack &&
    !layer.default &&
    layer.local.length === 0 &&
    Object.keys(layer.forks).length === 0
  )
    return {
      ...where,
      ...empty,
      implicit: true,
      default: null,
      cards: [],
      warnings,
    };
  // A fork of a global card outside the selected pack stays stored but is not shown; a fork of a card no longer in the
  // global catalog is shown, as WProjects shows a fork of a removed row.
  const known = new Set(state.cards.map((c) => c.id));
  const forks = Object.fromEntries(
    Object.entries(layer.forks).filter(
      ([id]) => members.has(id) || !known.has(id),
    ),
  );
  const effective = effectiveProfiles(
    { profiles: inPack, default: pack?.default ?? "default" },
    { ...layer, forks },
  );
  return {
    ...where,
    implicit: false,
    default: effective.default,
    cards: effective.profiles,
    states: effective.states,
    conflicts: effective.conflicts,
    hidden: layer.hidden,
    warnings: [
      ...warnings,
      ...defaultWarnings(effective.profiles, effective.default),
      ...effective.conflicts.map((id) => ({
        code: "local-conflict" as const,
        card: id,
        message: "Local profile conflicts with global profile",
      })),
    ],
  };
}

/** Every scope of the stored catalog behind the same interface the mirror serves. */
export function stateSources(state: CatalogState): Sources {
  return {
    digest: stateDigest(state),
    projects: Object.keys(state.projects).sort(),
    catalog: (projectId, pack) => scopeCatalog(state, projectId, pack),
  };
}

/** The pack a scope reads: its own, else the default pack. */
export const packOf = (
  state: CatalogState,
  projectId?: string,
): string | null =>
  (projectId ? state.projects[projectId]?.pack : undefined) ??
  state.defaultPack;
