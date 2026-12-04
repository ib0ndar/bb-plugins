// Canonical Router presentation at a supplied clock; native reevaluation must reuse this policy.
import type { IdleSignals, RouteView, ThreadInfo } from '../types';
import { commandBound, episodeLive, episodeNotified, staleTasks, type StaleEpisode } from './stale-background';

export const RETRY_GRACE_MS = 10 * 60_000;
export interface RouteTemporalInput {
  thread: Pick<ThreadInfo, 'status' | 'turn'> & { providerId?: string };
  retry?: { requestId: string; state: 'scheduled' | 'retried' | 'failedTwice' | 'seen'; dueAt: number; at?: number };
  wake?: { dueAt?: number };
  staleEpisode?: StaleEpisode;
  signals?: IdleSignals;
  delivery: Pick<RouteView, 'queued' | 'deliveryFailed' | 'deliveryDeferred'>;
}

/** Raw records stay separate from the clock: deadline crossing needs no stored mutation. */
export function routeViewAt(raw: RouteTemporalInput, now: number): RouteView {
  const { thread: t, retry, wake, staleEpisode, signals, delivery } = raw;
  // The mark shows only while the same read still counts background work (a missed reset event leaves no ghost).
  // A dormant episode (bounded commands not yet past their bound) shows nothing.
  const bound = commandBound(t.providerId, signals);
  const staleLive = episodeLive(staleEpisode, t) && staleTasks(signals) > 0 && !(bound !== null && now - signals!.background!.since < bound);
  const stale = retry?.state === "scheduled" && now >= retry.dueAt + RETRY_GRACE_MS;
  return { loop: false,
    retrying: retry?.state === "scheduled" && !stale, retried: retry?.state === "retried",
    failedTwice: retry?.state === "failedTwice" || stale && t.status === "error", ...(retry?{failureId:retry.requestId,failureAt:retry.at??retry.dueAt}:{}),
    deliveryFailed:delivery.deliveryFailed,queued:delivery.queued,...(delivery.deliveryDeferred?{deliveryDeferred:delivery.deliveryDeferred}:{}),
    ...(wake?.dueAt !== undefined && wake.dueAt > now ? { sendAt: wake.dueAt } : {}),
    ...(staleLive ? { staleBackground: { since: staleEpisode!.since, tasks: staleEpisode!.tasks, notified: episodeNotified(staleEpisode!) } } : {}) };
}
