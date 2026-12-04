import { z } from 'zod';
import type { ReaderDiagnostic } from './outcomes';
import { deliveryStep } from './delivery-timing';
// The one implementation of OnceDelivery. State per key: prepared → uncertain → accepted | failed.
import { createHash } from 'node:crypto';
import { INVALID_SENDER, type ServerAdapter } from '../types';
import type { OnceDelivery, OnceDeliveryResult } from './once-delivery-port';

/** The shared port's input plus 2a's additive optional fields (D91); the port file itself stays the lead's. */
export type OnceDeliveryInput = Parameters<OnceDelivery['deliver']>[0] & {
  /** Native sender identities, tried in order: a sender the host refuses as invalid proves nothing was sent, so the next one is tried. The probe matches the last one tried. Omitted: a sender-less plugin service turn. */
  senderThreadIds?: readonly string[];
  /** Service-turn reason (`[a-z0-9-]{1,64}`); default `service-delivery`. */
  reason?: string;
  /** Renewed authority, checked once before the attempt and again inside the target's send order. False withdraws the key: nothing is sent and the result is 'failed'. */
  ready?: () => Promise<boolean>;
  /** Synchronous authority comparison immediately before the native call. */
  fence?: () => boolean;
};
/** OnceDelivery over the extended input; every consumer of the shared service holds this. */
export interface OnceDeliveryExtended { deliver(input: OnceDeliveryInput): Promise<OnceDeliveryResult> }

export const ONCE_PREFIX = 'route-outcome-once:';
const RETRY = 300_000, CAP = 3_600_000, TRIES = 8, PROBES = 8;
/** Diagnostic of a key whose `ready()` refused before any send. */
export const WITHDRAWN = 'Withdrawn before send';
/** Diagnostic of a key whose acceptance stayed unproven through every probe: undeliverable, never resent. */
export const UNPROVEN = 'Acceptance unproven';

export interface OnceState {
  key: string;
  projectId: string;
  target: string;
  /** sha256 of target and payload; kept after the payload is dropped at a terminal state. */
  digest: string;
  payload?: string;
  reason: string;
  sender?: string;
  state: 'prepared' | 'uncertain' | 'accepted' | 'failed';
  /** Attempts proven not accepted (a refused send, or a probe that proved absence); only these reach `failed` by count. */
  tries: number;
  /** Probes that could not tell; after PROBES the key is undeliverable (`failed`, UNPROVEN). */
  probes?: number;
  nextAt: number;
  /** Target event sequence before the first send; the probe reads forward from probeAfterSeq. */
  probeStartSeq?: number;
  probeAfterSeq?: number;
  probeRequestIds?: string[];
  queuedId?: string;
  diagnostic?: string;
  at: number;
}

const onceStateSchema = z.object({key: z.string().min(1), projectId: z.string().min(1), target: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/), payload: z.string().optional(), reason: z.string().min(1), sender: z.string().optional(),
  state: z.enum(['prepared','uncertain','accepted','failed']), tries: z.number().int().nonnegative(), probes: z.number().int().nonnegative().optional(),
  nextAt: z.number().finite().nonnegative(), at: z.number().finite().nonnegative(),
  probeStartSeq: z.number().int().nonnegative().optional(), probeAfterSeq: z.number().int().nonnegative().optional(),
  probeRequestIds: z.array(z.string()).optional(), queuedId: z.string().optional(), diagnostic: z.string().optional(),
}).refine(s => !['prepared','uncertain'].includes(s.state) || s.payload !== undefined);

export type OnceProbe = { state: 'accepted'; queuedId?: string } | { state: 'absent' } | { state: 'uncertain'; afterSeq?: number; requestIds?: string[] };

