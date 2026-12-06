// Sidebar thread feed (README § Render cost): one app-wide reader of bb's active sidebar threads publishes them here, so
// per-row surfaces look a row up by id instead of each calling the host hook (which walks every thread per caller).
export interface FeedRow { id: string }

export function createSidebarFeed<T extends FeedRow>() {
  let version = 0, threads: readonly T[] = [], status = 'loading', index = new Map<string, T>();
  const listeners = new Set<() => void>();
  return {
    /** The reader publishes each host snapshot; an unchanged array is ignored. */
    publish(nextStatus: string, next: readonly T[]) {
      if (version && next === threads && nextStatus === status) return;
      threads = next; status = nextStatus; index = new Map(next.map(row => [row.id, row])); version++;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** 0 until the reader has published once: callers then read the host hook themselves. */
    version: () => version,
    get: (id: string) => index.get(id),
    current: () => ({ status, threads }),
  };
}
