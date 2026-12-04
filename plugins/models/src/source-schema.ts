// The WProjects profile files' strict version-1 schema and effective-set rule, copied for mirror mode (design D3) from
// `plugins/projects/src/server/profile-schema.ts` and `profiles-layer.ts` at 01c95ba0. The golden test in both plugins
// keeps the copies equal in effect; S3 retires the WProjects files.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Card, CardState } from "./types";

export const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const profileSchema = z
  .object({
    serviceTier: z.string().min(1).optional(),
    id: slug.refine(
      (id) => id !== "custom",
      "Profile id custom is reserved for raw overrides",
    ),
    name: z.string().min(1).max(200),
    recommendedUse: z.string().max(600),
    providerId: z.string().min(1),
    model: z.string().min(1),
    effort: z
      .object({
        min: z.string().min(1),
        default: z.string().min(1),
        max: z.string().min(1),
      })
      .strict(),
    permissionMode: z.enum(["accept-edits", "auto", "full"]),
    enabled: z.boolean(),
    fallback: z.array(slug).max(20),
    autoFallback: z.boolean().default(false),
    explicitOnly: z.boolean().default(false),
    maxConcurrent: z.number().int().nonnegative().optional(),
  })
  .strict();
export type Profile = z.infer<typeof profileSchema>;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const presets = z.array(
  z
    .object({
      id: z.string(),
      version: z.number().int().positive(),
      appliedAt: z.string(),
    })
    .strict(),
);
const minted = z.record(
  z.string(),
  z.object({ preset: z.string(), hash }).strict(),
);
export const profilesSchema = z
  .object({
    version: z.literal(1),
    profiles: z.array(profileSchema).max(20),
    default: slug,
    presets,
    minted,
  })
  .strict()
  .superRefine((file, ctx) => {
    if (new Set(file.profiles.map((r) => r.id)).size !== file.profiles.length)
      ctx.addIssue({ code: "custom", message: "Duplicate profile ids" });
  });
export type ProfilesFile = z.infer<typeof profilesSchema>;
export const layerSchema = z
  .object({
    version: z.literal(1),
    default: slug.optional(),
    order: z.array(slug).optional(),
    hidden: z.array(slug),
    forks: z.record(
      slug,
      z.object({ base: hash, profile: profileSchema }).strict(),
    ),
    local: z.array(profileSchema).max(20),
    presets: presets.optional(),
    minted: minted.optional(),
  })
  .strict()
  .superRefine((layer, ctx) => {
    const ids = layer.local.map((p) => p.id);
    if (
      new Set(ids).size !== ids.length ||
      new Set(layer.hidden).size !== layer.hidden.length ||
      (layer.order && new Set(layer.order).size !== layer.order.length)
    )
      ctx.addIssue({ code: "custom", message: "Duplicate layer ids" });
    for (const [id, fork] of Object.entries(layer.forks))
      if (fork.profile.id !== id || ids.includes(id))
        ctx.addIssue({ code: "custom", message: `Conflicting fork ${id}` });
  });
export type ProfilesLayer = z.infer<typeof layerSchema>;

/** A model card as Models stores it (design D3): today's profile row with `effort` optional ("provider default"). */
export const cardSchema = profileSchema.extend({
  effort: profileSchema.shape.effort.optional(),
});

/** sha256 of the row's stable JSON after the schema's defaults: the fork base WProjects records. A card with effort hashes
 * exactly as WProjects' `profileHash`, so imported fork bases keep their meaning. */
export const cardHash = (row: Card): string => {
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, v]) => v !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, stable(v)]),
          )
        : value;
  return createHash("sha256")
    .update(JSON.stringify(stable(cardSchema.parse(row))))
    .digest("hex");
};
export const profileHash = (row: Profile): string => cardHash(row);

/** The parts of a catalog the effective-set rule reads: global rows and their default, and a project layer. */
export interface GlobalRows {
  profiles: Card[];
  default: string;
}
export interface LayerRows {
  default?: string;
  order?: string[];
  hidden: string[];
  forks: Record<string, { base: string; profile: Card }>;
  local: Card[];
}

/** A project's effective rows: global minus hidden and conflicting ids, forks replacing, forks of absent rows and local
 * rows appended, then the layer's order. */
export function effectiveProfiles(global: GlobalRows, layer: LayerRows) {
  const states: Record<string, CardState> = {};
  const profiles: Card[] = [];
  const conflicts = layer.local
    .filter((row) => global.profiles.some((g) => g.id === row.id))
    .map((row) => row.id);
  for (const row of global.profiles) {
    if (layer.hidden.includes(row.id) || conflicts.includes(row.id)) continue;
    const fork = layer.forks[row.id];
    profiles.push(fork?.profile ?? row);
    states[row.id] = fork
      ? { source: "forked", globalChanged: fork.base !== cardHash(row) }
      : { source: "synced", globalChanged: false };
  }
  for (const [id, fork] of Object.entries(layer.forks))
    if (
      !global.profiles.some((row) => row.id === id) &&
      !layer.hidden.includes(id)
    ) {
      profiles.push(fork.profile);
      states[id] = { source: "forked", globalChanged: true };
    }
  for (const row of layer.local) {
    profiles.push(row);
    states[row.id] = {
      source: "local",
      globalChanged: conflicts.includes(row.id),
    };
  }
  if (layer.order) {
    const rank = new Map(layer.order.map((id, index) => [id, index]));
    profiles.sort(
      (a, b) =>
        (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return {
    profiles,
    states,
    conflicts,
    default: layer.default ?? global.default,
  };
}
