/**
 * The adapter: bb's own thread facts turned into one {@link AttentionObservation}, and back.
 *
 * The ending is derived as Nudger derived it (recovery.ts § apply): the newest root turn
 * (`turn/started` without a parent tool call), its `turn/completed`, and the last `agentMessage`
 * item of that *same* attempt. Its `seq` is the revision a later admission compares against, since
 * a message id alone does not move when the same message is rewritten.
 *
 * Reading is deliberately conservative: when the history in the window does not prove an ending —
 * no root turn, no completion after the message, an attempt boundary in between — the reader
 * answers null and the engine abstains instead of guessing. A Stop and a later owner request are
 * compared by `seq`, not by millisecond timestamps.
 */
import type { ContinuationPort } from "./admission.js";
import { applyRow, completedPlanOf, createCursor, endingOf, replay, type CursorEnding, type CursorState } from "./cursor.js";
import type { CompletedPlanProof } from "../../thread-turn.js";
import type { AttentionHost, AttentionObservation } from "./watcher.js";
import { readPaused, readRecord, type Kv } from "./store.js";

/**
 * The thread calls this module needs, injected by the adapter. Named as a port, not as the SDK: the
 * plugin's only `bb.sdk` access lives in `bb-adapter-server.ts`, where the guard expects it.
 */
export interface ThreadPort {
  get(args: { threadId: string }, view?: "inventory"): Promise<ThreadRow>;
  listEvents(args: { threadId: string; order: "desc" | "asc"; limit?: string; afterSeq?: string; beforeSeq?: string; types?: readonly string[] }): Promise<EventRow[]>;
  listChildren(args: { parentThreadId?: string; limit?: number }): Promise<ThreadRow[]>;
}

/** The one sender the attention engine may use, injected from the adapter. */
export type { ContinuationPort } from "./admission.js";

export interface ThreadRow {
  id: string;
  status: string;
  parentThreadId: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  visibility: string;
  originPluginId?: string | null;
  latestAttentionAt?: number | null;
  statusChangedAt?: number;
}

export interface EventRow {
  seq: number;
  type: string;
  createdAt?: number;
  scope: { kind: string; turnId?: string };
  data: Record<string, unknown>;
}

/** Settings as `bb.settings.define` hands them back; only the keys the engine reads. */
export interface AttentionSettings {
  get(): Promise<{ enabled?: boolean; typesafeApiKey?: string; apiEndpoint?: string; model?: string; keyCheckUrl?: string }>;
}

/** Stock accepts at most 100 events per request. Keep the existing 10,000-event replay budget. */
const HISTORY_PAGE_SIZE = 100;
const HISTORY_MAX_EVENTS = 10_000;
const CHILD_LIMIT = 200;
const HISTORY_TYPES = ["turn/started", "turn/completed", "item/completed", "system/thread/interrupted",
  "thread/context/cleared", "thread/compacted", "client/turn/requested", "client/turn/rejected", "turn/input/accepted"] as const;

/** Why this thread is none of the engine's business, or null when it is. */
export function exclusion(thread: ThreadRow, ownPluginId: string): string | null {
  if (thread.deletedAt !== null) return "deleted";
  if (thread.archivedAt !== null) return "archived";
  if (thread.visibility !== "visible") return "hidden";
  if (thread.parentThreadId !== null) return "child";
  if (thread.originPluginId === ownPluginId) return "own";
  return null;
}

/**
 * The ending a history proves. Rows may arrive in any order: they are folded in `seq` order, so a
 * window that starts mid-attempt yields null instead of a plausible-looking guess.
 */
export function readEnding(rows: readonly EventRow[]): (CursorEnding & { knownStop: boolean; ownerReplied: boolean }) | null {
  const cursor = replay(rows);
  const ending = endingOf(cursor);
  return ending ? { ...ending, knownStop: cursor.knownStop, ownerReplied: cursor.ownerReplied } : null;
}

/** Ready includes proved absence. Unavailable is not a substitute for a verified empty history. */
export type DisplayObservation = { status: "unavailable" } | { status: "excluded"; reason: string } | {
  status: "ready";
  historySeq: number;
  threadStatus: string;
  attentionAt: number;
  statusChangedAt?: number;
  runId: string | null;
  runContinuationId: string | null;
  manualStop: boolean;
  ownerReplied: boolean;
  ownerReplyAccepted: boolean;
  message: { id: string; revision: number } | null;
  messageAt?: number;
  ending: CursorEnding | null;
  completedPlan?: CompletedPlanProof;
};

export type SdkAttentionHost = AttentionHost & {
  observeDisplay(threadId: string): Promise<DisplayObservation>;
};

/**
 * Reads a thread's history in order and keeps the cursor, so the next observation only reads what
 * arrived since. Returns null when the history cannot be read to its end: an unreadable or
 * implausibly long history means no ending is proven, and the engine abstains.
 */
