import { z } from 'zod';
import { providerFacts, settleContinuation, type CompletionEnvelope, type CompletionSignal, type ProviderFacts } from '../types';
import type { OnceDeliveryExtended } from './once-delivery';

export const EVENT_TYPES = ['item/backgroundTask/completed', 'item/delegation/completed', 'thread/compacted', 'thread/context/cleared', 'system/operation', 'turn/started'] as const;
const PREFIX = 'route-event:';
const PAGE = 100;
// Outcome recovery follows terminal thread events (JournalEvents), not this journal.
const cursorSchema = z.object({ seq: z.number(), since: z.number(), items: z.array(z.string()), epoch: z.number(), expectedClear: z.object({ epoch: z.number(), afterSeq: z.number() }).optional() });
type Cursor = z.infer<typeof cursorSchema>;
export interface CompletionEvent {
  seq: number; type: string; at: number; turnId?: string; consumesItemId?: string;
  item?: { id: string; taskStatus?: string; status?: string; taskType?: string; foreground?: boolean; skipTranscript?: boolean; exitCode?: number; description?: string };
}
/** `status` and `activeBackgroundAgentCount` are on the host DTO of `experimental_thread.events`; the stale counter signal reads them. */
export interface CompletionThread { id: string; projectId: string; providerId: string; status?: string; activeBackgroundAgentCount?: number }
export interface ContextChanged { threadId: string; kind: 'compacted' | 'cleared'; seq: number; epoch: number }
export interface CompletionHost {
  get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>;
  latest(threadId: string): Promise<number>;
  events(threadId: string, afterSeq: number, types: readonly string[], limit: number): Promise<CompletionEvent[]>;
  running(threadId: string): Promise<boolean>;
  consumed(threadId: string, event: CompletionEvent): Promise<boolean>;
  diagnostic(threadId: string, message: string): void;
}

