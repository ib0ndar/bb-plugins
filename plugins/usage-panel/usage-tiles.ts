import type { UsageProvider, UsageWindowKind } from "./usage-schema.js";
import {
  budgetWindow,
  inferredKind,
  latestReset,
  type GroupedAccount,
  type GroupedWindow,
  type UsageSection,
} from "./usage-groups.js";

const HOUR_MS = 3_600_000;

const WINDOW_LENGTH_MS: Partial<Record<UsageWindowKind, number>> = {
  "five-hour": 5 * HOUR_MS,
  daily: 24 * HOUR_MS,
  weekly: 7 * 24 * HOUR_MS,
};

export type RingTone = "neutral" | "warn" | "crit";

interface TileBase {
  key: string;
  provider: UsageProvider;
  account: GroupedAccount;
}

export interface QuotaTile extends TileBase {
  kind: "quota";
  windows: GroupedWindow[];
  full: boolean;
  backAt: string | null;
}

export interface BudgetTile extends TileBase {
  kind: "budget";
  budget: GroupedWindow & { cost: NonNullable<GroupedWindow["cost"]> };
  today: (GroupedWindow & { cost: NonNullable<GroupedWindow["cost"]> }) | null;
  usedPercent: number;
  full: boolean;
}

export interface ProblemTile extends TileBase {
  kind: "problem";
  action: string;
  signIn: boolean;
  keySource: boolean;
}

export interface EmptyTile extends TileBase {
  kind: "empty";
  reason: "new" | "no-limits";
}

export type UsageTile = QuotaTile | BudgetTile | ProblemTile | EmptyTile;

export function ringTone(usedPercent: number, full: boolean): RingTone {
  if (full) return "crit";
  return usedPercent >= 90 ? "warn" : "neutral";
}

export function paceFraction(
  window: GroupedWindow,
  now: number,
): number | null {
  const length = WINDOW_LENGTH_MS[inferredKind(window)];
  if (length === undefined || window.resetsAt === null || window.full)
    return null;
  const resetsAt = Date.parse(window.resetsAt);
  if (Number.isNaN(resetsAt)) return null;
  const elapsed = length - (resetsAt - now);
  return Math.min(1, Math.max(0, elapsed / length));
}

function highest(windows: GroupedWindow[]): GroupedWindow | null {
  let best: GroupedWindow | null = null;
  for (const window of windows)
    if (best === null || window.usedPercent > best.usedPercent) best = window;
  return best;
}

const COMPANION_ORDER = ["5h", "1d", "7d", "1mo"];
const MAX_RINGS = 3;

export function ringWindows(account: GroupedAccount): GroupedWindow[] {
  const limits = account.windows.filter((window) => window.cost === null);
  const shared = limits.filter((window) => window.model === null);
  const pool = shared.length > 0 ? shared : limits;
  const main =
    pool.find((window) => inferredKind(window) === "weekly") ?? highest(pool);
  if (main === null) return [];
  const companions: GroupedWindow[] = [];
  for (const short of COMPANION_ORDER) {
    if (short === main.short) continue;
    const window = pool.find((candidate) => candidate.short === short);
    if (window !== undefined) companions.push(window);
  }
  return [main, ...companions].slice(0, MAX_RINGS);
}

function withCost(
  window: GroupedWindow | null | undefined,
): BudgetTile["budget"] | null {
  return window?.cost == null ? null : { ...window, cost: window.cost };
}

const HTTP_CODE =
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s+code)?)[\s:=]+([45]\d\d)\b/iu;

export function httpCode(message: string | null): string | null {
  return HTTP_CODE.exec(message ?? "")?.[1] ?? null;
}

function problemAction(
  account: GroupedAccount,
  signIn: boolean,
  keySource: boolean,
): string {
  if (signIn) return "Sign in";
  const code = httpCode(account.message);
  if (code !== null) return `${code} · Fix`;
  return keySource ? "Key · Fix" : "Fix";
}

export function accountTile(
  provider: UsageProvider,
  account: GroupedAccount,
  now: number,
): UsageTile {
  const key = account.id;
  if (account.state === "error") {
    const keySource = account.scope === "shared" && account.accountKey === null;
    const signIn =
      !keySource &&
      (account.status === "unauthenticated" || account.status === "expired");
    return {
      kind: "problem",
      key,
      provider,
      account,
      action: problemAction(account, signIn, keySource),
      signIn,
      keySource,
    };
  }
  if (account.state === "new")
    return { kind: "empty", key, provider, account, reason: "new" };
  const windows = ringWindows(account);
  if (windows.length > 0) {
    const full = windows.filter((window) => window.full);
    return {
      kind: "quota",
      key,
      provider,
      account,
      windows,
      full: full.length > 0,
      backAt: latestReset(full),
    };
  }
  const budget = withCost(budgetWindow(account));
  if (budget === null)
    return { kind: "empty", key, provider, account, reason: "no-limits" };
  const usedPercent =
    (budget.cost.usedUsdCents / budget.cost.limitUsdCents) * 100;
  const today =
    inferredKind(budget) === "daily"
      ? budget
      : withCost(
          account.windows.find(
            (window) =>
              window.cost !== null && inferredKind(window) === "daily",
          ),
        );
  return {
    kind: "budget",
    key,
    provider,
    account,
    budget,
    today,
    usedPercent,
    full: budget.full,
  };
}

export function usageTiles(sections: UsageSection[], now: number): UsageTile[] {
  return sections.flatMap((section) =>
    section.kind === "quota"
      ? section.accounts.map((account) =>
          accountTile(section.provider, account, now),
        )
      : section.accounts.map((account) =>
          accountTile(account.provider, account, now),
        ),
  );
}
