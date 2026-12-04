import { describe, expect, it } from 'vitest';
import { effectiveProfiles, layerSchema } from './profiles-layer';
import { profileHash } from './profiles';
import type { Profile, ProfilesFile } from '../profiles-types';
const row = (id: string): Profile => ({ id, name: id, recommendedUse: '', providerId: 'codex', model: 'm', effort: { min: 'low', default: 'low', max: 'low' }, permissionMode: 'full', enabled: true, fallback: [], autoFallback: false, explicitOnly: false });
const globalFile: ProfilesFile = { version: 1, profiles: [row('a'), row('b')], default: 'a', presets: [], minted: {} };
describe('profile layers', () => {
  it('merges hidden, forked, and local profiles with change state', () => {
    const fork = { ...row('a'), name: 'local change' };
    const layer = layerSchema.parse({ version: 1, hidden: ['b'], forks: { a: { base: profileHash(row('a')), profile: fork } }, local: [row('c')] });
    const result = effectiveProfiles(globalFile, layer);
    expect(result.profiles.map(r => r.id)).toEqual(['a', 'c']);
    expect(result.states).toEqual({ a: { source: 'forked', globalChanged: false }, c: { source: 'local', globalChanged: false } });
    expect(effectiveProfiles({ ...globalFile, profiles: [{ ...row('a'), name: 'changed' }, row('b')] }, layer).states.a?.globalChanged).toBe(true);
  });
  it('refuses malformed layers and overlapping local identities', () => {
    expect(layerSchema.safeParse({ version: 2, hidden: [], forks: {}, local: [] }).success).toBe(false);
    const layer = layerSchema.parse({ version: 1, hidden: [], forks: {}, local: [row('a')] });
    expect(effectiveProfiles(globalFile, layer).conflicts).toEqual(["a"]);
  });
});
