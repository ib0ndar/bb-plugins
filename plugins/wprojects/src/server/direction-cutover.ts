import { KV_KEYS, type ServerAdapter } from "../types";

/** Stores the direction cutover time once, on the plugin's first activation; reloads and upgrades keep it. */
export async function markDirectionCutover(a: Pick<ServerAdapter, "kvGet" | "kvSet">, now = Date.now()): Promise<number> {
  const stored = await a.kvGet<{ at: number }>(KV_KEYS.directionCutover);
  if (stored && Number.isFinite(stored.at)) return stored.at;
  await a.kvSet(KV_KEYS.directionCutover, { at: now });
  return now;
}
