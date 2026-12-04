import { access, chmod, link, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { readTextCached } from './file-cache';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import { fileError, parseFile } from './file-errors';
import { profilesSchema } from './profile-schema';
import { layerSchema, type ProfilesLayer } from './profiles-layer';
import type { ProfilesFile } from '../profiles-types';

type Writer = (root: string, path: string, text: string, expected: string | null) => Promise<boolean>;
type Snapshot<T> = { value: T | null; text: string | null; version: string };

/** Synthetic legacy catalog storage for the pinned golden and fake contract tests. Production has no writer. */
export class ProfilesStorage {
  constructor(private root: string, private write: Writer) {}
  globalPath() { return join(this.root, 'profiles.json'); }
  layerPath(projectRoot: string) { return join(projectRoot, 'profile-layer.json'); }
  /** Only the read-only state view opts into `cached`; planning and write checks always read the disk. */
  private async read<T>(path: string, schema: ZodType<T>, cached = false): Promise<Snapshot<T>> {
    let text: string;
    try { text = cached ? await readTextCached(path) : await readFile(path, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: null, text: null, version: 'absent' };
      throw fileError(path, error);
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch (error) { throw fileError(path, error); }
    return { value: parseFile(schema, raw, path), text, version: createHash('sha256').update(text).digest('hex') };
  }
  readGlobal(cached = false) { return this.read(this.globalPath(), profilesSchema, cached); }
  readLayer(projectRoot: string, cached = false) { return this.read(this.layerPath(projectRoot), layerSchema, cached); }
  private async save<T>(root: string, path: string, schema: ZodType<T>, value: T, version: string) {
    const checked = parseFile(schema, value, path);
    const current = await this.read(path, schema);
    if (current.version !== version) throw new Error('Catalog changed on disk. Reload before saving.');
    await this.writeChecked(root, path, JSON.stringify(checked, null, 2) + '\n', current.text, version);
  }
  private async writeChecked(root: string, path: string, text: string, previous: string | null, version: string) {
    const temporary = path + '.bak-' + randomUUID();
    if (previous !== null) await writeFile(temporary, previous, { mode: 0o600, flag: 'wx' });
    try {
      if (!await this.write(root, path, text, version === 'absent' ? null : version)) throw new Error('Catalog changed on disk. Reload before saving.');
      if (previous !== null) await rename(temporary, path + '.bak');
    } finally { if (previous !== null) await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
  }
  async resetGlobal() {
    await this.assertNoPending();
    const path = this.globalPath(); let previous: Buffer;
    try { previous = await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    const expected = createHash('sha256').update(previous).digest('hex');
    const temporary = path + '.reset-' + randomUUID();
    await rename(path, temporary);
    const actual = createHash('sha256').update(await readFile(temporary)).digest('hex');
    if (actual !== expected) {
      try { await link(temporary, path); await unlink(temporary); } catch { throw new Error('Global catalog changed during reset; recovery copy retained'); }
      throw new Error('Global catalog changed during reset');
    }
    await chmod(temporary, 0o600); await rename(temporary, path + '.bak'); return true;
  }
  async resetLayer(projectRoot: string, version: string) {
    await this.assertNoPending();
    const path = this.layerPath(projectRoot);
    let previous: string | null;
    try { previous = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; previous = null; }
    const actual = previous === null ? 'absent' : createHash('sha256').update(previous).digest('hex');
    if (actual !== version) throw new Error('Catalog changed on disk. Reload before saving.');
    await this.writeChecked(projectRoot, path, JSON.stringify({ version: 1, hidden: [], forks: {}, local: [] }, null, 2) + '\n', previous, version);
  }
  async layerVersion(projectRoot: string, cached = false) {
    try { return createHash('sha256').update(cached ? await readTextCached(this.layerPath(projectRoot)) : await readFile(this.layerPath(projectRoot))).digest('hex'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error; }
  }
  async assertNoSeedPending() {
    try { await access(join(this.root, 'profile-seed-pending.json')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    throw new Error('A profile seed is pending recovery');
  }
  async assertNoPromotionPending() {
    try { await access(join(this.root, 'profile-promote-pending.json')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    throw new Error('A profile promotion is pending recovery');
  }
  async assertNoPending() { await this.assertNoSeedPending(); await this.assertNoPromotionPending(); }
  async writeGlobal(file: ProfilesFile, version: string, options?: { seed?: boolean; promotion?: boolean }) {
    if (!options?.seed) await this.assertNoSeedPending();
    if (!options?.promotion) await this.assertNoPromotionPending();
    return this.save(this.root, this.globalPath(), profilesSchema, file, version);
  }
  async writeLayer(projectRoot: string, file: ProfilesLayer, version: string, options?: { seed?: boolean; promotion?: boolean }) {
    if (!options?.seed) await this.assertNoSeedPending();
    if (!options?.promotion) await this.assertNoPromotionPending();
    return this.save(projectRoot, this.layerPath(projectRoot), layerSchema, file, version);
  }
}
