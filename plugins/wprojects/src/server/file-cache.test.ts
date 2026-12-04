import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readTextCached, StampCache, type FileStamp } from "./file-cache";

const stamp = (over: Partial<FileStamp> = {}): FileStamp => ({ ino: 1n, size: 3n, mtimeNs: 0n, ctimeNs: 0n, ...over });
const old = stamp({ mtimeNs: BigInt(Date.now() - 60_000) * 1_000_000n });

it("serves a hit only for an identical, non-racy stamp", () => {
  const cache = new StampCache<string>();
  cache.set("/f", old, "v");
  expect(cache.get("/f", old)).toBe("v");
  expect(cache.get("/f", { ...old, size: 4n })).toBeUndefined();
  expect(cache.get("/f", { ...old, ctimeNs: 1n })).toBeUndefined();
  const racy = stamp({ mtimeNs: BigInt(Date.now()) * 1_000_000n });
  cache.set("/r", racy, "x");
  expect(cache.get("/r", racy)).toBeUndefined(); // touched within the last 2 s
});

it("evicts the least recently used entry beyond 256 paths", () => {
  const cache = new StampCache<number>();
  for (let i = 0; i < 257; i++) cache.set(`/f${i}`, old, i);
  expect(cache.get("/f0", old)).toBeUndefined();
  expect(cache.get("/f256", old)).toBe(256);
});

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "file-cache-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("rereads after a change and keeps ENOENT codes", async () => {
  const path = join(dir, "a.json");
  const past = new Date(Date.now() - 60_000);
  await writeFile(path, "one"); await utimes(path, past, past);
  expect(await readTextCached(path)).toBe("one");
  await writeFile(path, "twoo"); await utimes(path, past, past); // size differs
  expect(await readTextCached(path)).toBe("twoo");
  await expect(readTextCached(join(dir, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("never serves a stale value for two quick same-size writes", async () => {
  const path = join(dir, "b.txt");
  await writeFile(path, "aaaa"); expect(await readTextCached(path)).toBe("aaaa");
  await writeFile(path, "bbbb"); expect(await readTextCached(path)).toBe("bbbb");
});
