// The SDK surfaces through the SDK testing host (tasks 1.5–1.7): RPC `models.v1` with host-verified callers, the
// persisted revision across reloads, the read-only agent tools and the read CLI.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import plugin from "../server";
import {
  countingSource,
  fileText,
  scenarioFiles,
  tree,
  writeFiles,
  type Json,
} from "./fixtures";

const WPROJECTS = {
  experimental_caller: { kind: "plugin" as const, pluginId: "wprojects" },
};
const OTHER = {
  experimental_caller: { kind: "plugin" as const, pluginId: "probe" },
};
const MUTATIONS: [string, Json][] = [
  ["fork", { projectId: "proj_plain", id: "builder" }],
  ["revert", { projectId: "proj_plain", id: "builder" }],
  ["promoteRequest", { projectId: "proj_plain", id: "builder" }],
  ["applyPack", { projectId: "proj_plain", pack: "all" }],
  ["acknowledgeGlobalChange", { projectId: "proj_plain", id: "builder" }],
  ["adopt", { importFingerprint: "0".repeat(64) }],
];

async function host(scenario = "aged") {
  const dataDir = await writeFiles(scenarioFiles(scenario));
  const { source, calls } = countingSource();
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
  return { ...fake, dataDir, calls };
}
const header = (r: Json) => [r.contract, r.mode, typeof r.revision];

