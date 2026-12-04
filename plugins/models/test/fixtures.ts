// Shared test helpers over the golden fixtures (test/golden/, copied from plugins/projects/src/server/model-catalog-golden/
// and checked byte-identical by golden.test.ts): synthetic WProjects data directories and a counting provider source.
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll } from "vitest";
import type { ModelsResult, ProviderRow } from "../src/provider-entry";
import type { ProviderSource } from "../src/provider-cache";
import { MIGRATIONS, Revision } from "../src/revision";
import { ModelsService } from "../src/service";

export type Json = any; // Fixture and golden data are untyped JSON by design.
export const goldenDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "golden",
);
export const fixturesText = await readFile(
  join(goldenDir, "fixtures.json"),
  "utf8",
);
export const goldenText = await readFile(
  join(goldenDir, "golden.json"),
  "utf8",
);
export const fixtures: Json = JSON.parse(fixturesText);
export const golden: Json = JSON.parse(goldenText);

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/** A scenario's files with `extends` applied. */
export function scenarioFiles(name: string): Record<string, Json> {
  const s = fixtures.scenarios[name];
  return { ...(s.extends ? scenarioFiles(s.extends) : {}), ...s.files };
}
function materialize(v: Json): Json {
  if (Array.isArray(v)) return v.map(materialize);
  if (v && typeof v === "object") {
    if (typeof v.$hashOf === "string") return golden.hashes[v.$hashOf];
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, materialize(x)]),
    );
  }
  return v;
}
/** File text as the fixtures define it: `$raw` text, else pretty JSON with `$hashOf` placeholders filled in. */
export const fileText = (value: Json): string =>
  value && typeof value === "object" && typeof value.$raw === "string"
    ? value.$raw
    : JSON.stringify(materialize(value), null, 2);
export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "models-test-"));
  dirs.push(dir);
  return dir;
}
/** A fresh bb data directory holding `files` (paths relative to it). */
export async function writeFiles(
  files: Record<string, Json>,
  dir?: string,
): Promise<string> {
  const root = dir ?? (await tempDir());
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), fileText(value));
  }
  return root;
}
/** Every file under `dir` with its content hash: the byte-identity check. */
export async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path.slice(dir.length + 1)] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  }
  return out;
}
const call = <T>(value: Json): T => {
  if (value && typeof value === "object" && typeof value.$throws === "string")
    throw new Error(value.$throws);
  return structuredClone(value);
};
/** The fixture for one models read: `<id>@<projectId or global>`, then `<id>@*`, then `<id>`. */
export const modelsFixture = (
  providers: Json,
  id: string,
  projectId: string | undefined,
): Json =>
  providers.models[`${id}@${projectId ?? "global"}`] ??
  providers.models[`${id}@*`] ??
  providers.models[id];

/** A provider source over fixture data that records every call. */
export function countingSource(providers: Json = fixtures.providers) {
  const calls: { list: number; models: [string, string | undefined][] } = {
    list: 0,
    models: [],
  };
  const source: ProviderSource = {
    list: async () => {
      calls.list++;
      return call<ProviderRow[]>(providers.list);
    },
    models: async (id, projectId) => {
      calls.models.push([id, projectId]);
      return call<ModelsResult>(modelsFixture(providers, id, projectId));
    },
  };
  return { source, calls };
}
export function memoryRevision(): Revision {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return new Revision(db);
}
/** A Models service over a fresh copy of a fixture scenario. */
export async function scenarioService(name: string) {
  const dataDir = await writeFiles(scenarioFiles(name));
  const { source, calls } = countingSource(
    fixtures.scenarios[name].providers ?? fixtures.providers,
  );
  return {
    dataDir,
    calls,
    service: new ModelsService(dataDir, source, memoryRevision()),
  };
}
