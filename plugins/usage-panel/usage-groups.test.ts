import { describe, expect, it } from "vitest";
import { budgetWindow, groupUsage, STALE_AFTER_MS } from "./usage-groups.js";
import {
  NOW,
  entry,
  host,
  inHours,
  machine,
  ok,
  pool,
  win,
} from "./usage-test-helpers.js";

describe("groupUsage", () => {
  it("builds one section per provider across machines and sources, dropping signed-out machine entries", () => {
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry(
              "m4-claude",
              "claude-code",
              ok("h@example.com", [win("weekly", 10, 50)]),
            ),
            entry("m4-codex", "codex", { status: "unauthenticated" }),
            entry("m4-x", "acp-x", { status: "not_installed" }),
          ]),
          host("m5", [entry("m5-codex", "codex", null)]),
          pool([
            entry(
              "p-a",
              "claude-code",
              ok("a@example.com", [win("weekly", 20, 40)]),
            ),
            entry("p-b", "codex", ok("b@example.com", [win("weekly", 30, 40)])),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sections.map((s) => s.key)).toEqual(["claude-code", "codex"]);
    const claude = groups.sections[0]!;
    expect(claude.accounts.map((a) => a.label)).toEqual([
      "a@example.com",
      "h@example.com",
    ]);
    expect(groups.sections[1]!.accounts.map((a) => a.id)).toEqual(["p-b"]);
  });

  it("merges only equal non-null account keys and keeps the fresher reading", () => {
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry(
              "m4",
              "codex",
              ok("same@example.com", [win("weekly", 70, 10)]),
              {
                accountKey: "openai:acct:1",
                observedAt: NOW - 30_000,
              },
            ),
            entry(
              "m4-unknown",
              "codex",
              ok("same@example.com", [win("weekly", 5, 10)]),
            ),
          ]),
          pool([
            entry(
              "pool",
              "codex",
              ok("same@example.com", [win("weekly", 60, 10)]),
              {
                accountKey: "openai:acct:1",
                observedAt: NOW - 120_000,
              },
            ),
          ]),
        ],
      },
      NOW,
    );
    const accounts = groups.sections[0]!.accounts;
    expect(accounts).toHaveLength(2);
    expect(accounts[0]!.windows[0]!.usedPercent).toBe(70);
    expect(accounts[0]!.scope).toBe("host");
  });

  it("derives ready, full, new and error states", () => {
    const groups = groupUsage(
      {
        machines: [
          pool([
            entry(
              "d",
              "claude-code",
              ok("d@example.com", [
                win("five-hour", 17, 4),
                win("weekly", 77, 140),
              ]),
            ),
            entry(
              "c",
              "claude-code",
              ok("c@example.com", [
                win("five-hour", 0, null),
                win("weekly", 100, 12),
              ]),
            ),
            entry(
              "e",
              "claude-code",
              ok("e@example.com", [
                win("five-hour", 31, 3),
                win("weekly", 12, 145),
              ]),
            ),
            entry("f", "claude-code", null, { accountLabel: "f@example.com" }),
            entry(
              "g",
              "claude-code",
              { status: "expired" },
              { accountLabel: "g@example.com" },
            ),
          ]),
        ],
      },
      NOW,
    );
    const section = groups.sections[0]!;
    if (section.kind !== "quota") throw new Error("quota expected");
    expect(section.accounts.map((a) => a.state)).toEqual([
      "ready",
      "full",
      "ready",
      "new",
      "error",
    ]);
    expect(section.accounts[1]!.backAt).toBe(inHours(12));
    expect(section.accounts[4]!.message).toBe("Session expired");
    expect(section.accounts[4]!.status).toBe("expired");
  });

  it("treats the pool's not-observed-yet shape as new and keeps an observed empty reading ready", () => {
    const groups = groupUsage(
      {
        machines: [
          pool([
            entry("n", "claude-code", ok("n@example.com", []), {
              observedAt: null,
            }),
            entry("p", "claude-code", ok("p@example.com", [])),
            entry(
              "r",
              "claude-code",
              ok("r@example.com", [win("weekly", 5, 9)]),
            ),
          ]),
        ],
      },
      NOW,
    );
    const section = groups.sections[0]!;
    if (section.kind !== "quota") throw new Error("quota expected");
    expect(section.accounts.map((a) => [a.id, a.state])).toEqual([
      ["n", "new"],
      ["p", "ready"],
      ["r", "ready"],
    ]);
  });

  it("counts a failed refresh with no first reading as an error, not new", () => {
    const groups = groupUsage(
      {
        machines: [
          pool([
            entry("n", "claude-code", ok("n@example.com", []), {
              observedAt: null,
              failure: "Usage could not be collected for this account.",
            }),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sections[0]!.accounts[0]).toMatchObject({
      state: "error",
      message: "Usage could not be collected for this account.",
    });
  });

  it("keeps a known provider in place when all its accounts fail and moves only key-like failures last", () => {
    const failing = (id: string) =>
      entry(id, "claude-code", null, {
        accountLabel: `${id}@example.com`,
        accountKey: `anthropic:account:${id}`,
        failure: "hub down",
      });
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry("go", "acp-go", ok(null, [win("five-hour", 6, 2)])),
          ]),
          pool([failing("a"), failing("b")]),
          machine("source:keys", [
            entry("mw", "acp-reseller", null, {
              accountLabel: "Reseller",
              scope: "shared",
              failure: "key command failed",
            }),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sections.map((s) => s.key)).toEqual([
      "claude-code",
      "acp-go",
      "acp-reseller",
    ]);
    expect(groups.sections[0]!.accounts.map((a) => a.state)).toEqual([
      "error",
      "error",
    ]);
  });

  it("does not count a window whose reset has passed as full", () => {
    const groups = groupUsage(
      {
        machines: [
          pool([
            entry(
              "a",
              "codex",
              ok("a@example.com", [win("weekly", 100, -10 / 60)]),
            ),
            entry("b", "codex", ok("b@example.com", [win("weekly", 40, 9)])),
          ]),
        ],
      },
      NOW,
    );
    const section = groups.sections[0]!;
    if (section.kind !== "quota") throw new Error("quota expected");
    expect(section.accounts[0]).toMatchObject({ state: "ready", backAt: null });
    expect(section.accounts[0]!.windows[0]!.full).toBe(false);
  });

  it("leaves the return time unknown when any full window has no reported reset", () => {
    const groups = groupUsage(
      {
        machines: [
          pool([
            entry(
              "a",
              "codex",
              ok("a@example.com", [
                win("five-hour", 100, 2),
                win("weekly", 100, null),
              ]),
            ),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sections[0]!.accounts[0]).toMatchObject({
      state: "full",
      backAt: null,
    });
  });

  it("labels a host entry with its provider and machine", () => {
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry(
              "go",
              "opencode",
              ok(null, [
                win("five-hour", 6, 2),
                win("weekly", 18, 98),
                win("custom", 41, 456, { label: "Monthly limit" }),
                win("weekly", 3, 98, { model: "big", label: "Weekly · Big" }),
              ]),
              { displayName: "OpenCode Go" },
            ),
          ]),
        ],
      },
      NOW,
    );
    const section = groups.sections[0]!;
    if (section.kind !== "quota") throw new Error("quota expected");
    expect(section.accounts[0]!.windows.map((w) => w.short)).toEqual([
      "5h",
      "7d",
      "1mo",
      "7d",
    ]);
    expect(section.accounts[0]!.label).toBe("OpenCode Go · M4");
  });

  it("flags readings older than the stale threshold without changing the state", () => {
    const old = NOW - 47 * 60_000;
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry("go", "opencode", ok(null, [win("five-hour", 6, 2)])),
          ]),
          pool([
            entry(
              "a",
              "claude-code",
              ok("a@example.com", [win("five-hour", 10, 3)]),
              { observedAt: old },
            ),
            entry(
              "b",
              "claude-code",
              ok("b@example.com", [win("five-hour", 100, 3)]),
              { observedAt: old },
            ),
          ]),
        ],
      },
      NOW,
    );
    const claude = groups.sections.find((s) => s.key === "claude-code")!;
    if (claude.kind !== "quota") throw new Error("quota expected");
    expect(claude.accounts.map((a) => [a.state, a.stale])).toEqual([
      ["ready", true],
      ["full", true],
    ]);
    expect(claude.staleAgeMs).toBe(47 * 60_000);
    expect(
      groups.sections.find((s) => s.key === "opencode")!.staleAgeMs,
    ).toBeNull();
    expect(groups.staleAgeMs).toBe(47 * 60_000);
    expect(groups.staleScope).toBe("shared");
    const edge = groupUsage(
      {
        machines: [
          pool([
            entry("a", "codex", ok("a@example.com", [win("weekly", 1, 9)]), {
              observedAt: NOW - STALE_AFTER_MS,
            }),
          ]),
        ],
      },
      NOW,
    );
    expect(edge.sections[0]!.accounts[0]!.stale).toBe(false);
  });

  it("collects spend-reporting providers into one API keys section, with errors kept as errors", () => {
    const cost = (used: number, limit: number) =>
      win("custom", (used / limit) * 100, 200, {
        label: "Total",
        cost: { usedUsdCents: used * 100, limitUsdCents: limit * 100 },
      });
    const groups = groupUsage(
      {
        machines: [
          machine("source:sub2api", [
            entry("mw", "acp-reseller", ok(null, [cost(18, 50), cost(4, 5)]), {
              accountLabel: "Reseller",
              scope: "shared",
            }),
          ]),
          machine("source:other", [
            entry("bad", "acp-other", null, {
              accountLabel: "Other",
              scope: "shared",
              failure: "key command failed",
            }),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sections.map((s) => s.kind)).toEqual(["budget", "quota"]);
    const keys = groups.sections[0]!;
    if (keys.kind !== "budget") throw new Error("budget expected");
    expect(budgetWindow(keys.accounts[0]!)?.cost).toEqual({
      usedUsdCents: 400,
      limitUsdCents: 500,
    });
    const other = groups.sections[1]!;
    if (other.kind !== "quota") throw new Error("quota expected");
    expect(other.accounts[0]).toMatchObject({
      state: "error",
      message: "key command failed",
    });
    expect(other.accounts[0]!.windows).toEqual([]);
  });

  it("keeps a provider's percent windows in its own section when it also reports spend", () => {
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry(
              "cursor",
              "acp-cursor",
              ok("c@example.com", [
                win("custom", 35, 100, { label: "Plan usage" }),
                win("custom", 25, 100, {
                  label: "On-demand spend",
                  cost: { usedUsdCents: 500, limitUsdCents: 2000 },
                }),
              ]),
            ),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sections.map((s) => s.kind)).toEqual(["quota"]);
    const section = groups.sections[0]!;
    if (section.kind !== "quota") throw new Error("quota expected");
    expect(section.accounts[0]!.windows.map((w) => w.cost !== null)).toEqual([
      false,
      true,
    ]);
  });

  it("shows expired and failing host entries as errors and drops signed-out or missing ones", () => {
    const groups = groupUsage(
      {
        machines: [
          host("m4", [
            entry("codex", "codex", { status: "expired" }),
            entry("go", "acp-go", null, {
              displayName: "OpenCode Go",
              failure: "Go usage API returned 500.",
            }),
            entry("claude", "claude-code", { status: "unauthenticated" }),
            entry("x", "acp-x", { status: "not_installed" }),
            entry("pending", "acp-y", null),
          ]),
        ],
      },
      NOW,
    );
    expect(
      groups.sections.map((s) => [
        s.key,
        s.accounts[0]!.state,
        s.accounts[0]!.message,
      ]),
    ).toEqual([
      ["codex", "error", "Session expired"],
      ["acp-go", "error", "Go usage API returned 500."],
    ]);
  });

  it("reports a source whose inventory failed with nothing listed", () => {
    const groups = groupUsage(
      {
        machines: [
          machine("source:pool", [], {
            error: "Usage resources could not be listed.",
          }),
          host("m4", [
            entry("go", "acp-go", ok(null, [win("five-hour", 6, 2)])),
          ]),
        ],
      },
      NOW,
    );
    expect(groups.sourceErrors).toEqual([
      {
        id: "source:pool",
        label: "Account Pooler",
        message: "Usage resources could not be listed.",
      },
    ]);
    expect(groups.sections.map((s) => s.key)).toEqual(["acp-go"]);
  });

  it("returns nothing for an empty or missing snapshot", () => {
    expect(groupUsage(null, NOW)).toEqual({
      sections: [],
      sourceErrors: [],
      staleAgeMs: null,
      staleScope: null,
    });
  });
});
