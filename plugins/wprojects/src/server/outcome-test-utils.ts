// Test-only fixture: one in-memory project c → d → h with the real Outcomes, OnceDeliveryService and OutcomeDelivery.
import type { OwnerActivity } from './owner-activity';
import { vi } from 'vitest';
import { OnceDeliveryService, type OnceProbe, type OnceState } from './once-delivery';
import { OutcomeDelivery, type OutcomeBatch, type OutcomeDeliveryOptions, type OutcomeEnvelope } from './outcome-delivery';
import { Outcomes, OUTCOME_PREFIXES as P, type OutcomeHostState, type OutcomeInput, type OutcomeStore } from './outcomes';
import { ONCE_PREFIX } from './once-delivery';

export function outcomeFixture(options?: OutcomeDeliveryOptions) {
    const kv = new Map<string, unknown>();
    const sent: { target: string; sender?: string; reason: string; envelope: OutcomeEnvelope }[] = [];
    let time = 0;
    const host: OutcomeHostState = { seq: 1, active: { id: 't', kind: 'work', seq: 1, running: true }, latestWork: { id: 't', kind: 'work', seq: 1, running: true } };
    const threads: Record<string, { id: string; projectId: string; parentThreadId: string | null; archivedAt: number | null; status?: string }> = {
        c: { id: 'c', projectId: 'p', parentThreadId: null, archivedAt: null },
        d: { id: 'd', projectId: 'p', parentThreadId: 'c', archivedAt: null },
        h: { id: 'h', projectId: 'p', parentThreadId: 'd', archivedAt: null },
    };
    const meta: Record<string, Record<string, unknown>> = { d: { projectChild: true, coordinatorThreadId: 'c' }, h: { projectChild: true, coordinatorThreadId: 'c' } };
    const a = {
        kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))),
        kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
        kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
        kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
        outcomeHost: vi.fn(async () => structuredClone(host)),
        getThread: vi.fn(async (id: string) => threads[id] ? structuredClone(threads[id]) : null),
        getMetadata: vi.fn(async (id: string) => structuredClone(meta[id] ?? {})),
        isDescendant: vi.fn(async () => true),
        ownerActivity: vi.fn(async ():Promise<OwnerActivity|undefined> => undefined),
        idleSignals: vi.fn(async () => ({ pending: false })),
        ensureOutcomePolicy: vi.fn(async () => true),
        sendOutcomeReminder: vi.fn(async () => ({ delivery: 'sent' })),
    };
    const once = {
        sequence: vi.fn(async () => 10),
        probe: vi.fn(async (_s: OnceState): Promise<OnceProbe> => ({ state: 'uncertain' })),
        send: vi.fn(async (s: OnceState, beforeSend: () => Promise<void>) => {
            await beforeSend();
            sent.push({ target: s.target, ...(s.sender ? { sender: s.sender } : {}), reason: s.reason, envelope: JSON.parse(s.payload!) });
            return { queuedId: 'q' };
        }),
    };
    const service = new OnceDeliveryService({ kvGet: k => a.kvGet(k) as never, kvSet: a.kvSet, ...once }, () => time);
    const store = a as unknown as OutcomeStore & typeof a;
    const o = new Outcomes(store, () => time);
    const schedule = vi.fn();
    const riders = vi.fn(async () => ({ lines: ['Memory inbox: 1 pending'], snapshot: { memory: '1' } }));
    const d = new OutcomeDelivery(o, a as never, service, () => time, schedule, riders, undefined, options);
    const entries = <T>(prefix: string) => [...kv.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v as T);
    return {
        kv, a, once, service, o, d, schedule, riders, sent, host, threads, meta,
        at: (t: number) => { time = t; },
        flush: (opts: { coordinator?: string; blocked?: boolean; helperWork?: boolean } = {}) =>
            d.flush('p', opts.coordinator ?? 'c', async () => !!opts.blocked, async () => !!opts.helperWork),
        submit: async (id = 'd', input: Partial<OutcomeInput> & { summary?: string } = {}) => (await o.submit({ projectId: 'p', threadId: id, turnId: 't' },
            { projectId: 'p', threadId: id, parentId: threads[id]!.parentThreadId! }, { kind: 'result', summary: 'ok', ...input }, async () => {})).outcomeId!,
        receipt: (id: string) => kv.get(P.delivery + id) as { state: string; reason?: string; queuedId?: string } | undefined,
        batches: () => entries<OutcomeBatch>(P.intent),
        onces: () => entries<OnceState>(ONCE_PREFIX),
        pending: () => entries<{ outcomeId: string }>(P.pending).map(m => m.outcomeId),
    };
}
