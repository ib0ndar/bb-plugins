import { expect, it } from 'vitest';
import { classifyLegacy, seedCatalog } from './profiles-migration';
import { effectiveProfiles } from './profiles-layer';
import type { Profile, ProfilesFile } from '../profiles-types';
const row = (id: string, name = id): Profile => ({ id, name, recommendedUse: '', providerId: 'codex', model: 'm', effort: { min: 'low', default: 'low', max: 'low' }, permissionMode: 'full', enabled: true, fallback: [], autoFallback: false, explicitOnly: false });
const file = (profiles: Profile[], selected = profiles[0]!.id): ProfilesFile => ({ version: 1, profiles, default: selected, presets: [], minted: {} });
it('chooses most common versions and preserves each project effective rows and default', () => {
  const inputs = [{ id: 'one', modified: 1, file: file([row('a'), row('b')]) }, { id: 'two', modified: 2, file: file([row('a', 'other')]) }, { id: 'three', modified: 3, file: file([row('a'), row('c')], 'c') }];
  const seed = seedCatalog(inputs);
  expect(seed.global.profiles.find(r => r.id === 'a')?.name).toBe('a');
  for (const input of inputs) {
    const merged = effectiveProfiles(seed.global, seed.layers[input.id]!);
    expect(merged.profiles).toEqual(input.file.profiles);
    expect(merged.profiles).toHaveLength(input.file.profiles.length);
    expect(merged.default).toBe(input.file.default);
  }
  expect(seed.layers.two!.forks.a).toBeTruthy();
  expect(seed.layers.two!.hidden).toContain('b');
});
it('breaks ties using the newest catalog and converts absent rows to local', () => {
  const first = file([row('a', 'older')]); const second = file([row('a', 'newer')]);
  const seed = seedCatalog([{ id: 'old', modified: 1, file: first }, { id: 'new', modified: 2, file: second }]);
  expect(seed.global.profiles[0]?.name).toBe('newer');
  expect(classifyLegacy(file([row('extra')]), seed.global).local[0]?.id).toBe('extra');
});
