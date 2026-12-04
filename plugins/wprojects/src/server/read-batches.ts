// Keep independent host/storage traversals bounded, matching child enrichment. `between` runs before each batch:
// a long KV-only walk passes a checkpoint there so it turns the event loop between batches, never inside one.
export async function readBatches<T, R>(items: readonly T[], read: (item: T) => Promise<R>, concurrency = 8, between?: () => Promise<void>): Promise<R[]> {
  const result: R[] = [];
  for (let offset = 0; offset < items.length; offset += concurrency) {
    if (between) await between();
    result.push(...await Promise.all(items.slice(offset, offset + concurrency).map(read)));
  }
  return result;
}

/**
 * One full event-loop turn (timers, socket closes, I/O). Plugin KV is synchronous SQLite inside the bb server, so a KV-only
 * traversal never leaves the microtask queue and blocks the server; past its 5 s keep-alive, the next host call reuses a socket
 * the server already closed and fails with `fetch failed` (rotation continuity on daily, 2026-11-21). Turn once per unit of such a walk.
 */
export const turnEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
