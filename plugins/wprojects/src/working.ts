import {hasFreshBackgroundWork} from './background-activity';
import type {ProjectThread, ThreadStatus} from './types';

/** A turn that runs now. `pending` reserves capacity but is not execution. */
export const TURN_RUNNING: readonly ThreadStatus[] = ['starting', 'active', 'stopping'];
export type WorkingThread = Pick<ProjectThread, 'id' | 'parentId' | 'status'> &
  Partial<Pick<ProjectThread, 'backgroundCommands' | 'backgroundAgents' | 'backgroundActivityAt' | 'updatedAt' | 'archivedAt' | 'hasPendingInteraction' | 'indicator'>>;

/** An idle thread whose background commands or agents changed within the quiet window. Absent counts are no work. */
export const freshBackground = (t: WorkingThread, now = Date.now()): boolean => t.status === 'idle' &&
  hasFreshBackgroundWork({backgroundCommands: t.backgroundCommands ?? 0, backgroundAgents: t.backgroundAgents, updatedAt: t.updatedAt ?? 0, backgroundActivityAt: t.backgroundActivityAt}, now);

/** The one working rule for a single thread: its turn runs, or its background work is fresh. */
export const ownWorking = (t: WorkingThread, now = Date.now()): boolean => TURN_RUNNING.includes(t.status) || freshBackground(t, now);

/** A native question or input request on this thread waits for the owner. */
export const ownAsking = (t: WorkingThread): boolean => !!t.hasPendingInteraction || t.indicator === 'waiting-for-input';

/** Ids where `own` holds for the thread or any open descendant. A closed (archived or resolved) branch contributes nothing,
 * so every surface that rolls a thread up (sidebar, board, panels) reads the same answer. */
export function rollUp<T extends WorkingThread>(threads: readonly T[], own: (t: T) => boolean, closed: (t: T) => boolean = t => t.archivedAt != null): Set<string> {
  const byId = new Map(threads.map(t => [t.id, t]));
  const out = new Set<string>();
  for (const t of threads) {
    if (closed(t) || !own(t)) continue;
    // Walk up while the chain stays open; a closed ancestor stops the rollup above it.
    const seen = new Set<string>();
    for (let cur: T | undefined = t; cur && !seen.has(cur.id) && !closed(cur); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      seen.add(cur.id);
      out.add(cur.id);
    }
  }
  return out;
}

/** Ids whose own work or any open descendant's work runs now. */
export const workingIds = <T extends WorkingThread>(threads: readonly T[], closed?: (t: T) => boolean, now = Date.now()): Set<string> =>
  rollUp(threads, t => ownWorking(t, now), closed);

/** Ids where the thread or any open descendant asks the owner (owner card 2026-11-26: a root row stands for its subthreads;
 * needs you and working lift it, failure and unread stay the thread's own). */
export const askingIds = <T extends WorkingThread>(threads: readonly T[], closed?: (t: T) => boolean): Set<string> => rollUp(threads, ownAsking, closed);
