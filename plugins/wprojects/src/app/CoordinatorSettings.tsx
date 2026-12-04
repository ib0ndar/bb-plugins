import { Button } from "../components/ui/button";
import { useState } from 'react';
import { ProfileModelPicker, useShellData, useShellRpc } from '../bb-adapter-app';
import type { ShellRpc, ShellProject } from '../shell-contract';
import { t } from './strings';
import { SettingRow } from './SettingSection';

type Choice = ShellRpc['coordinatorExecution']['output'];
export function CoordinatorSettings({projectId,onDirty,project,onReplace}:{projectId:string;onDirty:(dirty:boolean)=>void;project?:ShellProject;onReplace?:()=>void}) {
  const read = useShellData('coordinatorExecution', {projectId}); const call = useShellRpc();
  const [base,setBase] = useState<Choice|null>(null); const [draft,setDraft] = useState<Choice|null>(null);
  const [error,setError] = useState(''); const [busy,setBusy] = useState(false);
  const changed = !!base && !!read.data && JSON.stringify(base)!==JSON.stringify(read.data);
  const begin = () => { if(read.data) { setBase(read.data); setDraft(read.data); setError(''); } };
  const cancel = () => { setBase(null); setDraft(null); setError(''); onDirty(false); };
  const save = async () => { if(!base||!draft||changed||read.error)return; setBusy(true); setError(''); try {
    if(draft.providerId!==base.providerId) throw Error(t('coordinator.providerChange'));
    await call('setCoordinatorExecution',{projectId,base,model:draft.model,effort:draft.effort}); await read.refresh(); cancel();
  } catch(e) { setError(e instanceof Error?e.message:t('coordinator.error')); } finally { setBusy(false); } };
  return <section aria-label={t('coordinator.title')}><h2>{t('coordinator.title')}</h2>
    {project?.enabled && !project.transition && project.coordinatorStatus === 'ready' && project.coordinatorId && onReplace && <Button variant="outline" size="default" onClick={onReplace}>Replace Project chat…</Button>}
    {read.error && <p role="alert">{read.error} <Button variant="outline" size="default" onClick={()=>void read.refresh()}>{t('context.retry')}</Button></p>}
    {!read.data && !read.error && <p role="status">{t('coordinator.loading')}</p>}
    {read.data && !read.error && !draft && <><p>{read.data.providerId} · {read.data.model} · {read.data.effort}</p><Button variant="outline" size="default" onClick={begin}>{t('context.edit')}</Button></>}
    {draft && base && <>
      {changed && <p role="alert">{t('coordinator.changed')}</p>}
      {error && <p role="alert">{error}</p>}
      <ProfileModelPicker environmentId={draft.environmentId} allowProviderChange={false} serviceTier={draft.serviceTier} onUnsupportedTier={()=>setError(t("coordinator.tierChange"))} providerId={draft.providerId} model={draft.model} effort={draft.effort} onChange={value=>{setDraft({...draft,...value});onDirty(true);}} />
      <div className="wp-actions"><Button variant="default" size="default" loading={busy} disabled={busy||changed||!!read.error} onClick={()=>void save()}>{t('context.save')}</Button><Button variant="outline" size="default" onClick={cancel}>{t('context.cancel')}</Button></div>
    </>}
  </section>;
}
