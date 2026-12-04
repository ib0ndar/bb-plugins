// `bb models apply`: a whole catalog file replaces the global catalog through the owner edit path, after one native
// confirmation that carries the diff, the file's sha256 and the revision. Synthetic fixtures only.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import plugin from "../server";
import {
  ApplyRefusal,
  capLines,
  parseApplyFile,
  type ApplyCode,
} from "../src/apply";
import type { CatalogState } from "../src/catalog-state";
import { commands, type CliKit } from "../src/cli";
import { ModelsService } from "../src/service";
import {
  countingSource,
  memoryRevision,
  scenarioFiles,
  tempDir,
  writeFiles,
  type Json,
} from "./fixtures";

const card = (id: string, extra: Json = {}): Json => ({
  id,
  name: id,
  recommendedUse: `use ${id}`,
  providerId: "claude-code",
  model: "claude-opus-5-5",
  permissionMode: "auto",
  enabled: true,
  fallback: [],
  autoFallback: false,
  explicitOnly: false,
  ...extra,
});
const HASH = "a".repeat(64);
/** The stored catalog before an apply: cards a, b, c, old; packs all and extra; two projects with layers. */
const base = (): CatalogState => ({
  defaultPack: "all",
  cards: [card("a"), card("b", { fallback: ["old"] }), card("c"), card("old")],
  packs: [
    {
      id: "all",
      name: "All",
      description: "Every card.",
      cards: ["a", "b", "c", "old"],
      default: "a",
    },
    {
      id: "extra",
      name: "Extra",
      description: "Old pack.",
      cards: ["old", "c"],
      default: "old",
    },
  ],
  projects: {
    proj_one: {
      pack: "extra",
      default: "c",
      hidden: ["c"],
      forks: { old: { base: HASH, profile: card("old", { name: "Mine" }) } },
      local: [card("mine", { fallback: ["old"] })],
    },
    proj_two: { hidden: [], forks: {}, local: [] },
  },
});
/** The file the owner approved: `old` and pack `extra` are gone, `a` changes, `d` is new, a new default pack. */
const target = (projects: Json = "reset-all"): Json => ({
  defaultPack: "main",
  cards: [card("a", { name: "A2", enabled: false }), card("b"), card("d")],
  packs: [
    {
      id: "main",
      name: "Main",
      description: "The cleaned-up pack.",
      cards: ["a", "b", "d"],
      default: "b",
    },
  ],
  projects,
});

interface Answer {
  confirmed: boolean;
  interactionId: string | null;
  outcome: string;
}
async function setup(state: CatalogState = base()) {
  const { source } = countingSource();
  const service = new ModelsService(await tempDir(), source, memoryRevision());
  service.store.transaction(() => {
    service.store.setMode("authoritative");
    service.store.write(state);
  });
  await service.revision();
  const asked: { title: string; payload: Json }[] = [];
  let answer: (payload: Json) => Promise<Answer> | Answer = () => ({
    confirmed: true,
    interactionId: "int_1",
    outcome: "confirmed",
  });
  const kit: CliKit = {
    fail: (message, exitCode) =>
      Object.assign(new Error(message), { exitCode }),
    confirm: async (_thread, title, payload) => {
      asked.push({ title, payload });
      return answer(payload);
    },
  };
  const cli = commands(service, kit);
  const dir = await tempDir();
  let n = 0;
  /** Run `bb models apply` on `file` (JSON value or raw text); a failure resolves to `{exitCode, error}`. */
  const apply = async (
    file: Json,
    options: Json = {},
    ctx: Json = { threadId: "thr_owner" },
  ) => {
    const path = join(dir, `file-${n++}.json`);
    await writeFile(
      path,
      typeof file === "string" ? file : JSON.stringify(file, null, 2),
    );
    try {
      return await cli.apply.run({ options: { file: path, ...options } }, ctx);
    } catch (error) {
      return {
        exitCode: (error as { exitCode: number }).exitCode,
        error: (error as Error).message,
        stdout: "",
      };
    }
  };
  const revision = () => service.revision().then((r) => r.revision);
  return {
    service,
    asked,
    apply,
    revision,
    answer: (fn: typeof answer) => (answer = fn),
    audit: () => service.store.auditLog(),
  };
}

