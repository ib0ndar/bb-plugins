// Golden equivalence source for the Models plugin mirror (model-catalog-plugin task 1.3). WProjects' own code computes
// what each synthetic fixture means: `ProfilesStore.read` over the files, the real `catalogEntry` over the provider
// fixtures, then `choices` and `resolveChoice` as `wprojects_spawn` runs them: every effective card's full values, the
// default, and each request's attempts in WProjects' order. The result is golden.json, which the
// Models test (plugins/models/test/golden.test.ts) must reproduce. Regenerate with UPDATE_MODELS_GOLDEN=1; otherwise this
// test fails when WProjects' behaviour drifts from the committed golden.
import { afterAll, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { catalogEntry } from "../bb-adapter-server";
import { ProfilesStore, profileHash } from "./legacy-profiles-fixture";
import { CapacityError, choices, resolveChoice, TransientProfileError, UnavailableProfileError } from "./profiles-choice";
import type { BrainStore } from "./brain";
import type { Profile, ProfilesView } from "../profiles-types";
import type { ProjectConfig, ServerAdapter, SpawnArgs } from "../types";

const here = join(dirname(fileURLToPath(import.meta.url)), "model-catalog-golden");
type Json = any; // Fixture data is untyped JSON by design.
interface Fixtures { threads: ProjectConfig["threads"]; requests: Partial<SpawnArgs>[]; perCard: Partial<SpawnArgs>[]; providers: Providers; scenarios: Record<string, { extends?: string; files: Record<string, Json>; projectsWithoutFiles?: string[]; providers?: Providers }> }
interface Providers { list: Json; models: Record<string, Json> }

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

/** A scenario's files with `extends` applied. */
function scenarioFiles(fixtures: Fixtures, name: string): Record<string, Json> {
  const s = fixtures.scenarios[name]!;
  return { ...(s.extends ? scenarioFiles(fixtures, s.extends) : {}), ...s.files };
}
/** bb projects with no `projects/<id>/` directory, with `extends` applied. */
function scenarioBare(fixtures: Fixtures, name: string): string[] {
  const s = fixtures.scenarios[name]!;
  return [...(s.extends ? scenarioBare(fixtures, s.extends) : []), ...(s.projectsWithoutFiles ?? [])];
}
/** Every global row id a `$hashOf` placeholder names, hashed by WProjects' `profileHash`. */
function hashes(fixtures: Fixtures): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(fixtures.scenarios)) {
    const files = scenarioFiles(fixtures, name), global = files["profiles.json"] as { profiles?: Profile[] } | undefined;
    const visit = (v: Json): void => {
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === "object") {
        if (typeof v.$hashOf === "string") {
          const row = global?.profiles?.find(r => r.id === v.$hashOf);
          if (!row) throw new Error(`$hashOf ${v.$hashOf}: no global row in ${name}`);
          out[v.$hashOf] = profileHash(row);
        } else Object.values(v).forEach(visit);
      }
    };
    visit(files);
  }
  return out;
}
function materialize(v: Json, hashOf: Record<string, string>): Json {
  if (Array.isArray(v)) return v.map(x => materialize(x, hashOf));
  if (v && typeof v === "object") {
    if (typeof v.$hashOf === "string") return hashOf[v.$hashOf];
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, materialize(x, hashOf)]));
  }
  return v;
}
async function writeFiles(files: Record<string, Json>, hashOf: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "models-golden-")); dirs.push(dir);
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), value && typeof value === "object" && typeof value.$raw === "string" ? value.$raw : JSON.stringify(materialize(value, hashOf), null, 2));
  }
  return dir;
}
const call = <T>(value: Json): T => { if (value && typeof value === "object" && typeof value.$throws === "string") throw new Error(value.$throws); return structuredClone(value); };
/** The provider fixture for one models read: `<id>@<projectId>`, then `<id>@*`, then `<id>`. */
const modelsFor = (p: Providers, id: string, projectId: string) => p.models[`${id}@${projectId}`] ?? p.models[`${id}@*`] ?? p.models[id];

