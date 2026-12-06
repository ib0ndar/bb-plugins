// Kept display state (README § Kept display state): the last settled project build answers display reads at once;
// a stale one is rebuilt in the background and open views are told to re-read when its version changes.
import type { ProjectState } from '../types';
import type { StateReadCaller, StateRecoveryCause } from '../state-read-caller';

/** A kept build older than this is rebuilt on the next display read, even with no state signal. */
export const KEPT_MAX_AGE_MS = 30_000;
/** At most this often a background build re-reads every archived fact (README § Settled reads, owner refresh). */
export const KEPT_REFRESH_MS = 10 * 60_000;
/** Background builds of all projects running at once. Fresh (mutation, CLI) builds do not wait for a slot. */
export const KEPT_BACKGROUND_SLOTS = 2;
/** Archived refreshes running at once. They run beside the project's builds, so a refresh never delays a signal. */
export const KEPT_REFRESH_SLOTS = 1;
/** Activation builds wait this long, so mandatory startup reads go first. */
export const KEPT_PREWARM_DELAY_MS = 5_000;
/** Display callers answered from the kept build; mutation readbacks, the CLI and unlabeled callers wait for a fresh build. */
export const KEPT_CALLERS: ReadonlySet<StateReadCaller> = new Set<StateReadCaller>(['poll', 'event', 'explicit', 'roster']);

interface Kept { state: ProjectState; generation: number; startedAt: number; settledAt: number }

export interface KeptStateDeps {
  /** The project's state-signal counter (`ServerAdapter.stateGeneration`). */
  generation(projectId: string): number;
  /** Tells open views to re-read without advancing the generation. */
  announce(projectId: string): void;
  /** One build; `refresh` re-reads archived facts beside the project's build queue. The build reports itself through `track`. */
  build(projectId: string, refresh: boolean): Promise<ProjectState>;
  /** The state's version (`undefined` for a disabled project or a build that fails the output schema). */
  version(state: ProjectState): string | undefined;
  logError(error: unknown): void;
  now?(): number;
  slots?: number; refreshSlots?: number; maxAgeMs?: number; refreshMs?: number;
}

/** A bounded number of jobs at once; the rest wait in arrival order. */
function lane(slots: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T,>(job: () => Promise<T>): Promise<T> => {
    if (running >= slots) await new Promise<void>(resolve => waiting.push(resolve)); else running++;
    try { return await job(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
}

const settledAt = new WeakMap<object, number>();
/** Milliseconds since this build settled (0 for a state this module never kept): its deadline counts down from there. */
export const keptAge = (state: object, now = Date.now()): number => { const at = settledAt.get(state); return at === undefined ? 0 : Math.max(0, now - at); };

export function createKeptState(d: KeptStateDeps) {
  const now = d.now ?? Date.now, maxAgeMs = d.maxAgeMs ?? KEPT_MAX_AGE_MS, refreshMs = d.refreshMs ?? KEPT_REFRESH_MS;
  const builds = lane(d.slots ?? KEPT_BACKGROUND_SLOTS), refreshes = lane(d.refreshSlots ?? KEPT_REFRESH_SLOTS);
  const kept = new Map<string, Kept>();
  const refreshedAt = new Map<string, number>();
  const background = new Map<string, { again: boolean }>();
  const refreshing = new Set<string>();
  let closed = false, prewarmTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshDue = (projectId: string) => now() - (refreshedAt.get(projectId) ?? -Infinity) >= refreshMs;
  // What a view needs to hear about: its sections, or the next deadline it arms a re-read for.
  const shown = (state: ProjectState) => JSON.stringify([d.version(state), state.enabled ? state.nextChangeKey : undefined]);
  function stale(projectId: string, held: Kept): boolean {
    if (held.generation !== d.generation(projectId) || now() - held.settledAt >= maxAgeMs) return true;
    const next = held.state.enabled ? held.state.nextChangeInMs : undefined;
    // A passed deadline rebuilds at most once a second, however near the next one is.
    return next !== undefined && now() - held.settledAt >= Math.max(next, 1000);
  }
  /** Wraps one build so that its settled result is kept; an older build never replaces a newer one. */
  function track(projectId: string, refresh: boolean, build: () => Promise<ProjectState>): Promise<ProjectState> {
    const generation = d.generation(projectId), startedAt = now();
    return build().then(state => {
      // A project's first build has nothing settled to reuse, so it reads every archived fact like a refresh.
      if (refresh || !refreshedAt.has(projectId)) refreshedAt.set(projectId, Math.max(refreshedAt.get(projectId) ?? -Infinity, startedAt));
      const held = kept.get(projectId);
      if (!held || held.startedAt <= startedAt) {
        settledAt.set(state, now()); kept.set(projectId, { state, generation, startedAt, settledAt: now() });
        // Whoever built it (background, mutation readback, CLI), views served the replaced state re-read; that re-read is
        // answered from this state, so it cannot loop.
        if (held && shown(held.state) !== shown(state)) d.announce(projectId);
      }
      // A signal during the build: its callers got the older facts, so rebuild behind them and announce a change.
      if (d.generation(projectId) !== generation) revalidate(projectId);
      return state;
    });
  }
  function revalidate(projectId: string): void {
    if (closed) return;
    const flight = background.get(projectId);
    if (flight) { flight.again = true; return; }
    const entry = { again: false };
    background.set(projectId, entry);
    void (async () => {
      try {
        do {
          entry.again = false;
          try { await builds(async () => { if (!closed) await d.build(projectId, false); }); }
          catch (error) { d.logError(error); return; }
          if (closed) return;
          const held = kept.get(projectId);
          if (!held || !stale(projectId, held)) return;
        } while (entry.again && !closed);
      } finally { background.delete(projectId); }
    })();
  }
  /** Re-reads every archived fact in its own lane: signals and mutation readbacks keep using the project's builds meanwhile. */
  function refresh(projectId: string): void {
    if (closed || refreshing.has(projectId)) return;
    refreshing.add(projectId);
    void refreshes(async () => { if (!closed && refreshDue(projectId)) await d.build(projectId, true); })
      .catch(d.logError).finally(() => refreshing.delete(projectId));
  }
  return {
    track,
    revalidate,
    /**
     * A display caller's answer: the kept build at once (rebuilt behind it when stale), else `fresh()`. A deadline read is
     * fresh: the view has used that deadline's key and re-arms only from the answer.
     */
    read(projectId: string, caller: StateReadCaller, fresh: () => Promise<ProjectState>, recovery?: StateRecoveryCause): Promise<ProjectState> {
      const held = kept.get(projectId);
      if (!held || !KEPT_CALLERS.has(caller) || recovery === 'deadline') return fresh();
      if (stale(projectId, held)) revalidate(projectId);
      if (refreshDue(projectId)) refresh(projectId);
      return Promise.resolve(held.state);
    },
    /** Inspection for tests and diagnostics. */
    kept: (projectId: string) => kept.get(projectId)?.state,
    /** Builds every listed project in the background shortly after activation, so the first view is answered kept. */
    prewarm(projectIds: () => readonly string[]) {
      clearTimeout(prewarmTimer);
      prewarmTimer = setTimeout(() => { for (const id of projectIds()) revalidate(id); }, KEPT_PREWARM_DELAY_MS);
      prewarmTimer.unref?.();
    },
    close() { closed = true; clearTimeout(prewarmTimer); },
  };
}