describe("rpc models.v1", () => {
  it("serves effective, resolve and revision to a plugin caller and a client, each with contract, mode and revision", async () => {
    const { harness } = await host();
    for (const options of [WPROJECTS, OTHER, {}]) {
      const effective: Json = await harness.callRpc(
        "effective",
        { projectId: "proj_forks10" },
        options,
      );
      expect(header(effective)).toEqual(["models.v1", "mirror", "number"]);
      expect(effective).toMatchObject({
        scope: "proj_forks10",
        pack: "all",
        default: "builder",
        implicit: false,
      });
      const resolved: Json = await harness.callRpc(
        "resolve",
        { projectId: "proj_forks10", card: "lead", effort: "max" },
        options,
      );
      expect(header(resolved)).toEqual(["models.v1", "mirror", "number"]);
      expect(resolved.candidates[0]).toMatchObject({
        card: "lead",
        providerId: "claude-code",
        effort: "max",
      });
      const revision: Json = await harness.callRpc("revision", {}, options);
      expect(revision).toEqual({
        contract: "models.v1",
        mode: "mirror",
        revision: effective.revision,
      });
    }
    const global: Json = await harness.callRpc("effective", {}, WPROJECTS);
    expect(global.scope).toBe("global");
  });

  it("importPreview is a read for any caller: the dry-run plan with the header, and no write", async () => {
    const { harness, dataDir } = await host();
    const before = await tree(dataDir);
    const plan: Json = await harness.callRpc("importPreview", null, OTHER);
    expect(plan).toMatchObject({
      contract: "models.v1",
      mode: "mirror",
      dryRun: true,
      defaultPack: "all",
    });
    expect(plan.scopes[0]).toMatchObject({ scope: "global", pack: "all" });
    expect(plan.scopes.length).toBeGreaterThan(1);
    expect(await tree(dataDir)).toEqual(before);
  });

  it("is discoverable, and an unknown pack is a not_found refusal", async () => {
    const { harness } = await host();
    expect(
      harness.registrations.experimental_publishedRpcMethods
        .map((m: Json) => m.method)
        .sort(),
    ).toEqual(
      [
        "acknowledgeGlobalChange",
        "adopt",
        "applyPack",
        "catalog",
        "edit",
        "effective",
        "fork",
        "importConfirm",
        "importPreview",
        "promotePreview",
        "promoteRequest",
        "releaseAuthority",
        "resolve",
        "revert",
        "revision",
      ].sort(),
    );
    await expect(
      harness.callRpc("effective", { pack: "team" }, WPROJECTS),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a request that names both a card and a custom choice", async () => {
    const { harness } = await host();
    await expect(
      harness.callRpc(
        "resolve",
        { card: "lead", custom: { providerId: "codex", model: "gpt-6-astra" } },
        WPROJECTS,
      ),
    ).rejects.toBeTruthy();
  });

  it("mutations answer mirror-mode to WProjects, adopt before an import answers import-missing, and both answer caller-refused to anyone else, writing nothing", async () => {
    const { harness, dataDir } = await host();
    const before = await tree(dataDir);
    for (const [method, input] of MUTATIONS) {
      const ok: Json = await harness.callRpc(method, input, WPROJECTS);
      expect(ok).toMatchObject({
        contract: "models.v1",
        mode: "mirror",
        ok: false,
        code: method === "adopt" ? "import-missing" : "mirror-mode",
      });
      expect(ok.reason).toMatch(/nothing was written|stays in mirror mode/);
      for (const options of [OTHER, {}]) {
        const refused: Json = await harness.callRpc(method, input, options);
        expect(refused).toMatchObject({
          contract: "models.v1",
          mode: "mirror",
          ok: false,
          code: "caller-refused",
        });
      }
    }
    expect(await tree(dataDir)).toEqual(before);
  });
});

describe("transient flag on skips and exclusions", () => {
  it("provider-level codes are transient, model-level codes are not, for card skips and excluded cards", async () => {
    const { harness } = await host();
    const effective: Json = await harness.callRpc("effective", {
      projectId: "proj_plain",
    });
    const flag = (id: string) =>
      effective.cards.find((c: Json) => c.id === id)!;
    for (const id of ["ghost", "old-gemini", "mwapi", "google"])
      expect(flag(id), id).toMatchObject({ transient: true });
    for (const id of ["astra", "quick", "designer", "terra"])
      expect(flag(id), id).toMatchObject({ transient: false });
    expect(flag("builder").transient).toBeUndefined();
    for (const [card, code, transient] of [
      ["ghost", "provider-missing", true],
      ["old-gemini", "provider-unavailable", true],
      ["mwapi", "models-failed:failed", true],
      ["astra", "model-not-listed", false],
      ["designer", "permission-unsupported", false],
    ] as const) {
      const r: Json = await harness.callRpc("resolve", {
        projectId: "proj_plain",
        card,
      });
      expect(r.skipped, card).toContainEqual(
        expect.objectContaining({ card, code, transient }),
      );
    }
  });

  it("an unreadable catalog is transient; a custom choice is transient only on a failed or timed-out model read", async () => {
    const bad = await host("global-unreadable");
    const r: Json = await bad.harness.callRpc("resolve", {
      projectId: "proj_plain",
    });
    expect(r.skipped).toEqual([
      expect.objectContaining({ code: "source-unreadable", transient: true }),
    ]);
    const unreadableCustom: Json = await bad.harness.callRpc("resolve", {
      projectId: "proj_plain",
      custom: { providerId: "codex", model: "gpt-6-astra" },
    });
    expect(unreadableCustom).toMatchObject({
      candidates: [],
      skipped: [{ card: "custom", code: "source-unreadable", transient: true }],
    });
    const { harness } = await host();
    const custom = async (providerId: string, model: string) =>
      (
        (await harness.callRpc("resolve", {
          custom: { providerId, model },
        })) as Json
      ).skipped[0];
    expect(await custom("acp-mwapi", "any")).toMatchObject({
      code: "models-failed:failed",
      transient: true,
    });
    expect(await custom("ghost", "any")).toMatchObject({
      code: "provider-missing",
      transient: false,
    });
    expect(await custom("codex", "no-such-model")).toMatchObject({
      code: "model-not-listed",
      transient: false,
    });
  });
});

describe("revision", () => {
  it("survives a plugin reload, bumps on a source change and never decreases", async () => {
    const { harness, dataDir } = await host();
    const first = ((await harness.callRpc("revision", {})) as Json).revision;
    expect(((await harness.callRpc("revision", {})) as Json).revision).toBe(
      first,
    );
    const reloaded = await harness.lifecycle.reload(plugin);
    expect(
      ((await reloaded.harness.callRpc("revision", {})) as Json).revision,
    ).toBe(first);
    await writeFile(
      join(dataDir, "projects/proj_plain/profile-layer.json"),
      fileText({ version: 1, hidden: ["lead"], forks: {}, local: [] }),
    );
    const bumped = ((await reloaded.harness.callRpc("revision", {})) as Json)
      .revision;
    expect(bumped).toBe(first + 1);
    const again = await reloaded.harness.lifecycle.reload(plugin);
    expect(
      ((await again.harness.callRpc("revision", {})) as Json).revision,
    ).toBe(bumped);
  });

  it("a reload with nothing changed does not bump, even after the scopes' providers were read", async () => {
    const { harness } = await host();
    await harness.callRpc("effective", { projectId: "proj_plain" });
    await harness.callRpc("effective", {});
    const warm = ((await harness.callRpc("revision", {})) as Json).revision;
    const reloaded = await harness.lifecycle.reload(plugin);
    expect(
      ((await reloaded.harness.callRpc("revision", {})) as Json).revision,
    ).toBe(warm);
    const read: Json = await reloaded.harness.callRpc("effective", {
      projectId: "proj_plain",
    });
    expect(read.revision).toBe(warm);
    expect(
      ((await reloaded.harness.callRpc("effective", {})) as Json).revision,
    ).toBe(warm);
  });

  it("a refused mutation writes no revision: it answers the stored one before observing a source change", async () => {
    const { harness, dataDir } = await host();
    const stored = ((await harness.callRpc("revision", {})) as Json).revision;
    await writeFile(
      join(dataDir, "projects/proj_plain/profile-layer.json"),
      fileText({ version: 1, hidden: ["lead"], forks: {}, local: [] }),
    );
    for (const [method, input] of MUTATIONS)
      for (const options of [WPROJECTS, OTHER, {}])
        expect(
          ((await harness.callRpc(method, input, options)) as Json).revision,
        ).toBe(stored);
    expect(((await harness.callRpc("revision", {})) as Json).revision).toBe(
      stored + 1,
    );
  });

  it("bumps when a provider read changes a card's status, and stays put on a read that changes nothing", async () => {
    let failing = false;
    const dataDir = await writeFiles(scenarioFiles("aged"));
    const { source } = countingSource();
    const fake = createFakePluginHost({
      pluginId: "models",
      dataDir,
      sdk: {
        providers: {
          list: (async () => source.list()) as never,
          models: (async (a: { providerId: string; projectId?: string }) =>
            failing && a.providerId === "codex"
              ? {
                  modelLoadError: { code: "timeout", detail: null },
                  permissionCeiling: "full",
                  models: [],
                  selectedOnlyModels: [],
                  providers: [],
                }
              : source.models(a.providerId, a.projectId)) as never,
        },
        subscribe: (() => () => {}) as never,
      },
    });
    await plugin(fake.bb);
    await fake.harness.callRpc("effective", { projectId: "proj_plain" });
    const before = ((await fake.harness.callRpc("revision", {})) as Json)
      .revision;
    await fake.harness.callRpc("effective", {
      projectId: "proj_plain",
      fresh: true,
    });
    expect(
      ((await fake.harness.callRpc("revision", {})) as Json).revision,
    ).toBe(before);
    failing = true;
    const after: Json = await fake.harness.callRpc("effective", {
      projectId: "proj_plain",
      fresh: true,
    });
    expect(after.cards.find((c: Json) => c.id === "builder")).toMatchObject({
      code: "models-failed:timeout",
    });
    expect(after.revision).toBe(before + 1);
  });
});

describe("provider pass", () => {
  it("runs a pass when the service starts and on bb's provider signals, and stops cleanly", async () => {
    const dataDir = await writeFiles(scenarioFiles("aged"));
    const { source, calls } = countingSource();
    const listeners: Record<string, (event: Json) => void> = {};
    const fake = createFakePluginHost({
      pluginId: "models",
      dataDir,
      sdk: {
        providers: {
          list: (async () => source.list()) as never,
          models: (async (a: { providerId: string; projectId?: string }) =>
            source.models(a.providerId, a.projectId)) as never,
        },
        subscribe: ((a: { event: string; callback: (e: Json) => void }) => {
          listeners[a.event] = a.callback;
          return () => delete listeners[a.event];
        }) as never,
      },
    });
    await plugin(fake.bb);
    const run = fake.harness.runService("provider-pass");
    await vi_waitFor(() => calls.list === 1);
    listeners["host:changed"]!({ changes: ["provider-model-catalog-changed"] });
    await vi_waitFor(() => calls.list === 2);
    listeners["system:changed"]!({
      changes: ["provider-registrations-changed"],
    });
    await vi_waitFor(() => calls.list === 3);
    listeners["host:changed"]!({ changes: ["thread-list-changed"] });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.list).toBe(3);
    run.controller.abort();
    await run.done;
    expect(Object.keys(listeners)).toEqual([]);
  });
});