export interface OncePorts {
  log?: (message: string) => void;
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet(key: string, value: unknown): Promise<void>;
  /** Latest event sequence of a thread. */
  sequence(threadId: string): Promise<number>;
  /** Looks for this attempt in the target's queue and events. Absence must be proven, never assumed. */
  probe(state: OnceState): Promise<OnceProbe>;
  /** Sends `state.payload`; runs `beforeSend` inside the target's send order. A thrown error with `notSent` or INVALID_SENDER proves nothing was accepted. */
  send(state: OnceState, beforeSend: () => Promise<void>, fence?: () => boolean): Promise<{ queuedId?: string }>;
}

export const onceKey = (projectId: string, key: string) => ONCE_PREFIX + encodeURIComponent(projectId) + '/' + encodeURIComponent(key);
const backoff = (n: number) => Math.min(RETRY * 2 ** (n - 1), CAP);
const notSent = (error: unknown) => (error as { notSent?: boolean; code?: string } | null)?.notSent === true || (error as { code?: string } | null)?.code === INVALID_SENDER;

export class OnceDeliveryService implements OnceDelivery, OnceDeliveryExtended {
  async drain(){await Promise.allSettled([...this.chains.values()]);}
  private chains = new Map<string, Promise<unknown>>();
  constructor(private a: OncePorts, private now: () => number) {}

  deliver(input: OnceDeliveryInput): Promise<OnceDeliveryResult> {
    const key = onceKey(input.projectId, input.key);
    const job = (this.chains.get(key) ?? Promise.resolve()).then(() => this.attempt(key, input));
    const tail = job.catch(() => {});
    this.chains.set(key, tail);
    void tail.then(() => { if (this.chains.get(key) === tail) this.chains.delete(key); });
    return job;
  }

  async inspect(projectId: string, key: string, diagnostics?: ReaderDiagnostic[], expected?: {target: string; payload: string}) {
    const storageKey = onceKey(projectId, key), state = await this.a.kvGet<OnceState>(storageKey);
    // Absence is valid: the frozen batch precedes its first delivery attempt.
    if (diagnostics && state !== undefined) {
      if (!onceStateSchema.safeParse(state).success) { diagnostics.push({reader:'once',code:'malformed',key:storageKey}); return undefined; }
      const digest = expected && createHash('sha256').update(expected.target + '\0' + expected.payload).digest('hex');
      if (state.projectId !== projectId || state.key !== key || expected && (state.target !== expected.target || state.digest !== digest || state.payload !== undefined && state.payload !== expected.payload)) {
        diagnostics.push({reader:'once',code:'mismatch',key:storageKey}); return undefined;
      }
    }
    return state;
  }

