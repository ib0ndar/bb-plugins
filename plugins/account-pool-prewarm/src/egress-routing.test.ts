import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  accountSchema,
  accountSummarySchema,
  codexLoginPollSchema,
  codexLoginStartSchema,
  statusReportSchema,
} from "./contracts.js";
import { egressStatusSchema } from "./egress-contract.js";
import {
  AVAILABILITY_PATH,
  PARENT_TOKEN_ENV,
  PARENT_URL_ENV,
} from "./parent-pool.js";
import { createAccountPoolPlugin } from "./server.js";
import { AccountStore } from "./store.js";

const LANE_A = "http://127.0.0.1:18101";
const LANE_B = "http://127.0.0.1:18102";
const LANE_C = "http://127.0.0.1:18103";
const USAGE_URL = "https://usage.example/api/oauth/usage";
const PROFILE_URL = "https://profile.example/api/oauth/profile";
const REFRESH_URL = "https://refresh.example/v1/oauth/token";
const CODEX_REFRESH_URL = "https://codex-refresh.example/oauth/token";
const CODEX_USAGE_URL = "https://codex-usage.example/wham/usage";
const LOGIN_BASE = "https://login.example";
const DEVICE_BASE = "https://device.example";
const PARENT_URL = "https://parent.example";

interface Sent {
  via: string | null;
  target: string;
  credential: string | null;
}

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.stubEnv(PARENT_URL_ENV, undefined);
  vi.stubEnv(PARENT_TOKEN_ENV, undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function testJwt(payload: object): string {
  return [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
    "signature",
  ].join(".");
}

const CODEX_ACCESS = testJwt({ exp: 2_000_000_000 });
const CODEX_ID = testJwt({
  email: "device@example.com",
  "https://api.openai.com/auth": { chatgpt_account_id: "chatgpt-device" },
});

function credential(init?: RequestInit): string | null {
  const headers = new Headers(init?.headers);
  return headers.get("authorization") ?? headers.get("x-api-key");
}

function respond(url: URL, init?: RequestInit): Response {
  const bearer = credential(init);
  if (url.host === "parent.example")
    return url.pathname === AVAILABILITY_PATH
      ? Response.json({ claude: true, codex: true })
      : Response.json({ type: "message", content: [] });
  if (url.pathname === "/api/accounts/deviceauth/usercode")
    return Response.json({
      device_auth_id: "device-synthetic",
      user_code: "ABCD-1234",
      interval: "1",
      expires_in: 600,
    });
  if (url.pathname === "/api/accounts/deviceauth/token")
    return Response.json({
      authorization_code: "authorization-synthetic",
      code_challenge: "challenge-synthetic",
      code_verifier: "verifier-synthetic",
    });
  if (url.host === "login.example" && url.pathname === "/token")
    return Response.json({
      access_token: "login-access",
      refresh_token: "login-refresh",
      expires_in: 3600,
    });
  if (url.pathname.endsWith("/oauth/token"))
    return url.host === "refresh.example"
      ? Response.json({
          access_token: "claude-new",
          refresh_token: "claude-refresh-new",
          expires_in: 3600,
        })
      : Response.json({
          access_token: CODEX_ACCESS,
          refresh_token: "codex-refresh-new",
          id_token: CODEX_ID,
        });
  if (url.host === "profile.example")
    return Response.json({
      account: {
        uuid: "33333333-3333-4333-8333-333333333333",
        email: "login@example.com",
        display_name: "Laned Claude",
        has_claude_pro: true,
        rate_limit_tier: "default_claude_pro",
      },
    });
  if (bearer === "Bearer claude-old" || bearer === "Bearer codex-old")
    return Response.json({ error: { message: "expired" } }, { status: 401 });
  return Response.json({});
}

function sdkStubs() {
  return {
    hosts: { list: async () => [{ id: "host-one", name: "One" }] },
    threads: {
      get: async () => ({ host: { id: "host-one" } }),
      events: { list: async () => [] },
    },
    system: { providerStates: async () => ({ providers: [] }) },
    plugins: {
      list: async () => ({ plugins: [{ id: "account-pool", enabled: true }] }),
    },
  };
}

async function startPool(
  options: {
    seed?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
    laneDown?: boolean;
    parentDown?: boolean;
    prepare?: (
      store: AccountStore,
      kv: ReturnType<typeof createFakePluginHost>["bb"]["storage"]["kv"],
    ) => Promise<void>;
  } = {},
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "bb-pool-egress-"));
  const host = createFakePluginHost({
    pluginId: "account-pool",
    dataDir,
    sdk: sdkStubs(),
  });
  for (const [key, value] of Object.entries(options.seed ?? {}))
    await host.bb.storage.kv.set(key, value);
  const sent: Sent[] = [];
  const lanes: string[] = [];
  const destroyed: string[] = [];
  let clock = Date.now();
  const record =
    (via: string | null): typeof fetch =>
    async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      sent.push({
        via,
        target: `${url.host}${url.pathname}`,
        credential: credential(init),
      });
      if (options.parentDown && url.host === "parent.example")
        throw new TypeError("fetch failed");
      return respond(url, init);
    };
  const secretsDir = path.join(
    host.bb.server.experimental_dataDir,
    "plugins",
    host.bb.pluginId,
    "secrets",
    "accounts",
  );
  if (options.prepare !== undefined) {
    const early = new AccountStore(host.bb.storage.kv, secretsDir);
    await early.initialize();
    await options.prepare(early, host.bb.storage.kv);
  }
  await createAccountPoolPlugin({
    fetch: record(null),
    createLaneFetch: (proxyUrl) => {
      lanes.push(proxyUrl);
      const lane = record(proxyUrl);
      return {
        fetch: options.laneDown
          ? async (input, init) => {
              await lane(input, init);
              throw new TypeError("fetch failed");
            }
          : lane,
        destroy: async () => {
          destroyed.push(proxyUrl);
        },
      };
    },
    now: () => clock,
    env: options.env ?? {},
    usageUrl: USAGE_URL,
    oauthProfileUrl: PROFILE_URL,
    refreshUrl: REFRESH_URL,
    codexRefreshUrl: CODEX_REFRESH_URL,
    codexUsageUrl: CODEX_USAGE_URL,
    oauthAuthorizeUrl: `${LOGIN_BASE}/authorize`,
    oauthTokenUrl: `${LOGIN_BASE}/token`,
    codexAuthBaseUrl: DEVICE_BASE,
  })(host.bb);
  await host.harness.behavior.callRpc("hostRole.set", {
    hostId: "host-one",
    role: "trusted",
  });
  let service: ReturnType<typeof host.harness.behavior.runService> | null =
    null;
  cleanups.push(async () => {
    service?.controller.abort();
    await service?.done;
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const rpc = (method: string, input: unknown) =>
    host.harness.behavior.callRpc(method, input);
  const cli = (...args: string[]) => host.harness.behavior.runCli(args);
  const accountStore = new AccountStore(host.bb.storage.kv, secretsDir);
  return {
    host,
    sent,
    lanes,
    destroyed,
    rpc,
    cli,
    advance: (ms: number) => {
      clock += ms;
    },
    seedOAuth: (provider: "claude" | "codex", priority = 100) =>
      accountStore.add(
        {
          provider,
          kind: "oauth",
          label: `${provider} seeded`,
          email: null,
          accountUuid: null,
          ...(provider === "codex" ? { codexAccountId: "chatgpt-seeded" } : {}),
          subscriptionType: provider === "claude" ? "max" : null,
          rateLimitTier: null,
          enabled: true,
          priority,
        },
        {
          kind: "oauth",
          accessToken: `${provider}-old`,
          refreshToken: `${provider}-refresh`,
          expiresAt: clock + 60 * 60 * 1_000,
        },
      ),
    addKey: async (
      apiKey: string,
      priority: number,
      egressProxy: string | null = null,
    ) =>
      accountSchema.parse(
        await rpc("account.add", {
          provider: "claude",
          source: { kind: "api-key", apiKey },
          label: apiKey,
          priority,
          egressProxy,
        }),
      ),
    setLane: (id: string, egressProxy: string | null) =>
      rpc("account.setEgress", { id, egressProxy }),
    setMode: (mode: "required" | "optional") =>
      rpc("egress.setMode", { mode }),
    serve: async () => {
      service = host.harness.behavior.runService("hub");
      await vi.waitFor(async () => {
        const status = await cli("status", "--json");
        expect(statusReportSchema.parse(JSON.parse(status.stdout)).accepting).toBe(
          true,
        );
      });
    },
    env: async () =>
      Object.fromEntries(
        (
          await host.harness.behavior.resolveProviderEnv("claude-code", {
            threadId: "thread-one",
            projectId: "project-one",
            hostId: "host-one",
          })
        ).map((entry) => [entry.name, entry.value]),
      ),
    send: async (route: string, token: string) => {
      const response = await host.harness.behavior.fetchHttp("POST", route, {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ model: "claude-opus-4-1", messages: [] }),
      });
      return { status: response.status, body: await response.text() };
    },
    summary: async (id: string) => {
      const listed = z
        .array(accountSummarySchema)
        .parse(await rpc("account.list", null));
      const found = listed.find((account) => account.id === id);
      if (found === undefined) throw new Error("Account was not listed.");
      return found;
    },
  };
}

