import { constants } from 'node:fs';
import { copyFile, readFile, rename, unlink } from 'node:fs/promises';
import { writePending } from './pending-file';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { profileDiff } from '../profiles-diff';
import { classifyLegacy } from './profiles-migration';
import { profileHash, profileSchema, profilesSchema, slug } from './profile-schema';
import { FileValidationError, parseFile } from './file-errors';
import { effectiveProfiles, type ProfilesLayer } from './profiles-layer';
import { validateProfile, type ProfilesStore } from './legacy-profiles-fixture';
import type { Profile } from '../profiles-types';

export const forkOverridesSchema = profileSchema.pick({ providerId: true, model: true, permissionMode: true })
  .extend({ effort: profileSchema.shape.effort.shape.default }).partial().strict();
type ForkOverrides = Partial<Pick<Profile, 'providerId' | 'model' | 'permissionMode'>> & { effort?: string };

/** Must run inside Protocol.serial. */
export async function loadProjectLayer(store: ProfilesStore, projectId: string, ignoreDamagedLegacy = false) {
  const global = await store.storage.readGlobal();
  const root = store.projectPath(projectId);
  const snapshot = await store.storage.readLayer(root);
  const legacyContent = await store.content(projectId);
  let old = null;
  if (!snapshot.value && legacyContent.text !== null) {
    try { old = parseFile(profilesSchema, JSON.parse(legacyContent.text), store.file(projectId)); }
    catch (error) { if (!ignoreDamagedLegacy) throw error; }
  }
  const base = global.value ?? { version: 1 as const, profiles: [], default: snapshot.value?.default ?? old?.default ?? 'default', presets: [], minted: {} };
  const layer: ProfilesLayer = snapshot.value ?? (old === null ? { version: 1, hidden: [], forks: {}, local: [] } : classifyLegacy(old, base));
  if (!global.value && !layer.default) layer.default = base.default;
  return { global: base, globalVersion: global.version, root, snapshot, layer, legacy: snapshot.value === null && legacyContent.text !== null, legacyVersion: legacyContent.version };
}
export async function saveProjectLayer(store: ProfilesStore, projectId: string, state: Awaited<ReturnType<typeof loadProjectLayer>>) {
  await store.storage.assertNoPending();
  if (state.legacy) {
    if ((await store.content(projectId)).version !== state.legacyVersion) throw new Error("Catalog changed on disk. Reload before saving.");
    try { await copyFile(store.file(projectId), store.file(projectId) + '.pre-global', constants.COPYFILE_EXCL); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  await store.storage.writeLayer(state.root, state.layer, state.snapshot.version);
  store.publishProject(projectId);
}
export async function forkProfile(store: ProfilesStore, projectId: string, id: string, overrides: ForkOverrides = {}) {
  const patch = forkOverridesSchema.parse(overrides);
  slug.parse(id); const state = await loadProjectLayer(store, projectId);
  if (state.globalVersion === 'absent') throw new Error('Global profile catalog is absent');
  const global = state.global.profiles.find(row => row.id === id);
  if (!global || state.layer.hidden.includes(id) || state.layer.local.some(row => row.id === id)) throw new Error('Profile is not Synced');
  if (state.layer.forks[id]) throw new Error('Profile is already Forked');
  const { effort } = patch;
  const profile = { ...structuredClone(global),
    providerId: patch.providerId ?? global.providerId, model: patch.model ?? global.model,
    permissionMode: patch.permissionMode ?? global.permissionMode,
    ...(effort === undefined ? {} : { effort: { min: effort, default: effort, max: effort } }) };
  if (Object.values(patch).some(value => value !== undefined)) {
    const profiles = effectiveProfiles(state.global, state.layer).profiles.map(row => row.id === id ? profile : row);
    const reason = validateProfile(profile, profiles, await store.catalog(projectId, true));
    if (reason) throw new FileValidationError(`Profile ${id}: ${reason}`);
  }
  state.layer.forks[id] = { base: profileHash(global), profile };
  await saveProjectLayer(store, projectId, state);
  return { ok: true as const, id, source: 'forked', providerId: profile.providerId, model: profile.model,
    effort: profile.effort.default, permissionMode: profile.permissionMode,
    ...(profile.serviceTier === undefined ? {} : { serviceTier: profile.serviceTier }) };
}
export async function revertProfile(store: ProfilesStore, projectId: string, id: string) {
  slug.parse(id); const state = await loadProjectLayer(store, projectId);
  if (!state.layer.forks[id]) throw new Error('Profile is not Forked');
  if (!state.global.profiles.some(row => row.id === id)) throw new Error('Global profile no longer exists');
  delete state.layer.forks[id];
  const effective = effectiveProfiles(state.global, state.layer);
  if (!effective.profiles.some(row => row.id === effective.default)) throw new Error('Revert would remove the default');
  await saveProjectLayer(store, projectId, state); return { ok: true as const, id, source: 'synced' };
}

export type PromoteProposal = { outcome: 'needs-confirmation' | 'conflict'; id: string; globalHash: string; forkHash: string; diff: string[]; global: import('../profiles-types').Profile; fork: import('../profiles-types').Profile };
export async function requestPromote(store: ProfilesStore, projectId: string, id: string): Promise<PromoteProposal> {
  const state = await loadProjectLayer(store, projectId); const fork = state.layer.forks[id];
  const global = state.global.profiles.find(row => row.id === id);
  if (!fork || !global) throw new Error('Promote requires a fork and its global profile');
  const globalHash = profileHash(global);
  return { outcome: fork.base === globalHash ? 'needs-confirmation' : 'conflict', id, globalHash, forkHash: profileHash(fork.profile), diff: profileDiff(global, fork.profile), global, fork: fork.profile };
}
export async function applyPromote(store: ProfilesStore, projectId: string, proposal: PromoteProposal) {
  if (proposal.outcome !== 'needs-confirmation') throw new Error('Cannot confirm a conflict');
  const state = await loadProjectLayer(store, projectId); const fork = state.layer.forks[proposal.id];
  const current = state.global.profiles.find(row => row.id === proposal.id);
  if (!fork || !current || profileHash(current) !== proposal.globalHash || profileHash(fork.profile) !== proposal.forkHash || fork.base !== proposal.globalHash)
    return { outcome: 'conflict' as const, global: current ?? null, fork: fork?.profile ?? null, diff: profileDiff(current ?? null, fork?.profile ?? null) };
  await store.storage.assertNoPending();
  if (!state.snapshot.value) throw new Error('Promote requires a persisted profile layer');
  const next = { ...state.global, profiles: state.global.profiles.map(row => row.id === proposal.id ? fork.profile : row) };
  const defaultRow = next.profiles.find(row => row.id === next.default);
  if (!defaultRow || !defaultRow.enabled || defaultRow.explicitOnly) throw new Error('Global default must exist, be enabled and not explicitOnly');
  for (const row of next.profiles) for (const target of row.fallback) if (!next.profiles.some(item => item.id === target)) throw new Error(`Global profile ${row.id} references missing fallback ${target}`);
  delete state.layer.forks[proposal.id];
  const pending = { projectId, id: proposal.id, globalVersion: state.globalVersion, layerVersion: state.snapshot.version, global: next, layer: state.layer };
  await writePending(join(store.dataDir(), 'profile-promote-pending.json'), pending);
  await resumePromotion(store);
  return { outcome: 'promoted' as const, id: proposal.id };
}

/** Complete a confirmed promotion after an interrupted disk write. */
export async function resumePromotion(store: ProfilesStore) {
  const path = join(store.dataDir(), 'profile-promote-pending.json');
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const pending = JSON.parse(text);
  if (!/^proj_[a-zA-Z0-9]+$/.test(pending.projectId) || typeof pending.id !== 'string' || typeof pending.globalVersion !== 'string' || typeof pending.layerVersion !== 'string') throw new Error('Invalid pending profile promotion');
  const desiredGlobal = profilesSchema.parse(pending.global);
  const { layerSchema } = await import('./profiles-layer');
  const desiredLayer = layerSchema.parse(pending.layer);
  const global = await store.storage.readGlobal();
  const root = store.projectPath(pending.projectId);
  const layer = await store.storage.readLayer(root);
  if (global.version !== pending.globalVersion && !isDeepStrictEqual(global.value, desiredGlobal)) throw new Error('Global catalog changed during promotion; recovery requires review');
  if (layer.version !== pending.layerVersion && !isDeepStrictEqual(layer.value, desiredLayer)) throw new Error('Profile layer changed during promotion; recovery requires review');
  if (!isDeepStrictEqual(global.value, desiredGlobal)) await store.storage.writeGlobal(desiredGlobal, pending.globalVersion, { promotion: true });
  if (!isDeepStrictEqual(layer.value, desiredLayer)) await store.storage.writeLayer(root, desiredLayer, pending.layerVersion, { promotion: true });
  await unlink(path);
  store.publishAll(); store.publishProject(pending.projectId);
  return { ok: true, id: pending.id };
}

/** Preserve the receipt and current catalogs when the owner explicitly abandons recovery. */
export async function abortPromotion(store: ProfilesStore, expected: string) {
  const path = join(store.dataDir(), 'profile-promote-pending.json');
  const text = await readFile(path, 'utf8');
  if (profileTextHash(text) !== expected) throw new Error('Pending promotion changed; request confirmation again');
  const saved = path + '.aborted-' + randomUUID();
  await rename(path, saved);
  store.publishAll();
  return { ok: true, outcome: 'aborted', retainedReceipt: saved };
}
function profileTextHash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export async function hideProfile(store: ProfilesStore, projectId: string, id: string, hidden: boolean) {
  slug.parse(id); const state = await loadProjectLayer(store, projectId);
  if (!state.global.profiles.some(row => row.id === id)) throw new Error('Global profile not found');
  if (hidden) {
    const view = effectiveProfiles(state.global, state.layer);
    if (view.default === id) throw new Error('Profile is referenced by the default');
    const source = view.profiles.find(row => row.id !== id && row.fallback.includes(id));
    if (source) throw new Error(`Profile is referenced by fallback from ${source.id}`);
    if (!state.layer.hidden.includes(id)) state.layer.hidden.push(id);
  } else state.layer.hidden = state.layer.hidden.filter(value => value !== id);
  await saveProjectLayer(store, projectId, state); return { ok: true, id, hidden };
}

/** Explicit owner acknowledgement of the current global version after conflict discussion. */
export async function acknowledgeGlobalChange(store: ProfilesStore, projectId: string, id: string) {
  const state = await loadProjectLayer(store, projectId); const fork = state.layer.forks[id];
  const global = state.global.profiles.find(row => row.id === id);
  if (!fork || !global) throw new Error('An existing fork and global profile are required');
  fork.base = profileHash(global);
  await saveProjectLayer(store, projectId, state);
  return { ok: true, id, globalHash: fork.base };
}