describe("bb models apply: validation before any confirmation", () => {
  const cases: [ApplyCode, string, (f: Json) => void][] = [
    ["invalid-file", "cards.0.name", (f) => delete f.cards[0].name],
    ["invalid-file", "packs", (f) => (f.packs = "x")],
    [
      "invalid-file",
      "projects.proj_x.forks.a.profile.id",
      (f) =>
        (f.projects = {
          proj_x: {
            hidden: [],
            forks: { a: { base: HASH, profile: card("b") } },
            local: [],
          },
        }),
    ],
    ["duplicate-id", "cards.3.id", (f) => f.cards.push(card("a"))],
    ["duplicate-id", "packs.1.id", (f) => f.packs.push(f.packs[0])],
    [
      "duplicate-id",
      "projects.proj_x.local.1.id",
      (f) =>
        (f.projects = {
          proj_x: { hidden: [], forks: {}, local: [card("l"), card("l")] },
        }),
    ],
    ["unknown-card", "packs.0.cards.1", (f) => (f.packs[0].cards[1] = "zz")],
    ["pack-default", "packs.0.default", (f) => (f.packs[0].default = "zz")],
    ["unknown-pack", "defaultPack", (f) => (f.defaultPack = "zz")],
    [
      "unknown-fallback",
      "cards.1.fallback.0",
      (f) => (f.cards[1].fallback = ["zz"]),
    ],
    ...(
      [
        ["pack", { pack: "extra" }],
        ["forks.old", { forks: { old: { base: HASH, profile: card("old") } } }],
        ["hidden.0", { hidden: ["old"] }],
        ["default", { default: "old" }],
        ["order.1", { order: ["a", "zz"] }],
        ["local.0.fallback.0", { local: [card("l", { fallback: ["old"] })] }],
      ] as [string, Json][]
    ).map(([field, layer]): [ApplyCode, string, (f: Json) => void] => [
      "unknown-reference",
      `projects.proj_x.${field}`,
      (f) =>
        (f.projects = {
          proj_x: { hidden: [], forks: {}, local: [], ...layer },
        }),
    ]),
  ];
  it.each(cases)(
    "%s at %s: refused with its code and field, nothing asked or written",
    async (code, field, mutate) => {
      const h = await setup();
      const before = await h.revision();
      const file = target();
      mutate(file);
      expect(() => parseApplyFile(JSON.stringify(file))).toThrow(ApplyRefusal);
      try {
        parseApplyFile(JSON.stringify(file));
      } catch (error) {
        expect(error).toMatchObject({ applyCode: code, field });
      }
      const out = await h.apply(file);
      expect(out.exitCode).toBe(1);
      expect((out as Json).error).toMatch(new RegExp(`^${code}: `));
      expect(h.asked).toEqual([]);
      expect(await h.revision()).toBe(before);
      expect(h.service.store.read()).toEqual(base());
      expect(h.audit()).toEqual([]);
    },
  );

  it("a file that is not JSON is invalid-file; a missing file exits 2", async () => {
    const h = await setup();
    const out = await h.apply("{ nope");
    expect(out).toMatchObject({ exitCode: 1 });
    expect((out as Json).error).toMatch(/^invalid-file: The file is not JSON/);
    const svc = commands(h.service, {
      fail: (m, exitCode) => Object.assign(new Error(m), { exitCode }),
      confirm: async () => ({
        confirmed: true,
        interactionId: null,
        outcome: "confirmed",
      }),
    });
    await expect(
      svc.apply.run({ options: { file: "/nonexistent/x.json" } }, {}),
    ).rejects.toMatchObject({ exitCode: 2 });
  });

  it("provider availability is a warning from the cached provider state, not a refusal", async () => {
    const h = await setup();
    await h.service.effective({}); // reads claude-code (cached) for the global scope
    const file = target({});
    file.cards.push(
      card("gone", { providerId: "ghost-provider" }),
      card("unread", { providerId: "never-read-provider" }),
    );
    file.packs[0].cards.push("gone", "unread");
    // ghost-provider is cached only once a scope named it: read it now, as the 5-minute pass would.
    await h.service.cache.view("", new Set(["ghost-provider"]));
    const out = await h.apply(file, { "dry-run": true, json: true });
    expect(out.exitCode).toBe(0);
    const { diff } = JSON.parse(out.stdout!);
    expect(diff.warnings).toEqual([
      expect.objectContaining({
        card: "gone",
        code: "provider-missing",
        scopes: ["global"],
      }),
    ]);
    // `a` is disabled in the file: disabled is not a warning; `unread`'s provider was never read, so it is not checked.
    expect(diff.warnings.map((w: Json) => w.card)).not.toContain("unread");
    expect(diff.warnings.map((w: Json) => w.card)).not.toContain("a");
  });

  it("mirror mode refuses with mirror-mode", async () => {
    const { source } = countingSource();
    const dataDir = await writeFiles(scenarioFiles("aged"));
    const service = new ModelsService(dataDir, source, memoryRevision());
    const cli = commands(service, {
      fail: (m, exitCode) => Object.assign(new Error(m), { exitCode }),
      confirm: async () => ({
        confirmed: true,
        interactionId: null,
        outcome: "confirmed",
      }),
    });
    await expect(
      cli.apply.run({ options: { file: "x.json", "dry-run": true } }, {}),
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringMatching(/^mirror-mode: /),
    });
    const refused = await service.edit(
      {
        revision: 0,
        op: {
          kind: "replaceCatalog",
          file: parseApplyFile(JSON.stringify(target())),
          sha256: HASH,
        },
      },
      { kind: "client" },
    );
    expect(refused).toMatchObject({ ok: false, code: "mirror-mode" });
  });
});

