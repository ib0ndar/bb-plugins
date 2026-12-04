import type { RootThread, ServerAdapter } from '../types';

export const IDLE_SLEEP_MS = 15 * 60 * 1000;
/**
 * Providers whose runtime was proven to resume with its history after `threads.stop` (codex: lab, 2026-10-31).
 * claude-code is NOT listed: in the lab a stopped Claude thread fails with "No conversation found" on the next
 * message. Add a provider only with a recorded resume check; an unknown provider is never stopped.
 */
export const SLEEP_PROVIDERS: readonly string[] = ['codex'];

const sleeps = (providerId: string | undefined) => providerId !== undefined && SLEEP_PROVIDERS.includes(providerId);

/**
 * Releases the loaded agent runtime (claude/codex process) of a thread that stayed idle for `delayMs`.
 * bb's `threads.stop` keeps the thread and its history; the next message (user, report, queue) starts the runtime again.
 * Driven by `thread.idle` events, so there is no polling; every event restarts the countdown, and the thread is
 * re-read right before the stop, so a thread that became busy again is left alone and re-armed by its next idle event.
 */
export class IdleSleeper {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Bumped by every arm: a queued stop from an older idle period must not hit a thread that has worked since. */
  private generation = new Map<string, number>();
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  constructor(private adapter: ServerAdapter, private enabled: (projectId: string) => boolean,
    private onError: (error: unknown) => void, private delayMs = IDLE_SLEEP_MS) {}

  arm(thread: { id: string; projectId: string; providerId?: string }, delayMs = this.delayMs): void {
    if (this.closed || !this.enabled(thread.projectId) || !sleeps(thread.providerId)) return;
    clearTimeout(this.timers.get(thread.id));
    const generation = (this.generation.get(thread.id) ?? 0) + 1;
    this.generation.set(thread.id, generation);
    const timer = setTimeout(() => { this.timers.delete(thread.id); this.chain = this.chain.then(() => this.sleep(thread.id, generation)).catch(this.onError); }, delayMs);
    timer.unref?.();
    this.timers.set(thread.id, timer);
  }

  /** After activation: threads already idle (plugin reload, bb restart) get the rest of their idle time. */
  async scan(now = Date.now()): Promise<void> {
    for (const thread of await this.adapter.listLiveThreads())
      if (thread.status === 'idle') this.arm(thread, Math.max(0, thread.updatedAt + this.delayMs - now));
  }

  private async sleep(threadId: string, generation: number): Promise<void> {
    const stale = () => this.closed || this.generation.get(threadId) !== generation;
    const idle = (thread: RootThread | null) => !!thread && thread.archivedAt == null && thread.status === 'idle' && sleeps(thread.providerId) && (thread.backgroundAgents ?? 0) === 0 && this.enabled(thread.projectId);
    if (stale() || !idle(await this.adapter.rootThread(threadId))) return;
    if ((await this.adapter.pendingRequests(threadId)).length > 0) return; // an open question or approval lives in the runtime
    // Last look right before the stop narrows the window in which a new message or report can land; the host cannot make it atomic.
    if (stale() || !idle(await this.adapter.rootThread(threadId)) || stale()) return;
    await this.adapter.stopThread(threadId);
  }

  dispose(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.generation.clear();
  }
}