/** One spawn request as `wprojects_spawn` decides it: the `choices` refusal kind, or each candidate's `resolveChoice`. */
function verdict(config: ProjectConfig, view: ProfilesView, a: Partial<SpawnArgs>): Json {
  // The pinned pre-cutover oracle keeps its historical repair copy. Runtime now sends users to Models.
  if (view.catalogError) return { refused: "transient", message: `${view.catalogError}\nFix the listed fields in profiles.json, or apply a preset with --replace to back up and replace the catalog.` };
  let list;
  try { list = choices(config, a as SpawnArgs, view, []); }
  catch (error) {
    const kind = error instanceof TransientProfileError ? "transient" : error instanceof UnavailableProfileError ? error.reasonKind
      : error instanceof CapacityError ? "capacity" : "invalid";
    return { refused: kind, message: (error as Error).message };
  }
  if (view.implicit) return { implicit: true, attempts: list.map(c => attempt(c, view, a)) };
  return { attempts: list.map(c => attempt(c, view, a)) };
}
function attempt(candidate: ReturnType<typeof choices>[number], view: ProfilesView, a: Partial<SpawnArgs>): Json {
  try {
    const c = resolveChoice(candidate, view, a.effort);
    return { profile: c.profile, ok: { providerId: c.providerId, model: c.model, effort: c.effort, permissionMode: c.permissionMode ?? null,
      serviceTier: c.serviceTier ?? null, fallbackFrom: c.fallbackFrom ?? null, clamped: c.clamped ?? null } };
  } catch (error) { return { profile: candidate.profile, refused: (error as Error).message }; }
}

async function scenario(fixtures: Fixtures, name: string, hashOf: Record<string, string>): Promise<Json> {
  const files = scenarioFiles(fixtures, name), providers = fixtures.scenarios[name]!.providers ?? fixtures.providers;
  const dataDir = await writeFiles(files, hashOf);
  const projects = [...new Set([...Object.keys(files).filter(f => f.startsWith("projects/")).map(f => f.split("/")[1]!), ...scenarioBare(fixtures, name)])].sort();
  const out: Record<string, Json> = {};
  for (const projectId of projects) {
    const config = { version: 1, projectId, coordinator: fixtures.threads, threads: fixtures.threads, coordinatorThreadId: null, paused: false, caps: {} } as unknown as ProjectConfig;
    const brain = { dataDir, path: (id: string) => join(dataDir, "projects", id), enabledIds: () => [], read: async () => config } as unknown as BrainStore;
    const adapter = {
      writeBrainFile: async () => { throw new Error("golden fixtures are read-only"); },
      publishStateChanged: () => {},
      providerCatalog: async (id: string, only?: string[]) => {
        const rows = call<Json[]>(providers.list).filter(p => !only || only.includes(p.id));
        return Promise.all(rows.map(p => catalogEntry(p, p.available ? async () => call(modelsFor(providers, p.id, id)) : undefined)));
      },
    } as unknown as ServerAdapter;
    const view = await new ProfilesStore(brain, adapter).read(config, false, "all");
    out[projectId] = {
      view: { implicit: view.implicit, catalogError: view.catalogError ?? null, default: view.default, profiles: view.profiles,
        states: view.states ?? null, excluded: view.excluded, warnings: view.warnings ?? [], providers: view.providers },
      requests: fixtures.requests.map(request => ({ request, verdict: verdict(config, view, request) })),
      cards: Object.fromEntries(view.profiles.map(p => [p.id, fixtures.perCard.map(r => {
        const request = { ...r, profile: p.id };
        return { request, verdict: verdict(config, view, request) };
      })])),
    };
  }
  // WProjects messages name absolute paths; the temporary data directory becomes a fixed token so the golden is stable.
  return JSON.parse(JSON.stringify(out).split(dataDir).join("<dataDir>")) as Record<string, Json>;
}

it("WProjects computes the Models golden from the synthetic fixtures", async () => {
  const text = await readFile(join(here, "fixtures.json"), "utf8"), fixtures = JSON.parse(text) as Fixtures, hashOf = hashes(fixtures);
  const golden = {
    comment: "Generated by plugins/projects/src/server/model-catalog-golden.test.ts from fixtures.json with WProjects' own code. Never edit by hand; regenerate with UPDATE_MODELS_GOLDEN=1 npx vitest run src/server/model-catalog-golden.test.ts.",
    fixtures: createHash("sha256").update(text).digest("hex"),
    hashes: hashOf,
    scenarios: Object.fromEntries(await Promise.all(Object.keys(fixtures.scenarios).map(async name => [name, await scenario(fixtures, name, hashOf)] as const))),
  };
  const generated = JSON.stringify(golden, null, 1) + "\n";
  if (process.env.UPDATE_MODELS_GOLDEN === "1") await writeFile(join(here, "golden.json"), generated);
  expect(await readFile(join(here, "golden.json"), "utf8")).toBe(generated);
});
