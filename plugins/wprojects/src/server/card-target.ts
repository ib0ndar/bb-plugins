import type { ServerAdapter } from "../types";
export type CardTarget = "ready" | "missing" | "foreign" | "malformed";
export async function cardTarget(adapter: ServerAdapter, coordinatorId: string, id: string): Promise<CardTarget> {
  if (!/^thr_[a-zA-Z0-9]+$/.test(id)) return "malformed";
  const get=adapter.getThreadIdentity?.bind(adapter) ?? adapter.getThread.bind(adapter);
  const coordinator = await get(coordinatorId);
  if (!coordinator) return "foreign";
  const target = await get(id);
  if (!target) return "missing";
  if (target.projectId !== coordinator.projectId || !await adapter.isDescendant(id, coordinatorId)) return "foreign";
  return "ready";
}
