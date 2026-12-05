/**
 * The engine, wired to the plugin's events: one stopped ending in, at most one continuation out.
 *
 * Everything it touches outside itself — reading a thread, sending, timers, the clock, settings —
 * arrives through {@link AttentionHost}, so the whole path runs in unit tests against fakes and the
 * host wiring stays a thin adapter. The order is Nudger's: judge the ending, plan what follows,
 * then re-check right before sending.
 *
 * Three rules keep it honest under a real event stream:
 * - work for one thread runs in one lane, so two `idle` observations never decide at once;
 * - one ending is judged once, however many observations reach it;
 * - a verdict is written only while it still describes the ending the thread has.
 * The admission is made twice on purpose: once to plan, once inside the send at dispatch, where the
 * pause, the exclusion and the thread's real state are read afresh.
 */
import { admissionRefusal, SERVICE_CLOSED, type Admission, type ContinuationPort, type ScheduledContinuation } from "./admission.js";
import { sameEnding } from "../../ending-fact.js";
import { CONFIDENCE_FLOOR, type JudgeClassifier, type JudgeJudgment } from "./contract.js";
import { isCheckIn } from "./policy.js";
import { planContinuation } from "./schedule.js";
import { AttentionStateUnavailable, countQuiet, countSent, listRecords, pauseWrites, readRecord, saveRecord, storedVerdictSchema, type Ending, type Kv, type ThreadRecord } from "./store.js";

/** The text a continuation sends; Nudger's wording, kept. */
export const CONTINUATION_TEXT = "please continue";

/** What the host knows about one thread at one moment. */
export interface AttentionObservation {
  threadId: string;
  /** Why this thread is none of the engine's business (child, hidden, plugin-owned), or null. */
  excluded: string | null;
  /** `idle` is the only status that means the turn really stopped. */
  status: string;
  runId: string;
  messageId: string;
  messageRevision: number;
  finalText: string;
  knownStop: boolean;
  ownerReplied: boolean;
  waitingOn: "subthread" | "workflow" | null;
}

export interface AttentionHost {
  readonly kv: Kv;
  /** Auto-continue for this thread: its own override, otherwise the plugin setting. */
  enabled(threadId: string, source?: (inherited: boolean) => void): Promise<boolean | null>;
  /** The plugin-wide pause. */
  paused(): Promise<boolean | null>;
  /** Read the thread again; null when it is gone or its history no longer proves an ending. */
  observe(threadId: string): Promise<AttentionObservation | null>;
  /** The thread is none of our business right now (child, hidden, archived, own plugin). */
  exclusion(observation: AttentionObservation): string | null;
  /**
   * Send one continuation. The host runs `admit` inside the send, after ordering and immediately
   * before the host call, and answers whether the text left or why it did not.
   */
  send: ContinuationPort;
  /** Run `run` after `ms`; the returned function cancels it. */
  after(ms: number, run: () => void): () => void;
  now(): number;
  log(message: string): void;
}

export interface AttentionOptions {
  host: AttentionHost;
  /** The judge for the current settings, or null when none is configured. */
  judge(): JudgeClassifier | null;
}

export interface AttentionDecision {
  threadId: string;
  action: string;
  gate: string;
  reason: string;
  /** Delay until the send, when one was scheduled. */
  delayMs: number | null;
  judgment: JudgeJudgment | null;
}

const endingOf = (observation: AttentionObservation): Ending => ({
  runId: observation.runId, messageId: observation.messageId, messageRevision: observation.messageRevision,
});

const endingKey = (ending: Ending): string => `${ending.runId}:${ending.messageId}:${ending.messageRevision}`;
export const continuationDeliveryId = (threadId: string, ending: Ending): string => `attention:${threadId}:${endingKey(ending)}`;

interface LiveTimer { ending: Ending; stop: () => void }
const CONTROLS_CHANGED = { admit: false, gate: "controls-changed", reason: "Continuation settings changed or are being written" } as const;