async function readCursor(threads: ThreadPort, cursor: CursorState, threadId: string): Promise<CursorState | null> {
  for (let page = 0; page < HISTORY_MAX_EVENTS / HISTORY_PAGE_SIZE; page += 1) {
    let rows: EventRow[];
    try {
      rows = await threads.listEvents({
        threadId, order: "asc", limit: String(HISTORY_PAGE_SIZE),
        ...(cursor.seq > 0 ? { afterSeq: String(cursor.seq) } : {}),
        types: HISTORY_TYPES,
      });
    } catch {
      return null;
    }
    const fresh = rows.filter(row => row.seq > cursor.seq).sort((a, b) => a.seq - b.seq);
    for (const row of fresh) applyRow(cursor, row);
    if (rows.length < HISTORY_PAGE_SIZE) return cursor;
    // A repeated full page does not prove the end of the window.
    if (fresh.length === 0) return null;
  }
  return null;
}

export function createSdkHost(options: {
  threads: ThreadPort;
  send: ContinuationPort;
  kv: Kv;
  settings: AttentionSettings;
  ownPluginId: string;
  log(message: string): void;
  now?(): number;
}): SdkAttentionHost {
  const now = options.now ?? (() => Date.now());
  /** One cursor per thread: history is read once in order, then only the new rows. */
  const cursors = new Map<string, CursorState>();
  const reading = new Map<string, Promise<CursorState | null>>();
  async function readHistory(threadId: string): Promise<CursorState | null> {
    // Do not share an in-flight observation: a send's read may begin after an owner reply
    // which an older display request could not see. Serialize and make a new native read.
    const next = (reading.get(threadId) ?? Promise.resolve()).then(async () => {
      const held = cursors.get(threadId);
      const cursor = await readCursor(options.threads, held ? structuredClone(held) : createCursor(), threadId);
      if (cursor) cursors.set(threadId, cursor);
      return cursor;
    });
    reading.set(threadId, next);
    try {
      return await next;
    } finally {
      if (reading.get(threadId) === next) reading.delete(threadId);
    }
  }
  return {
    kv: options.kv,
    async enabled(threadId, source) {
      try {
        const record = await readRecord(options.kv, threadId);
        source?.(record.autoContinue === null);
        if (record.autoContinue !== null) return record.autoContinue;
        const enabled = (await options.settings.get()).enabled;
        return enabled === undefined ? false : typeof enabled === "boolean" ? enabled : null;
      } catch {
        return null;
      }
    },
    async paused() {
      return readPaused(options.kv).catch(() => null);
    },
    async observe(threadId) {
      const thread = await options.threads.get({ threadId });
      const excluded = exclusion(thread, options.ownPluginId);
      const waitingOn = excluded ? null : await runningChildren(options.threads, threadId);
      const cursor = await readHistory(threadId);
      if (!cursor) return null;
      const ending = endingOf(cursor);
      if (!ending) return null;
      return {
        threadId,
        excluded,
        status: thread.status,
        runId: ending.runId,
        messageId: ending.messageId,
        messageRevision: ending.messageRevision,
        finalText: ending.finalText,
        knownStop: cursor.knownStop,
        ownerReplied: cursor.ownerReplied,
        waitingOn,
      };
    },
    async observeDisplay(threadId) {
      try {
        const thread = await options.threads.get({ threadId }, "inventory");
        const excluded = exclusion(thread, options.ownPluginId);
        if (excluded) return { status: "excluded", reason: excluded };
        const attentionAt = thread.latestAttentionAt;
        if (typeof attentionAt !== "number" || !Number.isFinite(attentionAt)) return { status: "unavailable" };
        const cursor = await readHistory(threadId);
        if (!cursor) return { status: "unavailable" };
        const { runId, knownStop, ownerReplied, ownerReplyAccepted, message } = cursor;
        const completedPlan = thread.status === "idle" ? completedPlanOf(cursor) : undefined;
        return {
          status: "ready", historySeq:cursor.seq, threadStatus: thread.status,
          attentionAt, statusChangedAt:thread.statusChangedAt, runId, runContinuationId: cursor.runContinuationId ?? null, manualStop: knownStop, ownerReplied, ownerReplyAccepted,
          message: message && { id: message.id, revision: message.revision },
          ...(typeof message?.at === "number" && Number.isFinite(message.at) ? { messageAt: message.at } : {}),
          ending: endingOf(cursor),
          ...(completedPlan ? { completedPlan } : {}),
        };
      } catch {
        return { status: "unavailable" };
      }
    },
    exclusion(observation) {
      return observation.excluded;
    },
    send(args) {
      return options.send(args);
    },
    after(ms, run) {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    now,
    log: options.log,
  };
}

/** Statuses that mean the child has stopped; anything else, and any unreadable list, holds. */
const SETTLED = new Set(["idle", "completed", "failed", "cancelled", "errored", "archived", "deleted"]);

/**
 * A thread whose own subthread is still running has not really stopped. A child list that cannot be
 * read is treated as "something may still run", so a nudge is withheld rather than fired blind.
 * Workflows have no read here yet.
 */
async function runningChildren(threads: ThreadPort, threadId: string): Promise<"subthread" | null> {
  try {
    const children = await threads.listChildren({ parentThreadId: threadId, limit: CHILD_LIMIT });
    return children.some((child) => !SETTLED.has(child.status)) ? "subthread" : null;
  } catch {
    return "subthread";
  }
}
