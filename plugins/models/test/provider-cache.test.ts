// Provider discovery and the cache policy (task 1.2, design D2), including the WProjects review m7 race class.
import { describe, expect, it } from "vitest";
import {
  GLOBAL,
  ProviderCache,
  type ProviderSource,
} from "../src/provider-cache";
import type { ModelsResult, ProviderRow } from "../src/provider-entry";
import {
  countingSource,
  fixtures,
  modelsFixture,
  scenarioService,
  type Json,
} from "./fixtures";

const rows: ProviderRow[] = fixtures.providers.list;
const modelsOf = (id: string, projectId?: string): ModelsResult =>
  structuredClone(modelsFixture(fixtures.providers, id, projectId));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("provider discovery", () => {
  it("maps the six daily provider shapes (plus one unavailable) to explicit states", async () => {
    const { service } = await scenarioService("aged");
    const result = await service.effective({
      projectId: "proj_forks10",
      fresh: true,
    });
    const p = Object.fromEntries(result.providers.map((x) => [x.id, x]));
    expect(Object.keys(p).sort()).toEqual([
      "acp-assistant",
      "acp-google-pool",
      "acp-mwapi",
      "acp-opencode",
      "claude-code",
      "codex",
      "gemini",
    ]);
    expect(p.codex).toMatchObject({
      state: "ready",
      family: "codex",
      permissionEnforcement: "host",
      modelCatalogScope: "host",
      reasoningLevels: ["low", "medium", "high", "xhigh"],
      serviceTiers: [
        { id: "default", label: "Default" },
        { id: "fast", label: "Fast" },
      ],
    });
    // The host ceiling `auto` clamps the offered modes.
    expect(p["claude-code"]!.permissionModes).toEqual(["accept-edits", "auto"]);
    expect(
      p["claude-code"]!.models.find((m) => m.model === "claude-opus-5-5")!
        .label,
    ).toBe("Opus 5.5");
    // ACP: agent-enforced permissions; a selected-only model counts as listed with `unknown` discovery.
    expect(p["acp-assistant"]).toMatchObject({
      state: "ready",
      permissionEnforcement: "agent",
      family: "acp",
    });
    expect(
      p["acp-assistant"]!.models.find(
        (m) => m.model === "custom:bb-pool:claude-sonnet-5-5",
      ),
    ).toMatchObject({
      reasoningDiscovery: "unknown",
      efforts: [],
    });
    // A failed model read: its code and one line of at most 200 characters.
    expect(p["acp-mwapi"]!.state).toBe("models-failed");
    expect(p["acp-mwapi"]!.loadError!.code).toBe("failed");
    expect(p["acp-mwapi"]!.loadError!.message).toHaveLength(200);
    expect(p["acp-mwapi"]!.loadError!.message).not.toMatch(/\n/);
    // Two workspace-scoped providers, read for this project: one ready, one whose read threw.
    expect(p["acp-opencode"]).toMatchObject({
      state: "ready",
      modelCatalogScope: "workspace",
    });
    expect(p["acp-opencode"]!.models.map((m) => m.model)).toEqual([
      "opencode/big-pickle",
    ]);
    expect(p["acp-google-pool"]).toMatchObject({
      state: "models-failed",
      loadError: { code: "failed", message: "provider model read failed" },
    });
    expect(p.gemini).toMatchObject({
      state: "unavailable",
      models: [],
      permissionModes: [],
    });
    for (const x of result.providers)
      expect(Date.parse(x.readAt)).not.toBeNaN();
  });

  it("reads workspace-scoped providers per project and host-scoped ones without a project", async () => {
    const { service, calls } = await scenarioService("aged");
    await service.effective({ projectId: "proj_legacyorder", fresh: true });
    await service.effective({ fresh: true });
    expect(calls.models).toContainEqual(["acp-opencode", "proj_legacyorder"]);
    expect(calls.models).toContainEqual(["acp-opencode", undefined]);
    expect(calls.models).toContainEqual(["codex", undefined]);
    expect(
      calls.models.some(
        ([id, project]) => id === "codex" && project !== undefined,
      ),
    ).toBe(false);
    // gemini is unavailable: bb is never asked for its models.
    expect(calls.models.some(([id]) => id === "gemini")).toBe(false);
    const legacy = await service.effective({ projectId: "proj_legacyorder" });
    const global = await service.effective({});
    const opencode = (r: typeof legacy) =>
      r.providers
        .find((p) => p.id === "acp-opencode")!
        .models.map((m) => m.model);
    expect(opencode(legacy)).toEqual(["opencode/other"]);
    expect(opencode(global)).toEqual([]);
  });
});

