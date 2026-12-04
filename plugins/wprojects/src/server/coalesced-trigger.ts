/** Level-triggered notifications: one running job and one dirty bit per key,
 * rather than a promise/host-read/queue entry for every streamed event. */
export class CoalescedTrigger<T> {
  private pending = new Map<string, { value: T; dirty: boolean; done: Promise<void> }>();
  constructor(private readonly run: (value: T) => Promise<void>) {}

  notify(key: string, value: T): Promise<void> {
    const current = this.pending.get(key);
    if (current) { current.value = value; current.dirty = true; return current.done; }
    const state = { value, dirty: true, done: Promise.resolve() };
    this.pending.set(key, state);
    state.done = Promise.resolve().then(async () => {
      try {
        do {
          state.dirty = false;
          await this.run(state.value);
        } while (state.dirty);
      } finally { this.pending.delete(key); }
    });
    return state.done;
  }
}
