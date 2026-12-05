/**
 * Persisted attention state: one record per thread plus the global pause.
 *
 * Rows live under `attention.` in the plugin's JSON KV. A point read distinguishes a
 * verified absence from unavailable data. Sweeps can skip invalid entries without replacing them.
 */
import { z } from "zod";
import { judgeResponseSchema } from "./contract.js";
import type { NudgeState } from "./admission.js";

export const RECORD_PREFIX = "attention.thread.";
export const PAUSED_KEY = "attention.paused";

/** The structural slice of `bb.storage.kv` this module needs; tests pass a Map. */
export interface Kv {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

export const endingSchema = z.object({
  runId: z.string(),
  messageId: z.string(),
  messageRevision: z.number().int().nonnegative(),
});

export type Ending = z.infer<typeof endingSchema>;

const answerFields = judgeResponseSchema.shape.answers.shape;

export const storedVerdictSchema = z.object({
  classification: z.string(),
  confidence: z.number(),
  action: z.string().default(""),
  gate: z.string().default(""),
  at: z.number(),
  ending: answerFields.ending.unwrap().shape.choice.optional(),
  boundary: answerFields.boundary.shape.choice.optional(),
  waitsOn: answerFields.waits_on.unwrap().shape.choice.optional(),
});

export const recordSchema = z.object({
  version: z.literal(1),
  threadId: z.string(),
  /** Nudges sent with nothing else reaching the thread in between. */
  streak: z.number().int().nonnegative(),
  /** Continuations of any kind sent to this thread since its first record. */
  sent: z.number().int().nonnegative(),
  /** Per-thread override; null follows the plugin setting. */
  autoContinue: z.boolean().nullable(),
  pausedAt: z.number().nullable(),
  lastEnding: endingSchema.nullable(),
  lastState: z.enum(["pending", "cancelled", "sent", "withheld"]).nullable(),
  /** Which gate decided the last ending; the feed shows it without re-deriving anything. */
  lastGate: z.string().nullable().default(null),
  lastSentAt: z.number().nullable(),
  /** One typed result per ending: what the judge said and what the engine did about it. */
  lastVerdict: storedVerdictSchema.nullable().default(null),
  updatedAt: z.number(),
});

export type ThreadRecord = z.infer<typeof recordSchema>;

export function emptyRecord(threadId: string, now = 0): ThreadRecord {
  return {
    version: 1,
    threadId,
    streak: 0,
    sent: 0,
    autoContinue: null,
    pausedAt: null,
    lastEnding: null,
    lastState: null,
    lastGate: null,
    lastSentAt: null,
    lastVerdict: null,
    updatedAt: now,
  };
}

const key = (threadId: string) => `${RECORD_PREFIX}${threadId}`;

export class AttentionStateUnavailable extends Error {
  constructor(readonly kind: "read-failed" | "invalid", message: string) {
    super(message);
    this.name = "AttentionStateUnavailable";
  }
}

/**
 * Reads one row. Only the SDK's undefined (missing key) proves an empty record. A broken read or
 * an unrecognized value must not become an inherited setting or be overwritten by a decision.
 */
export async function readRecord(kv: Kv, threadId: string, report?: (reason: string) => void): Promise<ThreadRecord> {
  let stored: unknown;
  try {
    stored = await kv.get(key(threadId));
  } catch {
    const message = "the attention record could not be read";
    report?.(message);
    throw new AttentionStateUnavailable("read-failed", message);
  }
  if (stored === undefined) return emptyRecord(threadId);
  const parsed = recordSchema.safeParse(stored);
  if (parsed.success && parsed.data.threadId === threadId) return parsed.data;
  const message = "the attention record is not a valid version 1 record for this thread";
  report?.(message);
  throw new AttentionStateUnavailable("invalid", message);
}

export async function saveRecord(kv: Kv, record: ThreadRecord, now = Date.now()): Promise<ThreadRecord> {
  const next = { ...record, updatedAt: now };
  await kv.set(key(record.threadId), next);
  return next;
}

/** A continuation actually left for the thread: one more nudge in the streak. */
export function countSent(record: ThreadRecord, now: number): ThreadRecord {
  return { ...record, streak: record.streak + 1, sent: record.sent + 1, lastSentAt: now, lastState: "sent" };
}

/**
 * Something else reached the thread — the owner, a new root turn, a finished subthread.
 * Nudger counts the streak that way, so the fourth nudge never happens.
 */
export function countQuiet(record: ThreadRecord): ThreadRecord {
  return record.streak === 0 ? record : { ...record, streak: 0 };
}

export async function forgetRecord(kv: Kv, threadId: string): Promise<void> {
  await kv.delete(key(threadId));
}

export async function readPaused(kv: Kv): Promise<boolean> {
  let stored: unknown;
  try {
    stored = await kv.get(PAUSED_KEY);
  } catch {
    throw new AttentionStateUnavailable("read-failed", "the attention pause could not be read");
  }
  if (stored === undefined) return false;
  if (typeof stored === "boolean") return stored;
  throw new AttentionStateUnavailable("invalid", "the attention pause is not a boolean");
}

// A write starting or finishing invalidates any admission that sampled the previous pause.
const pauseGenerations = new WeakMap<Kv, {pending:number}>();
export const pauseWrites = (kv:Kv) => pauseGenerations.get(kv);

export async function writePaused(kv: Kv, paused: boolean): Promise<void> {
  pauseGenerations.set(kv,{pending:(pauseWrites(kv)?.pending ?? 0)+1});
  try { await kv.set(PAUSED_KEY, paused); }
  finally { pauseGenerations.set(kv,{pending:pauseWrites(kv)!.pending-1}); }
}

export async function listRecords(kv: Kv, threadIds?: readonly string[], unavailable?: Set<string>): Promise<ThreadRecord[]> {
  const rows: ThreadRecord[] = [];
  const wanted = threadIds && new Set(threadIds.map(key));
  if (wanted?.size === 0) return rows;
  let keys: string[];
  try {
    keys = await kv.list(RECORD_PREFIX);
  } catch (error) {
    if (unavailable) throw error;
    return rows;
  }
  for (const rowKey of keys) {
    if (wanted && !wanted.has(rowKey)) continue;
    const parsed = recordSchema.safeParse(await kv.get(rowKey).catch(() => undefined));
    if (parsed.success && key(parsed.data.threadId) === rowKey) rows.push(parsed.data);
    else unavailable?.add(rowKey.slice(RECORD_PREFIX.length));
  }
  return rows;
}

export type { NudgeState };
