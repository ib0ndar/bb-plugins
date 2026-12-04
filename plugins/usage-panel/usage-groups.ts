import type {
  ProviderUsage,
  UsageMachine,
  UsageProvider,
  UsageSnapshot,
  UsageWindow,
  UsageWindowKind,
} from "./usage-schema.js";

export const STALE_AFTER_MS = 15 * 60_000;

export type AccountState = "ready" | "full" | "new" | "error";

export interface GroupedWindow {
  key: string;
  short: string;
  label: string;
  kind: UsageWindowKind;
  model: string | null;
  usedPercent: number;
  resetsAt: string | null;
  cost: UsageWindow["cost"];
  full: boolean;
}

export interface GroupedAccount {
  id: string;
  providerId: string;
  label: string;
  planLabel: string | null;
  state: AccountState;
  status: ProviderUsage["status"] | null;
  stale: boolean;
  ageMs: number | null;
  observedAt: number | null;
  scope: "shared" | "host";
  accountKey: string | null;
  message: string | null;
  backAt: string | null;
  windows: GroupedWindow[];
}

export interface QuotaSection {
  kind: "quota";
  key: string;
  providerId: string;
  provider: UsageProvider;
  accounts: GroupedAccount[];
  staleAgeMs: number | null;
}

export interface BudgetSection {
  kind: "budget";
  key: "api-keys";
  accounts: Array<GroupedAccount & { provider: UsageProvider }>;
  staleAgeMs: number | null;
}

export type UsageSection = QuotaSection | BudgetSection;

export interface SourceError {
  id: string;
  label: string;
  message: string;
}

export interface UsageGroups {
  sections: UsageSection[];
  sourceErrors: SourceError[];
  staleAgeMs: number | null;
  staleScope: "shared" | "host" | null;
}

interface Candidate {
  entry: UsageProvider;
  machine: UsageMachine;
  scope: "shared" | "host";
  order: number;
}

function entryScope(
  entry: UsageProvider,
  machine: UsageMachine,
): "shared" | "host" {
  return entry.scope ?? (machine.id.startsWith("source:") ? "shared" : "host");
}

function shown(candidate: Candidate): boolean {
  if (candidate.scope === "shared") return true;
  const status = candidate.entry.usage?.status;
  return status === undefined
    ? (candidate.entry.failure ?? null) !== null
    : status === "ok" || status === "expired" || status === "error";
}

function better(a: Candidate, b: Candidate): Candidate {
  const okA = a.entry.usage?.status === "ok";
  const okB = b.entry.usage?.status === "ok";
  if (okA !== okB) return okA ? a : b;
  const atA = a.entry.observedAt ?? -1;
  const atB = b.entry.observedAt ?? -1;
  if (atA !== atB) return atA > atB ? a : b;
  return a.scope === "shared" || b.scope !== "shared" ? a : b;
}

const KIND_SHORT: Record<UsageWindowKind, string> = {
  "five-hour": "5h",
  daily: "1d",
  weekly: "7d",
  custom: "",
};

function shortWindow(window: UsageWindow): string {
  const kind = window.kind ?? "custom";
  if (kind !== "custom") return KIND_SHORT[kind];
  const label = window.label.replace(/ · stale$/u, "");
  if (/^five-hour limit$|^5 hours?$/iu.test(label)) return "5h";
  if (/^weekly limit$|^week(ly)?$/iu.test(label)) return "7d";
  if (/^daily limit$|^day$/iu.test(label)) return "1d";
  if (/^monthly limit$|^month(ly)?$|^30 days?$/iu.test(label)) return "1mo";
  return label;
}

function resetPassed(resetsAt: string | null, now: number): boolean {
  return resetsAt !== null && Date.parse(resetsAt) <= now;
}

function groupedWindow(window: UsageWindow, now: number): GroupedWindow {
  const kind = window.kind ?? "custom";
  const model = window.model ?? null;
  const short = shortWindow(window);
  return {
    key: `${kind === "custom" ? window.label : kind}\u0000${model ?? ""}`,
    short,
    label: window.label,
    kind,
    model,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    cost: window.cost,
    full: window.usedPercent >= 100 && !resetPassed(window.resetsAt, now),
  };
}

export function inferredKind(window: GroupedWindow): UsageWindowKind {
  if (window.kind !== "custom") return window.kind;
  if (window.short === "5h") return "five-hour";
  if (window.short === "7d") return "weekly";
  if (window.short === "1d") return "daily";
  return "custom";
}

export function latestReset(windows: GroupedWindow[]): string | null {
  let latest: string | null = null;
  for (const window of windows) {
    if (window.resetsAt === null) return null;
    if (latest === null || Date.parse(window.resetsAt) > Date.parse(latest))
      latest = window.resetsAt;
  }
  return latest;
}

function statusMessage(entry: UsageProvider): string | null {
  switch (entry.usage?.status) {
    case "unauthenticated":
      return "Signed out";
    case "expired":
      return "Session expired";
    case "not_installed":
      return "Not installed";
    case "error":
      return entry.usage.message;
    default:
      return null;
  }
}