describe("bounded reads", () => {
  it("effective and resolve without fresh read no provider once the cache is warm", async () => {
    const { service, calls } = await scenarioService("aged");
    await service.pass();
    expect(calls.list).toBeGreaterThan(0);
    calls.list = 0;
    calls.models.length = 0;
    for (const projectId of [
      undefined,
      "proj_forks10",
      "proj_legacyorder",
      "proj_plain",
    ]) {
      await service.effective({ ...(projectId ? { projectId } : {}) });
      await service.resolve({ ...(projectId ? { projectId } : {}) });
      await service.resolve({
        ...(projectId ? { projectId } : {}),
        card: "lead",
        effort: "max",
      });
    }
    await service.revision();
    expect(calls).toEqual({ list: 0, models: [] });
  });

  it("a cold scope reads only the providers its cards name, once; failures stay cached until the pass", async () => {
    const { service, calls } = await scenarioService("no-global");
    await service.effective({ projectId: "proj_layer" });
    expect(calls.models.map(([id]) => id).sort()).toEqual([
      "claude-code",
      "codex",
    ]);
    calls.list = 0;
    calls.models.length = 0;
    await service.effective({ projectId: "proj_layer" });
    expect(calls).toEqual({ list: 0, models: [] });

    const aged = await scenarioService("aged");
    await aged.service.effective({ projectId: "proj_plain" });
    const failedReads = () =>
      aged.calls.models.filter(([id]) => id === "acp-mwapi").length;
    expect(failedReads()).toBe(1);
    await aged.service.effective({ projectId: "proj_plain" });
    expect(failedReads()).toBe(1);
    await aged.service.pass();
    expect(failedReads()).toBe(2);
  });

  it("the pass reads only providers that enabled cards name, host-scoped ones once for every scope", async () => {
    const { service, calls } = await scenarioService("aged");
    await service.pass();
    const ids = calls.models.map(([id]) => id);
    // Six scopes name these providers; each host-scoped one is read exactly once.
    for (const id of ["codex", "claude-code", "acp-assistant", "acp-mwapi"])
      expect(ids.filter((x) => x === id)).toHaveLength(1);
    expect(ids).not.toContain("gemini"); // unavailable: listed, no models read
    expect(calls.list).toBe(1);
  });

  it("a failed provider list marks the named providers and keeps cached entries on the next failed list", async () => {
    let fail = false;
    const { source, calls } = countingSource();
    const flaky: ProviderSource = {
      ...source,
      list: () => (fail ? Promise.reject(new Error("down")) : source.list()),
    };
    const cache = new ProviderCache(flaky);
    await cache.view("proj_a", new Set(["codex"]));
    fail = true;
    await cache.refresh(new Map([["proj_a", new Set(["codex"])]]));
    expect(
      (await cache.view("proj_a", new Set(["codex"]))).providers.map(
        (p) => p.id,
      ),
    ).toEqual(["codex"]);
    const failed = await cache.fresh(
      "proj_a",
      new Set(["codex", "claude-code"]),
    );
    expect([...failed.listFailed].sort()).toEqual(["claude-code", "codex"]);
    expect(calls.models).toHaveLength(1);
  });
});

