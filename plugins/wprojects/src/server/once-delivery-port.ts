export type OnceDeliveryResult = 'accepted' | 'deferred' | 'failed';
export interface OnceDelivery {
  /** Persist intent (key, target, payload, pre-send sequence) before sending; on retry or ambiguous transport, probe the target for this key before any resend; never resend while uncertain (return 'deferred'). Idempotent per key. */
  deliver(input: { key: string; projectId: string; targetThreadId: string; payload: string; channel: 'service' }): Promise<OnceDeliveryResult>;
}