describe("bb models apply: dry run, confirmation and the write", () => {
  it("--dry-run prints the field-level diff and writes nothing", async () => {
    const h = await setup();
    const before = await h.revision();
    const out = await h.apply(target(), { "dry-run": true });
    expect(out.exitCode).toBe(0);
    const text = out.stdout!;
    for (const line of [
      '+ card d: "d"; claude-code/claude-opus-5-5; no effort; permission auto; enabled',
      "- card c",
      "- card old",
      '~ card a: enabled true → false; name "a" → "A2"',
      '~ card b: fallback ["old"] → []',
      "+ pack main",
      "- pack all",
      "- pack extra",
      "~ default pack all → main",
      "~ project proj_one reset; loses pack extra, default c, fork old, local mine, hidden c",
      "Dry run: nothing was written.",
    ])
      expect(text).toContain(line);
    expect(text).not.toContain("proj_two"); // already all-Synced
    expect(h.asked).toEqual([]);
    expect(await h.revision()).toBe(before);
    expect(h.service.store.read()).toEqual(base());
    expect(h.audit()).toEqual([]);
    const json = JSON.parse(
      (await h.apply(target(), { "dry-run": true, json: true })).stdout!,
    );
    expect(json).toMatchObject({
      revision: before,
      written: false,
      dryRun: true,
    });
    expect(json.diff.cards.changed[0]).toEqual({
      id: "a",
      fields: [
        { field: "enabled", from: true, to: false },
        { field: "name", from: "a", to: "A2" },
      ],
    });
  });

  it("apply: one confirmation with diff, sha256 and revision; one audit row; one revision bump; reset-all; dropped references go with it", async () => {
    const h = await setup();
    const before = await h.revision();
    const out = await h.apply(target(), { json: true });
    expect(out.exitCode).toBe(0);
    const result = JSON.parse(out.stdout!);
    expect(h.asked).toHaveLength(1);
    const { payload } = h.asked[0]!;
    expect(payload).toMatchObject({
      action: "apply",
      sha256: result.sha256,
      revision: before,
    });
    expect(payload.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.diff).toContain("- card old");
    expect(result).toMatchObject({
      ok: true,
      written: true,
      basedOn: before,
      revision: before + 1,
    });
    expect(await h.revision()).toBe(before + 1);
    // The catalog is exactly the file; `old` (pack default of `extra`, a fallback of `b`, a fork and a local fallback in
    // proj_one) is removed because the file drops every reference to it; every project is all-Synced again.
    expect(h.service.store.read()).toEqual({
      ...target(),
      projects: {
        proj_one: { hidden: [], forks: {}, local: [] },
        proj_two: { hidden: [], forks: {}, local: [] },
      },
    });
    const audit = h.audit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "apply",
      body: {
        sha256: result.sha256,
        cards: 3,
        packs: 1,
        projects: "reset-all",
        outcome: "confirmed",
        interactionId: "int_1",
        via: "cli",
      },
    });
    const scope = await h.service.effective({ projectId: "proj_one" });
    expect(scope.pack).toBe("main");
    expect(scope.cards.map((c) => c.id)).toEqual(["a", "b", "d"]);
  });

  it("projects restored as the file has them, with what each loses and gains", async () => {
    const h = await setup();
    const projects = {
      proj_two: { pack: "main", hidden: ["d"], forks: {}, local: [card("x")] },
      proj_new: { hidden: [], forks: {}, local: [], default: "b" },
    };
    const dry = JSON.parse(
      (await h.apply(target(projects), { "dry-run": true, json: true }))
        .stdout!,
    );
    expect(dry.diff.projects).toEqual({
      mode: "restore",
      changed: [
        {
          projectId: "proj_new",
          change: "added",
          loses: [],
          gains: ["default b"],
        },
        {
          projectId: "proj_one",
          change: "removed",
          loses: [
            "pack extra",
            "default c",
            "fork old",
            "local mine",
            "hidden c",
          ],
          gains: [],
        },
        {
          projectId: "proj_two",
          change: "restored",
          loses: [],
          gains: ["pack main", "local x", "hidden d"],
        },
      ],
    });
    expect((await h.apply(target(projects))).exitCode).toBe(0);
    expect(h.service.store.read().projects).toEqual(projects);
  });

  it("export → apply round trip: an empty diff, no confirmation and no write", async () => {
    const h = await setup();
    const before = await h.revision();
    const exported = await h.service.exportAll();
    const out = await h.apply(exported);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain(
      "No changes: the catalog already equals the file.",
    );
    expect(out.stdout).toContain("Nothing to apply.");
    const json = JSON.parse((await h.apply(exported, { json: true })).stdout!);
    expect(json).toMatchObject({ written: false, diff: { empty: true } });
    expect(h.asked).toEqual([]);
    expect(await h.revision()).toBe(before);
    expect(h.audit()).toEqual([]);
    // And after an apply, the new export round-trips too (rollback: apply a previous export).
    const previous = exported;
    await h.apply(target());
    expect((await h.apply(await h.service.exportAll())).stdout).toContain(
      "Nothing to apply.",
    );
    expect((await h.apply(previous)).exitCode).toBe(0);
    expect(h.service.store.read()).toEqual(base());
  });

  it("revision-conflict: another write between the diff and the confirmation wins; the apply writes nothing", async () => {
    const h = await setup();
    const before = await h.revision();
    h.answer(async () => {
      const r = await h.service.edit(
        {
          revision: before,
          op: { kind: "setEnabled", id: "c", enabled: false },
        },
        { kind: "client" },
      );
      expect(r.ok).toBe(true);
      return { confirmed: true, interactionId: "int_2", outcome: "confirmed" };
    });
    const out = await h.apply(target());
    expect(out.exitCode).toBe(1);
    expect((out as Json).error).toMatch(/^revision-conflict: /);
    expect(await h.revision()).toBe(before + 1);
    const state = h.service.store.read();
    expect(state.cards.find((c) => c.id === "c")?.enabled).toBe(false);
    expect(state.packs.map((p) => p.id)).toEqual(["all", "extra"]);
    expect(h.audit().map((a) => a.action)).toEqual(["setEnabled"]);
  });

  it("a cancel writes nothing and exits 1; outside a thread it is refused (exit 2)", async () => {
    const h = await setup();
    const before = await h.revision();
    h.answer(() => ({
      confirmed: false,
      interactionId: "int_3",
      outcome: "cancelled",
    }));
    const cancelled = await h.apply(target());
    expect(cancelled.exitCode).toBe(1);
    expect((cancelled as Json).error).toContain("nothing was written");
    const outside = await h.apply(target(), {}, {});
    expect(outside.exitCode).toBe(2);
    expect(await h.revision()).toBe(before);
    expect(h.service.store.read()).toEqual(base());
    // Only the cancellation is audited, as for every confirmed CLI command.
    expect(h.audit().map((a) => [a.action, a.body.outcome])).toEqual([
      ["apply", "cancelled"],
    ]);
  });
});

