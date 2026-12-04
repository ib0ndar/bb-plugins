import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Account } from "./contracts.js";
import { parseEgressProxy, sharedLanes } from "./egress-contract.js";
import {
  EgressError,
  EgressStore,
  createEgressTransport,
  loginEgress,
  startLoginLane,
  LOGIN_LANE_REQUIRED,
  type CreateLaneFetch,
} from "./egress.js";
import { AccountStore } from "./store.js";

const ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_B = "22222222-2222-4222-8222-222222222222";
const LANE_A = "http://127.0.0.1:18081";
const LANE_B = "http://127.0.0.1:18082";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fakeHost() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "bb-pool-egress-"));
  const host = createFakePluginHost({ pluginId: "account-pool", dataDir });
  cleanups.push(async () => {
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return { dataDir, host, kv: host.bb.storage.kv };
}

async function loadedStore(seed: Record<string, unknown> = {}) {
  const { kv } = await fakeHost();
  for (const [key, value] of Object.entries(seed)) await kv.set(key, value);
  const warnings: string[] = [];
  const store = new EgressStore(kv, (message) => warnings.push(message));
  await store.load();
  return { kv, store, warnings };
}

function recorder() {
  const created: string[] = [];
  const destroyed: string[] = [];
  const sent: Array<{ via: string; url: string }> = [];
  const factory: CreateLaneFetch = (proxyUrl) => {
    created.push(proxyUrl);
    return {
      fetch: async (input) => {
        sent.push({ via: proxyUrl, url: String(input) });
        return new Response("lane");
      },
      destroy: async () => {
        destroyed.push(proxyUrl);
      },
    };
  };
  const direct: string[] = [];
  const defaultFetch: typeof fetch = async (input) => {
    direct.push(String(input));
    return new Response("direct");
  };
  return { created, destroyed, sent, direct, factory, defaultFetch };
}

describe("parseEgressProxy", () => {
  it.each([
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["http://127.0.0.1:8080/", "http://127.0.0.1:8080"],
    ["HTTP://Proxy.Example:3128", "http://proxy.example:3128"],
    ["http://[::1]:9000", "http://[::1]:9000"],
    [" http://lane-1.internal:1 ", "http://lane-1.internal:1"],
  ])("accepts %s", (input, expected) => {
    expect(parseEgressProxy(input)).toBe(expected);
  });

  it.each([
    "https://127.0.0.1:8080",
    "socks5://127.0.0.1:1080",
    "http://127.0.0.1",
    "http://user:pass@127.0.0.1:8080",
    "http://127.0.0.1:8080/path",
    "http://127.0.0.1:8080?x=1",
    "http://127.0.0.1:8080#frag",
    "http://127.0.0.1:0",
    "http://127.0.0.1:65536",
    "127.0.0.1:8080",
    "",
  ])("refuses %s", (input) => {
    expect(() => parseEgressProxy(input)).toThrow(/http:\/\/host:port/u);
  });
});

describe("sharedLanes", () => {
  it("lists only lanes that two or more accounts share", () => {
    expect(
      sharedLanes([
        { id: "a", egressProxy: LANE_A },
        { id: "b", egressProxy: LANE_A },
        { id: "c", egressProxy: LANE_B },
        { id: "d", egressProxy: null },
        { id: "e", egressProxy: null },
      ]),
    ).toEqual([{ egressProxy: LANE_A, accountIds: ["a", "b"] }]);
  });
});

describe("EgressStore", () => {
  it("defaults to optional with no lanes when nothing is stored", async () => {
    const { store, warnings } = await loadedStore();
    expect(store.mode()).toBe("optional");
    expect(store.laneOf(ACCOUNT_A)).toBeNull();
    expect(store.canEgress(ACCOUNT_A)).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("stores, reloads and removes a lane under its own key", async () => {
    const { kv, store } = await loadedStore();
    await store.setLane(ACCOUNT_A, "HTTP://127.0.0.1:18081/");
    expect(await kv.get(`egress-lane:${ACCOUNT_A}`)).toBe(LANE_A);
    const reloaded = new EgressStore(kv);
    await reloaded.load();
    expect(reloaded.laneOf(ACCOUNT_A)).toBe(LANE_A);
    await store.setLane(ACCOUNT_A, null);
    expect(await kv.get(`egress-lane:${ACCOUNT_A}`)).toBeUndefined();
    expect(store.laneOf(ACCOUNT_A)).toBeNull();
  });

  it("refuses a lane for a non-uuid id or with a bad URL", async () => {
    const { kv, store } = await loadedStore();
    await expect(store.setLane("not-an-id", LANE_A)).rejects.toThrow();
    await expect(
      store.setLane(ACCOUNT_A, "http://user:pass@127.0.0.1:1"),
    ).rejects.toThrow();
    expect(await kv.list("egress-lane:")).toEqual([]);
  });

  it("stores the mode under its own key and gates lane-less accounts when required", async () => {
    const { kv, store } = await loadedStore();
    await store.setLane(ACCOUNT_A, LANE_A);
    await store.setMode("required");
    expect(await kv.get("egress-mode")).toBe("required");
    expect(store.canEgress(ACCOUNT_A)).toBe(true);
    expect(store.canEgress(ACCOUNT_B)).toBe(false);
    expect(store.refusal(ACCOUNT_B)).toMatch(/egress is required/u);
    expect(store.refusal(ACCOUNT_A)).toBeNull();
    await store.setMode("optional");
    expect(store.canEgress(ACCOUNT_B)).toBe(true);
  });

  it("fails closed on an unreadable stored lane or mode", async () => {
    const { store, warnings } = await loadedStore({
      [`egress-lane:${ACCOUNT_A}`]: "socks5://127.0.0.1:1080",
      [`egress-lane:${ACCOUNT_B}`]: 42,
      "egress-mode": "sometimes",
    });
    expect(store.mode()).toBe("required");
    expect(store.canEgress(ACCOUNT_A)).toBe(false);
    expect(store.canEgress(ACCOUNT_B)).toBe(false);
    expect(store.laneOf(ACCOUNT_A)).toBeNull();
    expect(store.refusal(ACCOUNT_A)).toMatch(/unreadable/u);
    expect(warnings).toHaveLength(3);
  });

  it("keeps an unreadable lane closed even in optional mode", async () => {
    const { store } = await loadedStore({
      [`egress-lane:${ACCOUNT_A}`]: "http://127.0.0.1:1/x",
    });
    expect(store.mode()).toBe("optional");
    expect(store.canEgress(ACCOUNT_A)).toBe(false);
    expect(store.refusal(ACCOUNT_A)).toMatch(/unreadable/u);
    expect(store.refusal(ACCOUNT_A)).not.toMatch(/required/u);
    expect(store.refusal(ACCOUNT_B)).toBeNull();
  });
});

describe("createEgressTransport fetchFor", () => {
  it.each([
    { mode: "optional", lane: LANE_A, expected: "lane" },
    { mode: "required", lane: LANE_A, expected: "lane" },
    { mode: "optional", lane: null, expected: "direct" },
    { mode: "required", lane: null, expected: "refused" },
  ] as const)(
    "mode $mode with lane $lane goes $expected",
    async ({ mode, lane, expected }) => {
      const { store } = await loadedStore();
      await store.setMode(mode);
      if (lane !== null) await store.setLane(ACCOUNT_A, lane);
      const calls = recorder();
      const transport = createEgressTransport({
        store,
        defaultFetch: calls.defaultFetch,
        createLaneFetch: calls.factory,
      });
      const result = transport
        .fetchFor({ id: ACCOUNT_A })("https://api.example/v1/messages")
        .then((response) => response.text());
      if (expected === "refused") {
        await expect(result).rejects.toBeInstanceOf(EgressError);
        expect(calls.direct).toEqual([]);
        expect(calls.sent).toEqual([]);
        expect(calls.created).toEqual([]);
        return;
      }
      expect(await result).toBe(expected);
      if (expected === "lane") {
        expect(calls.sent).toEqual([
          { via: LANE_A, url: "https://api.example/v1/messages" },
        ]);
        expect(calls.direct).toEqual([]);
      } else {
        expect(calls.direct).toEqual(["https://api.example/v1/messages"]);
        expect(calls.created).toEqual([]);
      }
    },
  );

  it("refuses an account whose stored lane is unreadable, in either mode", async () => {
    const { store } = await loadedStore({
      [`egress-lane:${ACCOUNT_A}`]: "ftp://127.0.0.1:21",
    });
    const calls = recorder();
    const transport = createEgressTransport({
      store,
      defaultFetch: calls.defaultFetch,
      createLaneFetch: calls.factory,
    });
    await expect(
      transport.fetchFor({ id: ACCOUNT_A })("https://api.example/"),
    ).rejects.toBeInstanceOf(EgressError);
    expect(calls.direct).toEqual([]);
    expect(calls.sent).toEqual([]);
  });

  it("reads the lane at each call and keeps one agent per lane URL", async () => {
    const { store } = await loadedStore();
    const calls = recorder();
    const transport = createEgressTransport({
      store,
      defaultFetch: calls.defaultFetch,
      createLaneFetch: calls.factory,
    });
    const send = transport.fetchFor({ id: ACCOUNT_A });
    await send("https://api.example/1");
    await store.setLane(ACCOUNT_A, LANE_A);
    await send("https://api.example/2");
    await store.setLane(ACCOUNT_B, LANE_A);
    await transport.fetchFor({ id: ACCOUNT_B })("https://api.example/3");
    await store.setLane(ACCOUNT_A, LANE_B);
    await send("https://api.example/4");
    expect(calls.direct).toEqual(["https://api.example/1"]);
    expect(calls.sent).toEqual([
      { via: LANE_A, url: "https://api.example/2" },
      { via: LANE_A, url: "https://api.example/3" },
      { via: LANE_B, url: "https://api.example/4" },
    ]);
    expect(calls.created).toEqual([LANE_A, LANE_B]);
  });

  it("destroys every agent on dispose and refuses lane requests afterwards", async () => {
    const { store } = await loadedStore();
    await store.setLane(ACCOUNT_A, LANE_A);
    await store.setLane(ACCOUNT_B, LANE_B);
    const calls = recorder();
    const transport = createEgressTransport({
      store,
      defaultFetch: calls.defaultFetch,
      createLaneFetch: calls.factory,
    });
    await transport.fetchFor({ id: ACCOUNT_A })("https://api.example/");
    await transport.fetchFor({ id: ACCOUNT_B })("https://api.example/");
    await transport.destroy();
    expect(calls.destroyed.sort()).toEqual([LANE_A, LANE_B]);
    await expect(
      transport.fetchFor({ id: ACCOUNT_A })("https://api.example/"),
    ).rejects.toBeInstanceOf(EgressError);
    expect(calls.created).toEqual([LANE_A, LANE_B]);
  });

  it("routes login requests by their own lane through fetchVia", async () => {
    const { store } = await loadedStore();
    const calls = recorder();
    const transport = createEgressTransport({
      store,
      defaultFetch: calls.defaultFetch,
      createLaneFetch: calls.factory,
    });
    await transport.fetchVia(LANE_B)("https://login.example/token");
    await transport.fetchVia(null)("https://login.example/token");
    await store.setMode("required");
    await expect(
      transport.fetchVia(null)("https://login.example/token"),
    ).rejects.toBeInstanceOf(EgressError);
    expect(calls.sent).toEqual([
      { via: LANE_B, url: "https://login.example/token" },
    ]);
    expect(calls.direct).toEqual(["https://login.example/token"]);
  });
});

describe("login lanes", () => {
  it("refuses a lane-less login only while egress is required", () => {
    const required = { required: () => true, fetchVia: () => fetch };
    const optional = { required: () => false, fetchVia: () => fetch };
    expect(() => startLoginLane(required, null)).toThrow(LOGIN_LANE_REQUIRED);
    expect(() => startLoginLane(required, undefined)).toThrow(
      LOGIN_LANE_REQUIRED,
    );
    expect(startLoginLane(required, `${LANE_A}/`)).toBe(LANE_A);
    expect(startLoginLane(optional, null)).toBeNull();
    expect(() => startLoginLane(optional, "http://127.0.0.1")).toThrow();
  });

  it("never sends a laned login directly when no egress transport is wired", async () => {
    const direct: string[] = [];
    const base: typeof fetch = async (input) => {
      direct.push(String(input));
      return new Response("direct");
    };
    const egress = loginEgress(undefined, base);
    expect(egress.required()).toBe(false);
    await egress.fetchVia(null)("https://login.example/a");
    await expect(
      egress.fetchVia(LANE_A)("https://login.example/b"),
    ).rejects.toBeInstanceOf(EgressError);
    expect(direct).toEqual(["https://login.example/a"]);
  });
});

describe("AccountStore.add stage", () => {
  const input: Omit<
    Account,
    "id" | "createdAt" | "lastUsedAt" | "lastUsedHostId"
  > = {
    provider: "claude",
    kind: "api-key",
    label: "staged",
    email: null,
    accountUuid: null,
    subscriptionType: null,
    rateLimitTier: null,
    enabled: true,
    priority: 100,
  };

  async function accountStore() {
    const { dataDir, kv } = await fakeHost();
    const secretsDir = path.join(dataDir, "secrets");
    const store = new AccountStore(kv, secretsDir);
    await store.initialize();
    return { kv, store, secretsDir };
  }

  it("runs the stage before the account is listed", async () => {
    const { store } = await accountStore();
    const seen: number[] = [];
    const account = await store.add(
      input,
      { kind: "api-key", apiKey: "sk-synthetic-stage" },
      {
        before: async () => {
          seen.push((await store.list()).length);
        },
        undo: async () => {
          throw new Error("undo must not run");
        },
      },
    );
    expect(seen).toEqual([0]);
    expect((await store.list()).map((listed) => listed.id)).toEqual([
      account.id,
    ]);
  });

  it("adds nothing and removes the secret when the stage fails", async () => {
    const { store, secretsDir } = await accountStore();
    const undone: string[] = [];
    await expect(
      store.add(
        input,
        { kind: "api-key", apiKey: "sk-synthetic-stage" },
        {
          before: async () => {
            throw new Error("lane write failed");
          },
          undo: async (account) => {
            undone.push(account.id);
          },
        },
      ),
    ).rejects.toThrow("lane write failed");
    expect(await store.list()).toEqual([]);
    expect(undone).toHaveLength(1);
    expect(await fs.readdir(secretsDir)).toEqual([]);
  });
});
