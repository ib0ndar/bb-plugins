// One-time cleanup of the agent-declared routing data that `routing-cleanup` stopped reading: durable declarations, episodes,
// owner-direct and dialog flags, nudge/answer/tell reservations and the shadow classifier's jobs, caps, facts and log. Runs at activation until the marker is stored.
// Only counts are logged, never keys or values. Idempotent and safe to interrupt: the marker is written last, a rerun deletes what is left.
export const GC_DONE_KEY = "routing-cleanup:gc-done";
/** KV key families written by the deleted outcome runtime. Each ends in `:` so no live family (`route-*`, `lastresult:`) can match. */
export const LEGACY_KV_PREFIXES = ["outcome:", "episode:", "ownerDirect:", "owner-dialog:", "outcome-nudge:", "outcome-input:", "outcome-tell:", "outcome-answer:", "outcome-upgrade:", "stage-job:", "stage-cap:", "fact:"] as const;
const BATCH = 100;

export interface GcHost {
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet(key: string, value: unknown): Promise<void>;
  kvList(prefix: string): Promise<string[]>;
  kvDelete(key: string): Promise<void>;
  /** Removes the shadow classifier log directory; true when something was there. */
  removeShadowLogs(): Promise<boolean>;
  log(message: string): void;
}

export async function collectLegacyRouting(host: GcHost): Promise<{ ran: boolean; counts: Record<string, number> }> {
  if (await host.kvGet(GC_DONE_KEY)) return { ran: false, counts: {} };
  const counts: Record<string, number> = {};
  for (const prefix of LEGACY_KV_PREFIXES) {
    const keys = (await host.kvList(prefix)).filter(key => key.startsWith(prefix));
    for (let i = 0; i < keys.length; i += BATCH) await Promise.all(keys.slice(i, i + BATCH).map(key => host.kvDelete(key)));
    counts[prefix] = keys.length;
  }
  counts["shadow-log"] = await host.removeShadowLogs() ? 1 : 0;
  await host.kvSet(GC_DONE_KEY, { at: Date.now(), counts });
  host.log(`WProjects routing cleanup removed ${Object.entries(counts).map(([name, count]) => `${name} ${count}`).join(", ")}`);
  return { ran: true, counts };
}