describe("agent tools", () => {
  it("models_catalog and models_resolve are read-only views of the caller's project", async () => {
    const { harness, dataDir } = await host();
    const before = await tree(dataDir);
    const text = (r: Json) => (typeof r === "string" ? r : r.content[0].text);
    const catalog = JSON.parse(
      text(
        await harness.callAgentTool(
          "models_catalog",
          {},
          { projectId: "proj_forks10" },
        ),
      ),
    );
    expect(catalog).toMatchObject({
      contract: "models.v1",
      mode: "mirror",
      scope: "proj_forks10",
    });
    expect(catalog.cards.find((c: Json) => c.id === "astra")).toMatchObject({
      status: "ready",
      model: "gpt-6-astra",
    });
    const resolved = JSON.parse(
      text(
        await harness.callAgentTool(
          "models_resolve",
          { card: "builder", effort: "low" },
          { projectId: "proj_forks10" },
        ),
      ),
    );
    expect(resolved.candidates[0]).toMatchObject({
      card: "builder",
      effort: "medium",
      clamped: { requested: "low", effective: "medium" },
    });
    expect(resolved.nativeFlags).toContain("--provider codex");
    expect(await tree(dataDir)).toEqual(before);
  });
});

describe("a bb project with no projects/<id>/ directory resolves to the global catalog with no layer", () => {
  const ids = (r: Json) => r.cards.map((c: Json) => c.id);
  const allSynced = (r: Json) =>
    r.cards.every((c: Json) => c.source === "synced" && !c.globalChanged);

  it("rpc effective and resolve", async () => {
    const { harness } = await host();
    const global: Json = await harness.callRpc("effective", {});
    const bare: Json = await harness.callRpc("effective", {
      projectId: "proj_nodir",
    });
    expect(bare).toMatchObject({ scope: "proj_nodir", implicit: false });
    expect(bare.sourceError).toBeUndefined();
    expect(ids(bare)).toEqual(ids(global));
    expect(bare.default).toBe(global.default);
    expect(allSynced(bare)).toBe(true);
    const resolved: Json = await harness.callRpc("resolve", {
      projectId: "proj_nodir",
    });
    expect(resolved.candidates[0].card).toBe(global.default);
  });

  it("agent tool models_catalog", async () => {
    const { harness } = await host();
    const text = (r: Json) => (typeof r === "string" ? r : r.content[0].text);
    const view = JSON.parse(
      text(
        await harness.callAgentTool(
          "models_catalog",
          {},
          { projectId: "proj_nodir" },
        ),
      ),
    );
    const global: Json = await harness.callRpc("effective", {});
    expect(view.scope).toBe("proj_nodir");
    expect(ids(view)).toEqual(ids(global));
    expect(allSynced(view)).toBe(true);
  });

  it("cli list", async () => {
    const h = await host();
    const result = await h.harness.runCli(["list", "--json"], {
      cwd: "/",
      threadId: "thr_test",
      projectId: "proj_nodir",
      signal: new AbortController().signal,
    } as never);
    expect(result.exitCode).toBe(0);
    const list = JSON.parse(result.stdout);
    const global: Json = await h.harness.callRpc("effective", {});
    expect(list.scope).toBe("proj_nodir");
    expect(ids(list)).toEqual(ids(global));
    expect(allSynced(list)).toBe(true);
  });
});

