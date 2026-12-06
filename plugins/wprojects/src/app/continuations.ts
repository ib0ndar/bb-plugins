// The countdown before an automatic continuation, as the board shows it. SDK-free.
// On daily the countdown is driven by the Nudger plugin; the adapter reads it with
// `nudger_continuations_v1` and acts with `nudger_continuation_send_now_v1` / `_cancel_v1`.

/** Nudger's own status shape (its `continuation-status.ts`), as far as the board needs it. */
export interface EngineContinuationStatus {
  state: string;
  sendAt: number | null;
  totalMs: number | null;
  checkIn: boolean;
  updatedAt: number;
  /** Set when the operator stopped the countdown; Nudger reports such a skip only with this flag. */
  stoppedByOperator?: true;
}

/** A continuation the board can show and act on. `dueAt` is on this client's clock. */
export interface Countdown {
  state: 'countdown' | 'assessing' | 'sent' | 'stopped';
  dueAt?: number;
  checkIn: boolean;
}

export type CountdownAction = 'now' | 'stop';

export interface ContinuationsResult {
  data: Readonly<Record<string, Countdown>>;
  /** Present only while the engine answers; the row shows no buttons without it. */
  act?: (threadId: string, action: CountdownAction) => Promise<void>;
}

/** The server's `sendAt` corrected for clock skew with the moment the answer arrived. */
export function toCountdowns(statuses: Readonly<Record<string, EngineContinuationStatus>>, receivedAt: number): Record<string, Countdown> {
  const out: Record<string, Countdown> = {};
  for (const [id, status] of Object.entries(statuses)) {
    if (status.state === 'countdown' && status.sendAt !== null) out[id] = { state: 'countdown', dueAt: status.sendAt - status.updatedAt + receivedAt, checkIn: status.checkIn };
    else if (status.state === 'assessing' || status.state === 'sent') out[id] = { state: status.state, checkIn: status.checkIn };
    else if (status.stoppedByOperator) out[id] = { state: 'stopped', checkIn: status.checkIn };
  }
  return out;
}

/** Transient engine states are re-read on their own schedule, never on a blind interval. */
export const ASSESSING_RECHECK_MS = 2_000;
export const SENT_RECHECK_MS = 3_000;
export const DUE_GRACE_MS = 1_500;

/** When the next read is due: shortly while judging or just sent, right after a countdown ends; null when nothing is transient. */
export function nextRead(data: Readonly<Record<string, Countdown>>, now: number): number | null {
  let next: number | null = null;
  const take = (ms: number) => { next = next === null ? ms : Math.min(next, ms); };
  for (const countdown of Object.values(data)) {
    if (countdown.state === 'assessing') take(ASSESSING_RECHECK_MS);
    else if (countdown.state === 'sent') take(SENT_RECHECK_MS);
    else if (countdown.dueAt !== undefined) take(Math.max(0, countdown.dueAt - now) + DUE_GRACE_MS);
  }
  return next;
}
