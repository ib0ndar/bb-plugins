// Coordinator rhythm, slot turns (design D3): one armed slot per project in KV; when it is due, one hidden
// `coordinator-slot` turn lists what happened since the previous accepted slot, sent once through once-delivery.
import { nextSlot, SLOT_REASON, slotLabel, type ArmedSlot, type Rhythm, type RhythmPort, type SlotItem } from './rhythm';
import type { OnceDeliveryExtended, OnceState } from './once-delivery';

export const SLOT_SCHEMA = 'wprojects.slot/1';
export const SLOT_LINE = 'Slot turn, hidden from the owner. Post at most one wprojects_post: one short summary of these items that names every held item and every close by thread, or end with nothing when none of it needs the owner. A second post is refused.';
const ITEMS_MAX = 40, RETRY_MS = 60_000;

export interface SlotPorts {
  rhythm: RhythmPort;
  once: OnceDeliveryExtended & { inspect(projectId: string, key: string): Promise<OnceState | undefined> };
  /** The project's coordinator while delivery to it is current (enabled, no transition); undefined otherwise. */
  coordinator(projectId: string): Promise<string | undefined>;
  /** A native pending interaction (or another hold every coordinator delivery waits behind). */
  blocked(coordinatorId: string): Promise<boolean>;
  /** Directions of the coordinator closed in (since, until]. */
  closes(projectId: string, coordinatorId: string, since: number, until: number): Promise<SlotItem[]>;
  /** Runs `run(projectId)` after `ms`. */
  schedule(projectId: string, ms: number): void;
  log?: (line: string) => void;
}

export const slotKey = (projectId: string, at: number) => `slot/${projectId}/${new Date(at).toISOString()}`;

export function slotEnvelope(r: Rhythm, projectId: string, slot: Pick<ArmedSlot, 'at' | 'since'>, items: readonly SlotItem[]) {
  const listed = items.slice(-ITEMS_MAX);
  return JSON.stringify({
    schema: SLOT_SCHEMA, projectId, slot: new Date(slot.at).toISOString(), label: slotLabel(r, slot.at), since: new Date(slot.since).toISOString(),
    items: listed.map(i => ({ threadId: i.threadId, kind: i.kind, summary: i.summary, at: new Date(i.at).toISOString(),
      ...(i.outcomeId ? { outcomeId: i.outcomeId } : {}), ...(i.attention === 'held' ? { held: true } : i.attention === 'visible' ? { shown: true } : {}) })),
    ...(items.length > listed.length ? { omitted: items.length - listed.length } : {}),
    line: SLOT_LINE,
  });
}

export class RhythmSlots {
  /** One slot step per project at a time, in memory: the step does host I/O (send, probe, listing), so it never runs under a commit key. */
  private chains = new Map<string, Promise<void>>();
  constructor(private p: SlotPorts, private now: () => number) {}
  private serial(projectId: string, job: () => Promise<void>) {
    const run = (this.chains.get(projectId) ?? Promise.resolve()).catch(() => {}).then(job);
    this.chains.set(projectId, run);
    void run.catch(() => {}).then(() => { if (this.chains.get(projectId) === run) this.chains.delete(projectId); });
    return run;
  }
  /** `null`: the block could not be read. Only an absent block (undefined) disarms; an error keeps the slot and retries. */
  private async read(projectId: string): Promise<Rhythm | undefined | null> {
    try { return await this.p.rhythm.read(projectId); } catch { this.p.log?.(`rhythm-slot-read-failed project=${projectId}`); return null; }
  }