/** Notifications and activation use the same journal drain; no scan timers. */
export class CompletionEvents {
  private closed=false;
  close(){this.closed=true;}
  async drainPending(){await Promise.allSettled([...this.chains.values()]);}
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly handlers = new Set<(event: ContextChanged) => void>();
  constructor(private readonly host: CompletionHost, private readonly delivery: OnceDeliveryExtended,
    private readonly facts: Readonly<Record<string, ProviderFacts>> = providerFacts, private readonly now = Date.now) {}

  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.chains.set(id, next);
    void next.finally(() => { if (this.chains.get(id) === next) this.chains.delete(id); }).catch(() => {});
    return next;
  }
  private async cursor(threadId: string, firstSeen = () => {}): Promise<Cursor> {
    const raw = await this.host.get(PREFIX + threadId);
    if (raw !== undefined && raw !== null) return cursorSchema.parse(raw); // Malformed cursor is not a new thread.
    const value = { seq: await this.host.latest(threadId), since: this.now(), items: [], epoch: 0 };
    await this.save(threadId, value);
    firstSeen();
    return value;
  }
  private save(id: string, cursor: Cursor) { return this.host.set(PREFIX + id, structuredClone(cursor)); }
  signal(thread: CompletionThread): CompletionSignal {
    return this.facts[thread.providerId]?.signalsBackgroundSettle === true ? 'available' : 'unavailable';
  }
  contextSignal(providerId: string): CompletionSignal {
    return this.facts[providerId]?.signalsCompaction === true ? 'available' : 'unavailable';
  }
  onContextChanged(handler: (event: ContextChanged) => void): () => void {
    this.handlers.add(handler); return () => { this.handlers.delete(handler); };
  }
  private emit(event: ContextChanged) {
    for (const handler of this.handlers) {
      try { handler(event); } catch { this.host.diagnostic(event.threadId, 'Context consumer failed'); }
    }
  }
  async activate(threads: CompletionThread[]): Promise<void> {
    for (const thread of threads) {
      if(this.closed)return;
      try { await this.serial(thread.id, () => this.drain(thread)); } catch { this.host.diagnostic(thread.id, 'Completion journal read failed; cursor retained'); }
    }
  }
  async notify(thread: CompletionThread): Promise<void> {
    if(this.closed)return;
    await this.serial(thread.id, () => this.drain(thread));
  }
  private async drain(thread: CompletionThread): Promise<boolean> {
    if(this.closed)return false;
    let relevant = false;
    const c = await this.cursor(thread.id, () => { relevant = true; });
    for (;;) {
      if(this.closed)return relevant;
      const events = await this.host.events(thread.id, c.seq, EVENT_TYPES, PAGE);
      if (!events.length) return relevant;
      relevant = true;
      const beforeSeq = c.seq, changed: ContextChanged[] = [];
      try {
        for (const e of events) {
          if (e.seq <= c.seq) throw new Error('Non-advancing completion journal page');
          if (e.type === 'turn/started' && c.expectedClear && e.seq > c.expectedClear.afterSeq) delete c.expectedClear;
          if (e.type === 'thread/compacted' || e.type === 'thread/context/cleared') {
            if (e.type === 'thread/context/cleared' && c.expectedClear && e.seq > c.expectedClear.afterSeq) delete c.expectedClear;
            else {
              c.epoch++;
              changed.push({ threadId: thread.id, kind: e.type === 'thread/compacted' ? 'compacted' : 'cleared', seq: e.seq, epoch: c.epoch });
            }
          }
          if ((e.type === 'item/backgroundTask/completed' || e.type === 'item/delegation/completed') && e.item) {
            const item = e.item, status = item.taskStatus ?? item.status;
            const f = this.facts[thread.providerId];
            if (!c.items.includes(item.id) && !item.foreground && !item.skipTranscript && status !== 'stopped' && status !== 'killed' &&
                settleContinuation(f) === 'plugin' && (status === 'completed' || status === 'failed')) {
              if (await this.host.running(thread.id)) return relevant; // Cursor stays behind this settle across restart.
              if (!await this.host.consumed(thread.id, e)) {
                const envelope: CompletionEnvelope = { schema: 'wprojects.completion/1', kind: e.type === 'item/delegation/completed' ? 'agent' : item.taskType === 'local_workflow' ? 'workflow' : item.taskType === 'local_agent' || item.taskType === 'local_subagent' ? 'agent' : 'command', itemId: item.id, status, settledAt: e.at, seq: e.seq,
                  ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}), ...(item.description ? { label: item.description } : {}) };
                const result = await this.delivery.deliver({ key: `completion:${thread.id}:${item.id}`, projectId: thread.projectId, targetThreadId: thread.id, payload: JSON.stringify(envelope), channel: 'service', senderThreadIds: [thread.id], reason: 'task-settled' });
                if (result !== 'accepted') { this.host.diagnostic(thread.id, `Completion delivery ${result}; cursor retained`); return relevant; }
              }
            }
            c.items = [...c.items.filter(id => id !== item.id), item.id].slice(-512);
          }
          c.seq = e.seq;
        }
      } finally {
        // Commit the page (or processed prefix before a held/failed settle) once.
        // Publish context changes only after their durable cursor is recorded.
        if (c.seq > beforeSeq) await this.save(thread.id, c);
        for (const event of changed) this.emit(event);
      }
      if (events.length < PAGE) return relevant;
    }
  }
  /** Called by the single SDK clear wrapper. Echoes and new turns share the journal order. */
  clear(threadId: string, clear: () => Promise<void>): Promise<void> {
    return this.serial(threadId, async () => {
      const c = await this.cursor(threadId), before = structuredClone(c);
      const afterSeq = await this.host.latest(threadId);
      c.epoch++; c.expectedClear = { epoch: c.epoch, afterSeq };
      await this.save(threadId, c);
      try { await clear(); }
      catch (error) { await this.save(threadId, before); throw error; }
      this.emit({ threadId, kind: 'cleared', seq: afterSeq, epoch: c.epoch });
    });
  }
}
