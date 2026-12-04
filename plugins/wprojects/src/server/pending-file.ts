import { randomUUID } from 'node:crypto';
import { access, rename, unlink, writeFile } from 'node:fs/promises';

/** Publish a complete 0600 receipt; callers serialize profile operations. */
export async function writePending(path: string, value: unknown) {
  try { await access(path); throw new Error('A profile operation is pending recovery'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const temporary = `${path}.tmp-${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, path); } finally { await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
}
