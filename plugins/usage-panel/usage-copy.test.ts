import { describe, expect, it } from "vitest";
import { sentence, tileTip, windowResetLine } from "./usage-copy.js";
import { groupUsage } from "./usage-groups.js";
import {
  liveSnapshot,
  sourceErrorSnapshot,
  stalePoolSnapshot,
  STORY_NOW,
} from "./usage-story-fixtures.js";
import { usageTiles, type UsageTile } from "./usage-tiles.js";

function tile(snapshot: typeof liveSnapshot, id: string): UsageTile {
  const found = usageTiles(
    groupUsage(snapshot, STORY_NOW).sections,
    STORY_NOW,
  ).find((item) => item.key === id);
  if (found === undefined) throw new Error(`missing ${id}`);
  return found;
}

describe("tile tooltip copy", () => {
  it("lists every window with its percent and reset", () => {
    expect(tileTip(tile(liveSnapshot, "pool-d"), STORY_NOW)).toEqual([
      "d@example.com · Max 5x",
      expect.stringMatching(/^5h · 17% used\. Resets in 3h 20m \(.+\)$/u),
      expect.stringMatching(/^7d · 77% used\. Resets in 3d 3h \(.+\)$/u),
      expect.stringMatching(/^7d · Fable · 64% used\. Resets in 3d 3h/u),
    ]);
    expect(tileTip(tile(liveSnapshot, "pool-c"), STORY_NOW)).toEqual([
      "c@example.com · Pro",
      "5h · 0% used. Window not started: no reset pending.",
      expect.stringMatching(/^7d · 100% used\. Full\. Back in 12h 8m \(.+\)$/u),
    ]);
  });

  it("says why a tile has no rings", () => {
    expect(tileTip(tile(liveSnapshot, "pool-f"), STORY_NOW)).toEqual([
      "f@example.com · Pro",
      "No reading yet: the account was just added.",
    ]);
  });

  it("shows the dollar amounts of a budget", () => {
    expect(tileTip(tile(liveSnapshot, "sub2api-reseller"), STORY_NOW)).toEqual([
      "Reseller",
      expect.stringMatching(
        /^1d · \$18\.00 of \$50 \(36%\)\. Resets in 5h 50m/u,
      ),
      expect.stringMatching(
        /^Monthly spend · \$60\.00 of \$500 \(12%\)\. Resets in 19d/u,
      ),
    ]);
  });

  it("keeps the error message and the action for problem tiles", () => {
    expect(
      tileTip(tile(sourceErrorSnapshot, "sub2api-reseller"), STORY_NOW),
    ).toEqual([
      "Reseller",
      "Budget unavailable",
      "key command failed.",
      "Fix it in the source plugin’s settings.",
    ]);
    const lines = tileTip(tile(sourceErrorSnapshot, "pool-x"), STORY_NOW);
    expect(lines[2]).toBe(
      "Usage could not be collected for this account. Try refreshing usage.",
    );
    expect(lines.join("\n")).not.toContain("..");
  });

  it("adds the snapshot age to stale pooled accounts", () => {
    expect(
      tileTip(tile(stalePoolSnapshot, "pool-d"), STORY_NOW).at(-1),
    ).toMatch(/^Snapshot 47m old \(.+\)\. May have changed\.$/u);
  });

  it("ends source messages with exactly one period", () => {
    expect(sentence("key command failed")).toBe("key command failed.");
    expect(sentence("Usage resources could not be listed.")).toBe(
      "Usage resources could not be listed.",
    );
  });

  it("says a passed reset is due instead of back in now", () => {
    const window = {
      key: "weekly",
      short: "7d",
      label: "Weekly limit",
      kind: "weekly" as const,
      model: null,
      usedPercent: 100,
      resetsAt: new Date(STORY_NOW - 600_000).toISOString(),
      cost: null,
      full: false,
    };
    expect(windowResetLine(window, STORY_NOW)).toBe(
      "Reset due. Waiting for a fresh reading.",
    );
  });
});
