// Plan read cache (README § Plan reads): a thread's plan view (stock `pendingTodos` + pending interactions) is kept until
// a host signal names that thread, so a Task Board open answers from memory instead of two host reads per thread.

/** A kept plan older than this is read again even with no signal (heals a missed one). */
export const PLAN_CACHE_MAX_AGE_MS = 120_000;

/** `thread:changed` kinds that cannot change todos or pending interactions; every other kind drops the thread's plan. */
export const PLAN_NEUTRAL_CHANGES: ReadonlySet<string> = new Set(['read-state-changed', 'title-changed', 'pin-state-changed', 'tabs-changed', 'terminals-changed', 'storage-changed', 'environment-changed']);

export interface PlanBatch<V> { plans: Record<string, V>; errors: Record<string, string> }
type One<V> = { plan: V } | { error: string };

export function createPlanCache<V>(readMany: (ids: readonly string[]) => Promise<PlanBatch<V>>, options: { now?: () => number; maxAgeMs?: number } = {}) {
  const now = options.now ?? Date.now, maxAgeMs = options.maxAgeMs ?? PLAN_CACHE_MAX_AGE_MS;
  const versions = new Map<string, number>();
  const kept = new Map<string, { plan: V; version: number; at: number }>();
  const inflight = new Map<string, { version: number; result: Promise<One<V>> }>();
  // Until a signal source is attached nothing is kept: without signals a kept plan could not be dropped in time.
  let live = false;
  const version = (id: string) => versions.get(id) ?? 0;
  return {
    /** The signal source is attached: settled reads may now be kept. */
    enable() { live = true; },
    /** A signal named this thread: its kept plan and any read started before now are no longer current. */
    invalidate(id: string) { versions.set(id, version(id) + 1); kept.delete(id); },
    clear() { live = false; kept.clear(); inflight.clear(); },
    async read(ids: readonly string[]): Promise<PlanBatch<V>> {
      const all = [...new Set(ids)], at = now(), out: PlanBatch<V> = { plans: {}, errors: {} };
      const waits: Array<Promise<void>> = [], missing: string[] = [];
      for (const id of all) {
        const held = kept.get(id);
        if (live && held && held.version === version(id) && at - held.at < maxAgeMs) { out.plans[id] = held.plan; continue; }
        const flight = inflight.get(id);
        if (flight && flight.version === version(id)) waits.push(flight.result.then(r => { if ('plan' in r) out.plans[id] = r.plan; else out.errors[id] = r.error; }));
        else missing.push(id);
      }
      if (missing.length) {
        const started = new Map(missing.map(id => [id, version(id)]));
        const batch = readMany(missing).catch((): PlanBatch<V> => ({ plans: {}, errors: Object.fromEntries(missing.map(id => [id, 'plan-unavailable'])) }));
        for (const id of missing) {
          const result = batch.then((r): One<V> => id in r.plans ? { plan: r.plans[id] as V } : { error: r.errors[id] ?? 'plan-unavailable' });
          const flight = { version: started.get(id)!, result };
          inflight.set(id, flight);
          waits.push(result.then(r => {
            if (inflight.get(id) === flight) inflight.delete(id);
            if ('plan' in r) {
              out.plans[id] = r.plan;
              // A signal during the read means the host may have changed after it answered: do not keep that answer.
              if (live && started.get(id) === version(id)) kept.set(id, { plan: r.plan, version: started.get(id)!, at });
            } else out.errors[id] = r.error;
          }));
        }
      }
      await Promise.all(waits);
      return out;
    },
    /** Inspection for tests. */
    size: () => kept.size,
  };
}