describe("bb models apply through the plugin host", () => {
  it("is registered and raises the native confirm-change in the calling thread", async () => {
    const files = scenarioFiles("aged");
    for (const path of Object.keys(files))
      if (/^projects\/proj_(badlayer|toomany)\//.test(path)) delete files[path];
    const dataDir = await writeFiles(files);
    const { source } = countingSource();
    const fake = createFakePluginHost({
      pluginId: "models",
      dataDir,
      sdk: {
        providers: {
          list: (async () => source.list()) as never,
          models: (async (a: { providerId: string; projectId?: string }) =>
            source.models(a.providerId, a.projectId)) as never,
        },
        subscribe: (() => () => {}) as never,
      },
    });
    await plugin(fake.bb);
    const rpc = (method: string, input: Json, caller: Json) =>
      fake.harness.callRpc(method, input, {
        experimental_caller: caller,
      }) as Promise<Json>;
    const plan = await rpc("importPreview", null, { kind: "client" });
    await rpc(
      "importConfirm",
      { fingerprint: plan.fingerprint },
      { kind: "client" },
    );
    await rpc(
      "adopt",
      { importFingerprint: plan.fingerprint },
      { kind: "plugin", pluginId: "wprojects" },
    );
    const path = join(await tempDir(), "catalog.json");
    await writeFile(path, JSON.stringify(target()));
    const revision = (await rpc("revision", {}, { kind: "client" })).revision;
    const run = fake.harness.runCli(["apply", "--file", path], {
      threadId: "thr_owner",
      projectId: "proj_plain",
    });
    const end = Date.now() + 2000;
    while (!fake.harness.pendingInteractions.length && Date.now() < end)
      await new Promise((r) => setTimeout(r, 5));
    const pending = fake.harness.pendingInteractions.at(-1)!;
    expect(pending).toMatchObject({
      threadId: "thr_owner",
      rendererId: "confirm-change",
    });
    expect(pending.payload).toMatchObject({ action: "apply", revision });
    fake.harness.submitInteraction(pending.id, {
      confirmed: true,
      interactionId: pending.id,
      nonce: (pending.payload as Json).nonce,
    });
    const result = await run;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Revision ${revision + 1}.`);
    const catalog = await rpc("catalog", null, { kind: "client" });
    expect(catalog.cards.map((c: Json) => c.id)).toEqual(["a", "b", "d"]);
    expect(Object.values(catalog.projects)).toEqual(
      Object.keys(catalog.projects).map(() => ({
        hidden: [],
        forks: {},
        local: [],
      })),
    );
  });
});

describe("capLines", () => {
  it("keeps a short diff whole and cuts a long one below the payload cap", () => {
    expect(capLines(["a", "b"])).toEqual(["a", "b"]);
    const long = Array.from(
      { length: 200 },
      (_, i) => `~ card c${i}: ${'"x"'.repeat(200)}`,
    );
    const out = capLines(long);
    expect(out.length).toBeLessThan(long.length);
    expect(out.at(-1)).toBe(
      `… ${long.length - out.length + 1} more lines: run with --dry-run for the full diff.`,
    );
    expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThan(
      48 * 1024 + 200,
    );
  });
});
