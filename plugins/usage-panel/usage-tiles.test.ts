import { describe, expect, it } from "vitest";
import { groupUsage, type GroupedWindow } from "./usage-groups.js";
import type { UsageProvider, UsageWindow } from "./usage-schema.js";
import {
  NOW,
  entry,
  host,
  machine,
  ok,
  pool,
  win,
} from "./usage-test-helpers.js";
import {
  paceFraction,
  ringTone,
  usageTiles,
  type QuotaTile,
  type UsageTile,
} from "./usage-tiles.js";

const HOUR = 3_600_000;

function grouped(
  kind: GroupedWindow["kind"],
  resetHours: number | null,
  extra: Partial<GroupedWindow> = {},
): GroupedWindow {
  return {
    key: kind,
    short: kind === "five-hour" ? "5h" : kind === "daily" ? "1d" : "7d",
    label: "Limit",
    kind,
    model: null,
    usedPercent: 40,
    resetsAt:
      resetHours === null
        ? null
        : new Date(NOW + resetHours * HOUR).toISOString(),
    cost: null,
    full: false,
    ...extra,
  };
}

function tilesOf(
  providers: UsageProvider[],
  hostEntries: UsageProvider[] = [],
) {
  const groups = groupUsage(
    {
      machines: [
        pool(providers),
        ...(hostEntries.length > 0 ? [host("m4", hostEntries)] : []),
      ],
    },
    NOW,
  );
  return usageTiles(groups.sections, NOW);
}

function only<K extends UsageTile["kind"]>(
  tiles: UsageTile[],
  kind: K,
): Extract<UsageTile, { kind: K }> {
  expect(tiles).toHaveLength(1);
  const tile = tiles[0]!;
  if (tile.kind !== kind) throw new Error(`${kind} expected, got ${tile.kind}`);
  return tile as Extract<UsageTile, { kind: K }>;
}

const big = (tile: QuotaTile) => tile.windows[0]!;
const small = (tile: QuotaTile) => tile.windows[1] ?? null;
const pace = (tile: QuotaTile) => paceFraction(tile.windows[0]!, NOW);

describe("paceFraction", () => {
  it("measures elapsed time against each known window length", () => {
    expect(paceFraction(grouped("five-hour", 4), NOW)).toBeCloseTo(0.2);
    expect(paceFraction(grouped("daily", 6), NOW)).toBeCloseTo(0.75);
    expect(paceFraction(grouped("weekly", 84), NOW)).toBeCloseTo(0.5);
  });

  it("keeps the pace for custom windows by label inference of 5h, 1d and 7d", () => {
    expect(
      paceFraction(grouped("custom", 4, { short: "5h" }), NOW),
    ).toBeCloseTo(0.2);
    expect(
      paceFraction(grouped("custom", 6, { short: "1d" }), NOW),
    ).toBeCloseTo(0.75);
    expect(
      paceFraction(grouped("custom", 84, { short: "7d" }), NOW),
    ).toBeCloseTo(0.5);
    const labelled = only(
      tilesOf([
        entry(
          "go",
          "acp-go",
          ok(null, [win("custom", 30, 84, { label: "Weekly limit" })]),
        ),
      ]),
      "quota",
    );
    expect(big(labelled).kind).toBe("custom");
    expect(pace(labelled)).toBeCloseTo(0.5);
  });

  it("draws nothing for an unknown kind, a missing reset or a full window", () => {
    expect(
      paceFraction(grouped("custom", 10, { short: "1mo" }), NOW),
    ).toBeNull();
    expect(paceFraction(grouped("weekly", null), NOW)).toBeNull();
    expect(
      paceFraction(
        grouped("weekly", 10, { usedPercent: 100, full: true }),
        NOW,
      ),
    ).toBeNull();
    expect(
      paceFraction(grouped("weekly", 10, { resetsAt: "not a date" }), NOW),
    ).toBeNull();
  });

  it("clamps clock skew: a passed reset is a full pace, a reset beyond the window is zero", () => {
    expect(paceFraction(grouped("weekly", -1), NOW)).toBe(1);
    expect(paceFraction(grouped("five-hour", 6), NOW)).toBe(0);
  });
});

describe("ringTone", () => {
  it("is neutral below 90, warns from 90 and is critical only when full", () => {
    expect(ringTone(89, false)).toBe("neutral");
    expect(ringTone(90, false)).toBe("warn");
    expect(ringTone(100, false)).toBe("warn");
    expect(ringTone(100, true)).toBe("crit");
  });
});

