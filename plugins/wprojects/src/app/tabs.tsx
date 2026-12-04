// The two tab components registered with bb: the fixed Overview and the closable per-thread tab.
import { useState } from "react";
import { Overview } from "./Overview";
import type { ThreadTabParams } from "./adapter";

/** Fixed tab of the coordinator thread. "Try again" in the error state remounts the Overview. */
export function PaneTab({ threadId }: { threadId: string }) {
  const [attempt, setAttempt] = useState(0);
  return <Overview key={attempt} coordinatorId={threadId} onRetry={() => setAttempt((n) => n + 1)} />;
}

/** `threadId` is the coordinator (the tab owner); the thread to show is in `params`. */
export function ThreadTab({ threadId, params }: { threadId: string; params: ThreadTabParams | null }) {
  if (!params?.threadId) return <PaneTab threadId={threadId} />;
  return <p>Open this task from Tasks</p>;
}
