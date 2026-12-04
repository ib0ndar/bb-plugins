// S3a (tasks 3.1–3.3): the plugin database, the confirmed import, adopt, release of authority, the three-way re-import,
// the owner editor (RPC and CLI with native confirmations), templates and the coordinator mutations with caller checks.
// Synthetic fixtures only (test/golden/fixtures.json).
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import plugin from "../server";
import { MIGRATIONS } from "../src/db";
import {
  countingSource,
  fileText,
  scenarioFiles,
  scenarioService,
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
const CLIENT = { experimental_caller: { kind: "client" as const } };
const THREAD = { threadId: "thr_owner", projectId: "proj_plain" };

/** The aged fixture without its two unreadable layers: the import refuses an unreadable scope (design D4). */
function importable(): Record<string, Json> {
  const files = scenarioFiles("aged");
  for (const path of Object.keys(files))
    if (/^projects\/proj_(badlayer|toomany)\//.test(path)) delete files[path];
  return files;
}
async function host(files: Record<string, Json> = importable()) {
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
  const rpc = (method: string, input: Json, options: Json = CLIENT) =>
    fake.harness.callRpc(method, input, options) as Promise<Json>;
  return { ...fake, dataDir, rpc };
}
type Host = Awaited<ReturnType<typeof host>>;
async function importNow(h: Host, choices?: Record<string, string>) {
  const plan = await h.rpc("importPreview", null);
  return h.rpc("importConfirm", {
    fingerprint: plan.fingerprint,
    ...(choices ? { choices } : {}),
  });
}
async function adopt(h: Host) {
  const plan = await h.rpc("importPreview", null);
  return h.rpc("adopt", { importFingerprint: plan.fingerprint }, WPROJECTS);
}
const edit = async (h: Host, op: Json, options: Json = CLIENT) =>
  h.rpc(
    "edit",
    { revision: (await h.rpc("revision", {})).revision, op },
    options,
  );
const card = (result: Json, id: string) =>
  result.cards.find((c: Json) => c.id === id);
/** What a scope reads, without the header and provider-list timing. */
async function reads(h: Host, projectId?: string) {
  const scope = projectId ? { projectId } : {};
  const effective = await h.rpc("effective", scope);
  const verdicts: Json = {};
  for (const id of [undefined, ...effective.cards.map((c: Json) => c.id)]) {
    const r = await h.rpc("resolve", { ...scope, ...(id ? { card: id } : {}) });
    verdicts[id ?? "(default)"] = {
      card: r.card,
      candidates: r.candidates,
      skipped: r.skipped,
    };
  }
  return {
    default: effective.default,
    implicit: effective.implicit,
    cards: effective.cards,
    verdicts,
  };
}
async function waitFor(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}
/** Run a CLI command that asks for the native confirmation, and answer it. */
async function cliConfirmed(
  h: Host,
  argv: string[],
  answer: "submit" | "cancel" = "submit",
) {
  const before = h.harness.pendingInteractions.length;
  const run = h.harness.runCli(argv, THREAD);
  await waitFor(() => h.harness.pendingInteractions.length > before);
  const pending = h.harness.pendingInteractions.at(-1)!;
  if (answer === "submit")
    h.harness.submitInteraction(pending.id, {
      confirmed: true,
      interactionId: pending.id,
      nonce: (pending.payload as Json).nonce,
    });
  else h.harness.cancelInteraction(pending.id);
  return { result: await run, pending };
}

describe("confirmed import (task 3.1)", () => {
  it("the dry run names the hidden fork it carries, only on proj_forks10", async () => {
    const h = await host();
    const plan = await h.rpc("importPreview", null);
    const withHiddenForks = plan.scopes.filter((s: Json) => s.hiddenForks);
    expect(withHiddenForks).toEqual([
      expect.objectContaining({
        scope: "proj_forks10",
        hiddenForks: ["terra"],
      }),
    ]);
    expect(plan.imported).toBeUndefined();
    expect(plan.reimport).toBeUndefined();
  });

  it("refuses while a source file is unreadable, naming each scope, and writes nothing", async () => {
    const h = await host(scenarioFiles("aged"));
    const before = await tree(h.dataDir);
    const refused = await importNow(h);
    expect(refused).toMatchObject({ ok: false, code: "source-unreadable" });
    expect(refused.detail.scopes).toEqual(["proj_badlayer", "proj_toomany"]);
    expect((await h.rpc("catalog", null)).cards).toEqual([]);
    expect(await tree(h.dataDir)).toEqual(before);
  });

  it("refuses a fingerprint that is not the current dry run's", async () => {
    const h = await host();
    const refused = await h.rpc("importConfirm", {
      fingerprint: "0".repeat(64),
    });
    expect(refused).toMatchObject({ ok: false, code: "import-stale" });
  });

  it("in mirror mode an import changes no read and keeps edits refused; the files stay byte-identical", async () => {
    const h = await host();
    const files = await tree(h.dataDir);
    const before = await reads(h, "proj_forks10");
    const revision = (await h.rpc("revision", {})).revision;
    const imported = await importNow(h);
    expect(imported).toMatchObject({
      ok: true,
      mode: "mirror",
      keptModels: 0,
      takenSource: 0,
    });
    expect(await reads(h, "proj_forks10")).toEqual(before);
    expect((await h.rpc("revision", {})).revision).toBe(revision);
    expect(
      await edit(h, { kind: "setEnabled", id: "quick", enabled: false }),
    ).toMatchObject({ ok: false, code: "mirror-mode" });
    expect(await tree(h.dataDir)).toEqual(files);
  });

  it("invariant: after import and adopt every scope's cards, default, statuses and resolve verdicts equal the mirror's", async () => {
    const h = await host();
    const files = await tree(h.dataDir);
    const plan = await h.rpc("importPreview", null);
    const scopes = plan.scopes.map((s: Json) =>
      s.scope === "global" ? undefined : s.scope,
    );
    const mirror: Json = {};
    for (const scope of scopes)
      mirror[scope ?? "global"] = await reads(h, scope);
    expect((await importNow(h)).ok).toBe(true);
    expect(await adopt(h)).toMatchObject({ ok: true, mode: "authoritative" });
    for (const scope of scopes)
      expect(await reads(h, scope)).toEqual(mirror[scope ?? "global"]);
    const catalog = await h.rpc("catalog", null);
    expect(catalog.defaultPack).toBe("all");
    expect(catalog.packs.map((p: Json) => p.id)).toEqual([
      "all",
      "roles",
      "routing",
    ]);
    expect(catalog.packs.find((p: Json) => p.id === "routing").cards).toEqual([
      "astra",
    ]);
    // No project carries a pack: each reads the default pack, and the coordinator may still apply one once (D4/D6).
    for (const id of scopes.filter(Boolean))
      expect(catalog.projects[id]?.pack).toBeUndefined();
    // The hidden fork's body is carried and stays hidden.
    expect(catalog.projects.proj_forks10.hidden).toContain("terra");
    expect(catalog.projects.proj_forks10.forks.terra.profile.id).toBe("terra");
    expect((await h.rpc("effective", { projectId: "proj_forks10" })).pack).toBe(
      "all",
    );
    expect(await tree(h.dataDir)).toEqual(files);
  });

  it("an import without a global file creates no packs; project scopes keep their layers", async () => {
    const h = await host(scenarioFiles("no-global"));
    const before = await reads(h, "proj_layer");
    await importNow(h);
    await adopt(h);
    const catalog = await h.rpc("catalog", null);
    expect(catalog.defaultPack).toBeNull();
    expect(catalog.packs).toEqual([]);
    expect(await reads(h, "proj_layer")).toEqual(before);
    expect((await h.rpc("effective", {})).implicit).toBe(true);
  });
});

describe("adopt and release of authority (task 3.2)", () => {
  it("adopt refuses without an import, with other hashes, or after the files changed, and stays in mirror mode", async () => {
    const h = await host();
    expect(
      await h.rpc("adopt", { importFingerprint: "0".repeat(64) }, WPROJECTS),
    ).toMatchObject({ ok: false, code: "import-missing", mode: "mirror" });
    await importNow(h);
    expect(
      await h.rpc("adopt", { importFingerprint: "0".repeat(64) }, WPROJECTS),
    ).toMatchObject({ ok: false, code: "import-stale", mode: "mirror" });
    const { fingerprint } = (await h.rpc("importPreview", null)).imported;
    await writeFile(
      join(h.dataDir, "projects/proj_plain/profile-layer.json"),
      fileText({ version: 1, hidden: ["lead"], forks: {}, local: [] }),
    );
    expect(
      await h.rpc("adopt", { importFingerprint: fingerprint }, WPROJECTS),
    ).toMatchObject({ ok: false, code: "import-stale", mode: "mirror" });
    expect((await h.rpc("revision", {})).mode).toBe("mirror");
  });

  it("adopt is idempotent and only for WProjects; release is the owner's and keeps the catalog", async () => {
    const h = await host();
    await importNow(h);
    const { fingerprint } = (await h.rpc("importPreview", null)).imported;
    for (const options of [CLIENT, OTHER])
      expect(
        await h.rpc("adopt", { importFingerprint: fingerprint }, options),
      ).toMatchObject({ ok: false, code: "caller-refused", mode: "mirror" });
    const first = await adopt(h);
    const second = await adopt(h);
    expect(first).toMatchObject({ ok: true, mode: "authoritative" });
    expect(second.revision).toBe(first.revision);
    expect((await h.rpc("catalog", null)).adoptedInLoad).toBe(true);
    for (const options of [WPROJECTS, OTHER])
      expect(await h.rpc("releaseAuthority", null, options)).toMatchObject({
        ok: false,
        code: "caller-refused",
      });
    const released = await h.rpc("releaseAuthority", null);
    expect(released).toMatchObject({ ok: true, mode: "mirror" });
    expect(released.revision).toBeGreaterThan(first.revision);
    const catalog = await h.rpc("catalog", null);
    expect(catalog.cards.length).toBe(18);
    expect(catalog.adoptedInLoad).toBe(false);
  });

  it("the database survives a plugin reload: mode, catalog and a revision that never decreases", async () => {
    const h = await host();
    await importNow(h);
    await adopt(h);
    const edited = await edit(h, {
      kind: "setEnabled",
      id: "quick",
      enabled: false,
    });
    expect(edited.ok).toBe(true);
    const before = await h.rpc("catalog", null);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    const after: Json = await reloaded.harness.callRpc("catalog", null);
    expect(after.mode).toBe("authoritative");
    expect(after.cards).toEqual(before.cards);
    expect(after.revision).toBeGreaterThanOrEqual(edited.revision);
    expect(after.adoptedInLoad).toBe(false);
    const effective: Json = await reloaded.harness.callRpc("effective", {});
    expect(card(effective, "quick")).toMatchObject({
      enabled: false,
      status: "excluded",
    });
  });

  it("full path: cutover → Models edits → release → source edits → re-import with conflict choice and one-sided deletions → a clean second re-import", async () => {
    const files = importable();
    const h = await host(files);
    await importNow(h);
    await adopt(h);
    const original = (await h.rpc("catalog", null)).cards;
    const get = (id: string) => original.find((c: Json) => c.id === id);
    // Models edits after adoption.
    const ops = [
      { kind: "saveCard", card: { ...get("quick"), name: "Quick (Models)" } },
      {
        kind: "saveCard",
        card: { ...get("reviewer"), name: "Reviewer (Models)" },
      },
      { kind: "removeCard", id: "ghost" },
      { kind: "removeCard", id: "opencode" },
    ];
    for (const op of ops) expect((await edit(h, op)).ok).toBe(true);
    expect(
      await h.rpc(
        "fork",
        { projectId: "proj_plain", id: "builder" },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true });
    // Rollback: authority back to the files, which the previous WProjects build then edits.
    expect((await h.rpc("releaseAuthority", null)).mode).toBe("mirror");
    const global = structuredClone(files["profiles.json"]);
    const at = (id: string) => global.profiles.find((c: Json) => c.id === id);
    at("quick").name = "Quick (WProjects)";
    at("designer").name = "Designer (WProjects)";
    at("opencode").name = "OpenCode (WProjects)";
    global.profiles = global.profiles.filter((c: Json) => c.id !== "sol");
    await writeFile(join(h.dataDir, "profiles.json"), fileText(global));
    expect(card(await h.rpc("effective", {}), "quick").name).toBe(
      "Quick (WProjects)",
    );

    const plan = await h.rpc("importPreview", null);
    expect(plan.imported.sourceUnchanged).toBe(false);
    expect(plan.reimport).toMatchObject({ keptModels: 3, takenSource: 2 });
    expect(plan.reimport.conflicts.map((c: Json) => c.key)).toEqual([
      "global:card:quick",
      "global:card:opencode",
    ]);
    const deleted = plan.reimport.conflicts.find(
      (c: Json) => c.id === "opencode",
    );
    expect(deleted.models).toBeNull();
    expect(deleted.source.name).toBe("OpenCode (WProjects)");

    const unresolved = await importNow(h, { "global:card:quick": "models" });
    expect(unresolved).toMatchObject({
      ok: false,
      code: "conflicts-unresolved",
    });
    expect(unresolved.detail.conflicts).toEqual(["global:card:opencode"]);
    expect(
      (await h.rpc("catalog", null)).cards.map((c: Json) => c.id),
    ).not.toContain("opencode");

    const confirmed = await importNow(h, {
      "global:card:quick": "models",
      "global:card:opencode": "source",
    });
    expect(confirmed).toMatchObject({
      ok: true,
      keptModels: 3,
      takenSource: 2,
    });
    expect((await adopt(h)).mode).toBe("authoritative");
    const effective = await h.rpc("effective", {});
    expect(card(effective, "quick").name).toBe("Quick (Models)");
    expect(card(effective, "reviewer").name).toBe("Reviewer (Models)");
    expect(card(effective, "designer").name).toBe("Designer (WProjects)");
    expect(card(effective, "opencode").name).toBe("OpenCode (WProjects)");
    expect(card(effective, "sol")).toBeUndefined();
    expect(card(effective, "ghost")).toBeUndefined();
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "builder")
        .source,
    ).toBe("forked");

    const second = await h.rpc("importPreview", null);
    expect(second.imported.sourceUnchanged).toBe(true);
    expect(second.reimport.conflicts).toEqual([]);
    expect(second.reimport.takenSource).toBe(0);
    const again = await importNow(h);
    expect(again).toMatchObject({ ok: true, takenSource: 0 });
    expect(card(await h.rpc("effective", {}), "quick").name).toBe(
      "Quick (Models)",
    );
  });
});

