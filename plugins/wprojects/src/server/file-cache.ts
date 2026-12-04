import { readFile, stat } from "node:fs/promises";

/** A file revision as the filesystem reports it; any write, rename or chmod changes it. */
export interface FileStamp { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

const RACY_MS = 2000;
const MAX_ENTRIES = 256;
export const stampKey = (s: FileStamp) => `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

/**
 * Per-path cache validated by file stamp, so a hit costs one stat instead of a read and parse.
 * A file touched in the last RACY_MS milliseconds is never served from cache (git's "racy clean" rule),
 * because two writes within one timestamp tick could keep the same stamp.
 */
export class StampCache<T> {
  private entries = new Map<string, { key: string; value: T }>();
  get(path: string, stamp: FileStamp): T | undefined {
    const hit = this.entries.get(path);
    if (!hit || hit.key !== stampKey(stamp) || Date.now() - Number(stamp.mtimeNs / 1_000_000n) < RACY_MS) return undefined;
    this.entries.delete(path); this.entries.set(path, hit); // most recently used last
    return hit.value;
  }
  set(path: string, stamp: FileStamp, value: T): void {
    this.entries.delete(path);
    this.entries.set(path, { key: stampKey(stamp), value });
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }
  clear(): void { this.entries.clear(); }
}

const texts = new StampCache<string>();
/** `readFile(path, "utf8")` that skips the read while the file is unchanged. Errors keep their `code`. */
export async function readTextCached(path: string): Promise<string> {
  const stamp = await stat(path, { bigint: true });
  const cached = texts.get(path, stamp);
  if (cached !== undefined) return cached;
  const text = await readFile(path, "utf8");
  texts.set(path, stamp, text); // the stamp predates the read, so a concurrent write can only cause one extra read
  return text;
}
