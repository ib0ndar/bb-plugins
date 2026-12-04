import {clearSessionDraft,useSessionDraft,directionDraft} from './session-draft';
import {useMounted} from './hooks';
import { Button } from "../components/ui/button";
import { useEffect, useState } from "react";
import { useShellData, useShellRpc, useShellNavigation } from "../bb-adapter-app";
import { t } from "./strings";

/** New direction: the owner names a result and writes the task; the server starts a managed direction under the coordinator. */
export function NewDirectionForm({ coordinatorId, projectId, onClose, onStarted }: { coordinatorId: string; projectId?: string; onClose(): void; onStarted?(threadId: string): void }) {
  const call = useShellRpc();
  const mounted=useMounted();
  const draftKey=`wprojects-direction-draft:${projectId??''}:${coordinatorId}`;
  const [draft,setDraft]=useSessionDraft(draftKey,directionDraft,{result:'',task:'',profile:''});
  const {result,task,profile}=draft;
  const setResult=(result:string)=>setDraft(d=>({...d,result}));
  const setTask=(task:string)=>setDraft(d=>({...d,task}));
  const setProfile=(profile:string)=>setDraft(d=>({...d,profile}));

  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const summary = useShellData("profileSummary", { projectId: projectId ?? "" });
  const choices = (summary.data?.rows ?? []).filter(row => row.enabled && !row.explicitOnly);
  const missingResult = touched && !result.trim(), missingTask = touched && !task.trim();
  const start = () => {
    setTouched(true);
    if (!result.trim() || !task.trim() || busy) return;
    setBusy(true); setRefusal(null);
    call("createDirection", { coordinatorId, result: result.trim(), task: task.trim(), ...(profile ? { profile } : {}) })
      .then(done => { if(!mounted.current)return;clearSessionDraft(draftKey);onStarted?.(done.threadId); onClose(); }, error => { if(!mounted.current)return;setBusy(false); setRefusal(error instanceof Error && error.message ? error.message : t("new.error.failed")); });
  };
  return (
    <main className="wp-shell wp-content wp-form wp-new-form" data-testid="new-direction">
      <form onSubmit={event => { event.preventDefault(); start(); }}>
        <h2>{t("new.title")}</h2>
        <label>{t("new.result")}
          <input autoFocus value={result} maxLength={200} placeholder={t("new.result.placeholder")} aria-invalid={missingResult} aria-describedby={missingResult ? "wp-new-result-error" : undefined}
            onChange={event => setResult(event.target.value)} data-testid="new-result" />
        </label>
        {missingResult && <p id="wp-new-result-error" className="wp-new-error" role="alert">{t("new.error.result")}</p>}
        <label>{t("new.task")}
          <textarea rows={5} value={task} aria-invalid={missingTask} aria-describedby={missingTask ? "wp-new-task-error" : undefined} onChange={event => setTask(event.target.value)} data-testid="new-task" />
        </label>
        {missingTask && <p id="wp-new-task-error" className="wp-new-error" role="alert">{t("new.error.task")}</p>}
          <label>{t("new.profile")}
            <select value={profile} disabled={!summary.data || choices.length < 2} onChange={event => setProfile(event.target.value)} data-testid="new-profile">
              <option value="">{summary.data?.rows.find(row => row.id === summary.data?.default)?.name ?? summary.data?.default ?? t(summary.data ? "new.defaultProfile" : "new.profileLoading")}</option>
              {choices.filter(row => row.id !== summary.data?.default).map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select>
          </label>
        {refusal && <p className="wp-new-error" role="alert" data-testid="new-refusal">{refusal}</p>}
        <div className="wp-new-actions">
          <Button variant="outline" size="default" type="button" disabled={busy} onClick={onClose}>{t("new.cancel")}</Button>
          <Button variant="default" size="default" type="submit" loading={busy} disabled={busy} data-testid="new-start">{t("new.start")}</Button>
        </div>
      </form>
    </main>
  );
}

/** Launch at window scope; the host reconstructs the body on Forward. */
export function NewDirection(props: Parameters<typeof NewDirectionForm>[0]) {
  const nav=useShellNavigation();
  useEffect(()=>{nav.route(`direction/${props.coordinatorId}/${props.projectId??''}`);props.onClose();},[]);
  return null;
}