  private async attempt(key: string, input: OnceDeliveryInput): Promise<OnceDeliveryResult> {
    const trace={projectId:input.projectId,target:input.targetThreadId,batchId:input.key,log:this.a.log};
    const digest = createHash('sha256').update(input.targetThreadId + '\0' + input.payload).digest('hex');
    let s = await this.a.kvGet<OnceState>(key);
    if (s && s.digest !== digest) throw Error('Delivery key already holds different content');
    if (s?.state === 'accepted' || s?.state === 'failed') return s.state;
    if (!s) {
      s = { key: input.key, projectId: input.projectId, target: input.targetThreadId, digest, payload: input.payload, reason: input.reason ?? 'service-delivery', state: 'prepared', tries: 0, nextAt: 0, at: this.now() };
      await this.a.kvSet(key, s);
    }
    if (s.nextAt > this.now()) return 'deferred';
    if (s.state === 'uncertain') {
      const probe: OnceProbe = await this.a.probe(s).catch(() => ({ state: 'uncertain' }));
      if (probe.state === 'accepted') return this.finish(key, s, 'accepted', { queuedId: probe.queuedId });
      if (probe.state === 'uncertain') {
        const advanced = probe.afterSeq !== undefined && probe.afterSeq >= (s.probeAfterSeq ?? 0), probes = (s.probes ?? 0) + 1;
        if (probes >= PROBES) return this.finish(key, { ...s, probes }, 'failed', { diagnostic: UNPROVEN });
        await this.a.kvSet(key, { ...s, probes, nextAt: this.now() + backoff(probes), ...(advanced ? { probeAfterSeq: probe.afterSeq, ...(probe.requestIds ? { probeRequestIds: probe.requestIds } : {}) } : {}) });
        return 'deferred';
      }
      // Proven absent: the last attempt counts as a non-send.
      const tries = s.tries + 1;
      if (tries >= TRIES) return this.finish(key, { ...s, tries }, 'failed', { diagnostic: s.diagnostic ?? 'Not delivered' });
      s = { ...s, state: 'prepared', tries };
    }
    if (input.ready && !await deliveryStep('once-ready',trace,input.ready)) return this.finish(key, s, 'failed', { diagnostic: WITHDRAWN });
    if (s.probeStartSeq === undefined) {
      let seq: number;
      try { seq = await deliveryStep('once-sequence',trace,()=>this.a.sequence(s!.target)); } catch { return 'deferred'; }
      if (!Number.isSafeInteger(seq) || seq < 0) return 'deferred';
      s = { ...s, probeStartSeq: seq, probeAfterSeq: seq };
    }
    const senders = input.senderThreadIds?.length ? input.senderThreadIds : [undefined];
    let withdrawn = false, error: unknown;
    for (const sender of senders) {
      const { sender: _, ...rest } = s;
      s = { ...rest, state: 'uncertain', ...(sender ? { sender } : {}) };
      await this.a.kvSet(key, s);
      try {
        const sent = await this.a.send(s, async () => {
          if (input.ready && !await input.ready()) { withdrawn = true; throw Object.assign(Error(WITHDRAWN), { notSent: true }); }
        }, input.fence);
        return deliveryStep('once-accepted',trace,()=>this.finish(key, s!, 'accepted', { queuedId: sent.queuedId }));
      } catch (e) {
        if (withdrawn || (e as {notSent?:boolean;code?:string}|null)?.notSent===true && (e as {code?:string}).code==='fenced') return this.finish(key, s, 'failed', { diagnostic: WITHDRAWN });
        error = e;
        if ((e as { code?: string } | null)?.code !== INVALID_SENDER) break;
      }
    }
    const diagnostic = (error as { code?: string } | null)?.code === INVALID_SENDER ? 'No live sender' : String(error).slice(0, 500);
    // An ambiguous error stays uncertain and is never counted: only a probe can allow a resend or end the key.
    if (!notSent(error)) { await this.a.kvSet(key, { ...s, nextAt: this.now() + backoff(s.tries + 1), diagnostic }); return 'deferred'; }
    const tries = s.tries + 1;
    if (tries >= TRIES) return this.finish(key, { ...s, tries }, 'failed', { diagnostic });
    await this.a.kvSet(key, { ...s, state: 'prepared', tries, nextAt: this.now() + backoff(tries), diagnostic });
    return 'deferred';
  }

  private async finish(key: string, s: OnceState, state: 'accepted' | 'failed', extra: { queuedId?: string; diagnostic?: string }) {
    const { payload: _, ...rest } = s;
    await this.a.kvSet(key, { ...rest, state, at: this.now(), ...(extra.queuedId ? { queuedId: extra.queuedId } : {}), ...(extra.diagnostic ? { diagnostic: extra.diagnostic } : {}) } satisfies OnceState);
    return state;
  }
}

/** The service over the adapter's native ports; production builds one per plugin and shares it. */
export const adapterOnceDelivery = (a: Pick<ServerAdapter, 'kvGet' | 'kvSet' | 'onceDelivery' | 'deliveryLog'>, now: () => number) =>
  new OnceDeliveryService({ kvGet: k => a.kvGet(k), kvSet: (k, v) => a.kvSet(k, v), ...a.onceDelivery, log:a.deliveryLog }, now);