function groupedAccount(
  candidate: Candidate,
  now: number,
  staleAfterMs: number,
): GroupedAccount {
  const { entry, machine, scope } = candidate;
  const usage = entry.usage;
  const ok = usage?.status === "ok" ? usage : null;
  const windows = ok?.windows.map((window) => groupedWindow(window, now)) ?? [];
  const observedAt = entry.observedAt ?? null;
  const ageMs = observedAt === null ? null : Math.max(0, now - observedAt);
  const failure = entry.failure ?? null;
  let state: AccountState;
  let message: string | null = null;
  let backAt: string | null = null;
  if (ok === null) {
    message = statusMessage(entry) ?? failure;
    state = message === null ? "new" : "error";
  } else if (observedAt === null && windows.length === 0) {
    message = failure;
    state = failure === null ? "new" : "error";
  } else {
    message = failure;
    const full = windows.filter(
      (window) => window.model === null && window.cost === null && window.full,
    );
    state = full.length > 0 ? "full" : "ready";
    backAt = latestReset(full);
  }
  const label =
    entry.accountLabel ??
    ok?.accountEmail ??
    (scope === "host"
      ? `${entry.displayName} · ${machine.displayName}`
      : entry.displayName);
  return {
    id: entry.id,
    providerId: entry.providerId,
    label,
    planLabel: ok?.planLabel ?? null,
    state,
    status: usage?.status ?? null,
    stale: ok !== null && ageMs !== null && ageMs > staleAfterMs,
    ageMs,
    observedAt,
    scope,
    accountKey: entry.accountKey ?? null,
    message,
    backAt,
    windows,
  };
}

function maxAge(accounts: GroupedAccount[]): number | null {
  let age: number | null = null;
  for (const account of accounts)
    if (account.stale && account.ageMs !== null)
      age = Math.max(age ?? 0, account.ageMs);
  return age;
}

function quotaSection(
  providerId: string,
  provider: UsageProvider,
  accounts: GroupedAccount[],
): QuotaSection {
  return {
    kind: "quota",
    key: providerId,
    providerId,
    provider,
    accounts,
    staleAgeMs: maxAge(accounts),
  };
}

export function groupUsage(
  snapshot: UsageSnapshot | null,
  now: number,
  staleAfterMs: number = STALE_AFTER_MS,
): UsageGroups {
  const candidates: Candidate[] = [];
  let order = 0;
  for (const machine of snapshot?.machines ?? [])
    for (const entry of machine.providers)
      candidates.push({
        entry,
        machine,
        scope: entryScope(entry, machine),
        order: order++,
      });
  const merged = new Map<string, Candidate>();
  const visible: Candidate[] = [];
  for (const candidate of candidates.filter(shown)) {
    const accountKey = candidate.entry.accountKey ?? null;
    if (accountKey === null) {
      visible.push(candidate);
      continue;
    }
    const key = JSON.stringify([candidate.entry.providerId, accountKey]);
    const previous = merged.get(key);
    if (previous === undefined) {
      merged.set(key, candidate);
      visible.push(candidate);
      continue;
    }
    const winner = better(previous, candidate);
    if (winner !== previous) {
      const index = visible.indexOf(previous);
      visible[index] = { ...winner, order: previous.order };
      merged.set(key, visible[index]!);
    }
  }
  visible.sort(
    (a, b) =>
      Number(a.scope !== "shared") - Number(b.scope !== "shared") ||
      a.order - b.order,
  );
  const byProvider = new Map<
    string,
    { provider: UsageProvider; accounts: GroupedAccount[]; first: number }
  >();
  for (const [position, candidate] of visible.entries()) {
    const account = groupedAccount(candidate, now, staleAfterMs);
    const group = byProvider.get(candidate.entry.providerId);
    if (group) group.accounts.push(account);
    else
      byProvider.set(candidate.entry.providerId, {
        provider: candidate.entry,
        accounts: [account],
        first: position,
      });
  }
  const quota: QuotaSection[] = [];
  const keyFailures: QuotaSection[] = [];
  const budget: BudgetSection["accounts"] = [];
  const groups = [...byProvider.entries()].sort(
    (a, b) => a[1].first - b[1].first,
  );
  for (const [providerId, group] of groups) {
    const windows = group.accounts.flatMap((account) => account.windows);
    if (
      windows.length === 0 &&
      group.accounts.every(
        (account) =>
          account.state === "error" &&
          account.scope === "shared" &&
          account.accountKey === null,
      )
    ) {
      keyFailures.push(
        quotaSection(providerId, group.provider, group.accounts),
      );
      continue;
    }
    if (windows.length > 0 && windows.every((window) => window.cost !== null))
      for (const account of group.accounts)
        budget.push({ ...account, provider: group.provider });
    else quota.push(quotaSection(providerId, group.provider, group.accounts));
  }
  const sections: UsageSection[] = [...quota];
  if (budget.length > 0)
    sections.push({
      kind: "budget",
      key: "api-keys",
      accounts: budget,
      staleAgeMs: maxAge(budget),
    });
  sections.push(...keyFailures);
  const everyAccount = sections.flatMap((section) => section.accounts);
  const staleShared = maxAge(
    everyAccount.filter((account) => account.scope === "shared"),
  );
  const staleAny = maxAge(everyAccount);
  return {
    sections,
    sourceErrors: (snapshot?.machines ?? []).flatMap((machine) =>
      machine.error !== null && machine.providers.length === 0
        ? [
            {
              id: machine.id,
              label: machine.displayName,
              message: machine.error,
            },
          ]
        : [],
    ),
    staleAgeMs: staleShared ?? staleAny,
    staleScope:
      staleShared !== null ? "shared" : staleAny !== null ? "host" : null,
  };
}

export function budgetWindow(account: GroupedAccount): GroupedWindow | null {
  let best: GroupedWindow | null = null;
  for (const window of account.windows)
    if (
      window.cost !== null &&
      (best === null || window.usedPercent > best.usedPercent)
    )
      best = window;
  return best;
}
