import type { ChildIdleEvent, ChildInputEvent, OwnerTurnSignal } from '../types';

/** An admitted owner start that never became a turn (rejected or queued without a queued event) stops counting after this. */
export const PENDING_TTL_MS = 120_000;

interface Mark { at: number; texts: readonly string[] }

/** Whitespace-insensitive, so the hook's input text and a queued row's content compare equal. */
export const normalizeText = (text: string): string => text.replace(/\s+/g, '');

/**
 * Per-thread "this turn carries the owner's own message" latch, in memory only.
 * A tool call cannot see its turn, so the plugin follows the thread instead:
 * - the dispatch hook admits an owner message that would start a turn as *pending* only; it is not a turn yet;
 * - `thread.active` turns a pending admission into the latch (the turn really started); with none, it clears the latch;
 * - `message.queued` for that same owner message withdraws the admission (core waited after the hook, the drain re-runs the hook);
 * - `thread.idle` / `thread.failed` end the turn. A signal older than the mark belongs to the previous turn and is ignored.
 * An owner message that joins a running turn sets the latch at once. A reload loses all of it, which refuses (fail closed). No I/O.
 */
export class OwnerTurnLatch {
  private readonly pending = new Map<string, Mark>();
  private readonly latch = new Map<string, Mark>();
  /** Called synchronously for every owner message and when an owner turn ends: the owner was active on this thread at this instant. */
  onOwnerActivity?: (threadId: string) => void;
  /** Any native input or active signal invalidates in-flight automatic handoffs. */
  onThreadActivity?: (threadId: string) => void;
  constructor(private readonly now: () => number = () => Date.now()) {}
  /** Runs synchronously inside the dispatch hook, before the hook decision returns. */
  input(event: Pick<ChildInputEvent, 'threadId' | 'ownerInput' | 'turn'> & { texts?: readonly string[] }): void {
    const { threadId, turn } = event;
    this.onThreadActivity?.(threadId);
    if (event.ownerInput) this.onOwnerActivity?.(threadId);
    if (turn === 'wait') return; // core queues it; the drain pass re-runs the hook
    if (turn === 'join') { if (event.ownerInput) this.latch.set(threadId, { at: this.now(), texts: [] }); return; }
    // A new turn is about to start: whatever came before is over, and only an owner message may become the next latch.
    this.latch.delete(threadId); this.pending.delete(threadId);
    if (event.ownerInput) this.pending.set(threadId, { at: this.now(), texts: (event.texts ?? []).map(normalizeText) });
  }
  signal(event: OwnerTurnSignal): void {
    const { threadId } = event;
    if (event.kind === 'active') {
      this.onThreadActivity?.(threadId);
      const mark = this.pending.get(threadId);
      this.pending.delete(threadId);
      if (mark && this.now() - mark.at <= PENDING_TTL_MS) this.latch.set(threadId, { at: this.now(), texts: mark.texts });
      else this.latch.delete(threadId);
    } else if (event.kind === 'queued') {
      const text = normalizeText(event.text);
      if (this.pending.get(threadId)?.texts.includes(text)) this.pending.delete(threadId);
      if (this.latch.get(threadId)?.texts.includes(text)) this.latch.delete(threadId);
    } else this.idle(threadId, event.updatedAt);
  }
  /** `thread.idle` and `thread.failed`: a snapshot older than a mark is a late event of the previous turn. */
  idle(threadId: string, updatedAt: number | undefined): void {
    for (const marks of [this.pending, this.latch]) {
      const mark = marks.get(threadId);
      if (mark && (updatedAt === undefined || updatedAt >= mark.at)) { marks.delete(threadId); if (marks === this.latch) this.onOwnerActivity?.(threadId); }
    }
  }
  onIdle(event: ChildIdleEvent): void { this.idle(event.thread.id, event.thread.updatedAt); }
  active(threadId: string): boolean { return this.latch.has(threadId); }
}