describe("usageTiles", () => {
  it("puts the weekly window in the big ring and five-hour in the small one", () => {
    const tile = only(
      tilesOf([
        entry(
          "a",
          "claude-code",
          ok("a@example.com", [
            win("five-hour", 36, 2),
            win("weekly", 96, 134),
          ]),
        ),
      ]),
      "quota",
    );
    expect(big(tile).kind).toBe("weekly");
    expect(big(tile).usedPercent).toBe(96);
    expect(small(tile).usedPercent).toBe(36);
    expect(pace(tile)).toBeCloseTo((168 - 134) / 168);
    expect(tile.full).toBe(false);
  });

  it("drops the small ring when there is no five-hour window", () => {
    const tile = only(
      tilesOf([
        entry("a", "codex", ok("a@example.com", [win("weekly", 28, 123)])),
      ]),
      "quota",
    );
    expect(small(tile)).toBeNull();
  });

  it("falls back to the most used window without a weekly one and never repeats five-hour", () => {
    const month = win("custom", 41, 456, { label: "Monthly limit" });
    const withMonth = only(
      tilesOf([
        entry("go", "acp-go", ok(null, [win("five-hour", 6, 2), month])),
      ]),
      "quota",
    );
    expect(big(withMonth).short).toBe("1mo");
    expect(small(withMonth).short).toBe("5h");
    expect(pace(withMonth)).toBeNull();
    const fiveOnly = only(
      tilesOf([entry("go", "acp-go", ok(null, [win("five-hour", 60, 2)]))]),
      "quota",
    );
    expect(big(fiveOnly).short).toBe("5h");
    expect(small(fiveOnly)).toBeNull();
    expect(pace(fiveOnly)).toBeCloseTo(0.6);
  });

  it("shows the weekly window first, then five-hour and monthly companions, at most three", () => {
    const tile = only(
      tilesOf([
        entry(
          "go",
          "acp-go",
          ok(null, [
            win("custom", 46, 400, { label: "Monthly limit" }),
            win("weekly", 0, 160),
            win("five-hour", 1, 3),
            win("daily", 12, 20),
          ]),
        ),
      ]),
      "quota",
    );
    expect(tile.windows.map((window) => window.short)).toEqual([
      "7d",
      "5h",
      "1d",
    ]);
    const go = only(
      tilesOf([
        entry(
          "go",
          "acp-go",
          ok(null, [
            win("custom", 46, 400, { label: "Monthly limit" }),
            win("weekly", 0, 160),
            win("five-hour", 1, 3),
          ]),
        ),
      ]),
      "quota",
    );
    expect(go.windows.map((window) => window.short)).toEqual([
      "7d",
      "5h",
      "1mo",
    ]);
  });

  it("prefers all-model windows and keeps per-model and spend windows out of the rings", () => {
    const tile = only(
      tilesOf([
        entry(
          "a",
          "claude-code",
          ok("a@example.com", [
            win("weekly", 100, 50, { model: "fable", label: "Weekly · fable" }),
            win("weekly", 20, 50),
            win("custom", 90, 50, {
              label: "Extra",
              cost: { usedUsdCents: 900, limitUsdCents: 1000 },
            }),
          ]),
        ),
      ]),
      "quota",
    );
    expect(big(tile).model).toBeNull();
    expect(big(tile).usedPercent).toBe(20);
  });

  it("marks the tile full when only the five-hour ring is full and returns when it resets", () => {
    const tile = only(
      tilesOf([
        entry(
          "a",
          "claude-code",
          ok("a@example.com", [
            win("five-hour", 100, 2),
            win("weekly", 40, 84),
          ]),
        ),
      ]),
      "quota",
    );
    expect(tile.full).toBe(true);
    expect(big(tile).full).toBe(false);
    expect(small(tile).full).toBe(true);
    expect(tile.backAt).toBe(small(tile).resetsAt);
    expect(pace(tile)).toBeCloseTo(0.5);
    const both = only(
      tilesOf([
        entry(
          "a",
          "claude-code",
          ok("a@example.com", [
            win("five-hour", 100, 2),
            win("weekly", 100, 30),
          ]),
        ),
      ]),
      "quota",
    );
    expect(both.backAt).toBe(big(both).resetsAt);
  });

  it("marks a full big window and gives no pace arc", () => {
    const tile = only(
      tilesOf([
        entry(
          "a",
          "claude-code",
          ok("a@example.com", [
            win("five-hour", 0, null),
            win("weekly", 100, 4.5),
          ]),
        ),
      ]),
      "quota",
    );
    expect(tile.full).toBe(true);
    expect(tile.backAt).toBe(big(tile).resetsAt);
    expect(pace(tile)).toBeNull();
    expect(small(tile).usedPercent).toBe(0);
  });

  it("builds a pay-as-you-go tile from the dollar budget with today's spend when reported", () => {
    const cost = (
      label: string,
      kind: UsageWindow["kind"],
      used: number,
      limit: number,
    ) =>
      win(kind, (used / limit) * 100, 20, {
        label,
        cost: { usedUsdCents: used, limitUsdCents: limit },
      });
    const daily = only(
      tilesOf([
        entry(
          "mw",
          "acp-reseller",
          ok(null, [
            cost("Total", "custom", 1840, 5000),
            cost("Daily limit", "daily", 130, 1000),
          ]),
          { accountLabel: "Reseller" },
        ),
      ]),
      "budget",
    );
    expect(daily.budget.cost).toEqual({
      usedUsdCents: 1840,
      limitUsdCents: 5000,
    });
    expect(daily.usedPercent).toBeCloseTo(36.8);
    expect(daily.today?.cost.usedUsdCents).toBe(130);
    const total = only(
      tilesOf([
        entry(
          "mw",
          "acp-reseller",
          ok(null, [cost("Total", "custom", 500, 5000)]),
          {
            accountLabel: "Reseller",
          },
        ),
      ]),
      "budget",
    );
    expect(total.today).toBeNull();
  });

  it("shows today's spend from the budget window itself when that window is daily", () => {
    const tile = only(
      tilesOf([
        entry(
          "mw",
          "acp-reseller",
          ok(null, [
            win("daily", 36, 20, {
              label: "Daily limit",
              cost: { usedUsdCents: 1800, limitUsdCents: 5000 },
            }),
            win("custom", 12, 400, {
              label: "Monthly limit",
              cost: { usedUsdCents: 6000, limitUsdCents: 50000 },
            }),
          ]),
          { accountLabel: "Reseller" },
        ),
      ]),
      "budget",
    );
    expect(tile.budget.cost).toEqual({
      usedUsdCents: 1800,
      limitUsdCents: 5000,
    });
    expect(tile.today?.cost.usedUsdCents).toBe(1800);
  });

  it("turns errors into problem tiles with a short action and keeps sign-in to accounts", () => {
    const tiles = usageTiles(
      groupUsage(
        {
          machines: [
            pool([
              entry(
                "blocked",
                "claude-code",
                { status: "error", message: "Access blocked (HTTP 403)" },
                { accountKey: "anthropic:account:blocked" },
              ),
              entry(
                "refused",
                "claude-code",
                {
                  status: "error",
                  message: "connect ECONNREFUSED 104.18.0.1:443",
                },
                { accountKey: "anthropic:account:refused" },
              ),
              entry(
                "expired",
                "claude-code",
                { status: "expired" },
                { accountKey: "anthropic:account:expired" },
              ),
              entry("failed", "codex", null, {
                accountKey: "openai:chatgpt:x",
                failure: "hub down",
              }),
            ]),
            machine("source:keys", [
              entry("mw", "acp-reseller", null, {
                accountLabel: "Reseller",
                scope: "shared",
                failure: "key command failed",
              }),
              entry(
                "sub",
                "acp-sub",
                { status: "expired" },
                { accountLabel: "Sub key", scope: "shared" },
              ),
            ]),
          ],
        },
        NOW,
      ).sections,
      NOW,
    );
    expect(
      tiles.map((tile) =>
        tile.kind === "problem"
          ? [tile.key, tile.action, tile.signIn, tile.keySource]
          : tile.kind,
      ),
    ).toEqual([
      ["blocked", "403 · Fix", false, false],
      ["refused", "Fix", false, false],
      ["expired", "Sign in", true, false],
      ["failed", "Fix", false, false],
      ["mw", "Key · Fix", false, true],
      ["sub", "Key · Fix", false, true],
    ]);
  });

  it("shows a dashed no-reading tile for a new account and a no-limits tile for an observed empty one", () => {
    const tiles = tilesOf([
      entry("n", "claude-code", ok("n@example.com", []), { observedAt: null }),
      entry("e", "claude-code", ok("e@example.com", [])),
    ]);
    expect(
      tiles.map((tile) => (tile.kind === "empty" ? tile.reason : tile.kind)),
    ).toEqual(["new", "no-limits"]);
  });

  it("orders tiles by provider then account in group order", () => {
    const tiles = tilesOf(
      [
        entry("c1", "claude-code", ok("a@example.com", [win("weekly", 1, 9)])),
        entry("x1", "codex", ok("b@example.com", [win("weekly", 1, 9)])),
        entry("c2", "claude-code", ok("c@example.com", [win("weekly", 1, 9)])),
      ],
      [entry("go", "acp-go", ok(null, [win("five-hour", 6, 2)]))],
    );
    expect(tiles.map((tile) => tile.key)).toEqual(["c1", "c2", "x1", "go"]);
  });
});
