import { z } from 'zod';
import { profileHash, profileSchema, slug } from './profile-schema';
import type { Profile, ProfilesFile } from '../profiles-types';

export const layerSchema = z.object({
  version: z.literal(1), default: slug.optional(), order: z.array(slug).optional(), hidden: z.array(slug),
  forks: z.record(slug, z.object({ base: z.string().regex(/^[a-f0-9]{64}$/), profile: profileSchema }).strict()),
  local: z.array(profileSchema).max(20),
  presets: z.array(z.object({ id: z.string(), version: z.number().int().positive(), appliedAt: z.string() }).strict()).optional(),
  minted: z.record(z.string(), z.object({ preset: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).optional(),
}).strict().superRefine((layer, ctx) => {
  const ids = layer.local.map(p => p.id);
  if (new Set(ids).size !== ids.length || new Set(layer.hidden).size !== layer.hidden.length || (layer.order && new Set(layer.order).size !== layer.order.length))
    ctx.addIssue({ code: 'custom', message: 'Duplicate layer ids' });
  for (const [id, fork] of Object.entries(layer.forks)) {
    if (fork.profile.id !== id || ids.includes(id)) ctx.addIssue({ code: 'custom', message: `Conflicting fork ${id}` });
  }
});
export type ProfilesLayer = z.infer<typeof layerSchema>;
export function effectiveProfiles(global: ProfilesFile, layer: ProfilesLayer) {
  const states: Record<string, { source: 'synced' | 'forked' | 'local'; globalChanged: boolean }> = {};
  const profiles: Profile[] = [];
  const conflicts = layer.local.filter(row => global.profiles.some(g => g.id === row.id)).map(row => row.id);
  for (const row of global.profiles) {
    if (layer.hidden.includes(row.id) || conflicts.includes(row.id)) continue;
    const fork = layer.forks[row.id];
    profiles.push(fork?.profile ?? row);
    states[row.id] = fork ? { source: 'forked', globalChanged: fork.base !== profileHash(row) } : { source: 'synced', globalChanged: false };
  }
  for (const [id, fork] of Object.entries(layer.forks)) if (!global.profiles.some(row => row.id === id) && !layer.hidden.includes(id)) {
    profiles.push(fork.profile); states[id] = { source: 'forked', globalChanged: true };
  }
  for (const row of layer.local) { profiles.push(row); states[row.id] = { source: 'local', globalChanged: conflicts.includes(row.id) }; }
  if (layer.order) {
    const rank = new Map(layer.order.map((id, index) => [id, index]));
    profiles.sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }
  return { profiles, states, conflicts, default: layer.default ?? global.default };
}
