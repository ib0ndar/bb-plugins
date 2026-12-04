import {InlineCardMessage} from "./InlineCardMessage";
import {resolutionMessage} from "./resolution-message";
// `::thread{id=...}` card uses the same activation as a Threads row.

import { UnreadMarker } from "./UnreadMarker";
import { StatusMark } from "./StatusMark";

import { useMemo, useState } from "react";
import { threadButton } from "./open-thread";
import { MissingThread } from "./MissingThread";
import { useAdapter } from "./adapter";
import type { ThreadCardComponentProps } from "./adapter";
import { t } from "./strings";
import { ThreadMeta } from "./ThreadMeta";
import { threadGraph } from "./thread-plans";
import "./thread-card.css";

const SHORT_ID_CHARS = 12;

export function shortId(id: string): string {
  return id.length > SHORT_ID_CHARS + 1 ? `${id.slice(0, SHORT_ID_CHARS)}…` : id;
}

export function ThreadCard({ attributes, coordinatorId }: ThreadCardComponentProps) {
  const adapter = useAdapter();
  const id = attributes.id ?? "";
  const [historyFor,setHistoryFor]=useState<string>();
  const list = adapter.useProjectThreads(coordinatorId ?? "", true, true,historyFor===id);
  const member = list.threads.some(t => t.id === id);
  const details = adapter.useThreadDetails(useMemo(() => id && member ? [id] : [], [id, member]));
  const tree=useMemo(()=>threadGraph(coordinatorId ?? "",list.threads),[coordinatorId,list.threads]);
  const marks = adapter.useResolved(useMemo(() => tree.map(row=>row.id), [tree]));
  const light = adapter.useCardState(coordinatorId ?? "", list.threads.find(t=>t.id===id), marks, tree);
  const openThread = adapter.useOpenThread(coordinatorId);
  const [failed, setFailed] = useState(false);

  const baseThread = list.threads.find((x) => x.id === id);
  // Preserve the existing card projection while row consumers retain unread independently.
  const thread = baseThread ? { ...baseThread, ...details[id], isUnread:baseThread.isUnread && baseThread.indicator === "unread-success" } : undefined;
  const view = light.view;
  const taskUnknown = !view;

  if (!thread && list.status==='error') return <InlineCardMessage role="alert" message={t('task.loadError')}/>;
  if (!thread && list.status==='ready' && list.archive?.deferred) return <InlineCardMessage message={t('rows.historyDeferred')} action={<button type="button" onClick={()=>setHistoryFor(id)}>{t('rows.loadHistory')}</button>}/>;
  if (list.status === "loading" || !thread && !list.archive?.deferred && list.archive?.status === "loading") {
    return <InlineCardMessage testId="card-loading" message={t('card.loading')}/>;
  }
  if (!thread) {
    return <MissingThread coordinatorId={coordinatorId ?? ""} id={id} threads={list.threads} />;
  }

  const verified=marks.verified?.[id] ?? marks.status === "ready";
  const open = (target: "auto" | "panel" | "tab" | "split" | undefined) => {
    setFailed(false);
    const outcome = openThread(id, { title: thread.title, target, onError: () => setFailed(true) });
    if (!outcome.opened) setFailed(true);
  };
  const notice=failed ? t('card.error.open') : marks.notices?.[id] || (!verified ? resolutionMessage(marks,id) : light.status === 'error' || light.status === 'unavailable' ? t('task.unavailable') : taskUnknown ? t('task.checking') : list.stale || light.status === 'loading' ? t('task.refreshing') : '');
  return (
    <div className="wp-directive-card my-1" data-testid="card" data-thread-id={id} data-state={verified && !taskUnknown ? view?.dot : undefined}>
      <div className="wp-inline-card relative min-w-0 rounded-md border border-border bg-card text-sm">
        <button
          type="button"
          {...threadButton(target => open(target))}
          aria-label={t("card.open.aria", { title: thread.title })}
          title={notice||undefined}
          className="wp-card-main wp-hint w-full rounded-md text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="card-open"
        >
          <span className="wp-card-glyph">{verified && view && <StatusMark state={view.dot} />}</span>
          <span className="wp-card-unread">{thread.isUnread && <UnreadMarker/>}</span>
          <span className="wp-card-content">
            <span className={`block truncate ${thread.isUnread ? "font-semibold" : ""}`} data-testid="card-title">{thread.title}</span>
            <span className="wp-card-meta">{(thread.model || thread.effort) && <ThreadMeta thread={thread} testId="card-meta" />}</span>
          </span>
        </button>
        <div className="wp-card-side">
          <span className="wp-card-state text-xs text-muted-foreground">{verified && view?.wordKey && <span data-testid="card-state">{t(view.wordKey as Parameters<typeof t>[0])}</span>}</span>
          <div className="wp-card-feedback text-xs">
            <span className={!failed&&notice?"wp-card-message wp-card-notice":"wp-card-message"} role="status" hidden={failed}>{failed?'':notice}</span>
            {failed&&<span className="wp-card-message wp-card-notice" role="alert" data-testid="card-error">{notice}</span>}
            {notice && (light.status === 'error' || light.status === 'unavailable' || !verified) && <button type="button" onClick={()=>void light.refresh()}>{t('task.retry')}</button>}
          </div>
        </div>

      </div>

    </div>
  );
}
