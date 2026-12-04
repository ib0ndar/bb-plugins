import { describe, expect, it } from "vitest";
import { collectLegacyRouting, GC_DONE_KEY, LEGACY_KV_PREFIXES, type GcHost } from "./routing-gc";

const LIVE = ["route-hold:d1", "route-outbox:c1", "lastresult:t1", "counters:proj_a", "helper-outbox:c1", "direction-cutover"];
function host(extra: Record<string, unknown> = {}, opts: { shadow?: boolean; failOn?: string } = {}) {
  const kv = new Map<string, unknown>(LIVE.map(k => [k, 1]));
  for (const prefix of LEGACY_KV_PREFIXES) { kv.set(`${prefix}a`, 1); kv.set(`${prefix}b`, { secret: "value-that-must-not-be-logged" }); }
  for (const [k, v] of Object.entries(extra)) kv.set(k, v);
  const logs: string[] = []; let shadow = opts.shadow ?? true; let deletes = 0;
  const h: GcHost = {
    kvGet: async <T,>(k: string) => kv.get(k) as T | undefined,
    kvSet: async (k, v) => { kv.set(k, v); },
    kvList: async prefix => [...kv.keys()].filter(k => k.startsWith(prefix)),
    kvDelete: async k => { if (k === opts.failOn) throw new Error("interrupted"); deletes++; kv.delete(k); },
    removeShadowLogs: async () => { const had = shadow; shadow = false; return had; },
    log: m => { logs.push(m); },
  };
  return { h, kv, logs, deletes: () => deletes };
}

describe("collectLegacyRouting", () => {
  it("deletes every legacy family, keeps live routing keys and stores the marker", async () => {
    const f = host();
    const result = await collectLegacyRouting(f.h);
    expect(result.ran).toBe(true);
    for (const prefix of LEGACY_KV_PREFIXES) expect([...f.kv.keys()].some(k => k.startsWith(prefix))).toBe(false);
    for (const key of LIVE) expect(f.kv.has(key)).toBe(true);
    expect(f.kv.get(GC_DONE_KEY)).toMatchObject({ counts: { "outcome-nudge:": 2, "outcome-input:": 2, "outcome-tell:": 2, "episode:": 2, "shadow-log": 1 } });
  });

  it("preserves verified audits, sweep state and outcome bytes on a collection rerun", async () => {
    const immutable = {
      "resolution-audit:p:op": '{"version":1,"kind":"verified","operationId":"op","members":[{"id":"d","state":"closed","closedAt":7}]}',
      "close-sweep:p": '{"startedAt":1,"lastAt":2,"lastDeliveredAt":0}',
      "route-outcome:p:old": '{"kind":"result","summary":"historical result"}',
    };
    const f = host(immutable);await collectLegacyRouting(f.h);
    f.kv.delete(GC_DONE_KEY);await collectLegacyRouting(f.h);
    for(const [key,value] of Object.entries(immutable))expect(f.kv.get(key)).toBe(value);
  });

  it("logs counts only, never keys or values", async () => {
    const f = host();
    await collectLegacyRouting(f.h);
    expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toMatch(/outcome-nudge: 2/);
    expect(f.logs[0]).not.toMatch(/value-that-must-not-be-logged|outcome-nudge:a/);
  });

  it("is idempotent: a second run does nothing", async () => {
    const f = host();
    await collectLegacyRouting(f.h);
    const before = f.deletes(); f.kv.set("outcome-tell:late", 1);
    expect(await collectLegacyRouting(f.h)).toEqual({ ran: false, counts: {} });
    expect(f.deletes()).toBe(before);
    expect(f.logs).toHaveLength(1);
  });

  it("resumes after an interruption: no marker until every key is gone", async () => {
    const f = host({}, { failOn: "outcome-tell:b" });
    await expect(collectLegacyRouting(f.h)).rejects.toThrow("interrupted");
    expect(f.kv.has(GC_DONE_KEY)).toBe(false);
    const g = { ...f.h, kvDelete: async (k: string) => { f.kv.delete(k); } };
    expect((await collectLegacyRouting(g)).ran).toBe(true);
    for (const prefix of LEGACY_KV_PREFIXES) expect([...f.kv.keys()].some(k => k.startsWith(prefix))).toBe(false);
    for (const key of LIVE) expect(f.kv.has(key)).toBe(true);
  });

  it("ignores a stored key that merely looks similar to a legacy prefix", async () => {
    const f = host({ "outcomes-index": 1, "episodes:x": 1 });
    await collectLegacyRouting(f.h);
    expect(f.kv.has("outcomes-index")).toBe(true);
    expect(f.kv.has("episodes:x")).toBe(true);
  });
});