describe("owner editor (task 3.3)", () => {
  async function adopted(files?: Record<string, Json>) {
    const h = await host(files);
    await importNow(h);
    await adopt(h);
    return h;
  }

  it("edits are the owner's: plugins and a missing caller are refused; a stale draft is refused and writes nothing", async () => {
    const h = await adopted();
    const op = { kind: "setEnabled", id: "quick", enabled: false };
    for (const options of [WPROJECTS, OTHER])
      expect(await edit(h, op, options)).toMatchObject({
        ok: false,
        code: "caller-refused",
      });
    const { service } = await scenarioService("aged");
    expect(
      await service.edit({ revision: 0, op: op as Json }, undefined),
    ).toMatchObject({ ok: false, code: "caller-refused" });
    const revision = (await h.rpc("revision", {})).revision;
    expect((await edit(h, op)).ok).toBe(true);
    const stale = await h.rpc("edit", {
      revision,
      op: { kind: "setEnabled", id: "lead", enabled: false },
    });
    expect(stale).toMatchObject({ ok: false, code: "revision-conflict" });
    expect(card(await h.rpc("effective", {}), "lead").enabled).toBe(true);
  });

  it("a global edit reaches every project where the card is Synced; a fork keeps its value and reports the change", async () => {
    const h = await adopted();
    const quick = card(await h.rpc("effective", {}), "quick");
    expect(
      await h.rpc("fork", { projectId: "proj_plain", id: "quick" }, WPROJECTS),
    ).toMatchObject({ ok: true });
    await edit(h, {
      kind: "saveCard",
      card: { ...strip(quick), name: "Quick 2" },
    });
    const plain = await h.rpc("effective", { projectId: "proj_plain" });
    expect(card(plain, "quick")).toMatchObject({
      name: quick.name,
      source: "forked",
      globalChanged: true,
    });
    expect(
      card(
        await h.rpc("effective", { projectId: "proj_defaultexplicit" }),
        "quick",
      ).name,
    ).toBe("Quick 2");
    expect(
      await h.rpc(
        "acknowledgeGlobalChange",
        { projectId: "proj_plain", id: "quick" },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true });
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "quick")
        .globalChanged,
    ).toBe(false);
    expect(
      await h.rpc(
        "revert",
        { projectId: "proj_plain", id: "quick" },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true });
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "quick"),
    ).toMatchObject({ name: "Quick 2", source: "synced" });
  });

  it("a Synced card is edited only by Fork or globally; hiding the default or a fallback target is refused", async () => {
    const h = await adopted();
    const lead = strip(card(await h.rpc("effective", {}), "lead"));
    expect(
      await edit(h, {
        kind: "saveCard",
        projectId: "proj_plain",
        card: { ...lead, name: "x" },
      }),
    ).toMatchObject({ ok: false, code: "fork-required" });
    expect(
      await edit(h, {
        kind: "hide",
        projectId: "proj_plain",
        id: "builder",
        hidden: true,
      }),
    ).toMatchObject({ ok: false, code: "in-use" });
    expect(
      await edit(h, {
        kind: "hide",
        projectId: "proj_plain",
        id: "lead",
        hidden: true,
      }),
    ).toMatchObject({ ok: false, code: "in-use" });
    expect(
      await edit(h, {
        kind: "hide",
        projectId: "proj_plain",
        id: "quick",
        hidden: true,
      }),
    ).toMatchObject({ ok: true });
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "quick"),
    ).toBeUndefined();
    expect(await edit(h, { kind: "setDefault", id: "planner" })).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(
      await edit(h, { kind: "saveCard", card: { ...lead, id: "Bad Id" } }),
    ).toMatchObject({ ok: false, code: "invalid" });
  });

  it("packs: a project selects a pack, new projects use the default pack with every card Synced, the coordinator sets a pack only when none is set", async () => {
    const h = await adopted();
    // An imported project has no pack of its own: the coordinator applies one once, then never again.
    const apply = () =>
      h.rpc("applyPack", { projectId: "proj_plain", pack: "roles" }, WPROJECTS);
    expect(await apply()).toMatchObject({ ok: true });
    expect((await h.rpc("effective", { projectId: "proj_plain" })).pack).toBe(
      "roles",
    );
    expect(await apply()).toMatchObject({
      ok: false,
      code: "pack-already-set",
    });
    expect(
      await h.rpc(
        "applyPack",
        { projectId: "proj_new1", pack: "routing" },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true });
    const routing = await h.rpc("effective", { projectId: "proj_new1" });
    expect(routing).toMatchObject({ pack: "routing", default: "astra" });
    const fresh = await h.rpc("effective", { projectId: "proj_new2" });
    expect(fresh.pack).toBe("all");
    expect(fresh.cards.every((c: Json) => c.source === "synced")).toBe(true);
    expect(
      await edit(h, {
        kind: "selectPack",
        projectId: "proj_plain",
        pack: "roles",
      }),
    ).toMatchObject({ ok: true });
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "astra"),
    ).toBeUndefined();
    expect(
      (
        await h.rpc("effective", { projectId: "proj_plain", pack: "routing" })
      ).cards.map((c: Json) => c.id),
    ).toEqual(["astra"]);
    await expect(h.rpc("effective", { pack: "nope" })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(
      await edit(h, {
        kind: "savePack",
        pack: {
          id: "tiny",
          name: "Tiny",
          description: "",
          cards: ["lead", "missing"],
          default: "lead",
        },
      }),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(await edit(h, { kind: "removePack", id: "all" })).toMatchObject({
      ok: false,
      code: "in-use",
    });
  });

  it("promote: the request writes nothing; the confirmed apply is bound to both hashes; a changed global card is a conflict", async () => {
    const h = await adopted();
    await h.rpc("fork", { projectId: "proj_plain", id: "quick" }, WPROJECTS);
    const fork = strip(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "quick"),
    );
    await edit(h, {
      kind: "saveCard",
      projectId: "proj_plain",
      card: { ...fork, name: "Quick (project)" },
    });
    const revision = (await h.rpc("revision", {})).revision;
    const asked = await h.rpc(
      "promoteRequest",
      { projectId: "proj_plain", id: "quick" },
      WPROJECTS,
    );
    expect(asked.proposal).toMatchObject({
      outcome: "needs-confirmation",
      diff: ["name"],
    });
    expect((await h.rpc("revision", {})).revision).toBe(revision);
    expect(
      await h.rpc(
        "promoteRequest",
        { projectId: "proj_plain", id: "quick" },
        CLIENT,
      ),
    ).toMatchObject({ ok: false, code: "caller-refused" });
    const { globalHash, forkHash } = asked.proposal;
    expect(
      await h.rpc(
        "promoteRequest",
        {
          projectId: "proj_plain",
          id: "quick",
          confirmation: {
            globalHash,
            forkHash: "0".repeat(64),
            interactionId: "i1",
          },
        },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: false, code: "stale" });
    expect(
      await h.rpc(
        "promoteRequest",
        {
          projectId: "proj_plain",
          id: "quick",
          confirmation: { globalHash, forkHash, interactionId: "i2" },
        },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true, promoted: true });
    expect(card(await h.rpc("effective", {}), "quick").name).toBe(
      "Quick (project)",
    );
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "quick")
        .source,
    ).toBe("synced");
    const audit = JSON.parse(
      (await h.harness.runCli(["export", "--json"])).stdout,
    ).audit;
    expect(audit[0]).toMatchObject({
      action: "promote",
      body: { interactionId: "i2", globalHash, forkHash, responder: "unknown" },
    });

    // Conflict: the global card changes after the fork.
    await h.rpc("fork", { projectId: "proj_plain", id: "lead" }, WPROJECTS);
    const lead = strip(card(await h.rpc("effective", {}), "lead"));
    await edit(h, { kind: "saveCard", card: { ...lead, name: "Lead 2" } });
    const conflict = await h.rpc(
      "promoteRequest",
      { projectId: "proj_plain", id: "lead" },
      WPROJECTS,
    );
    expect(conflict.proposal.outcome).toBe("conflict");
    const applied = await h.rpc(
      "promoteRequest",
      {
        projectId: "proj_plain",
        id: "lead",
        confirmation: {
          globalHash: conflict.proposal.globalHash,
          forkHash: conflict.proposal.forkHash,
          interactionId: "i3",
        },
      },
      WPROJECTS,
    );
    expect(applied).toMatchObject({ ok: false, code: "conflict" });
    expect(applied.detail.global.name).toBe("Lead 2");
    expect(card(await h.rpc("effective", {}), "lead").name).toBe("Lead 2");
  });

  it("templates on an empty catalog set the catch-all default; edited cards need merge or replace; reset", async () => {
    const h = await adopted(scenarioFiles("no-global"));
    expect(
      await edit(h, { kind: "applyTemplate", template: "default" }),
    ).toMatchObject({ ok: true });
    let catalog = await h.rpc("catalog", null);
    expect(catalog.defaultPack).toBe("default");
    expect((await h.rpc("effective", {})).default).toBe("general");
    const general = catalog.cards.find((c: Json) => c.id === "general");
    await edit(h, { kind: "saveCard", card: { ...general, name: "Mine" } });
    expect(
      await edit(h, { kind: "applyTemplate", template: "low-cost" }),
    ).toMatchObject({
      ok: false,
      code: "template-conflict",
      detail: { cards: ["general"] },
    });
    await edit(h, {
      kind: "applyTemplate",
      template: "low-cost",
      mode: "merge",
    });
    catalog = await h.rpc("catalog", null);
    expect(catalog.cards.find((c: Json) => c.id === "general").name).toBe(
      "Mine",
    );
    expect(catalog.packs.map((p: Json) => p.id)).toEqual([
      "default",
      "low-cost",
    ]);
    // Project reset returns to all-Synced and keeps the pack; global reset leaves projects alone.
    const layer = catalog.projects.proj_layer;
    expect(layer.local.length).toBeGreaterThan(0);
    await edit(h, { kind: "reset", projectId: "proj_layer" });
    catalog = await h.rpc("catalog", null);
    expect(catalog.projects.proj_layer).toEqual({
      hidden: [],
      forks: {},
      local: [],
    });
    const plainScope = (await h.rpc("catalog", null)).projects;
    await edit(h, { kind: "reset" });
    catalog = await h.rpc("catalog", null);
    expect(catalog.cards).toEqual([]);
    expect(catalog.projects).toEqual(plainScope);
  });

  it("limits: at most 64 cards", async () => {
    const h = await adopted();
    const base = strip(card(await h.rpc("effective", {}), "lead"));
    let last: Json;
    for (let i = 0; i < 46; i++)
      last = await edit(h, {
        kind: "saveCard",
        card: { ...base, id: `extra-${i}` },
      });
    expect(last.ok).toBe(true);
    expect((await h.rpc("catalog", null)).cards.length).toBe(64);
    expect(
      await edit(h, {
        kind: "saveCard",
        card: { ...base, id: "one-too-many" },
      }),
    ).toMatchObject({ ok: false, code: "invalid" });
  });
  it("limits: at most 16 packs", async () => {
    const h = await adopted();
    const existing = (await h.rpc("catalog", null)).packs.length;
    let last: Json;
    for (let i = existing; i < 16; i++)
      last = await edit(h, {
        kind: "savePack",
        pack: {
          id: `pack-${i}`,
          name: `Pack ${i}`,
          description: "",
          cards: ["lead"],
          default: "lead",
        },
      });
    expect(last).toMatchObject({ ok: true });
    expect((await h.rpc("catalog", null)).packs.length).toBe(16);
    // savePack appends the pack in memory and the final check refuses it: the store keeps every row and the revision.
    const full = await h.rpc("catalog", null);
    const refused = await edit(h, {
      kind: "savePack",
      pack: {
        id: "one-too-many",
        name: "One too many",
        description: "",
        cards: ["lead"],
        default: "lead",
      },
    });
    expect(refused).toMatchObject({ ok: false, code: "invalid" });
    expect(refused.reason).toMatch(/at most 16 packs/);
    expect(await h.rpc("catalog", null)).toEqual(full);
  });

  it("a multi-row edit is one transaction: all rows at one revision, or nothing on a refusal", async () => {
    const h = await adopted();
    const before = await h.rpc("catalog", null);
    const holders = before.packs.filter((p: Json) => p.cards.includes("quick"));
    expect(holders.length).toBeGreaterThan(1);
    const removed = await edit(h, { kind: "removeCard", id: "quick" });
    expect(removed).toMatchObject({ ok: true, revision: before.revision + 1 });
    const after = await h.rpc("catalog", null);
    expect(after.cards.some((c: Json) => c.id === "quick")).toBe(false);
    for (const p of after.packs) expect(p.cards).not.toContain("quick");
    // A refused edit keeps every row and the revision.
    const refused = await edit(h, {
      kind: "removeCard",
      id: after.packs.find((p: Json) => p.default)!.default,
    });
    expect(refused).toMatchObject({ ok: false, code: "in-use" });
    expect(await h.rpc("catalog", null)).toEqual(after);
  });

  it("migrations are append-only: the shipped statements keep their text and order", () => {
    expect(MIGRATIONS.slice(0, 5)).toEqual([
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
      "CREATE TABLE cards (id TEXT PRIMARY KEY, position INTEGER NOT NULL, body TEXT NOT NULL) STRICT",
      "CREATE TABLE packs (id TEXT PRIMARY KEY, position INTEGER NOT NULL, body TEXT NOT NULL) STRICT",
      "CREATE TABLE project_scopes (project_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT",
      "CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT NOT NULL, action TEXT NOT NULL, body TEXT NOT NULL) STRICT",
    ]);
  });
});

