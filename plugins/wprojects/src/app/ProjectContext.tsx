import {useSessionDraft,instructionDrafts,clearSessionDraft} from './session-draft';
import { Button } from "../components/ui/button";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useShellData, useShellRpc } from '../bb-adapter-app';
import { discardAndNavigate, guardNavigation, keepEditing, useGuardedNavigation, setNavigationDirty, usePendingNavigation } from './navigation-guard';
import { t } from './strings';
import './context.css';
import { ContextDialog } from './ContextDialog';
import { Files } from './Files';
import { Library } from './Library';
import { Memory, memoryTopics } from './Memory';

const tabs = ['instructions', 'memory', 'roles', 'files', 'library'] as const;
type Tab = typeof tabs[number];
let keyboardFocusTab: Tab | null = null;

function ContextTextarea(props: React.ComponentProps<'textarea'>) {
  return <textarea {...props}/>;
}

function Instructions({projectId,onDirty}:{projectId:string;onDirty:(dirty:boolean)=>void}) {
  const goal=useShellData('brainContext',{projectId,kind:'goal'});
  const instructions=useShellData('brainContext',{projectId,kind:'instructions'});
  const call=useShellRpc();
  type Field = {text:string;version:string;original:string};
  type Key = 'goal'|'instructions';
  const draftKey=`wprojects-instructions-draft:${projectId}`;
  const [drafts,setDrafts]=useSessionDraft<Partial<Record<Key,Field>>>(draftKey,instructionDrafts,{});
  const [conflicts,setConflicts]=useState<Partial<Record<Key,boolean>>>({});
  const [error,setError]=useState('');const [busy,setBusy]=useState(false);const [saved,setSaved]=useState(false);
  useEffect(()=>{if(!saved)return;const timer=setTimeout(()=>setSaved(false),3000);return()=>clearTimeout(timer);},[saved]);
  const reads={goal,instructions};
  const keys:Key[]=['goal','instructions'];
  const dirty=keys.filter(k=>drafts[k] && drafts[k]!.text!==drafts[k]!.original);
  const changed=(k:Key)=>!!conflicts[k] || dirty.includes(k) && !!reads[k].data && drafts[k]!.version!==reads[k].data!.version;
  useEffect(()=>{onDirty(dirty.length>0);},[dirty.length>0]);
  const discard=()=>{clearSessionDraft(draftKey);setDrafts({});setConflicts({});setError('');onDirty(false);};
  const reload=async(k:Key)=>{try{const current=await call('brainContext',{projectId,kind:k});setDrafts(d=>({...d,[k]:{...current,original:current.text}}));setConflicts(c=>({...c,[k]:false}));setError('');onDirty(dirty.some(x=>x!==k));await reads[k].refresh();}catch{setError(`Could not read ${k==='goal'?'goal.md':'instructions.md'}.`);}};
  const save=async()=>{setBusy(true);setError('');let active:Key|undefined;let remaining=[...dirty];try{for(const k of dirty){active=k;const d=drafts[k]!;const result=k==='goal'?await call('goalSave',{projectId,baseVersion:d.version,text:d.text}):await call('brainSave',{projectId,baseVersion:d.version,text:d.text});remaining=remaining.filter(x=>x!==k);setDrafts(prev=>({...prev,[k]:{...result,original:result.text}}));onDirty(remaining.length>0);await reads[k].refresh();}setSaved(true);}catch(e){if(e instanceof Error&&/changed/i.test(e.message)&&active)setConflicts(c=>({...c,[active!]:true}));else setError('Could not save. Retry.');}finally{setBusy(false);}};
  return <div className="wp-instructions">{keys.map(k=>{const read=reads[k];const value=drafts[k]?.text??read.data?.text??'';const limit=k==='goal'?8000:16000;const title=k==='goal'?'Goal':'Instructions';return <section key={k}><h2>{title}</h2><p className="wp-muted">{k==='goal'?'The outcome Project chat works toward.':'Rules every task follows. Read at the start of each task.'}</p>
    <p className="wp-field-status" role={read.error?'alert':!read.data?'status':undefined}>{read.error?<>{'Could not read '+(k==='goal'?'goal.md':'instructions.md')+'.'} <button onClick={()=>void read.refresh()}>Retry</button></>:!read.data?'Loading…':''}</p><><ContextTextarea aria-label={title} placeholder={k==='goal'?'Describe the outcome…':'Add rules every task should follow.'} disabled={busy||!read.data||!!read.error} value={value} onChange={e=>{const text=e.target.value;const next={...drafts,[k]:{text,version:drafts[k]?.version??read.data!.version,original:drafts[k]?.original??read.data!.text}};setDrafts(next);setSaved(false);onDirty(keys.some(x=>!!next[x]&&next[x]!.text!==next[x]!.original));}}/><p className={value.length>limit?'wp-instructions-over':'wp-muted'}>{read.data?value.length.toLocaleString('en-US'):'…'} / {limit.toLocaleString('en-US')}</p>
    {value.length>limit&&<div role="alert" className="wp-instructions-notice">Over the limit: {read.data?value.length.toLocaleString('en-US'):'…'} / {limit.toLocaleString('en-US')}. Shorten to save.</div>}
    {changed(k)&&<div role="alert" className="wp-instructions-notice">Changed on disk. <Button variant="ghost" size="sm" disabled={busy} onClick={()=>void reload(k)}>Reload</Button> <Button variant="ghost" size="sm" onClick={()=>setConflicts(c=>({...c,[k]:true}))}>Keep draft</Button></div>}</>
  </section>;})}{error&&<div role="alert" className="wp-instructions-notice">{error}</div>}{saved&&<p role="status">Saved</p>}{dirty.length>0&&<div className="wp-instructions-bar"><span>Unsaved changes in {dirty.map(k=>k==='goal'?'Goal':'Instructions').join(' and ')}</span><Button variant="ghost" size="sm" disabled={busy} onClick={discard}>Discard</Button><Button variant="default" size="sm" loading={busy} disabled={busy||keys.some(k=>changed(k)||!!reads[k].error||(drafts[k]?.text.length??reads[k].data?.text.length??0)>(k==='goal'?8000:16000))} onClick={()=>void save()}>Save</Button></div>}</div>;
}

