// Sub2API key usage -> bb provider-usage.v1 measurement.
// Source of truth for fields: Sub2API GET /v1/usage
// (backend/internal/handler/gateway_handler.go, usageQuotaLimited/usageUnrestricted).
import type { UsageMeasurement } from "./usage-contract";

type Usage = UsageMeasurement["usage"];
type Window = Extract<Usage, { status: "ok" }>["windows"][number];

const account = { plan: null, accountEmail: null } as const;
const WINDOW_KIND: Record<string, Window["kind"]> = {
  "5h": "five-hour",
  "1d": "daily",
  "7d": "weekly",
};
const WINDOW_LABEL: Record<string, string> = {
  "5h": "5 hours",
  "1d": "Day",
  "7d": "Week",
};
const DAY_MS = 86_400_000;

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function iso(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function costWindow(
  id: string,
  kind: Window["kind"],
  label: string,
  usedUsd: number | null,
  limitUsd: number | null,
  resetsAt: string | null,
): Window | null {
  if (usedUsd === null || limitUsd === null || limitUsd <= 0) return null;
  const used = Math.max(0, usedUsd);
  return {
    kind,
    id,
    label,
    usedPercent: (used / limitUsd) * 100,
    resetsAt,
    model: null,
    cost: {
      usedUsdCents: Math.round(used * 100),
      limitUsdCents: Math.max(1, Math.round(limitUsd * 100)),
    },
  };
}

function plus(start: unknown, ms: number): string | null {
  const at = iso(start);
  return at === null ? null : new Date(Date.parse(at) + ms).toISOString();
}

/** Map a successful /v1/usage body to a bb usage state. */
export function mapUsageBody(body: Record<string, unknown>, now: number = Date.now()): Usage {
  // /v1/usage skips billing checks, so expiry arrives as status "expired" or
  // only as a past expires_at, never as 403 API_KEY_EXPIRED.
  const expiresAt = iso(body.expires_at);
  if (body.status === "expired" || (expiresAt !== null && Date.parse(expiresAt) <= now)) {
    return { status: "expired", ...account, planLabel: null };
  }
  const windows: Window[] = [];
  // The key's total USD quota is the budget, so it comes first; the time
  // windows are spend caps behind it.
  const quota = body.quota as Record<string, unknown> | undefined;
  if (quota && typeof quota === "object") {
    const window = costWindow(
      "key-quota",
      "custom",
      "Budget",
      num(quota.used),
      num(quota.limit),
      null, // a total quota never resets; the key ends at expires_at (plan label)
    );
    if (window) windows.push(window);
  }
  const rateLimits = Array.isArray(body.rate_limits) ? body.rate_limits : [];
  for (const raw of rateLimits) {
    if (raw === null || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const name = typeof entry.window === "string" ? entry.window : "";
    const window = costWindow(
      `rate-${name || "window"}`,
      WINDOW_KIND[name] ?? "custom",
      WINDOW_LABEL[name] ?? (name || "Window"),
      num(entry.used),
      num(entry.limit),
      iso(entry.reset_at),
    );
    if (window) windows.push(window);
  }
  const sub = body.subscription as Record<string, unknown> | undefined;
  if (sub && typeof sub === "object") {
    const parts: [string, Window["kind"], string, string, string, string | null][] = [
      ["sub-daily", "daily", "Day", "daily_usage_usd", "daily_limit_usd", null],
      ["sub-weekly", "weekly", "Week", "weekly_usage_usd", "weekly_limit_usd", plus(sub.weekly_window_start, 7 * DAY_MS)],
      // The monthly window start is not in the response.
      ["sub-monthly", "custom", "Month", "monthly_usage_usd", "monthly_limit_usd", null],
    ];
    for (const [id, kind, label, used, limit, resetsAt] of parts) {
      const window = costWindow(id, kind, label, num(sub[used]), num(sub[limit]), resetsAt);
      if (window) windows.push(window);
    }
  }
  return { status: "ok", ...account, planLabel: planLabel(body), windows };
}

function planLabel(body: Record<string, unknown>): string | null {
  const parts: string[] = [];
  const plan = typeof body.planName === "string" ? body.planName : null;
  // Sub2API names the wallet plan "钱包余额" (wallet balance).
  if (plan) parts.push(plan === "钱包余额" ? "Wallet" : plan);
  const balance = num(body.balance) ?? (body.quota ? num((body.quota as Record<string, unknown>).remaining) : null);
  if (balance !== null) parts.push(`$${balance.toFixed(2)} left`);
  const days = num(body.days_until_expiry);
  if (days !== null) parts.push(`key: ${days} d`);
  if (body.status === "quota_exhausted") parts.push("quota exhausted");
  return parts.length ? parts.join(" · ") : null;
}

/** Map a failed /v1/usage response to a bb usage state. */
export function mapUsageFailure(httpStatus: number, code: string | null): Usage {
  if (code === "API_KEY_EXPIRED") return { status: "expired", ...account, planLabel: null };
  if (httpStatus === 401 || code === "INVALID_API_KEY" || code === "API_KEY_DISABLED") {
    return { status: "unauthenticated", ...account, planLabel: null };
  }
  return {
    status: "error",
    ...account,
    planLabel: null,
    message: `HTTP ${httpStatus}${code ? ` ${code}` : ""}`,
  };
}

const STALE = " · stale";
const AUTH_BACKOFF_MS = 600_000;
const KEY_PATTERN = /^[\x21-\x7e]+$/;

function markStale(m: UsageMeasurement): UsageMeasurement {
  const usage = m.usage;
  if (usage.status !== "ok") return m;
  return {
    ...m,
    usage: {
      ...usage,
      windows: usage.windows.map((w) => (w.label.endsWith(STALE) ? w : { ...w, label: `${w.label}${STALE}` })),
    },
  };
}

/** Fixed messages only: library errors can quote request headers, i.e. the key. */
function failureMessage(error: unknown, stage: "key" | "request"): string {
  if (stage === "key") return "key command failed";
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError" ? "request timed out" : "network error";
}

export type KeySource = () => Promise<string>;
export type Fetch = typeof fetch;

export interface ReaderOptions {
  baseUrl: string;
  key: KeySource;
  fetch?: Fetch;
  now?: () => number;
  /** Measurements younger than this answer refresh=false reads. */
  cacheMs?: number;
  /** The key is re-read from its command after this long. */
  keyTtlMs?: number;
  timeoutMs?: number;
}

/** One Sub2API key: cached usage reads with a single in-flight request. */
export class UsageReader {
  private last: UsageMeasurement | null = null;
  private lastAt = 0;
  private lastOk: UsageMeasurement | null = null;
  private inflight: Promise<UsageMeasurement> | null = null;
  private key: { value: string; at: number } | null = null;
  /** True when the last read did not get a fresh answer from /v1/usage. */
  failed = false;

  constructor(private readonly options: ReaderOptions) {}

  async read(refresh: boolean): Promise<UsageMeasurement> {
    const now = this.now();
    // A dead key is not re-tried by timer reads for a while: Sub2API rate-limits
    // repeated bad auth.
    const ttl =
      this.last?.usage.status === "unauthenticated" || this.last?.usage.status === "expired"
        ? AUTH_BACKOFF_MS
        : (this.options.cacheMs ?? 60_000);
    if (!refresh && this.last && now - this.lastAt < ttl) {
      return this.last;
    }
    this.inflight ??= this.collect().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async apiKey(): Promise<string> {
    const now = this.now();
    if (this.key && now - this.key.at < (this.options.keyTtlMs ?? 600_000)) return this.key.value;
    const value = (await this.options.key()).trim();
    if (!KEY_PATTERN.test(value)) throw new Error("key command printed no single-line key");
    this.key = { value, at: now };
    return value;
  }

  private async collect(): Promise<UsageMeasurement> {
    let usage: Usage;
    let stage: "key" | "request" = "key";
    try {
      const key = await this.apiKey();
      stage = "request";
      const url = `${this.options.baseUrl.replace(/\/+$/, "")}/v1/usage`;
      const response = await (this.options.fetch ?? fetch)(url, {
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
      });
      const text = await response.text();
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
      } catch {
        // Non-JSON body: the HTTP status decides the state.
      }
      if (response.ok) {
        usage = mapUsageBody(body, this.now());
      } else {
        if (response.status === 401) this.key = null;
        usage = mapUsageFailure(response.status, typeof body.code === "string" ? body.code : null);
      }
    } catch (error) {
      usage = {
        status: "error",
        ...account,
        planLabel: null,
        message: failureMessage(error, stage),
      };
    }
    const now = this.now();
    let measurement: UsageMeasurement;
    if (usage.status === "ok") {
      measurement = { accountKey: null, observedAt: now, usage };
      this.lastOk = measurement;
    } else if (usage.status === "error" && this.lastOk) {
      // A transient failure keeps the last known windows, marked stale.
      measurement = markStale(this.lastOk);
    } else {
      measurement = { accountKey: null, observedAt: this.lastOk?.observedAt ?? null, usage };
    }
    this.failed = usage.status !== "ok";
    this.last = measurement;
    this.lastAt = now;
    return measurement;
  }
}
