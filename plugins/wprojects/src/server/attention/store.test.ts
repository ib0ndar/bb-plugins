import { endingFact } from "../../ending-fact.js";
import { describe, expect, it } from "vitest";
import {
  countQuiet,
  countSent,
  emptyRecord,
  forgetRecord,
  listRecords,
  PAUSED_KEY,
  readPaused,
  readRecord,
  RECORD_PREFIX,
  saveRecord,
  writePaused,
  type Kv,
} from "./store.js";

function memoryKv(seed: Record<string, unknown> = {}): Kv & { rows: Map<string, unknown> } {
  const rows = new Map(Object.entries(seed));
  return {
    rows,
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async set(key: string, value: unknown) { rows.set(key, value); },
    async delete(key: string) { rows.delete(key); },
    async list(prefix = "") { return [...rows.keys()].filter((key) => key.startsWith(prefix)); },
  };
}

describe("attention store", () => {
  it("reads an empty record for a thread that has none", async () => {
    const record = await readRecord(memoryKv(), "thr_a");
    expect(record).toEqual(emptyRecord("thr_a"));
  });

  it("reads a prior finished verdict without guessing its ending or rewriting it", async () => {
    const ending = { runId: "run", messageId: "message", messageRevision: 2 };
    const old = { ...emptyRecord("thr_a"), lastEnding: ending, lastGate: "finished",
      lastVerdict: { classification: "finished", confidence: 1, action: "finished", gate: "finished", at: 10 } };
    const key = RECORD_PREFIX + old.threadId;
    const kv = memoryKv({ [key]: old });
    const read = await readRecord(kv, old.threadId);
    expect(read).toEqual(old);
    expect(endingFact(read, ending)).toBeNull();
    expect(kv.rows.get(key)).toBe(old);
  });

  it("retains a typed next actor only when present in a version-one verdict", async () => {
    const kv = memoryKv();
    const ending = {runId:"run",messageId:"message",messageRevision:2};
    const verdict = {classification:"finished",confidence:1,action:"finished",gate:"finished",at:10,
      ending:"report",boundary:"finished"} as const;
    const legacy = {...emptyRecord("legacy"),lastEnding:ending,lastGate:"finished",lastVerdict:verdict};
    await saveRecord(kv,legacy);
    await saveRecord(kv,{...legacy,threadId:"owner",lastVerdict:{...verdict,waitsOn:"operator"}});
    const owner = await readRecord(kv,"owner");
    const old = await readRecord(kv,"legacy");
    expect(owner.lastVerdict?.waitsOn).toBe("operator");
    expect(endingFact(owner,ending)).toBeNull();
    expect(old.lastVerdict?.waitsOn).toBeUndefined();
    expect(endingFact(old,ending)).toBe("finished");
  });

  it("reports a corrupt row as invalid and skips it in a sweep", async () => {
    const kv = memoryKv({ [`${RECORD_PREFIX}thr_a`]: { version: 9, threadId: "thr_a" } });
    await expect(readRecord(kv, "thr_a")).rejects.toMatchObject({ kind: "invalid" });
    expect(await listRecords(kv)).toEqual([]);
  });

  it("ignores a row stored under another thread's key", async () => {
    const kv = memoryKv({ [`${RECORD_PREFIX}thr_b`]: { ...emptyRecord("thr_a"), threadId: "thr_a" } });
    await expect(readRecord(kv, "thr_b")).rejects.toMatchObject({ kind: "invalid" });
    expect(await listRecords(kv)).toEqual([]);
  });

  it("counts a sent continuation and resets the streak when something else arrives", async () => {
    const kv = memoryKv();
    let record = await saveRecord(kv, emptyRecord("thr_a"), 100);
    record = countSent(record, 200);
    record = await saveRecord(kv, record, 200);
    expect(record.streak).toBe(1);
    expect(record.lastSentAt).toBe(200);
    expect(record.lastState).toBe("sent");

    record = await saveRecord(kv, countQuiet(record), 300);
    const read = await readRecord(kv, "thr_a");
    expect(read.streak).toBe(0);
    expect(read.sent).toBe(1);
    expect(read.updatedAt).toBe(300);
  });

  it("round-trips the global pause", async () => {
    const kv = memoryKv();
    expect(await readPaused(kv)).toBe(false);
    await writePaused(kv, true);
    expect(await readPaused(kv)).toBe(true);
  });

  it("distinguishes stored null or non-boolean values from missing keys", async () => {
    const kv = memoryKv({ [RECORD_PREFIX + "thr_a"]: null, [PAUSED_KEY]: 0 });
    await expect(readRecord(kv, "thr_a")).rejects.toMatchObject({ kind: "invalid" });
    await expect(readPaused(kv)).rejects.toMatchObject({ kind: "invalid" });
  });

  it("distinguishes a rejected KV read from missing keys", async () => {
    const kv = memoryKv();
    kv.get = async () => { throw Error("offline"); };
    await expect(readRecord(kv, "thr_a")).rejects.toMatchObject({ kind: "read-failed" });
    await expect(readPaused(kv)).rejects.toMatchObject({ kind: "read-failed" });
  });

  it("lists only attention thread rows", async () => {
    const kv = memoryKv({ "other.row": true });
    await saveRecord(kv, emptyRecord("thr_a"));
    await saveRecord(kv, emptyRecord("thr_b"));
    expect((await listRecords(kv, ["thr_a","absent"])).map(row=>row.threadId)).toEqual(["thr_a"]);
    expect(await listRecords(kv, [])).toEqual([]);
    expect((await listRecords(kv)).map((row) => row.threadId).sort()).toEqual(["thr_a", "thr_b"]);
  });

  it("deletes a record", async () => {
    const kv = memoryKv();
    await saveRecord(kv, emptyRecord("thr_a"));
    await forgetRecord(kv, "thr_a");
    expect(await readRecord(kv, "thr_a")).toEqual(emptyRecord("thr_a"));
  });
});

describe("unknown record versions", () => {
  it("reports a row it cannot parse instead of silently blanking it", async () => {
    const kv = memoryKv();
    const future = { version: 2, threadId: "thr_a", streak: 5, sent: 5 };
    await kv.set("attention.thread.thr_a", future);
    const reasons: string[] = [];
    await expect(readRecord(kv, "thr_a", reason => reasons.push(reason))).rejects.toMatchObject({ kind: "invalid" });
    expect(reasons.join(" ")).toContain("not a valid version 1 record");
    // The row itself stays: a migration needs it.
    expect(await kv.get("attention.thread.thr_a")).toEqual(future);
  });

  it("treats a missing row as an empty one without reporting", async () => {
    const kv = memoryKv();
    const reasons: string[] = [];
    expect(await readRecord(kv, "thr_missing", reason => reasons.push(reason))).toMatchObject({ threadId: "thr_missing", streak: 0 });
    expect(reasons).toHaveLength(0);
  });
});
