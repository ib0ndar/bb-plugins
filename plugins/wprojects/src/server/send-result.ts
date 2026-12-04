import { INVALID_SENDER } from "../types";

/** Refusal phases of `wprojects_send`; `send` is the host call. `mark` and `reply` happen after acceptance and only ever appear as warnings. */
export type SendPhase = "gate" | "target" | "reserve" | "send";
export type SendWarningPhase = "mark" | "reply" | "decision";
export interface SendWarning { phase: SendWarningPhase; code: string }

/** Statuses the host raises before it appends a message or starts a turn (evidence: `openspec/changes/honest-send/evidence/send-error-shape.md`). Closed: a status is added only by a new decision. */
export const NOT_SENT_STATUSES: ReadonlySet<number> = new Set([400, 404, 409]);

interface ErrorShape { name?: unknown; status?: unknown; code?: unknown; notSent?: unknown }
const shape = (error: unknown): ErrorShape => (typeof error === "object" && error !== null ? error : {}) as ErrorShape;

/** Name, numeric status and string code of an error, read by shape and never from its message (which can echo input). */
export function errorFacts(error: unknown): { name: string; status?: number; code?: string } {
  const e = shape(error);
  return {
    name: typeof e.name === "string" && e.name ? e.name : "unknown",
    ...(typeof e.status === "number" && Number.isFinite(e.status) ? { status: e.status } : {}),
    ...(typeof e.code === "string" ? { code: e.code } : {}),
  };
}

/** `not-sent` only when the phase or the error class proves nothing reached the child; everything else is `unknown`. */
export function classifySendError(phase: SendPhase, error: unknown): "not-sent" | "unknown" {
  if (phase !== "send") return "not-sent";
  const e = shape(error);
  if (e.notSent === true || e.code === INVALID_SENDER) return "not-sent";
  const { status } = errorFacts(error);
  return status !== undefined && NOT_SENT_STATUSES.has(status) ? "not-sent" : "unknown";
}