describe("cli bb models: owner operations with native confirmation", () => {
  it("import --confirm asks the owner natively; a cancel writes nothing; without a thread it is refused", async () => {
    const h = await host();
    const fingerprint = (await h.rpc("importPreview", null)).fingerprint;
    const outside = await h.harness.runCli([
      "import",
      "--confirm",
      fingerprint,
    ]);
    expect(outside.exitCode).toBe(2);
    const cancelled = await cliConfirmed(
      h,
      ["import", "--confirm", fingerprint],
      "cancel",
    );
    expect(cancelled.result.exitCode).toBe(1);
    expect((await h.rpc("catalog", null)).imported).toBeUndefined();
    const { result, pending } = await cliConfirmed(h, [
      "import",
      "--confirm",
      fingerprint,
      "--json",
    ]);
    expect(pending).toMatchObject({
      threadId: "thr_owner",
      rendererId: "confirm-change",
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, fingerprint });
    const audit = (await h.harness.runCli(["export", "--json"])).stdout;
    const actions = JSON.parse(audit).audit.map((a: Json) => [
      a.action,
      a.body.outcome,
    ]);
    expect(actions).toEqual([
      ["import", "confirmed"],
      ["import", "cancelled"],
    ]);
    const dry = await h.harness.runCli(["import", "--dry-run"]);
    expect(dry.stdout).toContain("Source unchanged.");
    expect(dry.stdout).toContain("hidden forks carried: terra");
  });

  it("edits: refused in mirror mode; a global edit needs the confirmation; a project edit outside a thread applies directly", async () => {
    const h = await host();
    const mirror = await h.harness.runCli(["disable", "quick", "--global"]);
    expect(mirror.exitCode).toBe(1);
    expect(mirror.stderr + mirror.stdout).toContain("mirror-mode");
    await importNow(h);
    await adopt(h);
    expect(
      (await h.harness.runCli(["disable", "quick", "--global"])).exitCode,
    ).toBe(2);
    const { result } = await cliConfirmed(h, ["disable", "quick", "--global"]);
    expect(result.exitCode).toBe(0);
    expect(card(await h.rpc("effective", {}), "quick").enabled).toBe(false);
    const fork = await h.harness.runCli([
      "fork",
      "lead",
      "--project",
      "proj_plain",
    ]);
    expect(fork.exitCode).toBe(0);
    expect(
      card(await h.rpc("effective", { projectId: "proj_plain" }), "lead")
        .source,
    ).toBe("forked");
    const synced = await h.harness.runCli([
      "disable",
      "builder",
      "--project",
      "proj_plain",
    ]);
    expect(synced.exitCode).toBe(1);
    expect(synced.stderr + synced.stdout).toContain("fork-required");
  });

  it("authority --release warns when WProjects adopted in this load, and returns to mirror mode", async () => {
    const h = await host();
    await importNow(h);
    await adopt(h);
    const { result, pending } = await cliConfirmed(h, [
      "authority",
      "--release",
    ]);
    expect(result.exitCode).toBe(0);
    expect((pending.payload as Json).warning).toContain(
      "managed spawns will refuse",
    );
    expect((await h.rpc("revision", {})).mode).toBe("mirror");
  });
});

