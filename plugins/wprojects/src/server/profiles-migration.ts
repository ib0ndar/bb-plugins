import { isDeepStrictEqual } from 'node:util';
import { writePending } from './pending-file';
import type { Profile, ProfilesFile } from '../profiles-types';
import { profileHash, profilesSchema } from './profile-schema';
import { effectiveProfiles, type ProfilesLayer } from './profiles-layer';

export function classifyLegacy(legacy: ProfilesFile, global: ProfilesFile): ProfilesLayer {
  const forks: ProfilesLayer['forks'] = {};
  const local: Profile[] = [];
  for (const profile of legacy.profiles) {
    const base = global.profiles.find(row => row.id === profile.id);
    if (!base) local.push(profile);
    else if (profileHash(base) !== profileHash(profile)) forks[profile.id] = { base: profileHash(base), profile };
  }
  return { version: 1, order: legacy.profiles.map(row => row.id), presets: legacy.presets, minted: legacy.minted, ...(legacy.default === global.default ? {} : { default: legacy.default }), hidden: global.profiles.filter(row => !legacy.profiles.some(p => p.id === row.id)).map(row => row.id), forks, local };
}
export function seedCatalog(inputs: { id: string; modified: number; file: ProfilesFile }[]) {
  if (!inputs.length) throw new Error('No legacy profiles to seed');
  const versions = new Map<string, Map<string, { row: Profile; count: number; modified: number }>>();
  const defaults = new Map<string, { count: number; modified: number }>();
  for (const { file, modified } of inputs) {
    const vote = defaults.get(file.default) ?? { count: 0, modified: 0 };
    vote.count++; vote.modified = Math.max(vote.modified, modified); defaults.set(file.default, vote);
    for (const row of file.profiles) {
      const candidates = versions.get(row.id) ?? new Map(); const hash = profileHash(row);
      const choice = candidates.get(hash) ?? { row, count: 0, modified: 0 };
      choice.count++; choice.modified = Math.max(choice.modified, modified); candidates.set(hash, choice); versions.set(row.id, candidates);
    }
  }
  const best = <T extends { count: number; modified: number }>(values: T[]) => values.sort((a, b) => b.count - a.count || b.modified - a.modified)[0]!;
  const profiles = [...versions.values()].map(v => best([...v.values()]).row);
  const selected = [...defaults.entries()].sort((a, b) => b[1].count - a[1].count || b[1].modified - a[1].modified)[0]![0];
  const global = profilesSchema.parse({ version: 1, profiles, default: selected, presets: [], minted: {} });
  const layers = Object.fromEntries(inputs.map(input => [input.id, classifyLegacy(input.file, global)]));
  return { global, layers };
}

