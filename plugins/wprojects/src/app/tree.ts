// Pure helpers between bb's sidebar view and the Overview: which threads belong to a coordinator,
// and tolerant parsing of status values (bb adds kinds over time; unknown ones degrade, never throw).
import type { ThreadIndicator, ThreadStatus } from "../types";

const STATUSES: readonly ThreadStatus[] = ["active", "error", "idle", "pending", "starting", "stopping"];
const INDICATORS: readonly ThreadIndicator[] = [
  "background-agent",
  "background-command",
  "draft",
  "none",
  "plan-mode",
  "queued-failed",
  "queued-waiting",
  "runtime",
  "unread-error",
  "unread-success",
  "waiting-for-input",
  "workflow",
  "working-draft",
];

/** Unknown status values are treated as idle (SDK note for `PluginSidebarThread.status`). */
export function normalizeStatus(value: string): ThreadStatus {
  return (STATUSES as readonly string[]).includes(value) ? (value as ThreadStatus) : "idle";
}

/** Unknown indicators are treated as "none". */
export function normalizeIndicator(value: string): ThreadIndicator {
  return (INDICATORS as readonly string[]).includes(value) ? (value as ThreadIndicator) : "none";
}

/** Every thread below `rootId` at any depth, in input order. The root itself is not included. Cycle-safe. */
export function descendantsOf<T extends { id: string; parentId: string | null }>(rootId: string, threads: readonly T[]): T[] {
  const childrenOf = new Map<string, T[]>();
  for (const thread of threads) {
    if (thread.parentId === null) continue;
    const siblings = childrenOf.get(thread.parentId);
    if (siblings) siblings.push(thread);
    else childrenOf.set(thread.parentId, [thread]);
  }
  const seen = new Set<string>([rootId]);
  const found = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    for (const child of childrenOf.get(id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      found.add(child.id);
      queue.push(child.id);
    }
  }
  return threads.filter((thread) => found.has(thread.id));
}
