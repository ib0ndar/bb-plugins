import assert from "node:assert/strict";
import { test } from "node:test";
import { mapUsageBody, mapUsageFailure, UsageReader } from "../core";
import { usageMeasurementSchema } from "../usage-contract";

// Shape observed from a hosted Sub2API instance on 2026-11-15 (values changed).
const sampleBody = {
  isValid: true,
  mode: "quota_limited",
  status: "active",
  rate_limits: [
    { window: "5h", limit: 200, used: 50, remaining: 150, window_start: "2026-11-15T10:00:00Z", reset_at: "2026-11-15T15:00:00Z" },
    { window: "1d", limit: 500, used: 0, remaining: 500, window_start: null },
  ],
  usage: { today: { requests: 1 } },
};

test("rate limits become five-hour and daily cost windows", () => {
  const usage = mapUsageBody(sampleBody);
  assert.equal(usage.status, "ok");
  if (usage.status !== "ok") return;
  assert.deepEqual(
    usage.windows.map((w) => [w.kind, w.label, w.usedPercent, w.resetsAt, w.cost]),
    [
      ["five-hour", "5 hours", 25, "2026-11-15T15:00:00.000Z", { usedUsdCents: 5000, limitUsdCents: 20000 }],
      ["daily", "Day", 0, null, { usedUsdCents: 0, limitUsdCents: 50000 }],
    ],
  );
  assert.equal(usage.planLabel, null);
});

const NOV_15 = Date.parse("2026-11-15T12:00:00Z");

test("key quota and expiry become a custom window and a plan label", () => {
  const body = {
    status: "active",
    quota: { limit: 30, used: 12, remaining: 18, unit: "USD" },
    expires_at: "2026-12-15T00:00:00Z",
    days_until_expiry: 30,
  };
  const usage = mapUsageBody(body, NOV_15);
  assert.equal(usage.status, "ok");
  if (usage.status !== "ok") return;
  assert.equal(usage.windows[0].id, "key-quota");
  assert.equal(usage.windows[0].label, "Budget");
  assert.equal(usage.windows[0].usedPercent, 40);
  assert.equal(usage.windows[0].resetsAt, null, "a total quota never resets");
  assert.equal(usage.planLabel, "$18.00 left · key: 30 d");
  // Sub2API can keep status "active" after expires_at; the date decides.
  assert.equal(mapUsageBody(body, Date.parse("2026-12-16T00:00:00Z")).status, "expired");
});

test("the budget comes before the time windows", () => {
  const usage = mapUsageBody({ ...sampleBody, quota: { limit: 50, used: 5, remaining: 45, unit: "USD" } }, NOV_15);
  assert.equal(usage.status, "ok");
  if (usage.status !== "ok") return;
  assert.deepEqual(usage.windows.map((w) => w.id), ["key-quota", "rate-5h", "rate-1d"]);
  assert.deepEqual(usage.windows[0].cost, { usedUsdCents: 500, limitUsdCents: 5000 });
});

test("subscription limits map to day, week and month", () => {
  const usage = mapUsageBody({
    mode: "unrestricted",
    planName: "Pro",
    subscription: {
      daily_usage_usd: 1, daily_limit_usd: 10,
      weekly_usage_usd: 5, weekly_limit_usd: 50, weekly_window_start: "2026-11-10T00:00:00Z",
      monthly_usage_usd: 20, monthly_limit_usd: 100, expires_at: "2026-12-01T00:00:00Z",
    },
  }, NOV_15);
  assert.equal(usage.status, "ok");
  if (usage.status !== "ok") return;
  assert.deepEqual(usage.windows.map((w) => w.id), ["sub-daily", "sub-weekly", "sub-monthly"]);
  assert.equal(usage.windows[1].resetsAt, "2026-11-17T00:00:00.000Z");
  assert.equal(usage.windows[2].resetsAt, null, "monthly window start is not reported");
});

test("wallet mode has no windows but shows the balance", () => {
  const usage = mapUsageBody({ mode: "unrestricted", planName: "钱包余额", balance: 7.5 });
  assert.deepEqual(usage, { status: "ok", plan: null, accountEmail: null, planLabel: "Wallet · $7.50 left", windows: [] });
});