  /** Load, coordinator idle and config change: keep one armed slot for a project with the block, none without, and its timer. */
  rearm(projectId: string): Promise<void> { return this.serial(projectId, () => this.rearmNow(projectId)); }
  private async rearmNow(projectId: string): Promise<void> {
    const r = await this.read(projectId), store = this.p.rhythm.store;
    if (r === null) return this.p.schedule(projectId, RETRY_MS);
    const slot = await store.armed(projectId);
    if (!r) { if (slot) await store.disarm(projectId); return; }
    const now = this.now(), next = nextSlot(r, now);
    if (!slot) { await store.arm(projectId, { at: next, since: now }); return this.p.schedule(projectId, next - now); }
    // A changed slot list moves a waiting slot; a due one (catch-up) or a frozen one stays.
    if (!slot.frozen && slot.at > now && slot.at !== next) { await store.arm(projectId, { ...slot, at: next }); return this.p.schedule(projectId, next - now); }
    this.p.schedule(projectId, slot.at - now);
  }

  /** The timer: deliver a due slot once, then arm the next one. Slots missed while down end in one catch-up turn. */
  run(projectId: string): Promise<void> { return this.serial(projectId, () => this.runNow(projectId)); }
  private async runNow(projectId: string): Promise<void> {
    const store = this.p.rhythm.store, r = await this.read(projectId);
    if (r === null) return this.p.schedule(projectId, RETRY_MS);
    if (!r) { await store.disarm(projectId); return; }
    let slot = await store.armed(projectId);
    if (!slot) return this.rearmNow(projectId);
    const now = this.now();
    if (slot.at > now) return this.p.schedule(projectId, slot.at - now);
    let coordinator: string | undefined;
    try { coordinator = await this.p.coordinator(projectId); } catch { return this.p.schedule(projectId, RETRY_MS); }
    if (!coordinator) return;
    if (slot.frozen && slot.frozen.target !== coordinator) {
      // The coordinator changed after the freeze: the frozen turn was for the old one; its items stay for the next slot.
      return this.next(projectId, r, slot.since);
    }
    if (await this.p.blocked(coordinator)) return this.p.schedule(projectId, RETRY_MS);
    if (!slot.frozen) {
      const cutoff = now, items = (await store.items(projectId)).filter(i => i.at <= cutoff);
      let closes: SlotItem[];
      // An unreadable close list must not move `since` past it: retry the same slot.
      try { closes = await this.p.closes(projectId, coordinator, slot.since, cutoff); }
      catch { this.p.log?.(`rhythm-slot-closes-failed project=${projectId}`); return this.p.schedule(projectId, RETRY_MS); }
      if (!items.length && !closes.length) return this.next(projectId, r, cutoff);
      slot = { ...slot, frozen: { key: slotKey(projectId, slot.at), target: coordinator, cutoff, payload: slotEnvelope(r, projectId, slot, [...items, ...closes].sort((a, b) => a.at - b.at)) } };
      await store.arm(projectId, slot);
    }
    const frozen = slot.frozen!;
    // The coordinator is the sender, as for its own self-reminder: the once probe proves only a send with a sender.
    const result = await this.p.once.deliver({ key: frozen.key, projectId, targetThreadId: frozen.target, payload: frozen.payload, channel: 'service', reason: SLOT_REASON,
      senderThreadIds: [frozen.target], ready: async () => await this.p.coordinator(projectId) === frozen.target });
    if (result === 'deferred') {
      const at = (await this.p.once.inspect(projectId, frozen.key))?.nextAt ?? 0;
      return this.p.schedule(projectId, Math.max(RETRY_MS, at - this.now()));
    }
    if (result === 'accepted') { await store.prune(projectId, frozen.cutoff); return this.next(projectId, r, frozen.cutoff); }
    // Failed or withdrawn: nothing is pruned, so the next slot lists these items again under its own key.
    this.p.log?.(`rhythm-slot-failed project=${projectId} key=${frozen.key}`);
    return this.next(projectId, r, slot.since);
  }

  private async next(projectId: string, r: Rhythm, since: number) {
    const now = this.now(), at = nextSlot(r, now);
    await this.p.rhythm.store.arm(projectId, { at, since });
    this.p.schedule(projectId, at - now);
  }
}
