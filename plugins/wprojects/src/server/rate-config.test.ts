import { describe, expect, it } from "vitest";
import { configSchema } from "./brain";
import { DEFAULT_CAPS } from "../types";

const base = { version: 1, projectId: "proj_test", coordinator: { providerId: "codex", model: "x", effort: "low" }, threads: { providerId: "codex", model: "x", effort: "low" }, coordinatorThreadId: null, paused: false, caps: { maxSpawns: 20, maxReports: 100 } };

describe("rate window configuration", () => {
  it("preserves old explicit lifetime caps and accepts optional window fields", () => {
    expect(configSchema.parse(base).caps).toEqual({ maxSpawns: 20, maxReports: 100 });
    const caps = { ...base.caps, spawnsPerWindow: 0, reportsPerWindow: 120, windowMs: 3600000 };
    expect(configSchema.parse({ ...base, caps }).caps).toEqual({ maxSpawns: 20, maxReports: 100, spawnsPerWindow: 0, windowMs: 3600000 });
  });
  it("rejects invalid windows and bounds stored history", () => {
    for (const caps of [{ spawnsPerWindow: -1 },  { windowMs: 0 }, { windowMs: 0.5 }]) {
      expect(configSchema.safeParse({ ...base, caps: { ...base.caps, ...caps } }).success).toBe(false);
    }
  });
  it("sets higher lifetime fuses for newly created projects", () => {
    expect(DEFAULT_CAPS).toMatchObject({ maxSpawns: 500 });
  });
});
