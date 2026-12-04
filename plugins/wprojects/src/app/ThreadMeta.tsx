import { Zap } from "lucide-react";
import type { ProjectThread } from "../types";
import { t } from "./strings";

export function ThreadMeta({ thread, testId }: { thread: ProjectThread; testId: string }) {
  return <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground" data-testid={testId}>
    <span className="truncate">{thread.model || t("profiles.model.unknown")} • {thread.effort || t("profiles.effort.default")}</span>
    {thread.serviceTier === "fast" && <Zap size={12} aria-label="Fast tier" data-testid="fast-tier" />}
  </span>;
}
