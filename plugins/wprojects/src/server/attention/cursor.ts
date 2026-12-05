/**
 * Nudger's cursor, ported: the thread's history read in order, from its first row, instead of a
 * fixed window off the end.
 *
 * A window of the last N events cannot see what matters most here: where the current attempt began,
 * whether the context was cleared or compacted since, and whether the owner already answered. This
 * module folds rows — ascending by `seq` — into one small state, so the ending is whatever the
 * thread actually ended with.
 *
 * Rules are Nudger's (`plugins/nudger/recovery.ts` § apply, Apache-2.0):
 * - `thread/context/cleared` and `thread/compacted` wipe the current run: nothing before them is an
 *   ending any more;
 * - a `/compact` request (by its mention, not its text) marks the turn it starts as maintenance, and
 *   a maintenance turn never becomes the ending;
 * - a later `turn/input/accepted` with a different request turns that back into a real run;
 * - a `turn/completed` only completes the attempt whose message precedes it;
 * - a manual Stop or a later native owner request makes the ending no longer ours to act on.
 */
import type { EventRow } from "./host.js";
import type { CompletedPlanProof } from "../../thread-turn.js";
import { deliveryDescriptor } from "../delivery-descriptor.js";
import { isOwnerRequest } from "../outcome-host.js";

export interface CursorState {
  /** The highest row applied; the next page starts after it. */
  seq: number;
  runId: string | null;
  message: { id: string; revision: number; text: string; at?: number } | null;
  /** Where the current run reached a `turn/completed`; a message newer than it is not finished. */
  completedAt: number | null;
  /** Latest settled plan snapshot in this run, only while all explicit steps are done. */
  completedPlan: Pick<CompletedPlanProof,"planRevision"|"steps"> | null;
  knownStop: boolean;
  /** Admission latch: any competing native submission after the ending, even if rejected. */
  ownerReplied: boolean;
  /** Display proof: an accepted input, tied to an actual owner submission after the ending. */
  ownerReplyAccepted: boolean;
  ownerRequests: Set<string>;
  /** Signed continuation requests, until a native input acceptance ties one to the root run. */
  continuationRequests: Map<string, string>;
  /** Undefined until the first input of this run is accepted; null for any other origin. */
  runContinuationId: string | null | undefined;
  /** `/compact` requests not yet matched to the root turn each one starts. */
  maintenanceRequests: string[];
  /** The running maintenance turn: it never becomes `runId`. */
  maintenance: { turnId: string; requestId: string } | null;
  /** The history was cleared or compacted; the cursor says so until a new run starts. */
  reset: boolean;
}

export const createCursor = (): CursorState => ({
  seq: 0, runId: null, message: null, completedAt: null, completedPlan: null, knownStop: false, ownerReplied: false,
  ownerReplyAccepted: false, ownerRequests: new Set(),
  maintenanceRequests: [], maintenance: null, reset: false,
  continuationRequests: new Map(), runContinuationId: undefined,
});

/** What one row did: started a root run, wiped the history, or neither. */
export type CursorStep = "run" | "reset" | null;

export interface CursorEnding {
  runId: string;
  messageId: string;
  messageRevision: number;
  finalText: string;
}

type Part = { type?: string; text?: string; mentions?: { resource?: { kind?: string; name?: string } }[] };

/** A `/compact` request, recognised by its command mention rather than by the text the owner typed. */
export function isCompactRequest(data: Record<string, unknown>): boolean {
  const input = data.input as Part[] | undefined;
  return Array.isArray(input) && input.some(part => part.type === "text"
    && (part.mentions ?? []).some(mention => mention.resource?.kind === "command" && mention.resource?.name === "compact"));
}

function startRun(cursor: CursorState, turnId: string): void {
  cursor.runId = turnId;
  cursor.message = null;
  cursor.completedAt = null;
  cursor.completedPlan = null;
  cursor.knownStop = false;
  cursor.ownerReplied = false;
  cursor.ownerReplyAccepted = false;
  cursor.ownerRequests.clear();
  cursor.runContinuationId = undefined;
  cursor.reset = false;
}

function resetRun(cursor: CursorState): void {
  Object.assign(cursor, createCursor(), { seq: cursor.seq });
  cursor.reset = true;
}

