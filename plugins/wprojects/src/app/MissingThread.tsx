import {InlineCardMessage} from "./InlineCardMessage";
import { Button } from "../components/ui/button";
import { useRef, useState } from "react";
import type { ProjectThread } from "../types";
import { useAdapter } from "./adapter";
import { preservePointerPosition } from "./open-thread";
import { t } from "./strings";
/** Recovery never widens the supplied ancestry-scoped list or guesses a target. */
export function MissingThread({ coordinatorId, id, threads }: { coordinatorId: string; id: string; threads: readonly ProjectThread[] }) {
  const adapter = useAdapter();
  const lookup = adapter.useCardTarget(coordinatorId, id);
  const openThread = adapter.useOpenThread(coordinatorId);
  const [finding, setFinding] = useState(false), [query, setQuery] = useState(""), [failed, setFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setFinding(false); trigger.current?.focus({ preventScroll: true }); };
  const candidates = threads.filter(t => `${t.title} ${t.id}`.toLowerCase().includes(query.toLowerCase()));
  return <InlineCardMessage testId="card-missing" message={t(lookup.status === "error" ? "card.lookup.error" : lookup.status === "loading" ? "card.loading" : lookup.status === "malformed" ? "card.invalid" : lookup.status === "foreign" ? "card.foreign" : "card.missing", { id: id.length > 30 ? `${id.slice(0, 30)}...` : id })} action={<>
    {lookup.status === "error" && <Button variant="outline" size="sm" onPointerDown={preservePointerPosition} onClick={() => void lookup.refresh()}>{t("common.retry")}</Button>}
    {["missing", "ready"].includes(lookup.status) && <Button variant="outline" size="sm" ref={trigger} aria-expanded={finding} onPointerDown={preservePointerPosition} onClick={() => finding ? close() : setFinding(true)}>{t("card.find")}</Button>}
  </>}>
    {finding && <div className="mt-2 space-y-2" onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }}>
      <label className="block">{t("card.find")}<input autoFocus aria-label={t("card.find.search")} className="mt-1 w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-foreground" value={query} onChange={e => setQuery(e.target.value)} /></label>
      <div className="max-h-60 space-y-1 overflow-y-auto">
        {candidates.length === 0 ? <p>{t("card.find.empty")}</p> : candidates.map(thread => <Button variant="ghost" size="sm" className="wp-hint block w-full min-w-0 text-left h-auto flex-col items-start whitespace-normal" key={thread.id} onPointerDown={preservePointerPosition} onClick={() => { setFailed(false); if (!openThread(thread.id, { title: thread.title, target:"panel", onError:()=>setFailed(true) }).opened) setFailed(true); }}><span className="block truncate">{thread.title}</span><span className="block break-all text-xs">{thread.id}</span></Button>)}
      </div>
      <Button variant="outline" size="sm" onPointerDown={preservePointerPosition} onClick={close}>{t("card.find.close")}</Button>
      {failed && <p role="alert">{t("card.error.open")}</p>}
    </div>}
  </InlineCardMessage>;
}