export function createAttention(options: AttentionOptions) {
  const { host } = options;
  const timers = new Map<string, LiveTimer>();
  const lanes = new Map<string, Promise<unknown>>();
  /** Endings being judged right now: a second observation of the same ending does not ask twice. */
  const judging = new Map<string, string>();
  let closed = false;
  const lifetime = new AbortController();
  let settingsVersion = 0;
  const overrideVersions = new Map<string, { writing: boolean }>();

  /** One lane per thread for decisions and receipt settlement, never the SDK send itself. */
  function lane<T>(threadId: string, run: () => Promise<T>): Promise<T> {
    const previous = lanes.get(threadId) ?? Promise.resolve();
    const next = previous.then(run, run);
    lanes.set(threadId, next.catch(() => undefined));
    return next;
  }

  function stopTimer(threadId: string, reason: string): LiveTimer | undefined {
    const timer = timers.get(threadId);
    if (!timer) return;
    timers.delete(threadId);
    timer.stop();
    host.log(`Attention continuation for ${threadId} cancelled: ${reason}`);
    return timer;
  }

  async function cancel(threadId: string, reason: string, gate = "nudge-cancelled"): Promise<void> {
    const timer = stopTimer(threadId, reason);
    if (!timer) return;
    await settle(threadId, timer.ending, current => ({ ...current, lastState: "cancelled", lastGate: gate }))
      .catch(cause => host.log(`Attention cancel record for ${threadId} failed: ${String(cause)}`));
  }

  async function cancelAll(reason: string, gate?: string): Promise<void> {
    await Promise.all([...timers.keys()].map(threadId => cancel(threadId, reason, gate)));
  }

  const report = (threadId: string) => (reason: string) => host.log(`Attention record for ${threadId}: ${reason}`);
  const readDecision = (threadId: string) => readRecord(host.kv, threadId, report(threadId)).catch((error: unknown) => {
    if (error instanceof AttentionStateUnavailable) return null;
    throw error;
  });

  async function record(threadId: string, change: (current: ThreadRecord) => ThreadRecord): Promise<ThreadRecord> {
    return saveRecord(host.kv, change(await readRecord(host.kv, threadId, report(threadId))), host.now());
  }

  /** Compare and stamp in the lane that can replace the ending. A late receipt owns no newer row. */
  function settle(threadId: string, ending: Ending, change: (current: ThreadRecord) => ThreadRecord): Promise<void> {
    return lane(threadId, async () => {
      const current = await readDecision(threadId);
      if (current?.lastState === "pending" && sameEnding(current.lastEnding, ending)) {
        await saveRecord(host.kv, change(current), host.now());
      }
    });
  }

  /** Called inside the lane. Any new decision displaces the old timer, even with no new delay. */
  async function decide(threadId: string, ending: Ending, decision: Pick<ThreadRecord, "lastState" | "lastGate"> &
    Partial<Pick<ThreadRecord, "lastVerdict">>): Promise<void> {
    await record(threadId, row => ({ ...row, lastEnding: ending, ...decision }));
    stopTimer(threadId, "a newer ending was classified");
  }

  async function send(nudge: ScheduledContinuation, deliveryId: string): Promise<void> {
    let controlsCurrent: (() => boolean) | undefined;
    const revoked = () => closed ? SERVICE_CLOSED : controlsCurrent && !controlsCurrent() ? CONTROLS_CHANGED : null;
    const admit = async (): Promise<Admission> => {
      if (closed) return SERVICE_CLOSED;
      const version = settingsVersion;
      const override = overrideVersions.get(nudge.threadId);
      const pause = pauseWrites(host.kv);
      if (override?.writing || pause?.pending) return CONTROLS_CHANGED;
      let inherited = true;
      controlsCurrent = () => (!inherited || settingsVersion === version) &&
        overrideVersions.get(nudge.threadId) === override && pauseWrites(host.kv) === pause;
      const [enabled, paused] = await Promise.all([
        host.enabled(nudge.threadId, value => { inherited = value; }), host.paused(),
      ]);
      // Read through the last native event after any wait on settings or KV.
      const fresh = await host.observe(nudge.threadId);
      const refusal = revoked();
      if (refusal) return refusal;
      if (!fresh) return { admit: false, gate: "no-ending", reason: "The thread no longer proves the ending this continuation was planned for" };
      const excluded = host.exclusion(fresh);
      if (excluded) return { admit: false, gate: "excluded", reason: `The thread is ${excluded}` };
      return admissionRefusal({
        nudge,
        attempt: { threadId: nudge.threadId, status: fresh.status, attempt: fresh.status === "idle" ? "start-turn" : "join-turn" },
        cursor: fresh,
        enabled,
        paused,
      });
    };
    const outcome = await host.send({ threadId: nudge.threadId, text: CONTINUATION_TEXT, deliveryId, admit, revoked });
    if (!outcome.sent) {
      await settle(nudge.threadId, nudge, current => ({ ...current, lastState: "withheld", lastGate: outcome.gate }));
      host.log(`Attention continuation for ${nudge.threadId} withheld at ${outcome.gate}: ${outcome.reason}`);
      return;
    }
    await settle(nudge.threadId, nudge, current => countSent(current, host.now()));
  }

  return {
    /** One fresh observation. Returns what was decided, or null when the thread was left alone. */
    observe(observation: AttentionObservation): Promise<AttentionDecision | null> {
      if (closed || observation.excluded) return Promise.resolve(null);
      const { threadId } = observation;
      const ending = endingOf(observation);
      const key = endingKey(ending);
      if (judging.get(threadId) === key) return Promise.resolve(null);

      return lane(threadId, async (): Promise<AttentionDecision | null> => {
        if (closed || observation.excluded) return null;
        if (observation.status !== "idle") {
          await record(threadId, countQuiet);
          return null;
        }
        const current = await readDecision(threadId);
        if (!current) return null;
        // No reclassification of a pending/decided ending, including a timer lost on restart.
        if (sameEnding(current.lastEnding, ending) && (current.lastState === "pending" || current.lastState === "sent" || current.lastState === "withheld" ||
          (current.lastState === "cancelled" && (current.lastGate === "restart-unverified" || current.lastGate === "send-failed" || current.lastGate === SERVICE_CLOSED.gate)))) return null;
        if (observation.knownStop || observation.ownerReplied) return null;

        const judge = options.judge();
        const enabled = await host.enabled(threadId);
        if (closed || enabled === null) return null;
        if (!judge) {
          await decide(threadId, ending, { lastState: "withheld", lastGate: "no-judge" });
          return { threadId, action: "withheld", gate: "no-judge", reason: "No judge is configured; nothing is sent", delayMs: null, judgment: null };
        }
        if (!enabled) {
          // The setting promises that off means off: no text leaves for an external judge either.
          await decide(threadId, ending, { lastState: "withheld", lastGate: "auto-continue-off" });
          return { threadId, action: "off", gate: "auto-continue-off", reason: "Auto-continue is off; the ending is not judged", delayMs: null, judgment: null };
        }

        judging.set(threadId, key);
        let judgment: JudgeJudgment;
        try {
          judgment = await judge.classify(observation.finalText, { signal: lifetime.signal });
        } catch (cause) {
          if (closed) return null;
          // A failed call, a rejected key or an empty balance never becomes a blind nudge.
          await decide(threadId, ending, { lastState: "withheld", lastGate: "judge-failed" });
          host.log(`Attention judge failed for ${threadId}: ${cause instanceof Error ? cause.message : String(cause)}`);
          return { threadId, action: "withheld", gate: "judge-failed", reason: "The judge did not answer; nothing is sent", delayMs: null, judgment: null };
        } finally {
          judging.delete(threadId);
        }

        // The thread may have moved on while the judge was thinking: if the stored ending changed
        // since this observation was read, the verdict describes an ending the thread no longer has.
        // Compared by the ending itself, not by a clock that can be coarse or frozen.
        const latest = await readDecision(threadId);
        if (closed || !latest) return null;
        const unchanged = latest.lastEnding === current.lastEnding || sameEnding(latest.lastEnding, current.lastEnding);
        if (!unchanged) {
          host.log(`Attention verdict for ${threadId} dropped: the thread moved to a newer ending`);
          return null;
        }

        const plan = planContinuation({
          classification: judgment.classification,
          checkIn: isCheckIn(judgment),
          streak: current.streak,
          enabled,
          hold: observation.waitingOn,
        });
        await decide(threadId, ending, {
          lastState: plan.delayMs === null ? "withheld" : "pending",
          lastGate: plan.gate,
          lastVerdict: storedVerdictSchema.parse({
            classification: judgment.classification,
            confidence: judgment.confidence ?? 0,
            ending: judgment.questions?.ending?.choice,
            boundary: judgment.questions?.boundary?.choice,
            waitsOn: (judgment.questions?.waits_on?.confidence ?? 0) >= CONFIDENCE_FLOOR ? judgment.questions?.waits_on?.choice : undefined,
            action: plan.action,
            gate: plan.gate,
            at: host.now(),
          }),
        });
        if (closed || plan.delayMs === null) return { threadId, action: plan.action, gate: plan.gate, reason: plan.reason, delayMs: null, judgment };

        const nudge: ScheduledContinuation = { threadId, ...ending, state: "pending" };
        const deliveryId = continuationDeliveryId(threadId, ending);
        const timer: LiveTimer = { ending, stop: host.after(plan.delayMs, () => {
          if (timers.get(threadId) !== timer) return;
          timers.delete(threadId);
          void send(nudge, deliveryId).catch(async cause => {
            host.log(`Attention send failed for ${threadId}: ${cause instanceof Error ? cause.message : String(cause)}`);
            // Unknown outcome: never resend the same continuation, and never leave `pending` behind.
            await settle(threadId, ending, current => ({ ...current, lastState: "cancelled", lastGate: "send-failed" }))
              .catch(() => undefined);
          });
        }) };
        timers.set(threadId, timer);
        return { threadId, action: plan.action, gate: plan.gate, reason: plan.reason, delayMs: plan.delayMs, judgment };
      });
    },

    cancel,
    cancelAll,

    settingsChanged(): void { settingsVersion++; },

    /** Auto-continue switched off for a thread: drop what waits for it. */
    async setEnabled(threadId: string, enabled: boolean | null): Promise<void> {
      const version = { writing: true };
      overrideVersions.set(threadId, version);
      try {
        await lane(threadId, () => record(threadId, row => ({ ...row, autoContinue: enabled })));
        if (enabled === false) await cancel(threadId, "auto-continue is off for this thread", "auto-continue-off");
      } finally {
        version.writing = false;
      }
    },

    /**
     * Startup: a `pending` row can only mean the timer died with the previous process, and whether
     * that continuation left is unknown. It is closed as unverified rather than resent; the next
     * ending for the thread is judged normally.
     */
    async reconcile(): Promise<number> {
      const rows = await listRecords(host.kv);
      const stale = rows.filter(row => row.lastState === "pending" && row.lastEnding !== null);
      for (const row of stale) {
        if (closed) break;
        await settle(row.threadId, row.lastEnding!, current => ({ ...current, lastState: "cancelled", lastGate: "restart-unverified" }))
          .catch(() => undefined);
        host.log(`Attention continuation for ${row.threadId} closed as unverified after a restart`);
      }
      return stale.length;
    },

    async dispose(): Promise<void> {
      closed = true;
      lifetime.abort();
      await cancelAll("the engine is shutting down", SERVICE_CLOSED.gate);
      await Promise.all(lanes.values());
    },

    pending(): string[] {
      return [...timers.keys()];
    },
  };
}

export type Attention = ReturnType<typeof createAttention>;