test("key failures map to bb states", () => {
  assert.equal(mapUsageFailure(401, "INVALID_API_KEY").status, "unauthenticated");
  assert.equal(mapUsageFailure(401, "API_KEY_DISABLED").status, "unauthenticated");
  assert.equal(mapUsageFailure(403, "API_KEY_EXPIRED").status, "expired");
  assert.equal(mapUsageBody({ status: "expired" }).status, "expired");
  const other = mapUsageFailure(502, null);
  assert.equal(other.status, "error");
  if (other.status === "error") assert.equal(other.message, "HTTP 502");
});

function fakeFetch(responses: (() => Response)[]) {
  const calls: { url: string; auth: string | null }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    const next = responses.shift();
    if (!next) throw new Error("network down");
    return next();
  }) as typeof fetch;
  return { impl, calls };
}

test("reader caches, refreshes, keeps stale windows on failure and validates", async () => {
  let clock = 1_000;
  let keyReads = 0;
  const { impl, calls } = fakeFetch([() => Response.json(sampleBody)]);
  const reader = new UsageReader({
    baseUrl: "https://api.example.test/",
    key: async () => {
      keyReads += 1;
      return "sk-test\n";
    },
    fetch: impl,
    now: () => clock,
  });
  const first = await reader.read(false);
  usageMeasurementSchema.parse(first);
  assert.equal(first.observedAt, 1_000);
  assert.deepEqual(calls, [{ url: "https://api.example.test/v1/usage", auth: "Bearer sk-test" }]);

  clock += 30_000;
  assert.equal(await reader.read(false), first, "fresh cache answers timer reads");
  assert.equal(calls.length, 1);

  const stale = await reader.read(true); // fetch throws: network down
  usageMeasurementSchema.parse(stale);
  assert.equal(stale.observedAt, 1_000);
  assert.equal(stale.usage.status, "ok");
  if (stale.usage.status === "ok") assert.equal(stale.usage.windows[0].label, "5 hours · stale");
  assert.equal(reader.failed, true, "CLI exits 1 on a stale answer");
  assert.equal(keyReads, 1, "key is cached between reads");
});

test("errors never quote the key", async () => {
  const leaky = (async (_url: string | URL | Request, init?: RequestInit) => {
    throw new TypeError(`invalid header value ${new Headers(init?.headers).get("authorization")}`);
  }) as typeof fetch;
  const multiline = new UsageReader({ baseUrl: "https://x.test", key: async () => "banner\nsk-secret", fetch: leaky });
  const a = await multiline.read(true);
  const single = new UsageReader({ baseUrl: "https://x.test", key: async () => "sk-secret", fetch: leaky });
  const b = await single.read(true);
  for (const m of [a, b]) {
    assert.equal(m.usage.status, "error");
    assert.ok(!JSON.stringify(m).includes("sk-secret"));
  }
  if (a.usage.status === "error") assert.equal(a.usage.message, "key command failed");
  if (b.usage.status === "error") assert.equal(b.usage.message, "network error");
});

test("401 reports unauthenticated and re-reads the key next time", async () => {
  let keyReads = 0;
  const { impl } = fakeFetch([
    () => Response.json({ code: "INVALID_API_KEY", message: "Invalid API key" }, { status: 401 }),
    () => Response.json(sampleBody),
  ]);
  const reader = new UsageReader({
    baseUrl: "https://api.example.test",
    key: async () => `sk-${++keyReads}`,
    fetch: impl,
  });
  assert.equal((await reader.read(true)).usage.status, "unauthenticated");
  assert.equal((await reader.read(true)).usage.status, "ok");
  assert.equal(keyReads, 2);
});

test("timer reads back off from a dead key", async () => {
  let clock = 0;
  const { impl, calls } = fakeFetch([
    () => Response.json({ code: "INVALID_API_KEY" }, { status: 401 }),
    () => Response.json(sampleBody),
  ]);
  const reader = new UsageReader({ baseUrl: "https://x.test", key: async () => "k", fetch: impl, now: () => clock });
  await reader.read(false);
  clock += 120_000;
  assert.equal((await reader.read(false)).usage.status, "unauthenticated");
  assert.equal(calls.length, 1, "no retry inside the back-off");
  assert.equal((await reader.read(true)).usage.status, "ok", "an explicit refresh still tries");
});

test("concurrent reads share one request", async () => {
  const { impl, calls } = fakeFetch([() => Response.json(sampleBody)]);
  const reader = new UsageReader({ baseUrl: "https://x.test", key: async () => "k", fetch: impl });
  const [a, b] = await Promise.all([reader.read(true), reader.read(true)]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
});