describe("cli bb models", () => {
  const run = async (argv: string[], projectId?: string, scenario?: string) => {
    const h = await host(scenario);
    const result = await h.harness.runCli(argv, {
      cwd: "/",
      threadId: "thr_test",
      projectId: projectId ?? "",
      signal: new AbortController().signal,
    } as never);
    return { ...result, h };
  };

  it("list --json: the caller's project, --global, --all", async () => {
    const project = await run(["list", "--json"], "proj_forks10");
    expect(project.exitCode).toBe(0);
    expect(JSON.parse(project.stdout)).toMatchObject({
      contract: "models.v1",
      scope: "proj_forks10",
    });
    const global = await run(["list", "--global", "--json"], "proj_forks10");
    expect(JSON.parse(global.stdout).scope).toBe("global");
    const all = await run(["list", "--all", "--json"]);
    expect(JSON.parse(all.stdout).map((r: Json) => r.scope)).toEqual([
      "global",
      "proj_badlayer",
      "proj_defaultexplicit",
      "proj_forks10",
      "proj_legacyorder",
      "proj_plain",
      "proj_toomany",
    ]);
    expect((await run(["list", "--project", "../etc"])).exitCode).toBe(2);
  });

  it("show, providers and packs --json", async () => {
    const show = await run([
      "show",
      "astra",
      "--project",
      "proj_forks10",
      "--json",
    ]);
    expect(JSON.parse(show.stdout).card).toMatchObject({
      id: "astra",
      source: "forked",
      status: "ready",
    });
    expect((await run(["show", "nope", "--global"])).exitCode).toBe(1);
    const providers = JSON.parse(
      (await run(["providers", "--global", "--json"])).stdout,
    );
    expect(providers.contract).toBe("models.v1");
    const packs = JSON.parse(
      (await run(["packs", "--project", "proj_plain", "--json"])).stdout,
    );
    expect(packs).toMatchObject({
      defaultPack: "all",
      packs: [{ id: "all", default: "builder" }],
    });
  });

  it("providers without --fresh reads no provider on a warm cache; --fresh reads every one", async () => {
    const h = await host();
    await h.harness.callRpc("effective", {});
    h.calls.list = 0;
    h.calls.models.length = 0;
    await h.harness.runCli(["providers", "--global", "--json"]);
    expect(h.calls).toEqual({ list: 0, models: [] });
    await h.harness.runCli(["providers", "--global", "--fresh", "--json"]);
    expect(h.calls.list).toBe(1);
    expect(h.calls.models.length).toBeGreaterThan(4);
  });

  it("providers marks a cache-only list with its age, and a fresh list as fresh", async () => {
    const h = await host();
    await h.harness.callRpc("effective", {});
    const cached = JSON.parse(
      (await h.harness.runCli(["providers", "--global", "--json"])).stdout,
    );
    expect(cached.providerList).toMatchObject({ source: "cache" });
    expect(cached.providerList.ageSeconds).toBeGreaterThanOrEqual(0);
    expect(cached.providerList.oldestReadAt).toBe(
      cached.providers.map((p: Json) => p.readAt).sort()[0],
    );
    expect((await h.harness.runCli(["providers", "--global"])).stdout).toMatch(
      /^Cached: only providers read so far in this load, age \d+s;/,
    );
    const fresh = JSON.parse(
      (await h.harness.runCli(["providers", "--global", "--fresh", "--json"]))
        .stdout,
    );
    expect(fresh.providerList.source).toBe("fresh");
    const tool: Json = await h.harness.callAgentTool("models_catalog", {}, {});
    const view = JSON.parse(
      typeof tool === "string" ? tool : tool.content[0].text,
    );
    expect(view.providerList.source).toBe("cache");
  });

  it("validate exits 1 when a card is excluded or a source is unreadable, 0 when every card is ready", async () => {
    expect((await run(["validate", "--global", "--json"])).exitCode).toBe(1);
    expect(
      (await run(["validate", "--project", "proj_badlayer"])).exitCode,
    ).toBe(1);
    const clean = await host("no-global");
    expect(
      (
        await clean.harness.runCli([
          "validate",
          "--project",
          "proj_layer",
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
  });

  it("import --dry-run shows the plan and writes nothing; import without it is refused", async () => {
    const dry = await run(["import", "--dry-run", "--json"]);
    const before = await tree(dry.h.dataDir);
    const plan = JSON.parse(dry.stdout);
    expect(plan).toMatchObject({ dryRun: true, defaultPack: "all" });
    expect(plan.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const forks10 = plan.scopes.find((s: Json) => s.scope === "proj_forks10");
    // The plan shows the effective rows: the hidden fork terra is listed as hidden, not forked (its fork body is S3's
    // lossless import concern).
    expect(forks10.forked).toEqual([
      "builder",
      "lead",
      "quick",
      "reviewer",
      "designer",
      "astra",
      "sonnet",
      "opencode",
      "retired",
    ]);
    expect(forks10.local).toEqual(["local-order"]);
    expect(forks10.hidden).toEqual(["ghost", "old-gemini", "terra"]);
    expect(
      plan.scopes.find((s: Json) => s.scope === "proj_badlayer").sourceError,
    ).toMatchObject({ code: "source-unreadable" });
    expect(
      (await dry.h.harness.runCli(["import", "--dry-run"])).stdout,
    ).toContain("Dry run: nothing was written.");
    const refused = await dry.h.harness.runCli(["import"]);
    expect(refused.exitCode).toBe(2);
    expect(await tree(dry.h.dataDir)).toEqual(before);
  });
});

async function vi_waitFor(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}
