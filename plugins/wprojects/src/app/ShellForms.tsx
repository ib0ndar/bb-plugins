import { Button } from "../components/ui/button";
import { useEffect, useState } from 'react';
import { COLORS, ICONS, DEFAULT_APPEARANCE, appearanceSchema, type Appearance, type ShellProject } from '../shell-contract';
import { ProjectIcon, useNativeChatOpen, useShellData, useShellHost, useShellNavigation, useShellRpc } from '../bb-adapter-app';
import { ShellNotice } from './shell-shared';
import { useMounted } from './hooks';
import { STANDARD_LEVELS, effortControl } from '../server/provider-checks';

function AppearanceChoices({value,onChange}:{value:Appearance;onChange:(value:Appearance)=>void}) {
  return <><fieldset><legend>Colour</legend><div className="wp-colours">{COLORS.map(color=><label key={color} className="wp-choice wp-colour-choice"><input type="radio" name="project-colour" aria-label={color} checked={value.color===color} onChange={()=>onChange({...value,color})}/><span aria-hidden="true" className={`wp-colour-dot wp-colour-${color}`}/></label>)}</div></fieldset>
    <fieldset><legend>Icon</legend><div className="wp-icons">{ICONS.map(icon=><label key={icon} className="wp-choice"><input type="radio" name="project-icon" aria-label={icon} checked={value.icon===icon} onChange={()=>onChange({...value,icon})}/><ProjectIcon name={icon} color={value.color}/></label>)}</div></fieldset></>;
}
export { IdentityEditor } from './IdentityEditor';
export function NewProject() {
  const mounted=useMounted();const nav=useShellNavigation();const native=useNativeChatOpen();const host=useShellHost();const call=useShellRpc();
  const [draft]=useState(()=>{try{const d=JSON.parse(sessionStorage.getItem('wprojects-creation-draft')??'null');return d&&['name','hostId','path','goal'].every(k=>typeof d[k]==='string')&&appearanceSchema.safeParse(d.appearance).success?d:null;}catch{return null;}});
  const [machines,setMachines]=useState<{id:string;name:string}[]>([]);const [name,setName]=useState<string>(draft?.name??'');const [hostId,setHostId]=useState<string>(draft?.hostId??'');const [path,setPath]=useState<string>(draft?.path??'');const [goal,setGoal]=useState<string>(draft?.goal??'');const [appearance,setAppearance]=useState<Appearance>(draft?.appearance??DEFAULT_APPEARANCE);const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  const [requestId,setRequestId]=useState(()=>{const key='wprojects-creation-request';let id=sessionStorage.getItem(key);if(!id){id=crypto.randomUUID();sessionStorage.setItem(key,id);}return id;});
  useEffect(()=>{sessionStorage.setItem('wprojects-creation-draft',JSON.stringify({name,hostId,path,goal,appearance}));},[name,hostId,path,goal,appearance]);
  useEffect(()=>{let live=true;host.hosts().then(rows=>{if(live)setMachines(rows);}).catch(()=>{if(live)setError('Machines unavailable. Try again.');});return()=>{live=false;};},[]);
  return <main className="wp-shell wp-content wp-form"><Button variant="outline" size="default" onClick={()=>nav.route('',{replace:true})}>← Projects</Button><h1>New project</h1><p className="wp-muted">Choose an explicit local source. Creating a project does not start a task.</p>
    <form onSubmit={e=>{e.preventDefault();if(!name.trim()||!hostId||!path){setError('Name, machine and local source are required.');return;}setBusy(true);setError('');void call('createProject',{requestId,name,hostId,path,goal,appearance}).then(p=>{if(!mounted.current)return;if('outcome' in p){setError(p.message);const next=crypto.randomUUID();setRequestId(next);sessionStorage.setItem('wprojects-creation-request',next);return;}sessionStorage.removeItem('wprojects-creation-request');sessionStorage.removeItem('wprojects-creation-draft');if(p.enabled&&!p.transition&&p.coordinatorStatus==='ready'&&p.coordinatorId)native.project(p.id,p.coordinatorId,false,()=>setError('Could not open the conversation.'));else nav.route(`p/${p.id}/chat`);}).catch(e=>{if(mounted.current)setError(`Project setup incomplete or creation unavailable. Retry the same draft: ${e.message}`);}).finally(()=>{if(mounted.current)setBusy(false);});}}>
      <label>Name<input required maxLength={200} value={name} onChange={e=>setName(e.target.value)} autoFocus disabled={busy}/></label>
      <label>Machine<select required value={hostId} disabled={busy} onChange={e=>{setHostId(e.target.value);setPath('');}}><option value="">Choose machine</option>{machines.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      <label>Local source<input required value={path} disabled={busy} onChange={e=>setPath(e.target.value)} placeholder="Choose a folder or enter its absolute path"/></label><Button variant="outline" size="default" type="button" disabled={!hostId||busy} onClick={()=>void host.pick(hostId).then(p=>{if(p&&mounted.current)setPath(p);}).catch(()=>{if(mounted.current)setError('Could not choose a source folder. Try again.');})}>Choose folder</Button>
      <label>Goal <span className="wp-muted">(optional)</span><textarea maxLength={16000} value={goal} disabled={busy} onChange={e=>setGoal(e.target.value)}/></label>
      <AppearanceChoices value={appearance} onChange={setAppearance}/><ShellNotice error={error}/>
      <div className="wp-actions"><Button variant="default" size="default" type="submit" loading={busy} disabled={busy}>Create project</Button><Button variant="outline" size="default" type="button" disabled={busy} onClick={()=>nav.route('',{replace:true})}>Cancel</Button></div>
    </form><Button variant="outline" size="default" disabled={busy} onClick={()=>nav.route('existing')}>Use an existing bb project instead</Button>
  </main>;
}
export function StartChatForm({project,replace,onClose,onSaved}:{project:ShellProject;replace:boolean;onClose:()=>void;onSaved:()=>Promise<void>}) {
  const mounted=useMounted();const call=useShellRpc();const catalog=useShellData('catalog',{projectId:project.id});
  const [providerId,setProvider]=useState('');const [model,setModel]=useState('');const [effort,setEffort]=useState('');const [permissionMode,setPermission]=useState<''|'accept-edits'|'auto'|'full'>('accept-edits');const [tier,setTier]=useState('');const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [confirmed,setConfirmed]=useState(false);
  const close=()=>{if(mounted.current){onClose();}};
  const provider=catalog.data?.find(p=>p.id===providerId);const chosen=provider?.models.find(m=>m.model===model);
  // The levels the server accepts (any-harness-coordinator D4): allowed ones; the provider's ladder (or any standard level) while undiscovered; none without effort control.
  const control=provider&&chosen?effortControl(provider,chosen):null;
  const efforts=!control||control.kind==='none'?[]:control.levels??STANDARD_LEVELS;
  const agentEnforced=provider?.permissionEnforcement==='agent-enforced';
  const pickProvider=(id:string)=>{const next=catalog.data?.find(p=>p.id===id);setProvider(id);setModel('');setEffort('');setTier('');setPermission(next?.permissionEnforcement==='agent-enforced'||!(next?.permissionModes??['accept-edits']).includes('accept-edits')?'':'accept-edits');};
  return <main className="wp-shell wp-content wp-form"><h2>{replace?'Replace Project chat':'Start Project chat'}</h2>
    <p>{replace?'Existing history, brain, children, caps and report associations stay. This creates a new Project chat.':'Choose provider, model, effort and permission before starting.'}</p><ShellNotice error={error}/><ShellNotice error={catalog.error} retry={()=>void catalog.refresh()}/>
    <form onSubmit={e=>{e.preventDefault();if(replace&&!confirmed){setConfirmed(true);return;}if(!providerId||!model||!effort||!permissionMode)return;setBusy(true);void call('coordinator',{projectId:project.id,replace,choice:{providerId,model,effort,permissionMode,...(tier?{serviceTier:tier}:{})}}).then(async()=>{if(!mounted.current)return;await onSaved();close();}).catch(async e=>{if(mounted.current){setError(e.message);await onSaved();}}).finally(()=>{if(mounted.current)setBusy(false);});}}>
      <label>Provider<select required disabled={busy||confirmed} value={providerId} onChange={e=>pickProvider(e.target.value)}><option value="">Choose provider</option>{catalog.data?.filter(p=>p.available).map(p=><option key={p.id}>{p.id}</option>)}</select></label>
      <label>Model<select required disabled={busy||confirmed} value={model} onChange={e=>{setModel(e.target.value);setEffort('');setTier('');}}><option value="">Choose model</option>{provider?.models.map(m=><option key={m.model}>{m.model}</option>)}</select></label>
      <label>Effort<select required disabled={busy||confirmed} value={effort} onChange={e=>setEffort(e.target.value)}><option value="">Choose effort</option>{efforts.map(e=><option key={e}>{e}</option>)}</select></label>
      {chosen&&!efforts.length&&<p role="status">This model has no effort control; a Project chat needs one. Choose another model.</p>}
      <label>Permission<select required disabled={busy||confirmed} value={permissionMode} onChange={e=>setPermission(e.target.value as typeof permissionMode)}>{!permissionMode&&<option value="">Choose permission</option>}{(provider?.permissionModes??['accept-edits','auto','full']).map(m=><option key={m}>{m}</option>)}</select></label>
      {agentEnforced&&<p role="note">Agent-enforced: bb sees only the permission requests this agent sends. In accept-edits bb denies them in turns the plugin starts; full leaves permission to the agent.</p>}
      <label>Service tier<select disabled={busy||confirmed} value={tier} onChange={e=>setTier(e.target.value)}><option value="">Provider default</option>{provider?.serviceTiers?.map(t=><option key={t.id} value={t.id}>{t.id}</option>)}</select></label>
      {confirmed&&<p role="status">Confirm replacement using {providerId} / {model}. No message or candidate has been created yet.</p>}
      <div className="wp-actions"><Button variant="default" size="default" type="submit" loading={busy} disabled={busy||!model||!effort||!permissionMode}>{replace?(confirmed?'Replace Project chat':'Continue'):'Start Project chat'}</Button><Button variant="outline" size="default" type="button" disabled={busy} onClick={close}>Cancel</Button></div>
    </form>
  </main>;
}

export function StartChat(props: Parameters<typeof StartChatForm>[0]) {
  const nav=useShellNavigation();
  useEffect(()=>{nav.route(`${props.replace?'replace':'start'}/${props.project.id}`);props.onClose();},[]);
  return null;
}
