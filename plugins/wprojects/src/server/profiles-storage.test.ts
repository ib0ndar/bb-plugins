import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfilesStorage } from './profiles-storage';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
it('guards global and layer files and preserves the previous bytes in backups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'profile-storage-')); dirs.push(dir);
  const write = async (_root: string, path: string, text: string, expected: string | null) => {
    const before = await readFile(path, 'utf8').catch(() => null);
    const hash = before === null ? null : createHash('sha256').update(before).digest('hex');
    if (hash !== expected) return false;
    await writeFile(path, text, { mode: 0o600 }); return true;
  };
  const store = new ProfilesStorage(dir, write);
  const file = { version: 1 as const, profiles: [], default: 'a', presets: [], minted: {} };
  await store.writeGlobal(file, 'absent');
  const global = await store.readGlobal();
  await store.writeGlobal({ ...file, default: 'b' }, global.version);
  expect(await readFile(join(dir, 'profiles.json.bak'), 'utf8')).toBe(global.text);
  await expect(store.writeGlobal(file, global.version)).rejects.toThrow(/changed/i);
  await store.writeLayer(dir, { version: 1, hidden: [], forks: {}, local: [] }, 'absent');
  const layer = await store.readLayer(dir);
  await store.writeLayer(dir, { version: 1, default: 'b', hidden: [], forks: {}, local: [] }, layer.version);
  expect(await readFile(join(dir, 'profile-layer.json.bak'), 'utf8')).toBe(layer.text);
});
it('refuses damaged global and layer files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'profile-storage-')); dirs.push(dir);
  const store = new ProfilesStorage(dir, async () => true);
  await writeFile(join(dir, 'profiles.json'), '{bad');
  await writeFile(join(dir, 'profile-layer.json'), '{"version":2}');
  await expect(store.readGlobal()).rejects.toThrow();
  await expect(store.readLayer(dir)).rejects.toThrow();
});
it('does not replace backup when an external writer wins the final guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'profile-storage-')); dirs.push(dir);
  const file = { version: 1 as const, profiles: [], default: 'a', presets: [], minted: {} };
  const path = join(dir, 'profiles.json'); await writeFile(path, JSON.stringify(file));
  await writeFile(path + '.bak', 'previous backup');
  const store = new ProfilesStorage(dir, async () => false);
  const snapshot = await store.readGlobal();
  await expect(store.writeGlobal({ ...file, default: 'b' }, snapshot.version)).rejects.toThrow(/changed/i);
  expect(await readFile(path + '.bak', 'utf8')).toBe('previous backup');
});
