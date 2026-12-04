import type {
  ProviderUsage,
  UsageMachine,
  UsageProvider,
  UsageWindow,
} from "./usage-schema.js";

export const NOW = Date.parse("2026-11-29T18:10:00.000Z");
export const inHours = (hours: number) =>
  new Date(NOW + hours * 3_600_000).toISOString();

export function win(
  kind: UsageWindow["kind"],
  usedPercent: number,
  resetHours: number | null,
  extra: Partial<UsageWindow> = {},
): UsageWindow {
  return {
    kind,
    model: null,
    label: kind === "five-hour" ? "Five-hour limit" : "Weekly limit",
    usedPercent,
    resetsAt: resetHours === null ? null : inHours(resetHours),
    cost: null,
    ...extra,
  };
}

export function ok(
  email: string | null,
  windows: UsageWindow[],
  planLabel = "Pro",
): ProviderUsage {
  return { status: "ok", accountEmail: email, planLabel, windows };
}

export function entry(
  id: string,
  providerId: string,
  usage: ProviderUsage | null,
  extra: Partial<UsageProvider> = {},
): UsageProvider {
  return {
    id,
    providerId,
    accountLabel: null,
    displayName: providerId === "codex" ? "Codex" : "Claude",
    logoUrl: null,
    icon: null,
    strings: { iconTint: null },
    signInHint: "Sign in.",
    expiredHint: "Sign in again.",
    usage,
    observedAt: usage?.status === "ok" ? NOW - 60_000 : null,
    accountKey: null,
    failure: null,
    ...extra,
  };
}

export function machine(
  id: string,
  providers: UsageProvider[],
  extra: Partial<UsageMachine> = {},
): UsageMachine {
  return {
    id,
    displayName: id.startsWith("source:") ? "Account Pooler" : "M4",
    status: "connected",
    providers,
    error: null,
    ...extra,
  };
}

export const pool = (providers: UsageProvider[]) =>
  machine(
    "source:pool",
    providers.map((p) => ({ ...p, scope: "shared" })),
  );
export const host = (id: string, providers: UsageProvider[]) =>
  machine(
    id,
    providers.map((p) => ({ ...p, scope: "host" })),
  );
