import type {StateReadCaller} from './state-read-caller';
export type ReadJoiners=Partial<Record<StateReadCaller,number>>;
// Single-flight reads shared by the server (state reads) and the app (polls). SDK-free.
const settled = () => {};

/**
 * Runs `read` for a key. A caller that arrives while a read is running shares ONE follow-up read that starts
 * after the caller arrived. Display callers join the running read without adding a follow-up.
 * Settled results are never retained.
 */
export function createCoalescer<T>() {
  type Pending={promise:Promise<T>;joiners:ReadJoiners};
  type Flight={running:Promise<T>;joiners:ReadJoiners;queued?:Pending;settled?:boolean};
  const flights = new Map<string,Flight>();
  function start(key: string, read: (joiners:ReadJoiners) => Promise<T>,joiners:ReadJoiners={}): Promise<T> {
    const flight:Flight = { running: read(joiners),joiners };
    flights.set(key, flight);
    // A queued follow-up keeps ownership of the key until it starts, so nobody can slip a read in between.
    const done = () => { flight.settled = true; if (!flight.queued && flights.get(key) === flight) flights.delete(key); };
    flight.running.then(done, done);
    return flight.running;
  }
  return function run(key: string, read: (joiners:ReadJoiners) => Promise<T>, mode: 'explicit' | 'display' = 'explicit',caller:StateReadCaller='other'): Promise<T> {
    const flight = flights.get(key);
    if (!flight) return start(key, read);
    if (mode === 'display' && !flight.settled) {
      flight.joiners[caller]=(flight.joiners[caller]??0)+1;
      return flight.running;
    }
    // The first explicit request owns a follow-up; later requests share that build.
    // After settlement only an owned follow-up can keep this entry alive.
    if (!flight.queued) {
      const joiners:ReadJoiners={};
      flight.queued={promise:flight.running.then(settled, settled).then(() => start(key, read,joiners)),joiners};
    } else {
      const joiners=flight.queued.joiners;joiners[caller]=(joiners[caller]??0)+1;
    }
    return flight.queued.promise;
  };
}

const MAX_KEYS = 64;
/** Explicit reads retain freshness; display polls join pending work or reuse a recent success. */
export function createSharedRead<T>() {
  const coalesce = createCoalescer<T>();
  const last = new Map<string, { startedAt: number; value: T }>();
  const pending = new Map<string, Promise<T>>();
  return function read(key: string, fetch: () => Promise<T>, maxAgeMs = 0): Promise<T> {
    if (maxAgeMs > 0 && pending.has(key)) return pending.get(key)!;
    const hit = last.get(key);
    if (maxAgeMs > 0 && hit && Date.now() - hit.startedAt < maxAgeMs) return Promise.resolve(hit.value);
    const result = coalesce(key, async () => {
      const startedAt = Date.now();
      const value = await fetch();
      last.delete(key); last.set(key, { startedAt, value });
      if (last.size > MAX_KEYS) last.delete(last.keys().next().value!);
      return value;
    });
    pending.set(key, result);
    const done = () => { if (pending.get(key) === result) pending.delete(key); };
    result.then(done, done);
    return result;
  };
}
