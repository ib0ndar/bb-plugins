// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import { groupUsage } from "./usage-groups.js";
import { UsageTiles } from "./usage-popover.js";
import { formatDay } from "./usage-format.js";
import type { UsageProvider } from "./usage-schema.js";
import { NOW, entry, inHours, ok, pool, win } from "./usage-test-helpers.js";
import { usageTiles } from "./usage-tiles.js";

installTestPluginRuntime();
afterEach(cleanup);

function renderTiles(providers: UsageProvider[]) {
  const tiles = usageTiles(
    groupUsage({ machines: [pool(providers)] }, NOW).sections,
    NOW,
  );
  const view = render(<UsageTiles tiles={tiles} now={NOW} />);
  return [...view.container.querySelectorAll<HTMLElement>("[data-usage-tile]")];
}

describe("usage tiles", () => {
  it("shows the spend of a dollar budget in the ring and its limit below", () => {
    const [tile] = renderTiles([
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
    ]);
    expect(tile?.querySelector("[data-ring-main]")?.textContent).toBe("$18");
    expect(tile?.querySelector("[data-usage-bottom]")?.textContent).toBe(
      "of $50",
    );
  });

  it("shows what is left of a monthly dollar budget and its reset day", () => {
    const [tile] = renderTiles([
      entry(
        "assistant",
        "acp-reseller",
        ok(null, [
          win("custom", 73, 24 * 23, {
            label: "Monthly budget",
            cost: { usedUsdCents: 13842, limitUsdCents: 19000 },
          }),
        ]),
        { accountLabel: "Assistant" },
      ),
    ]);
    expect(tile?.querySelector("[data-ring-main]")?.textContent).toBe("$138");
    expect(tile?.querySelector("[data-usage-bottom]")?.textContent).toBe(
      `$51.58 left · ${formatDay(inHours(24 * 23))}`,
    );
  });

  it("shows the limit without a reset and zero left when overspent", () => {
    const tiles = renderTiles([
      entry(
        "a",
        "acp-reseller",
        ok(null, [
          win("custom", 50, null, {
            label: "Monthly budget",
            cost: { usedUsdCents: 9500, limitUsdCents: 19000 },
          }),
        ]),
      ),
      entry(
        "b",
        "acp-reseller",
        ok(null, [
          win("custom", 105, 24, {
            label: "Monthly budget",
            cost: { usedUsdCents: 19950, limitUsdCents: 19000 },
          }),
        ]),
      ),
    ]);
    expect(
      tiles[0]?.querySelector("[data-usage-bottom]")?.textContent,
    ).toBe("of $190");
    expect(
      tiles[1]?.querySelector("[data-usage-bottom]")?.textContent,
    ).toMatch(/^\$0 left · /u);
  });

  it("keeps the limit and today's spend when a separate daily cost window exists", () => {
    const [tile] = renderTiles([
      entry(
        "assistant",
        "acp-reseller",
        ok(null, [
          win("custom", 73, 24 * 23, {
            label: "Monthly budget",
            cost: { usedUsdCents: 13842, limitUsdCents: 19000 },
          }),
          win("daily", 4, 6, {
            cost: { usedUsdCents: 412, limitUsdCents: 10000 },
          }),
        ]),
        { accountLabel: "Assistant" },
      ),
    ]);
    expect(tile?.querySelector("[data-usage-bottom]")?.textContent).toBe(
      "of $190 · today $4.12",
    );
  });

  it("shows no reset day for a five-hour dollar budget", () => {
    const [tile] = renderTiles([
      entry(
        "a",
        "acp-reseller",
        ok(null, [
          win("five-hour", 40, 3, {
            cost: { usedUsdCents: 400, limitUsdCents: 1000 },
          }),
        ]),
      ),
    ]);
    expect(tile?.querySelector("[data-usage-bottom]")?.textContent).toBe(
      "of $10",
    );
  });

  it("keeps a long plan chip beside the name only when both fit, never clipping the name", () => {
    const [tile] = renderTiles([
      entry(
        "go",
        "acp-opencode-go",
        ok("user13@example.com", [win("weekly", 3, 100)], "OpenCode Go"),
      ),
    ]);
    const name = tile?.querySelector("[data-usage-tile-name]");
    expect(name?.textContent).toBe("user13");
    expect(
      tile?.querySelector("[data-usage-tile-plan]")?.textContent,
    ).toBe("OpenCode Go");
    expect(
      tile?.querySelector("[data-usage-tile-head]")?.className,
    ).toContain("flex-wrap");
  });

  it("marks every ring of a stale reading with ~", () => {
    const [tile] = renderTiles([
      entry(
        "a",
        "claude-code",
        ok("a@example.com", [win("five-hour", 36, 2), win("weekly", 60, 84)]),
        { observedAt: NOW - 47 * 60_000 },
      ),
    ]);
    expect(tile?.querySelector("[data-ring-main]")?.textContent).toBe("~60%");
    expect(tile?.querySelector('[data-usage-mini="5h"]')?.textContent).toBe(
      "~36%",
    );
  });

  it("tints a tile whose five-hour ring is full and keeps the main ring's reset below", () => {
    const [tile] = renderTiles([
      entry(
        "a",
        "claude-code",
        ok("a@example.com", [win("five-hour", 100, 2), win("weekly", 40, 84)]),
      ),
    ]);
    expect(tile?.hasAttribute("data-usage-tile-full")).toBe(true);
    expect(tile?.querySelector("[data-usage-bottom]")?.textContent).toBe(
      "7d · 3d 12h",
    );
    expect(
      tile
        ?.querySelector('[data-usage-mini="5h"] [data-ring-arc]')
        ?.getAttribute("class"),
    ).toContain("text-destructive");
    expect(tile?.querySelector("[data-ring-main]")?.className).not.toContain(
      "text-destructive",
    );
  });

  it("draws a blue even-pace tick on the main ring that turns red once usage is ahead of it", () => {
    const [behind, ahead] = renderTiles([
      entry("a", "codex", ok("a@example.com", [win("weekly", 20, 84)])),
      entry("b", "codex", ok("b@example.com", [win("weekly", 70, 84)])),
    ]);
    const tick = behind?.querySelector("[data-pace-tick]");
    expect(tick?.getAttribute("data-pace-tick")).toBe("0.500");
    expect(tick?.getAttribute("class")).toContain("text-[#77d7ff]");
    expect(
      ahead?.querySelector("[data-pace-tick]")?.hasAttribute("data-pace-over"),
    ).toBe(true);
    expect(
      ahead?.querySelector("[data-pace-tick]")?.getAttribute("class"),
    ).toContain("text-destructive");
    expect(behind?.querySelectorAll("[data-pace-tick]")).toHaveLength(1);
  });

  it("swaps a mini ring into the main ring when it is clicked", () => {
    const [tile] = renderTiles([
      entry(
        "go",
        "acp-go",
        ok(null, [
          win("weekly", 0, 160),
          win("five-hour", 1, 3),
          win("custom", 46, 400, { label: "Monthly limit" }),
        ]),
        { accountLabel: "OpenCode Go" },
      ),
    ]);
    const minis = () =>
      [...tile!.querySelectorAll<HTMLElement>("[data-usage-mini]")].map(
        (mini) => mini.dataset.usageMini,
      );
    expect(
      tile?.querySelector("[data-ring-main]")?.getAttribute("data-ring-main"),
    ).toBe("7d");
    expect(minis()).toEqual(["5h", "1mo"]);
    const monthly = tile!.querySelector<HTMLElement>(
      '[data-usage-mini="1mo"]',
    )!;
    monthly.focus();
    fireEvent.click(monthly);
    expect(tile?.querySelector("[data-ring-main]")?.textContent).toBe("46%");
    expect(tile?.querySelector("[data-usage-bottom]")?.textContent).toMatch(
      /^1mo · /u,
    );
    expect(minis()).toEqual(["5h", "7d"]);
    expect(
      (document.activeElement as HTMLElement | null)?.dataset.usageMini,
    ).toBe("7d");
  });

  it("shows no hover popup and no title text", () => {
    const view = render(
      <UsageTiles
        tiles={usageTiles(
          groupUsage(
            {
              machines: [
                pool([
                  entry(
                    "a",
                    "codex",
                    ok("a@example.com", [win("weekly", 20, 84)]),
                  ),
                ]),
              ],
            },
            NOW,
          ).sections,
          NOW,
        )}
        now={NOW}
      />,
    );
    const tile =
      view.container.querySelector<HTMLElement>("[data-usage-tile]")!;
    fireEvent.pointerEnter(tile);
    fireEvent.focus(tile);
    expect(view.queryByRole("tooltip")).toBeNull();
    expect(view.container.querySelector("[title]")).toBeNull();
    expect(tile.getAttribute("aria-label")).toContain("a@example.com");
  });
});