/** Folds one history row into the cursor. Rows must arrive ascending by `seq`. */
export function applyRow(cursor: CursorState, row: EventRow): CursorStep {
  if (row.seq <= cursor.seq) return null;
  cursor.seq = row.seq;
  const data = row.data ?? {};
  const type = row.type;

  if (type === "system/thread/interrupted" && data.reason === "manual-stop") {
    // A Stop after a run began ends the conversation's trust in that run's ending.
    if (cursor.runId !== null) cursor.knownStop = true;
    return null;
  }
  if (type === "client/turn/requested") {
    if (isCompactRequest(data)) cursor.maintenanceRequests.push(String(data.requestId ?? ""));
    // A stock composer request precedes the next turn/start and is already a competing owner
    // action while the native status is still idle. Use the canonical native owner classifier:
    // plugin/system/thread deliveries must not masquerade as an owner reply.
    if (cursor.completedAt !== null && isOwnerRequest(data)) {
      cursor.ownerReplied = true;
      if (typeof data.requestId === "string") {
        cursor.ownerRequests.add(data.requestId);
      } else cursor.completedPlan = null;
    }
    const delivery = deliveryDescriptor(data);
    if (delivery?.reason === "attention-continuation" && delivery.deliveryId && typeof data.requestId === "string") {
      const pending = cursor.continuationRequests;
      pending.set(data.requestId, delivery.deliveryId);
      if (pending.size > 32) pending.delete(pending.keys().next().value!);
    }
    return null;
  }
  if (type === "client/turn/rejected") {
    const requestId = String(data.requestId ?? "");
    cursor.maintenanceRequests = cursor.maintenanceRequests.filter(id => id !== requestId);
    cursor.continuationRequests.delete(requestId);
    cursor.ownerRequests.delete(requestId);
    return null;
  }
  if (type === "thread/context/cleared" || type === "thread/compacted") {
    resetRun(cursor);
    return "reset";
  }

  const scope = row.scope;
  if (!scope || scope.kind !== "turn" || !scope.turnId) return null;
  const turnId = scope.turnId;

  if (type === "turn/started" && !data.parentToolCallId) {
    if (cursor.maintenance?.turnId === turnId) return null;
    const requestId = cursor.maintenanceRequests.shift();
    if (requestId !== undefined) {
      cursor.maintenance = { turnId, requestId };
      return null;
    }
    cursor.maintenance = null;
    startRun(cursor, turnId);
    return "run";
  }
  const promoted = type === "turn/input/accepted" && cursor.maintenance?.turnId === turnId
    && String(data.clientRequestId ?? "") !== cursor.maintenance.requestId;
  if (promoted && cursor.maintenance) {
    // Another request started this turn: it is a real run, and the compaction is still to come.
    cursor.maintenanceRequests.unshift(cursor.maintenance.requestId);
    cursor.maintenance = null;
    startRun(cursor, turnId);
  }
  if (type === "turn/completed" && cursor.maintenance?.turnId === turnId) {
    cursor.maintenance = null;
    return null;
  }
  if (cursor.runId !== turnId) return null;
  if (type === "turn/input/accepted" && typeof data.clientRequestId === "string") {
    const requestId = data.clientRequestId;
    if (cursor.ownerRequests.delete(requestId)) cursor.ownerReplyAccepted = true;
    // A plan from before a new input cannot certify the work requested by that input.
    cursor.completedPlan = null;
    if (cursor.runContinuationId === undefined) {
      cursor.runContinuationId = cursor.continuationRequests.get(requestId) ?? null;
    }
    cursor.continuationRequests.delete(requestId);
    return promoted ? "run" : null;
  }

  if (type === "item/completed") {
    const item = data.item as { type?: string; id?: string; text?: string; parentToolCallId?: string; status?: string; steps?: unknown } | undefined;
    if (item?.type === "planSteps" && !item.parentToolCallId) {
      // Stock's pendingTodos view maps failed to completed and drops everything at idle.
      // Read only native, settled snapshots with explicitly completed, nonempty steps.
      cursor.completedPlan = item.status === "completed" && Array.isArray(item.steps) && item.steps.length > 0 &&
        item.steps.every(step => step?.status === "completed" && typeof step.step === "string" && step.step.trim())
        ? {planRevision:row.seq,steps:item.steps.map(step=>step.step.trim())} : null;
      return null;
    }
    if (item?.type === "agentMessage" && !item.parentToolCallId && item.id) {
      // `seq` is the observed version of the persisted message; a rewrite moves it.
      cursor.message = { id: item.id, revision: row.seq, text: item.text ?? "", at: row.createdAt };
      cursor.ownerReplyAccepted = false;
      // A message newer than the last completion means this attempt is not finished after all
      // (a resumed turn reusing the turn id).
      if (cursor.completedAt !== null && row.seq > cursor.completedAt) {
        if (cursor.completedPlan && cursor.completedPlan.planRevision < cursor.completedAt) cursor.completedPlan = null;
        cursor.completedAt = null;
      }
      return null;
    }
    return null;
  }
  if (type === "turn/completed" && data.status === "completed" && cursor.message !== null && row.seq > cursor.message.revision) {
    cursor.completedAt = row.seq;
  }
  if (type === "turn/completed" && data.status !== "completed") cursor.completedPlan = null;
  return null;
}

/** The ending this cursor proves, or null when it proves none. */
export function endingOf(cursor: CursorState): CursorEnding | null {
  if (!cursor.runId || !cursor.message || cursor.completedAt === null) return null;
  return {
    runId: cursor.runId,
    messageId: cursor.message.id,
    messageRevision: cursor.message.revision,
    finalText: cursor.message.text,
  };
}

/** Never join a plan after the completion, or offer the proof after a competing owner action. */
export function completedPlanOf(cursor: CursorState): CompletedPlanProof | undefined {
  const {runId,message,completedAt,completedPlan,knownStop,ownerReplyAccepted,ownerRequests}=cursor;
  if (!runId || !message || completedAt===null || !completedPlan || completedPlan.planRevision>=completedAt || knownStop || ownerReplyAccepted || ownerRequests.size) return;
  return {runId,messageId:message.id,messageRevision:message.revision,...completedPlan};
}

/** A Stop or a later owner request: the ending is no longer ours to continue. */
export const isWithheldByOwner = (cursor: CursorState): boolean => cursor.knownStop || cursor.ownerReplied;

/** Replays a whole history. Used where the caller already holds the rows. */
export function replay(rows: readonly EventRow[]): CursorState {
  const cursor = createCursor();
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) applyRow(cursor, row);
  return cursor;
}
