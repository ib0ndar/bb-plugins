/**
 * Admission at the moment a scheduled continuation is really sent. A nudge waits 20 seconds and
 * may sit behind work, so the thread is checked again right before the turn starts: the same ending,
 * still idle, no Stop, nothing of its own still running, auto-continue still on.
 *
 * Pure: the caller supplies the facts it read. Gate ids and reasons are ported from
 * bb-plugin-nudger v0.1.1 (`continuation.ts` § admissionFailure, `continuation-copy.ts`,
 * `decision-log.ts` § nudgeGate; Apache-2.0).
 */

export type NudgeState = "pending" | "cancelled" | "sent" | "withheld";

/** The continuation that was scheduled for one ending. */
export interface ScheduledContinuation {
  threadId: string;
  runId: string;
  messageId: string;
  messageRevision: number;
  state: NudgeState;
}

/** What the plugin read about the thread just before sending. */
export interface AdmissionInput {
  nudge: ScheduledContinuation;
  attempt: { threadId: string; status: string; attempt: string };
  /** Null when the engine is not observing the thread any more. */
  cursor: { runId: string; messageId: string; messageRevision: number; knownStop: boolean; ownerReplied: boolean; waitingOn: "subthread" | "workflow" | null } | null;
  enabled: boolean | null;
  paused: boolean | null;
}

export type Refusal = { admit: false; gate: string; reason: string };
export type Admission = { admit: true } | Refusal;

export interface ContinuationRequest {
  threadId: string;
  text: string;
  /** Stable per ending, even after an unknown host response. */
  deliveryId: string;
  admit: () => Promise<Admission>;
  /** Synchronous revocation, checked after asynchronous admission and immediately before SDK send. */
  revoked: () => Refusal | null;
}

export type ContinuationPort = (args: ContinuationRequest) => Promise<{ sent: true } | { sent: false; gate: string; reason: string }>;

export const SERVICE_CLOSED: Refusal = { admit: false, gate: "service-closed", reason: "The continuation service has stopped" };

const WITHHELD = {
  stop: "a manual Stop was observed",
  reply: "an owner reply was observed",
  newerRun: "a newer root turn superseded the classified ending",
  messageChanged: "the final assistant message changed after classification",
  notIdle: "the thread is not idle",
  joinTurn: "the attempt would join a running turn",
  workflow: "its workflow is still running",
  subthread: "its subthread is still running",
} as const;

/** The gate id the decision log records for a withheld continuation; Nudger's own ids. */
function gateFor(reason: string): string {
  if (reason === WITHHELD.stop) return "operator-stop";
  if (reason === WITHHELD.reply) return "owner-replied";
  if (reason === WITHHELD.newerRun) return "superseded";
  if (reason === WITHHELD.messageChanged) return "message-changed";
  if (reason === WITHHELD.workflow) return "workflow-hold";
  if (reason === WITHHELD.subthread) return "subthread-hold";
  if (reason === WITHHELD.joinTurn || reason.startsWith(WITHHELD.notIdle)) return "active-execution";
  return "nudge-withheld";
}

function refuse(reason: string, gate = gateFor(reason)): Admission {
  return { admit: false, gate, reason };
}

export function admissionRefusal(input: AdmissionInput): Admission {
  const { nudge, attempt, cursor } = input;
  if (nudge.state !== "pending") return refuse(`this continuation was already ${nudge.state}`, "nudge-withheld");
  if (input.enabled === false) return refuse("auto-continue is off for this thread", "auto-continue-off");
  if (input.paused === true) return refuse("auto-continue is paused", "paused");
  if (input.enabled === null || input.paused === null) return refuse("the continuation settings could not be verified", "controls-unavailable");
  if (attempt.threadId !== nudge.threadId) return refuse("the attempt targets a different thread than the classified ending");
  if (!cursor) return refuse("the engine is not observing this thread");
  if (cursor.knownStop) return refuse(WITHHELD.stop);
  if (cursor.runId !== nudge.runId) return refuse(WITHHELD.newerRun);
  if (cursor.ownerReplied) return refuse(WITHHELD.reply);
  if (cursor.messageId !== nudge.messageId || cursor.messageRevision !== nudge.messageRevision) return refuse(WITHHELD.messageChanged);
  if (cursor.waitingOn) return refuse(WITHHELD[cursor.waitingOn]);
  if (attempt.status !== "idle") return refuse(`${WITHHELD.notIdle}: ${attempt.status}`);
  if (attempt.attempt !== "start-turn") return refuse(WITHHELD.joinTurn);
  return { admit: true };
}