export function ProjectContext({projectId,name,initialTab,profiles}:{projectId:string;name:string;initialTab?:string;profiles:(onDirty:(value:boolean)=>void)=>ReactNode}) {
  const nav=useGuardedNavigation();const pending=usePendingNavigation();
  const project=useShellData('project',{projectId});
  const tablist=useRef<HTMLDivElement>(null);const [overflow,setOverflow]=useState(false);
  const dirtySources=useRef({goal:false,coordinator:false,instructions:false,profiles:false});
  const markDirty=(source:keyof typeof dirtySources.current, dirty:boolean)=>{dirtySources.current[source]=dirty;setNavigationDirty(Object.values(dirtySources.current).some(Boolean));};
  const previousRevision=useRef(pending.revision);
  useEffect(()=>{if(previousRevision.current===pending.revision)return;previousRevision.current=pending.revision;dirtySources.current={goal:false,coordinator:false,instructions:false,profiles:false};},[pending.revision]);
  const normalizeTab=(value?:string):Tab=>value==='profiles'?'roles':tabs.includes(value as Tab)?value as Tab:'instructions';
  const [tab,setTab]=useState<Tab>(()=>normalizeTab(initialTab));
  useEffect(()=>{setTab(normalizeTab(initialTab));},[initialTab]);
  const memory=useShellData('brainContext',{projectId,kind:'memory'});
  const sources=useShellData('projectSources',{projectId});
  const profileView=useShellData('profileRead',{projectId});
  const noteCount=memory.data?memoryTopics(memory.data.text).length:undefined;
  const counts:Record<Tab,string|undefined>={instructions:undefined,files:sources.data?(sources.data.length===1?t('context.sourceOne'):t('context.sources',{n:sources.data.length})):undefined,memory:noteCount===undefined?undefined:noteCount===1?t('context.noteOne'):t('context.notes',{n:noteCount}),roles:profileView.data?profileView.data.profiles.length===1?t('context.roleOne'):t('context.roleCount',{n:profileView.data.profiles.length}):undefined,library:undefined};
  useEffect(()=>{if(keyboardFocusTab===tab){keyboardFocusTab=null;document.getElementById(`context-tab-${tab}`)?.focus();}},[tab]);
  useEffect(()=>{
    const list=tablist.current;if(!list)return;
    const measure=()=>{setOverflow(list.scrollWidth>list.clientWidth+1);};
    measure();
    // Reveal overflowing horizontal tabs without scrolling the settings body or host.
    const selected=list.querySelector<HTMLElement>(`#context-tab-${tab}`);
    if(selected && list.scrollWidth>list.clientWidth+1) {
      const bounds=list.getBoundingClientRect(), item=selected.getBoundingClientRect();
      if(item.left<bounds.left)list.scrollLeft+=item.left-bounds.left;
      else if(item.right>bounds.right)list.scrollLeft+=item.right-bounds.right;
    }
    const observer=typeof ResizeObserver==='undefined'?undefined:new ResizeObserver(measure);
    observer?.observe(list);window.addEventListener('resize',measure);
    return()=>{observer?.disconnect();window.removeEventListener('resize',measure);};
  },[tab,counts.instructions,counts.memory,counts.roles,counts.files]);
  const select=(next:Tab, keyboard=false)=>guardNavigation(()=>{if(keyboard)keyboardFocusTab=next;setTab(next);});
  const keys=(e:KeyboardEvent<HTMLButtonElement>)=>{const i=tabs.indexOf(tab);const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:e.key==='ArrowRight'||e.key==='ArrowDown'?(i+1)%tabs.length:e.key==='ArrowLeft'||e.key==='ArrowUp'?(i+tabs.length-1)%tabs.length:-1;if(next>=0){e.preventDefault();select(tabs[next]!,true);}};
  return <main className="wp-shell wp-content wp-context"><Button variant="outline" size="default" onClick={()=>nav.route(`p/${projectId}/chat`,undefined,{replace:true})}>← {t('context.projectChat')}</Button><h1>{name}</h1>
    <div className="wp-context-layout">
      <div className="wp-context-navigation"><div ref={tablist} role="tablist" aria-label={t('context.title')} aria-describedby={overflow?`context-overflow-${projectId}`:undefined} className="wp-context-tabs">{tabs.map(item=><button id={`context-tab-${item}`} aria-controls={`context-panel-${item}`} tabIndex={tab===item?0:-1} role="tab" aria-selected={tab===item} key={item} onClick={()=>select(item)} onKeyDown={keys}><span>{t(`context.${item}`)}</span><small>{counts[item]??(item==='instructions'||item==='library'?'':'…')}</small></button>)}</div>{overflow&&<p id={`context-overflow-${projectId}`} className="wp-context-scroll-hint"><span aria-hidden="true">↔ </span>{t('context.scrollHint')}</p>}</div>
      {tabs.filter(item=>item!==tab).map(item=><div key={item} id={`context-panel-${item}`} role="tabpanel" aria-labelledby={`context-tab-${item}`} hidden/>)}
      <div key={pending.revision} role="tabpanel" id={`context-panel-${tab}`} aria-labelledby={`context-tab-${tab}`}>{tab==='instructions'?<Instructions projectId={projectId} onDirty={value=>markDirty('instructions',value)}/>:tab==='memory'?<Memory projectId={projectId} coordinatorId={project.data?.coordinatorId ?? undefined}/>:tab==='roles'?profiles(value=>markDirty('profiles',value)):tab==='files'?<Files projectId={projectId}/>:tab==='library'?<Library projectId={projectId} coordinatorId={project.data?.coordinatorId ?? undefined}/>:profiles(value=>markDirty('profiles',value))}</div>
    </div>
    {pending.active&&<ContextDialog label={t('context.dirtyTitle')} onClose={keepEditing}><p>{t('context.dirtyTitle')}</p><Button variant="outline" size="default" onClick={discardAndNavigate}>{t('context.discard')}</Button><Button variant="outline" size="default" onClick={keepEditing}>{t('context.keepEditing')}</Button></ContextDialog>}
  </main>;
}
