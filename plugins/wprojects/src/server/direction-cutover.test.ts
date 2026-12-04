import { describe, expect, it, vi } from "vitest";
import { KV_KEYS, type ServerAdapter } from "../types";
import { markDirectionCutover } from "./direction-cutover";

const store = (initial?: unknown) => {
  const kv = new Map<string, unknown>(initial === undefined ? [] : [[KV_KEYS.directionCutover, initial]]);
  return { kv, a: { kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }) } as unknown as Pick<ServerAdapter, "kvGet" | "kvSet"> };
};

describe("direction cutover mark", () => {
  it("stores the time on first activation", async () => {
    const s = store();
    expect(await markDirectionCutover(s.a, 100)).toBe(100);
    expect(s.kv.get(KV_KEYS.directionCutover)).toEqual({ at: 100 });
  });
  it("keeps the mark across reload and upgrade", async () => {
    const s = store();
    await markDirectionCutover(s.a, 100);
    expect(await markDirectionCutover(s.a, 900)).toBe(100);
    expect(s.kv.get(KV_KEYS.directionCutover)).toEqual({ at: 100 });
  });
  it("leaves a mark written by an earlier release unchanged", async () => {
    const s = store({ at: 5 });
    expect(await markDirectionCutover(s.a, 900)).toBe(5);
    expect(s.a.kvSet).not.toHaveBeenCalled();
  });
});