export async function planSeed(store: import('./legacy-profiles-fixture').ProfilesStore) {
  const { readdir, stat } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  await store.storage.assertNoPending();
  if ((await store.storage.readGlobal()).value) throw new Error('Global catalog already exists');
  let ids: string[];
  try { ids = await readdir(join(store.dataDir(), 'projects')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; ids = []; }
  const inputs: { id: string; modified: number; file: ProfilesFile; version: string; layerVersion: string; source: 'legacy' | 'layer' }[] = [];
  for (const id of ids.sort()) {
    if (!/^proj_[a-zA-Z0-9]+$/.test(id)) continue;
    const content = await store.content(id);
    const layer = await store.storage.readLayer(store.projectPath(id));
    let file: ProfilesFile; let source: 'legacy' | 'layer';
    if (layer.value) {
      const base = { version: 1 as const, profiles: [], default: layer.value.default ?? 'default', presets: [], minted: {} };
      const effective = effectiveProfiles(base, layer.value);
      if (!effective.profiles.length && !layer.value.default) continue;
      file = profilesSchema.parse({ version: 1, profiles: effective.profiles, default: effective.default, presets: layer.value.presets ?? [], minted: layer.value.minted ?? {} });
      source = 'layer';
    } else {
      if (content.text === null) continue;
      file = profilesSchema.parse(JSON.parse(content.text)); source = 'legacy';
    }
    const sourcePath = source === 'layer' ? store.storage.layerPath(store.projectPath(id)) : store.file(id);
    inputs.push({ id, modified: (await stat(sourcePath)).mtimeMs, file, version: content.version, layerVersion: layer.version, source });
  }
  const seed = seedCatalog(inputs);
  const fingerprint = createHash('sha256').update(JSON.stringify(inputs.map(({ id, version, layerVersion, source, modified }) => ({ id, version, layerVersion, source, modified })))).digest('hex');
  const projects = inputs.map(({ id }) => ({ id, synced: seed.global.profiles.filter(row => !seed.layers[id]!.hidden.includes(row.id) && !seed.layers[id]!.forks[row.id]).map(row => row.id), forked: Object.keys(seed.layers[id]!.forks), local: seed.layers[id]!.local.map(row => row.id), hidden: seed.layers[id]!.hidden }));
  return { ...seed, inputs, fingerprint, projects };
}
type SeedPlan = Awaited<ReturnType<typeof planSeed>>;
export async function resumeSeed(store: import('./legacy-profiles-fixture').ProfilesStore) {
  const { readFile, stat, unlink } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { join } = await import('node:path');
  const { layerSchema } = await import('./profiles-layer');
  const path = join(store.dataDir(), 'profile-seed-pending.json');
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const plan = JSON.parse(text) as SeedPlan;
  profilesSchema.parse(plan.global);
  if (!Array.isArray(plan.inputs) || !plan.layers || typeof plan.fingerprint !== 'string') throw new Error('Invalid pending profile seed');
  for (const input of plan.inputs) {
    if (!/^proj_[a-zA-Z0-9]+$/.test(input.id)) throw new Error('Invalid seed project');
    const desired = layerSchema.parse(plan.layers[input.id]);
    const content = await store.content(input.id);
    if (content.version !== input.version) throw new Error(`Legacy catalog changed during seed: ${input.id}`);
    const layer = await store.storage.readLayer(store.projectPath(input.id));
    const installed = !!layer.value && isDeepStrictEqual(layer.value, desired);
    if (!installed && layer.version !== input.layerVersion) throw new Error(`Profile layer changed during seed: ${input.id}`);
    if (installed && input.layerVersion !== 'absent' && layer.version !== input.layerVersion) {
      const backup = await readFile(store.storage.layerPath(store.projectPath(input.id)) + '.bak');
      if (createHash('sha256').update(backup).digest('hex') !== input.layerVersion) throw new Error(`Seed backup changed: ${input.id}`);
    }
    if (!installed) {
      const sourcePath = input.source === 'layer' ? store.storage.layerPath(store.projectPath(input.id)) : store.file(input.id);
      if ((await stat(sourcePath)).mtimeMs !== input.modified) throw new Error(`Seed source changed: ${input.id}`);
    }
  }
  const global = await store.storage.readGlobal();
  if (global.value && !isDeepStrictEqual(global.value, profilesSchema.parse(plan.global))) throw new Error('Global catalog changed during seed');
  if (!global.value) await store.storage.writeGlobal(plan.global, 'absent', { seed: true });
  for (const input of plan.inputs) {
    const layer = await store.storage.readLayer(store.projectPath(input.id));
    if (!layer.value || !isDeepStrictEqual(layer.value, layerSchema.parse(plan.layers[input.id]))) await store.storage.writeLayer(store.projectPath(input.id), plan.layers[input.id]!, layer.version, { seed: true });
  }
  await unlink(path); store.publishAll();
  return { ok: true, seeded: plan.inputs.length, fingerprint: plan.fingerprint };
}
export async function applySeed(store: import('./legacy-profiles-fixture').ProfilesStore, fingerprint: string,prepared?:SeedPlan) {
  const { join } = await import('node:path');
  // Admission owns G and the prepared project set. Re-read the full input set
  // before creating a receipt: a newly added project is not covered by that set.
  // A mismatch must leave no pending migration blocking subsequent writes.
  const current = await planSeed(store), plan = prepared ?? current;
  if (plan.fingerprint !== current.fingerprint || plan.fingerprint !== fingerprint) throw new Error('Seed preview is stale; run the dry run again');
  await writePending(join(store.dataDir(), 'profile-seed-pending.json'), { ...plan, inputs: plan.inputs.map(({ id, version, layerVersion, source, modified }) => ({ id, version, layerVersion, source, modified })) });
  return resumeSeed(store);
}
