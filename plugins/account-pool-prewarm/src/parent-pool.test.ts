import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  PARENT_TOKEN_ENV,
  PARENT_URL_ENV,
  ParentAvailability,
  ParentAccounts,
  parentRequestHeaders,
  readParentPool,
} from "./parent-pool.js";

// A fresh bb-shaped token per run (32 random bytes, base64url); no literal token in the repo.
const TOKEN = randomBytes(32).toString("base64url");
const BASE_URL = "http://127.0.0.1:38886/api/v1/plugins/account-pool-prewarm/http";

function env(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return {
    [PARENT_URL_ENV]: BASE_URL,
    [PARENT_TOKEN_ENV]: TOKEN,
    ...overrides,
  };
}

describe("readParentPool", () => {
  it("reads a well formed marker and strips trailing slashes", () => {
    expect(readParentPool(env({ [PARENT_URL_ENV]: `${BASE_URL}//` }))).toEqual({
      baseUrl: BASE_URL,
      token: TOKEN,
    });
  });

  const rejected: Array<{ label: string; overrides: Record<string, string> }> =
    [
      { label: "absent url", overrides: { [PARENT_URL_ENV]: "" } },
      { label: "relative url", overrides: { [PARENT_URL_ENV]: "/pool" } },
      {
        label: "non-http url",
        overrides: { [PARENT_URL_ENV]: "ftp://host/p" },
      },
      { label: "short token", overrides: { [PARENT_TOKEN_ENV]: "too-short" } },
      {
        label: "token with illegal characters",
        overrides: { [PARENT_TOKEN_ENV]: `${TOKEN.slice(0, 42)}$` },
      },
    ];

  it.each(rejected)(
    "rejects a $label rather than half configuring proxying",
    (args) => {
      expect(readParentPool(env(args.overrides))).toBeNull();
    },
  );

  it("reads nothing when the marker is absent entirely", () => {
    expect(readParentPool({})).toBeNull();
  });
});

describe("parentRequestHeaders", () => {
  it("replaces inbound credentials with the parent token and keeps the rest", () => {
    const headers = parentRequestHeaders(
      new Headers({
        authorization: "Bearer child-token",
        "x-api-key": "child-key",
        "x-bb-account-pool-token": "child-hub-token",
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      }),
      TOKEN,
    );
    expect(headers.get("x-bb-account-pool-token")).toBe(TOKEN);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-api-key")).toBeNull();
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
  });
});

describe("ParentAvailability", () => {
  function availability(args: {
    fetchImpl: typeof fetch;
    now?: () => number;
  }): ParentAvailability {
    return new ParentAvailability({
      parent: { baseUrl: BASE_URL, token: TOKEN },
      fetch: args.fetchImpl,
      now: args.now ?? (() => 0),
      ttlMs: 1_000,
    });
  }

  it("reads the parent booleans and presents the hub token", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ claude: true, codex: false }),
    ) as unknown as typeof fetch;
    await expect(availability({ fetchImpl }).get()).resolves.toEqual({
      claude: true,
      codex: false,
    });
    expect(vi.mocked(fetchImpl).mock.calls[0]?.[0]).toBe(
      `${BASE_URL}/availability`,
    );
    const init = vi.mocked(fetchImpl).mock.calls[0]?.[1];
    expect(
      (init?.headers as Record<string, string>)["x-bb-account-pool-token"],
    ).toBe(TOKEN);
  });

  it("fails closed when the parent is unreachable", async () => {
    const onError = vi.fn();
    const client = new ParentAvailability({
      parent: { baseUrl: BASE_URL, token: TOKEN },
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
      now: () => 0,
      onError,
    });
    await expect(client.get()).resolves.toEqual({
      claude: false,
      codex: false,
    });
    expect(onError).toHaveBeenCalled();
  });

  it("fails closed when the parent rejects the token", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(null, { status: 401 }),
    ) as unknown as typeof fetch;
    await expect(availability({ fetchImpl }).get()).resolves.toEqual({
      claude: false,
      codex: false,
    });
  });

  it("fails closed when the parent returns an unexpected body", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ claude: "yes" }),
    ) as unknown as typeof fetch;
    await expect(availability({ fetchImpl }).get()).resolves.toEqual({
      claude: false,
      codex: false,
    });
  });

  it("caches within the ttl and refetches once it lapses", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ claude: true, codex: true }),
    ) as unknown as typeof fetch;
    let clock = 0;
    const client = availability({ fetchImpl, now: () => clock });
    await client.get();
    await client.get();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock = 1_001;
    await client.get();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("ParentAccounts", () => {
  it("caches concurrent success and sanitizes the versioned snapshot", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async (_url: unknown) => Response.json({ version: 1, accounts: [], secret: "discard" }));
    const client = new ParentAccounts({ parent: {baseUrl: BASE_URL, token: TOKEN}, fetch: fetchImpl, now: () => now });
    const values = await Promise.all([client.get(), client.get()]);
    expect(values[0]).toEqual({host: "127.0.0.1:38886", readOnly: true, available: true, stale: false, fetchedAt: 0, accounts: []});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await client.get();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now = 30001;
    await client.get();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${BASE_URL}/accounts`);
  });

  it.each(["network", "http", "version", "invalid"])("returns an honest empty unavailable snapshot on %s failure", async (failure) => {
    const fetchImpl = vi.fn(async () => {
      if (failure === "network") throw new Error("private details");
      if (failure === "http") return new Response(null, {status: 403});
      return Response.json(failure === "version" ? {version: 2, accounts: []} : {version: 1, accounts: [{}]});
    });
    const client = new ParentAccounts({parent: {baseUrl: BASE_URL, token: TOKEN}, fetch: fetchImpl, now: () => 0});
    expect(await client.get()).toMatchObject({available: false, accounts: []});
    await client.get();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts a stalled parent after two seconds", async () => {
    vi.useFakeTimers();
    // Native AbortSignal.timeout uses its own timer; inject a controllable signal timer.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      const fetchImpl: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), {once: true});
      });
      const client = new ParentAccounts({parent: {baseUrl: BASE_URL, token: TOKEN}, fetch: fetchImpl, now: () => 0});
      const pending = client.get();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await pending).toMatchObject({available: false, accounts: []});
      expect(timeout).toHaveBeenCalledWith(2000);
    } finally { timeout.mockRestore(); vi.useRealTimers(); }
  });
});