describe("m7: concurrent reads never drop or overwrite newer entries", () => {
  it("an older read that finishes after a newer one does not replace its entry", async () => {
    const slow = deferred<ModelsResult>();
    let reads = 0;
    const source: ProviderSource = {
      list: async () => structuredClone(rows),
      models: (id) =>
        id === "codex" && reads++ === 0
          ? slow.promise
          : Promise.resolve(modelsOf(id)),
    };
    const cache = new ProviderCache(source);
    const first = cache.view(GLOBAL, new Set(["codex"])); // starts the slow read
    await new Promise((r) => setTimeout(r, 0));
    await cache.fresh(GLOBAL, new Set(["codex"])); // a newer read finishes first
    const failed = {
      ...modelsOf("codex"),
      modelLoadError: { code: "timeout", detail: "late" },
    };
    slow.resolve(failed);
    await first;
    expect(
      cache
        .peek(GLOBAL, new Set(["codex"]))
        .providers.find((p) => p.id === "codex")!.state,
    ).toBe("ready");
  });

  it("re-reading one failing provider keeps every other entry visible during and after the read", async () => {
    const retry = deferred<ModelsResult>();
    let mwapiReads = 0;
    const source: ProviderSource = {
      list: async () => structuredClone(rows),
      models: (id, projectId) =>
        id === "acp-mwapi" && mwapiReads++ > 0
          ? retry.promise
          : Promise.resolve(modelsOf(id, projectId)),
    };
    const cache = new ProviderCache(source);
    const need = new Set(["codex", "claude-code", "acp-mwapi"]);
    await cache.view("proj_a", need);
    const refresh = cache.refresh(
      new Map([["proj_a", new Set(["acp-mwapi"])]]),
    );
    await new Promise((r) => setTimeout(r, 0));
    const during = cache.peek("proj_a", need).providers.map((p) => p.id);
    expect(during).toEqual(["acp-mwapi", "claude-code", "codex"]);
    retry.resolve(modelsOf("codex")); // the retry heals
    await refresh;
    const after = cache.peek("proj_a", need).providers;
    expect(after.map((p) => [p.id, p.state])).toEqual([
      ["acp-mwapi", "ready"],
      ["claude-code", "ready"],
      ["codex", "ready"],
    ]);
  });

  it("concurrent cold reads of the same provider join one read", async () => {
    const { source, calls } = countingSource();
    const cache = new ProviderCache(source);
    await Promise.all([
      cache.view("proj_a", new Set(["codex"])),
      cache.view("proj_b", new Set(["codex"])),
    ]);
    expect(calls.models.filter(([id]) => id === "codex")).toHaveLength(1);
  });

  it("fresh drops a provider bb no longer lists, host- or workspace-scoped", async () => {
    let listed = rows.map((r) => r.id);
    const source: ProviderSource = {
      list: async () =>
        rows
          .filter((r) => listed.includes(r.id))
          .map((r: Json) =>
            r.id === "codex"
              ? {
                  ...r,
                  capabilities: {
                    ...r.capabilities,
                    modelCatalogScope: "workspace",
                  },
                }
              : r,
          ),
      models: async (id, projectId) => modelsOf(id, projectId),
    };
    const cache = new ProviderCache(source);
    const need = new Set(["codex", "claude-code"]);
    const ids = (v: { providers: { id: string }[] }) =>
      v.providers.map((p) => p.id);
    expect(ids(await cache.fresh("proj_a", need))).toEqual(
      expect.arrayContaining(["codex", "claude-code"]),
    );
    listed = listed.filter((id) => id !== "codex" && id !== "claude-code");
    const after = await cache.fresh("proj_a", need);
    expect(ids(after)).not.toContain("codex");
    expect(ids(after)).not.toContain("claude-code");
    expect(ids(cache.peek("proj_a", need))).not.toContain("codex");
    expect(ids(cache.peek("proj_a", need))).not.toContain("claude-code");
    expect(cache.complete("proj_a", need)).toBe(true);
  });

  it("a provider that changes scope leaves no stale entry behind", async () => {
    let scope: "host" | "workspace" = "host";
    const source: ProviderSource = {
      list: async () =>
        rows.map((r: Json) =>
          r.id === "codex"
            ? {
                ...r,
                capabilities: { ...r.capabilities, modelCatalogScope: scope },
              }
            : r,
        ),
      models: async (id, projectId) => modelsOf(id, projectId),
    };
    const cache = new ProviderCache(source);
    await cache.view("proj_a", new Set(["codex"]));
    scope = "workspace";
    await cache.fresh("proj_a", new Set(["codex"]));
    const codex = cache
      .peek("proj_a", new Set(["codex"]))
      .providers.filter((p) => p.id === "codex");
    expect(codex.map((p) => p.scope)).toEqual(["workspace"]);
    expect(
      cache
        .peek("proj_b", new Set(["codex"]))
        .providers.some((p) => p.id === "codex"),
    ).toBe(false);
  });
});