/** A card as the editor takes it: the effective view without its status fields. */
function strip(c: Json): Json {
  const {
    source: _s,
    globalChanged: _g,
    status: _st,
    code: _c,
    reason: _r,
    transient: _t,
    suggestion: _su,
    effortUnverified: _e,
    ...rest
  } = c;
  return rest;
}

describe("S3a review fixes", () => {
  async function adopted(files?: Record<string, Json>) {
    const h = await host(files);
    await importNow(h);
    await adopt(h);
    return h;
  }
  /** Release authority, then let the previous WProjects build edit `profiles.json`. */
  async function releaseAndEdit(
    h: Host,
    files: Record<string, Json>,
    change: (global: Json) => void,
  ) {
    expect((await h.rpc("releaseAuthority", null)).mode).toBe("mirror");
    const global = structuredClone(files["profiles.json"]);
    change(global);
    await writeFile(join(h.dataDir, "profiles.json"), fileText(global));
  }

  it("the import fingerprint ignores a new project directory without profile files; the revision digest does not", async () => {
    const h = await host();
    await importNow(h);
    const before = await h.rpc("importPreview", null);
    const revision = (await h.rpc("revision", {})).revision;
    await mkdir(join(h.dataDir, "projects", "proj_new"), { recursive: true });
    const after = await h.rpc("importPreview", null);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(after.imported.sourceUnchanged).toBe(true);
    // The mirror digest still covers every directory, so the revision moves on the next read.
    expect((await h.rpc("revision", {})).revision).toBeGreaterThan(revision);
    expect(
      await h.rpc(
        "adopt",
        { importFingerprint: before.fingerprint },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true, mode: "authoritative" });
    // A project file that appears does change the fingerprint.
    const g = await host();
    await importNow(g);
    const fingerprint = (await g.rpc("importPreview", null)).fingerprint;
    await mkdir(join(g.dataDir, "projects", "proj_new"), { recursive: true });
    await writeFile(
      join(g.dataDir, "projects", "proj_new", "profile-layer.json"),
      fileText({ version: 1, hidden: [], forks: {}, local: [] }),
    );
    expect(
      await g.rpc("adopt", { importFingerprint: fingerprint }, WPROJECTS),
    ).toMatchObject({ ok: false, code: "import-stale", mode: "mirror" });
  });

  it("a release sticks: adopt is refused with import-released until a new confirmed import", async () => {
    const h = await adopted();
    expect((await h.rpc("releaseAuthority", null)).mode).toBe("mirror");
    const plan = await h.rpc("importPreview", null);
    expect(plan.imported).toMatchObject({
      sourceUnchanged: true,
      released: true,
    });
    for (let i = 0; i < 2; i++)
      expect(await adopt(h)).toMatchObject({
        ok: false,
        code: "import-released",
        mode: "mirror",
      });
    expect((await importNow(h)).ok).toBe(true);
    expect(
      (await h.rpc("importPreview", null)).imported.released,
    ).toBeUndefined();
    expect(await adopt(h)).toMatchObject({ ok: true, mode: "authoritative" });
  });

  it("removing a card another card falls back to, or a pack default, is refused globally and in a project", async () => {
    const h = await adopted();
    const before = await h.rpc("catalog", null);
    const lead = await edit(h, { kind: "removeCard", id: "lead" });
    expect(lead).toMatchObject({ ok: false, code: "in-use" });
    expect(lead.detail.usedBy).toEqual(
      expect.arrayContaining(["the fallback of builder (global)"]),
    );
    // google is only the fallback of a project-local card.
    expect(await edit(h, { kind: "removeCard", id: "google" })).toMatchObject({
      ok: false,
      code: "in-use",
      reason: expect.stringContaining("chain (proj_legacyorder)"),
    });
    expect(await edit(h, { kind: "removeCard", id: "astra" })).toMatchObject({
      ok: false,
      code: "in-use",
      reason: expect.stringContaining("the default of"),
    });
    expect(await h.rpc("catalog", null)).toEqual(before);
    expect(await edit(h, { kind: "removeCard", id: "ghost" })).toMatchObject({
      ok: true,
    });
    // Project-local: a local card that another local card falls back to.
    const base = strip(card(await h.rpc("effective", {}), "lead"));
    const save = (c: Json) =>
      edit(h, { kind: "saveCard", projectId: "proj_plain", card: c });
    expect(
      await save({ ...base, id: "local-target", fallback: [] }),
    ).toMatchObject({ ok: true });
    expect(
      await save({ ...base, id: "local-user", fallback: ["local-target"] }),
    ).toMatchObject({ ok: true });
    expect(
      await edit(h, {
        kind: "removeCard",
        projectId: "proj_plain",
        id: "local-target",
      }),
    ).toMatchObject({ ok: false, code: "in-use" });
    expect(
      await edit(h, {
        kind: "removeCard",
        projectId: "proj_plain",
        id: "local-user",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await edit(h, {
        kind: "removeCard",
        projectId: "proj_plain",
        id: "local-target",
      }),
    ).toMatchObject({ ok: true });
  });

  it("a global removal checks every stored pack, not only the selected ones; an unreferenced removal still works", async () => {
    const h = await adopted();
    const base = strip(card(await h.rpc("effective", {}), "lead"));
    for (const c of [
      { ...base, id: "x-target", fallback: [] },
      { ...base, id: "x-user", fallback: ["x-target"] },
    ])
      expect(await edit(h, { kind: "saveCard", card: c })).toMatchObject({
        ok: true,
      });
    // The default pack holds neither card and no project selects all: x-user is in no selected pack.
    expect(
      await edit(h, {
        kind: "savePack",
        pack: {
          id: "safe",
          name: "Safe",
          description: "",
          cards: ["lead"],
          default: "lead",
        },
      }),
    ).toMatchObject({ ok: true });
    expect(await edit(h, { kind: "selectPack", pack: "safe" })).toMatchObject({
      ok: true,
    });
    expect(
      (await h.rpc("effective", { projectId: "proj_plain" })).cards.map(
        (c: Json) => c.id,
      ),
    ).toEqual(["lead"]);
    const before = await h.rpc("catalog", null);
    const refused = await edit(h, { kind: "removeCard", id: "x-target" });
    expect(refused).toMatchObject({ ok: false, code: "in-use" });
    expect(refused.detail.usedBy).toEqual(["the fallback of x-user (global)"]);
    expect(await h.rpc("catalog", null)).toEqual(before);
    expect(await edit(h, { kind: "removeCard", id: "x-user" })).toMatchObject({
      ok: true,
    });
    expect(await edit(h, { kind: "removeCard", id: "x-target" })).toMatchObject(
      { ok: true },
    );
    // Selecting all afterwards resolves every remaining fallback.
    expect(await edit(h, { kind: "selectPack", pack: "all" })).toMatchObject({
      ok: true,
    });
  });

  it("a WProjects default that is not one of its profiles blocks the dry run and confirm (invalid), on first import and re-import", async () => {
    const reason =
      "The WProjects default nope is not one of its profiles. Fix the default in Project settings → Profiles, then import.";
    const broken = importable();
    const g = structuredClone(broken["profiles.json"]);
    g.default = "nope";
    broken["profiles.json"] = g;
    const first = await host(broken);
    expect((await first.rpc("importPreview", null)).blocked).toEqual({
      code: "invalid",
      reason,
    });
    expect(await importNow(first)).toMatchObject({
      ok: false,
      code: "invalid",
      reason: `${reason} Nothing was written.`,
    });
    const after = await first.rpc("importPreview", null);
    expect(after.imported).toBeUndefined();
    expect((await first.rpc("catalog", null)).cards).toEqual([]);
    // Re-import: the same refusal, and the stored catalog stays.
    const files = importable();
    const h = await adopted(files);
    expect((await h.rpc("importPreview", null)).blocked).toBeUndefined();
    await releaseAndEdit(h, files, (global) => {
      global.default = "nope";
    });
    expect((await h.rpc("importPreview", null)).blocked).toEqual({
      code: "invalid",
      reason,
    });
    const before = await h.rpc("catalog", null);
    expect(await importNow(h)).toMatchObject({ ok: false, code: "invalid" });
    expect(await h.rpc("catalog", null)).toEqual(before);
  });

  it("re-import: a source-side delete of a pack default is a problem the dry run lists and confirm refuses until Keep Models", async () => {
    const files = importable();
    const h = await adopted(files);
    await releaseAndEdit(h, files, (g) => {
      g.profiles = g.profiles.filter((c: Json) => c.id !== "astra");
    });
    const plan = await h.rpc("importPreview", null);
    expect(plan.reimport.conflicts).toEqual([]);
    expect(plan.reimport.problems).toEqual([
      expect.objectContaining({
        ref: "pack-default:routing:astra",
        code: "pack-default",
        keys: ["global:card:astra"],
        need: 1,
      }),
    ]);
    const before = await h.rpc("catalog", null);
    const refused = await importNow(h);
    expect(refused).toMatchObject({ ok: false, code: "conflicts-unresolved" });
    expect(refused.reason).toMatch(/Keep Models for global:card:astra/);
    expect(refused.detail.problems.map((p: Json) => p.ref)).toEqual([
      "pack-default:routing:astra",
    ]);
    expect(await h.rpc("catalog", null)).toEqual(before);
    // The dry run for the owner's choice is the check confirm runs: the problem is gone and the row is counted kept.
    const keep = { "global:card:astra": "models" };
    expect(
      (await h.rpc("importPreview", { choices: keep })).reimport,
    ).toMatchObject({
      keptModels: 1,
      takenSource: 0,
      keptSource: ["global:card:astra"],
      problems: [],
    });
    // The source-side delete was kept out by the owner's choice: counted kept, not taken.
    expect(await importNow(h, keep)).toMatchObject({
      ok: true,
      keptModels: 1,
      takenSource: 0,
    });
    const after = await h.rpc("catalog", null);
    expect(after.cards.some((c: Json) => c.id === "astra")).toBe(true);
    expect(after.packs.find((p: Json) => p.id === "routing")).toMatchObject({
      cards: ["astra"],
      default: "astra",
    });
  });

  it("a project-local removal checks the project's stored forks, also one outside its selected pack", async () => {
    const h = await adopted();
    const at = { projectId: "proj_plain" };
    const base = strip(card(await h.rpc("effective", {}), "lead"));
    expect(
      await edit(h, {
        kind: "saveCard",
        ...at,
        card: { ...base, id: "mylocal", fallback: [] },
      }),
    ).toMatchObject({ ok: true });
    expect(await edit(h, { kind: "fork", ...at, id: "astra" })).toMatchObject({
      ok: true,
    });
    const astra = strip(card(await h.rpc("effective", at), "astra"));
    expect(
      await edit(h, {
        kind: "saveCard",
        ...at,
        card: { ...astra, fallback: ["mylocal"] },
      }),
    ).toMatchObject({ ok: true });
    // Pack roles holds no astra: the fork is stored but not in the project's view.
    expect(
      await edit(h, { kind: "selectPack", ...at, pack: "roles" }),
    ).toMatchObject({ ok: true });
    expect(card(await h.rpc("effective", at), "astra")).toBeUndefined();
    const before = await h.rpc("catalog", null);
    const refused = await edit(h, { kind: "removeCard", ...at, id: "mylocal" });
    expect(refused).toMatchObject({ ok: false, code: "in-use" });
    expect(refused.detail.usedBy).toEqual([
      "the fallback of astra (proj_plain)",
    ]);
    expect(await h.rpc("catalog", null)).toEqual(before);
  });

  it("cli import --dry-run --take-source shows the chosen side on a conflict; a key that is no choosable row exits 2", async () => {
    const files = importable();
    const h = await adopted(files);
    const quick = strip(card(await h.rpc("effective", {}), "quick"));
    expect(
      await edit(h, {
        kind: "saveCard",
        card: { ...quick, name: "Quick (Models)" },
      }),
    ).toMatchObject({ ok: true });
    await releaseAndEdit(h, files, (g) => {
      g.profiles.find((c: Json) => c.id === "quick").name = "Quick (WProjects)";
    });
    const plain = await h.harness.runCli(["import", "--dry-run"]);
    expect(plain.stdout).toContain(
      "conflict global:card:quick: choose --keep-models global:card:quick or --take-source global:card:quick",
    );
    const take = await h.harness.runCli([
      "import",
      "--dry-run",
      "--take-source",
      "global:card:quick",
    ]);
    expect(take.exitCode).toBe(0);
    expect(take.stdout).toContain(
      "conflict global:card:quick: chosen Take WProjects",
    );
    expect(take.stdout).not.toContain("choose --keep-models");
    const keep = await h.harness.runCli([
      "import",
      "--dry-run",
      "--keep-models",
      "global:card:quick",
    ]);
    expect(keep.stdout).toContain(
      "conflict global:card:quick: chosen Keep Models",
    );
    const unknown = await h.harness.runCli([
      "import",
      "--dry-run",
      "--take-source",
      "global:card:quick,global:card:nope",
    ]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr + unknown.stdout).toContain("global:card:nope");
    expect(unknown.stderr + unknown.stdout).not.toContain("global:card:quick,");
    // An unchanged row is no choice either, and confirm refuses it before asking the owner.
    const pending = h.harness.pendingInteractions.length;
    const { fingerprint } = await h.rpc("importPreview", null);
    const unchanged = await h.harness.runCli(
      ["import", "--confirm", fingerprint, "--keep-models", "global:card:lead"],
      THREAD,
    );
    expect(unchanged.exitCode).toBe(2);
    expect(h.harness.pendingInteractions.length).toBe(pending);
    const { result } = await cliConfirmed(h, [
      "import",
      "--confirm",
      fingerprint,
      "--take-source",
      "global:card:quick",
    ]);
    expect(result.exitCode).toBe(0);
    expect(card(await h.rpc("catalog", null), "quick").name).toBe(
      "Quick (WProjects)",
    );
  });

  it("cli import: the dry run and the confirmation show the plan for the given choices; kept rows are counted kept", async () => {
    const files = importable();
    const h = await adopted(files);
    await releaseAndEdit(h, files, (g) => {
      g.profiles = g.profiles.filter((c: Json) => c.id !== "astra");
    });
    const plain = await h.harness.runCli(["import", "--dry-run"]);
    expect(plain.stdout).toContain("would break pack-default:routing:astra");
    const dry = await h.harness.runCli([
      "import",
      "--dry-run",
      "--keep-models",
      "global:card:astra",
    ]);
    expect(dry.stdout).not.toContain("would break");
    expect(dry.stdout).toContain(
      "1 kept from Models · 0 taken from WProjects · 0 changed in both",
    );
    expect(dry.stdout).toContain("kept as Models has them: global:card:astra");
    const { fingerprint } = await h.rpc("importPreview", null);
    const { result, pending } = await cliConfirmed(h, [
      "import",
      "--confirm",
      fingerprint,
      "--keep-models",
      "global:card:astra",
      "--json",
    ]);
    expect(pending.payload).toMatchObject({
      keptModels: 1,
      takenSource: 0,
      keptSource: ["global:card:astra"],
      problems: [],
    });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      keptModels: 1,
      takenSource: 0,
    });
    const audit = JSON.parse(
      (await h.harness.runCli(["export", "--json"])).stdout,
    ).audit.find(
      (a: Json) =>
        a.action === "import" && a.body.choices?.["global:card:astra"],
    );
    expect(audit.body).toMatchObject({ keptModels: 1, takenSource: 0 });
  });

  it("re-import: a source-side delete of a card a Models edit falls back to is a problem", async () => {
    const files = importable();
    const h = await adopted(files);
    const builder = strip(card(await h.rpc("effective", {}), "builder"));
    expect(
      await edit(h, {
        kind: "saveCard",
        card: { ...builder, fallback: [...builder.fallback, "designer"] },
      }),
    ).toMatchObject({ ok: true });
    await releaseAndEdit(h, files, (g) => {
      g.profiles = g.profiles.filter((c: Json) => c.id !== "designer");
    });
    const problems = (await h.rpc("importPreview", null)).reimport.problems;
    expect(problems).toEqual([
      expect.objectContaining({
        ref: "fallback:global:builder:designer",
        keys: ["global:card:designer"],
        need: 1,
      }),
    ]);
    expect(await importNow(h)).toMatchObject({
      ok: false,
      code: "conflicts-unresolved",
    });
    expect((await importNow(h, { "global:card:designer": "models" })).ok).toBe(
      true,
    );
  });

  it("re-import: more than 64 cards is a problem; Keep Models for the excess of the added cards resolves it", async () => {
    // WProjects reads at most 20 cards per scope, so the source adds one card (19) and Models holds 64.
    const files = importable();
    for (const path of Object.keys(files))
      if (path.startsWith("projects/proj_legacyorder/")) delete files[path];
    const h = await adopted(files);
    const base = strip(card(await h.rpc("effective", {}), "lead"));
    for (let i = 0; i < 46; i++)
      expect(
        (await edit(h, { kind: "saveCard", card: { ...base, id: `m-${i}` } }))
          .ok,
      ).toBe(true);
    const added = Array.from({ length: 1 }, (_, i) => `w-${i}`);
    await releaseAndEdit(h, files, (g) => {
      for (const id of added) g.profiles.push({ ...base, id });
    });
    const [problem] = (await h.rpc("importPreview", null)).reimport.problems;
    expect(problem).toMatchObject({
      code: "card-limit",
      need: 1,
      keys: added.map((id) => `global:card:${id}`),
    });
    const keep = (n: number) =>
      Object.fromEntries(
        added.slice(0, n).map((id) => [`global:card:${id}`, "models"]),
      );
    expect(await importNow(h, keep(0))).toMatchObject({
      ok: false,
      code: "conflicts-unresolved",
    });
    expect((await h.rpc("catalog", null)).cards.length).toBe(64);
    expect((await importNow(h, keep(1))).ok).toBe(true);
    expect((await h.rpc("catalog", null)).cards.length).toBe(64);
  });

  it("bb models packs reads the stored packs and default pack after cutover", async () => {
    const h = await adopted();
    expect(
      await h.rpc(
        "applyPack",
        { projectId: "proj_plain", pack: "routing" },
        WPROJECTS,
      ),
    ).toMatchObject({ ok: true });
    const out = await h.harness.runCli([
      "packs",
      "--project",
      "proj_plain",
      "--json",
    ]);
    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout);
    expect(body).toMatchObject({
      mode: "authoritative",
      defaultPack: "all",
      pack: "routing",
    });
    expect(body.packs.map((p: Json) => p.id)).toEqual([
      "all",
      "roles",
      "routing",
    ]);
    const text = await h.harness.runCli(["packs", "--project", "proj_plain"]);
    expect(text.stdout).toContain("all (default pack):");
    expect(text.stdout).toContain("routing (this scope): astra");
  });

  it("a missing caller is refused on adopt and on every coordinator mutation", async () => {
    const h = await host();
    await importNow(h);
    const { fingerprint } = await h.rpc("importPreview", null);
    expect(
      await h.rpc("adopt", { importFingerprint: fingerprint }, {}),
    ).toMatchObject({ ok: false, code: "caller-refused", mode: "mirror" });
    await adopt(h);
    const calls: [string, Json][] = [
      ["fork", { projectId: "proj_plain", id: "lead" }],
      ["revert", { projectId: "proj_plain", id: "lead" }],
      ["applyPack", { projectId: "proj_plain", pack: "roles" }],
      ["acknowledgeGlobalChange", { projectId: "proj_plain", id: "lead" }],
    ];
    const before = await h.rpc("catalog", null);
    for (const [method, input] of calls)
      for (const options of [{}, CLIENT])
        expect(await h.rpc(method, input, options)).toMatchObject({
          ok: false,
          code: "caller-refused",
        });
    expect(await h.rpc("catalog", null)).toEqual(before);
  });

  it("templates equal WProjects' presets until task 3.9 moves them", async () => {
    const presets = join(__dirname, "../../wprojects/src/server/presets");
    for (const name of ["claude", "default", "gpt", "low-cost"])
      expect(
        await readFile(
          join(__dirname, "../src/templates", `${name}.json`),
          "utf8",
        ),
      ).toBe(await readFile(join(presets, `${name}.json`), "utf8"));
  });
});