type Pool = Awaited<ReturnType<typeof startPool>>;

async function poolToken(pool: Pool, provider: "claude-code" | "codex") {
  const entries = await pool.host.harness.behavior.resolveProviderEnv(
    provider,
    { threadId: "thread-one", projectId: "project-one", hostId: "host-one" },
  );
  const name =
    provider === "claude-code" ? "ANTHROPIC_AUTH_TOKEN" : "CODEX_POOL_AUTH_TOKEN";
  const token = entries.find((entry) => entry.name === name)?.value;
  if (typeof token !== "string" || token === "")
    throw new Error(`No pool token for ${provider}.`);
  return token;
}

function targets(sent: readonly Sent[], via: string | null): string[] {
  return sent.filter((entry) => entry.via === via).map((entry) => entry.target);
}

describe("per-account egress routing", () => {
  it("sends every per-account request through the account's own lane", async () => {
    const pool = await startPool();
    const claude = await pool.seedOAuth("claude");
    const codex = await pool.seedOAuth("codex");
    await pool.setLane(claude.id, LANE_A);
    await pool.setLane(codex.id, LANE_B);
    await pool.serve();
    const claudeToken = await poolToken(pool, "claude-code");
    const codexToken = await poolToken(pool, "codex");
    await pool.rpc("account.refreshUsage", { accountId: claude.id });
    await pool.rpc("account.refreshUsage", { accountId: codex.id });
    expect((await pool.send("/v1/messages", claudeToken)).status).toBe(200);
    expect((await pool.send("/v1/responses", codexToken)).status).toBe(200);
    await pool.rpc("account.ping", { id: claude.id, diagnostic: true });
    expect(targets(pool.sent, null)).toEqual([]);
    expect(targets(pool.sent, LANE_A)).toEqual(
      expect.arrayContaining([
        "usage.example/api/oauth/usage",
        "refresh.example/v1/oauth/token",
        "profile.example/api/oauth/profile",
        "api.anthropic.com/v1/messages",
      ]),
    );
    expect(
      targets(pool.sent, LANE_A).filter(
        (target) => target === "api.anthropic.com/v1/messages",
      ),
    ).toHaveLength(2);
    expect(targets(pool.sent, LANE_B)).toEqual(
      expect.arrayContaining([
        "codex-usage.example/wham/usage",
        "codex-refresh.example/oauth/token",
        "chatgpt.com/backend-api/codex/responses",
      ]),
    );
    expect(
      targets(pool.sent, LANE_A).some((target) => target.includes("codex")),
    ).toBe(false);
    expect(
      targets(pool.sent, LANE_B).some((target) =>
        /^(api\.anthropic\.com|usage\.example|refresh\.example|profile\.example)\//u.test(
          target,
        ),
      ),
    ).toBe(false);
    expect([...new Set(pool.lanes)].sort()).toEqual([LANE_A, LANE_B]);
    expect(pool.lanes).toHaveLength(2);
  });

  it("applies a lane change to the next request and clears it on none", async () => {
    const pool = await startPool();
    const key = await pool.addKey("sk-synthetic-a", 100, LANE_A);
    await pool.serve();
    const token = await poolToken(pool, "claude-code");
    await pool.send("/v1/messages", token);
    await pool.setLane(key.id, LANE_B);
    await pool.send("/v1/messages", token);
    await pool.setLane(key.id, null);
    await pool.send("/v1/messages", token);
    expect(
      pool.sent.map((entry) => [entry.via, entry.credential, entry.target]),
    ).toEqual([
      [LANE_A, "sk-synthetic-a", "api.anthropic.com/v1/messages"],
      [LANE_B, "sk-synthetic-a", "api.anthropic.com/v1/messages"],
      [null, "sk-synthetic-a", "api.anthropic.com/v1/messages"],
    ]);
  });

  it("keeps parent calls on the machine's own connection", async () => {
    const pool = await startPool({
      env: {
        [PARENT_URL_ENV]: PARENT_URL,
        [PARENT_TOKEN_ENV]: "p".repeat(43),
      },
    });
    await pool.addKey("sk-synthetic-parent", 100, LANE_A);
    await pool.setMode("required");
    await pool.serve();
    const token = await poolToken(pool, "claude-code");
    expect((await pool.send("/v1/messages", token)).status).toBe(200);
    await pool.rpc("status.get", null);
    const parentCalls = pool.sent.filter((entry) =>
      entry.target.startsWith("parent.example"),
    );
    expect(parentCalls.map((entry) => entry.target)).toEqual(
      expect.arrayContaining([
        "parent.example/v1/messages",
        `parent.example${AVAILABILITY_PATH}`,
      ]),
    );
    expect(parentCalls.every((entry) => entry.via === null)).toBe(true);
    expect(targets(pool.sent, LANE_A)).toEqual([]);
  });

  it("under required never contacts or marks a lane-less account", async () => {
    const pool = await startPool();
    const laned = await pool.addKey("sk-synthetic-laned", 200, LANE_A);
    const laneless = await pool.addKey("sk-synthetic-laneless", 100);
    await pool.setMode("required");
    const oauth = await pool.seedOAuth("claude", 50);
    await pool.serve();
    const token = await poolToken(pool, "claude-code");
    for (let index = 0; index < 3; index += 1)
      expect((await pool.send("/v1/messages", token)).status).toBe(200);
    await pool.rpc("account.refreshUsage", { accountId: oauth.id });
    await expect(
      pool.rpc("account.ping", { id: laneless.id, diagnostic: true }),
    ).rejects.toThrow(/egress/u);
    expect(pool.sent.map((entry) => entry.credential)).toEqual([
      "sk-synthetic-laned",
      "sk-synthetic-laned",
      "sk-synthetic-laned",
    ]);
    expect(pool.sent.every((entry) => entry.via === LANE_A)).toBe(true);
    for (const id of [laneless.id, oauth.id]) {
      const summary = await pool.summary(id);
      expect(summary.status).toBe("no-egress-lane");
      expect(summary.egressProxy).toBeNull();
      expect(summary.lastUsedAt).toBeNull();
    }
    expect((await pool.summary(laned.id)).egressProxy).toBe(LANE_A);
  });

  it("under required with no laned account keeps threads on the pool and fails closed", async () => {
    const pool = await startPool();
    const laneless = await pool.addKey("sk-synthetic-laneless", 100);
    await pool.setMode("required");
    await pool.serve();
    const env = await pool.env();
    expect(typeof env.ANTHROPIC_BASE_URL).toBe("object");
    expect(env.ANTHROPIC_AUTH_TOKEN).toEqual(expect.any(String));
    expect(env.ANTHROPIC_AUTH_TOKEN).not.toBe("");
    const token = await poolToken(pool, "claude-code");
    const refused = await pool.send("/v1/messages", token);
    expect(refused.status).toBe(503);
    expect(refused.body).toContain("no account with a working egress lane");
    const retry = await pool.host.harness.behavior.fetchHttp(
      "GET",
      "/retry-availability?provider=claude&family=opus",
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(await retry.json()).toEqual({
      kind: "unavailable",
      reason: "no-enabled-account",
    });
    const availability = await pool.host.harness.behavior.fetchHttp(
      "GET",
      AVAILABILITY_PATH,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(await availability.json()).toMatchObject({ claude: true });
    expect(pool.sent).toEqual([]);
    expect((await pool.summary(laneless.id)).status).toBe("no-egress-lane");
  });

  it("names the egress lane when a laned account cannot connect", async () => {
    const pool = await startPool({ laneDown: true });
    const key = await pool.addKey("sk-synthetic-down", 100, LANE_C);
    await pool.setMode("required");
    await pool.serve();
    const token = await poolToken(pool, "claude-code");
    const result = await pool.send("/v1/messages", token);
    expect(result.status).toBe(502);
    expect(result.body).toContain(`through egress lane ${LANE_C}`);
    expect(result.body).toContain("no account with a working egress lane");
    expect(targets(pool.sent, null)).toEqual([]);
    expect(targets(pool.sent, LANE_C)).toEqual([
      "api.anthropic.com/v1/messages",
    ]);
    expect((await pool.summary(key.id)).egressProxy).toBe(LANE_C);
  });
});

async function claudeLogin(pool: Pool, egressProxy: string | null) {
  const started = z
    .object({ sessionId: z.string().uuid(), authorizeUrl: z.string().url() })
    .strict()
    .parse(
      await pool.rpc(
        "login.start",
        egressProxy === null ? null : { egressProxy },
      ),
    );
  const state = new URL(started.authorizeUrl).searchParams.get("state");
  return accountSchema.parse(
    await pool.rpc("login.complete", {
      sessionId: started.sessionId,
      pasted: `code-synthetic#${state ?? ""}`,
    }),
  );
}

const PARENT_ENV = {
  [PARENT_URL_ENV]: PARENT_URL,
  [PARENT_TOKEN_ENV]: "p".repeat(43),
};

function routed(env: Record<string, unknown>): boolean {
  return (
    typeof env.ANTHROPIC_BASE_URL === "object" &&
    typeof env.ANTHROPIC_AUTH_TOKEN === "string" &&
    env.ANTHROPIC_AUTH_TOKEN !== ""
  );
}

describe("strict routing under required", () => {
  it("keeps the pool route when the parent is down and fails with a pool error", async () => {
    const pool = await startPool({ env: PARENT_ENV, parentDown: true });
    await pool.setMode("required");
    await pool.serve();
    const env = await pool.env();
    expect(routed(env)).toBe(true);
    const token = await poolToken(pool, "claude-code");
    const result = await pool.send("/v1/messages", token);
    expect(result.status).toBe(502);
    expect(
      pool.sent.every(
        (entry) => entry.via === null && entry.target.startsWith("parent.example"),
      ),
    ).toBe(true);
    expect(targets(pool.sent, null)).toContain("parent.example/v1/messages");
  });

  it("falls back to the machine login when the parent is down while optional", async () => {
    const pool = await startPool({ env: PARENT_ENV, parentDown: true });
    await pool.serve();
    const env = await pool.env();
    expect(routed(env)).toBe(false);
    expect(env.ANTHROPIC_BASE_URL).toBe("");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("");
  });

  it("keeps the pool route with no local account and answers 503", async () => {
    const pool = await startPool();
    await pool.setMode("required");
    await pool.serve();
    expect(routed(await pool.env())).toBe(true);
    const result = await pool.send(
      "/v1/messages",
      await poolToken(pool, "claude-code"),
    );
    expect(result.status).toBe(503);
    expect(pool.sent).toEqual([]);
  });

  it("does not route a pool with no account while optional", async () => {
    const pool = await startPool();
    await pool.serve();
    expect(routed(await pool.env())).toBe(false);
  });

  it("names an unreadable lane under optional instead of blaming required", async () => {
    let id = "";
    const pool = await startPool({
      prepare: async (store, kv) => {
        const account = await store.add(
          {
            provider: "claude",
            kind: "api-key",
            label: "unreadable lane",
            email: null,
            accountUuid: null,
            subscriptionType: null,
            rateLimitTier: null,
            enabled: true,
            priority: 100,
          },
          { kind: "api-key", apiKey: "sk-synthetic-unreadable" },
        );
        id = account.id;
        await kv.set(`egress-lane:${account.id}`, "ftp://127.0.0.1:21");
      },
    });
    await pool.serve();
    expect((await pool.summary(id)).status).toBe("no-egress-lane");
    const ping = pool.rpc("account.ping", { id, diagnostic: true });
    await expect(ping).rejects.toThrow(/unreadable/u);
    await expect(
      pool.rpc("account.ping", { id, diagnostic: true }),
    ).rejects.not.toThrow(/required/u);
    const result = await pool.send(
      "/v1/messages",
      await poolToken(pool, "claude-code"),
    );
    expect(result.status).toBe(503);
    expect(result.body).toContain("stored egress lane is unreadable");
    expect(result.body).not.toContain("egress is required");
    expect(pool.sent).toEqual([]);
  });
});

describe("egress for logins and adds", () => {
  it("carries a Claude login's lane from start to the first usage read", async () => {
    const pool = await startPool();
    await pool.setMode("required");
    const account = await claudeLogin(pool, LANE_A);
    expect(targets(pool.sent, LANE_A).slice(0, 2)).toEqual([
      "login.example/token",
      "profile.example/api/oauth/profile",
    ]);
    await vi.waitFor(() =>
      expect(targets(pool.sent, LANE_A)).toContain(
        "usage.example/api/oauth/usage",
      ),
    );
    expect(targets(pool.sent, null)).toEqual([]);
    expect((await pool.summary(account.id)).egressProxy).toBe(LANE_A);
  });

  it("carries a Codex device login's lane through every step", async () => {
    const pool = await startPool();
    await pool.setMode("required");
    const started = codexLoginStartSchema.parse(
      await pool.rpc("codexLogin.start", { egressProxy: LANE_B }),
    );
    pool.advance(started.intervalMs);
    const polled = codexLoginPollSchema.parse(
      await pool.rpc("codexLogin.poll", { sessionId: started.sessionId }),
    );
    if (polled.status !== "complete")
      throw new Error(`Codex login did not complete: ${polled.status}.`);
    expect(polled.account.egressProxy).toBe(LANE_B);
    expect(targets(pool.sent, LANE_B).slice(0, 3)).toEqual([
      "device.example/api/accounts/deviceauth/usercode",
      "device.example/api/accounts/deviceauth/token",
      "device.example/oauth/token",
    ]);
    await vi.waitFor(() =>
      expect(targets(pool.sent, LANE_B)).toContain(
        "codex-usage.example/wham/usage",
      ),
    );
    expect(targets(pool.sent, null)).toEqual([]);
  });

  it("refuses every lane-less login and add under required before any request", async () => {
    const pool = await startPool();
    await pool.setMode("required");
    await expect(pool.rpc("login.start", null)).rejects.toThrow(/egress/u);
    await expect(pool.rpc("login.start", { egressProxy: null })).rejects.toThrow(
      /egress/u,
    );
    await expect(pool.rpc("codexLogin.start", null)).rejects.toThrow(/egress/u);
    await expect(pool.addKey("sk-synthetic-refused", 100)).rejects.toThrow(
      /egress/u,
    );
    for (const args of [
      ["account", "add", "--provider", "claude", "--login"],
      ["account", "add", "--provider", "codex", "--login"],
      ["account", "add", "--provider", "claude", "--api-key", "sk-synthetic"],
    ]) {
      const result = await pool.cli(...args);
      expect(result.exitCode, args.join(" ")).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("--egress");
    }
    expect(await pool.rpc("account.list", null)).toEqual([]);
    expect(pool.sent).toEqual([]);
    expect(pool.lanes).toEqual([]);
  });

  it("logs in without a lane on the machine's connection while optional", async () => {
    const pool = await startPool();
    const account = await claudeLogin(pool, null);
    expect(targets(pool.sent, null).slice(0, 2)).toEqual([
      "login.example/token",
      "profile.example/api/oauth/profile",
    ]);
    expect(pool.lanes).toEqual([]);
    expect((await pool.summary(account.id)).egressProxy).toBeNull();
  });

  it("refuses a lane with credentials, a path or another scheme", async () => {
    const pool = await startPool();
    for (const egressProxy of [
      "http://user:pass@127.0.0.1:18101",
      "http://127.0.0.1:18101/path",
      "https://127.0.0.1:18101",
      "http://127.0.0.1",
    ]) {
      await expect(pool.rpc("login.start", { egressProxy })).rejects.toThrow();
      await expect(
        pool.addKey("sk-synthetic-bad-lane", 100, egressProxy),
      ).rejects.toThrow();
    }
    expect(await pool.rpc("account.list", null)).toEqual([]);
    expect(await pool.host.bb.storage.kv.list("egress-lane:")).toEqual([]);
  });

  it("adds an API key with --egress and stores the lane before the account is used", async () => {
    const pool = await startPool();
    await pool.setMode("required");
    const added = await pool.cli(
      "account",
      "add",
      "--provider",
      "claude",
      "--api-key",
      "sk-synthetic-cli",
      "--egress",
      LANE_C,
      "--json",
    );
    expect(added.exitCode).toBe(0);
    const listed = z
      .object({
        accounts: z.array(accountSummarySchema),
        egress: egressStatusSchema,
      })
      .strict()
      .parse(JSON.parse((await pool.cli("account", "list", "--json")).stdout));
    expect(listed.egress).toEqual({ mode: "required", sharedLanes: [] });
    expect(listed.accounts.map((account) => account.egressProxy)).toEqual([
      LANE_C,
    ]);
  });
});

describe("egress storage and CLI", () => {
  const OLD_ID = "44444444-4444-4444-8444-444444444444";
  const oldAccount = {
    id: OLD_ID,
    provider: "claude",
    kind: "api-key",
    label: "stored before egress",
    email: null,
    subscriptionType: null,
    rateLimitTier: null,
    enabled: true,
    priority: 100,
    createdAt: 1,
  };
  const oldConfig = { switchThreshold: 0.98, parentMode: "proxy" };

  it("loads data stored before egress and keeps lanes and mode out of it", async () => {
    const pool = await startPool({
      seed: { "accounts:v1": [oldAccount], config: oldConfig },
    });
    const status = statusReportSchema.parse(
      JSON.parse((await pool.cli("status", "--json")).stdout),
    );
    expect(status.egress).toEqual({ mode: "optional", sharedLanes: [] });
    expect(status.accounts.map((account) => account.egressProxy)).toEqual([
      null,
    ]);
    await pool.setLane(OLD_ID, LANE_A);
    await pool.setMode("required");
    expect(await pool.host.bb.storage.kv.get("config")).toEqual(oldConfig);
    const stored = z
      .array(z.record(z.string(), z.unknown()))
      .parse(await pool.host.bb.storage.kv.get("accounts:v1"));
    expect(stored.map((account) => Object.keys(account).sort())).toEqual([
      Object.keys(oldAccount).sort(),
    ]);
    expect(await pool.host.bb.storage.kv.get(`egress-lane:${OLD_ID}`)).toBe(
      LANE_A,
    );
    expect(await pool.host.bb.storage.kv.get("egress-mode")).toBe("required");
  });

  it("sets, warns about, shows and clears lanes through the CLI", async () => {
    const pool = await startPool();
    const first = await pool.addKey("sk-synthetic-one", 100);
    const second = await pool.addKey("sk-synthetic-two", 200);
    const set = await pool.cli("account", "egress", first.id, LANE_A);
    expect(set.exitCode).toBe(0);
    expect(set.stdout).toContain(`now leaves through ${LANE_A}`);
    const shared = await pool.cli("account", "egress", second.id, `${LANE_A}/`);
    expect(shared.exitCode).toBe(0);
    expect(shared.stdout).toContain(`share egress lane ${LANE_A}`);
    const list = await pool.cli("account", "list");
    expect(list.stdout).toContain("Egress");
    expect(list.stdout).toContain(`share egress lane ${LANE_A}`);
    const json = z
      .object({ ok: z.literal(true), account: accountSummarySchema, egress: egressStatusSchema })
      .strict()
      .parse(
        JSON.parse(
          (await pool.cli("account", "egress", second.id, "none", "--json"))
            .stdout,
        ),
      );
    expect(json.account.egressProxy).toBeNull();
    expect(json.egress.sharedLanes).toEqual([]);
    for (const bad of ["https://127.0.0.1:1", "http://u:p@127.0.0.1:1", "127.0.0.1:1"])
      expect(
        (await pool.cli("account", "egress", first.id, bad)).exitCode,
        bad,
      ).not.toBe(0);
    expect(
      (
        await pool.cli(
          "account",
          "egress",
          "55555555-5555-4555-8555-555555555555",
          LANE_B,
        )
      ).exitCode,
    ).not.toBe(0);
    const mode = await pool.cli("config", "set", "egress", "required");
    expect(mode.exitCode).toBe(0);
    expect(mode.stdout).toContain("egress: required");
    expect(mode.stdout).toContain("1 enabled account has no egress lane");
    expect((await pool.cli("config", "set", "egress", "sometimes")).exitCode).not.toBe(0);
    expect((await pool.cli("status")).stdout).toContain("Egress: required");
    const config = JSON.parse((await pool.cli("config", "--json")).stdout);
    expect(config.egress.mode).toBe("required");
    expect(config.config).not.toHaveProperty("egress");
    expect(
      (await pool.cli("account", "remove", first.id)).exitCode,
    ).toBe(0);
    expect(
      await pool.host.bb.storage.kv.get(`egress-lane:${first.id}`),
    ).toBeUndefined();
    expect(await pool.host.bb.storage.kv.list("egress-lane:")).toEqual([]);
  });
});
