import {memo,useCallback,useMemo,useRef,useState,useSyncExternalStore,type ReactNode} from 'react';
import {ChevronRight} from 'lucide-react';
import {boardEntries,type BoardGroup as Group} from '../tasks-board';
import type {GroupTotals} from './group-totals';
import {StatusMark} from './StatusMark';
import type {OwnerState} from '../server/disposition';
import type {OpenOutcome,OpenThreadOptions,ProjectThread,OutcomeView} from '../types';
import {type ThreadPlansResult} from './thread-plans';
import {useAdapter} from './adapter';
import {threadRowButton} from './open-thread';
import {t} from './strings';
import {buildPanel,rowNotes} from './direction-panel';
import {rowProgress,progressBuckets,expansionParts,idleSection,liveSubprocesses,isLiveSub,shortAge,type IdleSection,type LiveSub,type ProgressBucket,type RowStep,type HelperProgress} from './thread-row-model';
import {hasFreshBackgroundWork} from '../background-activity';
import {isCollapsed,overviewStore} from './store';
import './thread-cards.css';
import {useInteractionPlacement} from './interaction-placement';
import {gitIcon,gitStage,holds,merged,NO_GIT,type GitFacts} from './git-state';
import {GitIcon,GitReadout,LandingTrack} from './GitIcon';
interface Props {blockedRows?:ReadonlySet<string>;historyOnly?:boolean;stale?:boolean;resolve?:(threadId:string)=>Promise<void>;resolvedPaging?:{more:boolean;busy:boolean;load():void};totals?:GroupTotals;helperProgress?:HelperProgress;threads:readonly ProjectThread[];coordinatorId:string;plans:ThreadPlansResult;marks:Readonly<Record<string,boolean>>;outcomes?:Readonly<Record<string,OutcomeView>>;cutover?:number;projectId?:string;lastResults?:Readonly<Record<string,string>>;selectedThreadId?:string|null}
export function ThreadCards(props:Props){
 const adapter=useAdapter(),open=adapter.useOpenThread(props.coordinatorId,props.projectId);
 const selectedThreadId=adapter.useCurrentThreadId?.() ?? null;
 const details=adapter.useThreadDetails(props.threads.map(t=>t.id));
 const latestOpen=useRef(open);latestOpen.current=open;
 const stableOpen=useCallback((id:string,options:OpenThreadOptions)=>latestOpen.current(id,options),[]);
 const latestResolve=useRef(props.resolve);latestResolve.current=props.resolve;
 const stableResolve=useCallback((id:string)=>latestResolve.current?latestResolve.current(id):Promise.reject(new Error('Resolve unavailable')),[]);
 // Git facts for open task roots only; helpers are out of scope. A host thread without an environment has nothing to land;
 // an id the read has not answered (or a row whose environment is not known at all) stays unknown.
 const roots=props.historyOnly?[]:props.threads.filter(r=>r.parentId===props.coordinatorId&&r.archivedAt==null&&props.marks[r.id]!==true);
 const byEnvironment=adapter.useGitFacts(roots.flatMap(r=>r.environmentId?[r.environmentId]:[]));
 const gitFacts:Record<string,GitFacts>=Object.fromEntries(roots.map(r=>[r.id,r.environmentId===null?NO_GIT:r.environmentId?byEnvironment[r.environmentId]??UNKNOWN:UNKNOWN]));
 // Native clocks/revisions can change while every displayed fact stays identical.
 // Keep subscriptions outside the memoized view; no adapter or host cache policy changes.
 // Delivery notes come from the same direction model as the coordinator's reasons (`delivery failed`, `not delivered: stopped`).
 const notes=useMemo(()=>rowNotes(buildPanel(props.coordinatorId,props.threads,props.marks,props.outcomes??{},props.lastResults??{},Date.now(),props.cutover)),[props.coordinatorId,props.threads,props.marks,props.outcomes,props.lastResults,props.cutover]);
 const ids=[props.coordinatorId,...props.threads.map(t=>t.id)];
 const signature=JSON.stringify({
  ...props,selectedThreadId,blockedRows:ids.filter(id=>props.blockedRows?.has(id)),marks:props.threads.filter(thread=>props.marks[thread.id]===true).map(thread=>thread.id),
  // Freshness is evaluated here so the memoized view re-renders when background work goes quiet.
  threads:props.threads.map(({id,parentId,title,href,status,archivedAt,pinnedAt,createdAt,updatedAt,latestAttentionAt,isUnread,model,effort,serviceTier,queuedWork,backgroundCommands,backgroundAgents,backgroundActivityAt,hasPendingInteraction},i)=>({id,parentId,title,href,status,archivedAt,pinnedAt,createdAt,updatedAt:Math.floor(updatedAt/60000),latestAttentionAt,isUnread,model,effort,serviceTier,queuedWork,backgroundCommands,backgroundAgents,backgroundActivityAt:backgroundActivityAt&&Math.floor(backgroundActivityAt/60000),fresh:hasFreshBackgroundWork(props.threads[i]!),hasPendingInteraction})),
  outcomes:Object.fromEntries(Object.entries(props.outcomes??{}).map(([id,o])=>[id,{role:o.role,taskManaged:o.taskManaged}])),
  details,gitFacts,notes,resolve:!!props.resolve,
  plans:{status:props.plans.status,requested:props.plans.requestedThreadIds,loaded:props.plans.loadedThreadIds,errors:props.plans.errors,
   records:ids.map(id=>{const p=props.plans.plans[id];return p?{threadId:p.threadId,items:p.current?.items,staleSince:p.current?.staleSince,ownAttention:p.ownAttention,attentionInteractionIds:p.attentionInteractionIds}:null;})}
 });
 return <ThreadGroups {...props} selectedThreadId={selectedThreadId} open={stableOpen} resolve={props.resolve&&stableResolve} details={details} gitFacts={gitFacts} notes={notes} signature={signature}/>;
}
const UNKNOWN:GitFacts={known:false};
type ViewProps=Props&{open:(id:string,options:OpenThreadOptions)=>OpenOutcome;details:Readonly<Record<string,Partial<ProjectThread>>>;gitFacts:Readonly<Record<string,GitFacts>>;notes:Readonly<Record<string,string>>;signature:string};
// Canonical Idle renders as two presentation sections; BoardGroup, counts and totals stay untouched.
const SECTIONS=['pinned','needsYou','failed','unread','working','waiting','stoppedEarly','finished','resolved'] as const;
const ThreadGroups=memo(function ThreadGroups(props:ViewProps){
 const {threads,coordinatorId,plans,marks,open,details,gitFacts,resolve}=props;
 const store=useMemo(()=>overviewStore(coordinatorId),[coordinatorId]);
 const [bulk,setBulk]=useState<{busy:boolean;failed:number;total:number}>({busy:false,failed:0,total:0});
 // Resolve landed: each qualifying row through the owner's one resolve path; a failed row stays put and is counted, never reported resolved.
 // A row that stopped qualifying while the earlier ones were resolved is skipped, not resolved on a stale reading.
 const stillLanded=useRef<readonly string[]>([]);
 const resolveLanded=async(ids:readonly string[])=>{
  setBulk({busy:true,failed:0,total:0});let failed=0,total=0;
  for(const id of ids){if(!stillLanded.current.includes(id))continue;total++;try{await resolve!(id);}catch{failed++;}}
  setBulk({busy:false,failed,total});
 };
 const ui=useSyncExternalStore(store.subscribe,store.get,store.get);
 const projected=boardEntries(coordinatorId,threads,plans,marks,props.helperProgress);
 const placement=useInteractionPlacement(props.historyOnly?projected.map(entry=>({...entry,group:'resolved' as const})):projected,entry=>entry.group);
 // Ordinary order is held during interaction; current status and native pin placement win.
 const entries=placement.rows;
 // Section counts are rendered rows: exact only while the canonical Idle total covers every Idle row here.
 const idleExact=props.totals?.idle!==undefined&&props.totals.idle===entries.filter(e=>e.group==='idle').length;
 return <div className="wp-thread-groups" {...placement.handlers}>{SECTIONS.map(group=>{
  const idle=group==='stoppedEarly'||group==='finished';
  const rows=entries.filter(e=>props.historyOnly?group==='resolved':group==='pinned'?e.thread.pinnedAt!=null:e.thread.pinnedAt==null&&(idle?e.group==='idle'&&idleSection(e)===group:e.group===group));
  const total=idle?(idleExact?rows.length:undefined):props.totals?.[group];
  if(group==='pinned')rows.sort((a,b)=>(b.thread.pinnedAt??0)-(a.thread.pinnedAt??0)||a.thread.id.localeCompare(b.thread.id));
  // Nothing left to land: a plan known to be fully done, and known git facts with no icon or a clean Merged.
  // A row without a plan, or with unknown progress or git facts, never qualifies.
  const landedIds=group==='finished'&&resolve?rows.filter(e=>e.progressKnown&&rowProgress(e.steps).total>0&&merged(gitFacts[e.thread.id])).map(e=>e.thread.id):[];
  if(group==='finished')stillLanded.current=landedIds;
  if(!rows.length&&!(group==='resolved'&&props.resolvedPaging))return null;
  const label=<button type="button" className="wp-group-label" data-group-heading={group} aria-expanded={!isCollapsed(ui,group)} onClick={()=>store.toggleGroup(group)}>{t(`rows.${group}` as const)}{total!==undefined&&<> • <span aria-live="polite">{total}</span></>} {isCollapsed(ui,group)?'›':'⌄'}</button>;
  return <section key={group} data-testid={'group-'+group} className={'wp-thread-group wp-group-'+group}>
   {group==='finished'?<div className="wp-group-head">{label}{landedIds.length>0&&!isCollapsed(ui,group)&&<button type="button" className="wp-group-action" data-testid="resolve-landed" disabled={bulk.busy} onClick={event=>{event.stopPropagation();void resolveLanded(landedIds);}}>{t('git.resolveLanded')}</button>}</div>:label}
   {group==='finished'&&bulk.failed>0&&<p role="alert" className="wp-group-error" data-testid="resolve-landed-error">{t('git.resolveFailed',{n:bulk.failed,total:bulk.total})}</p>}
   {!isCollapsed(ui,group)&&rows.map(entry=><ThreadRow key={entry.thread.id} {...props} {...entry} git={gitFacts[entry.thread.id]} variant={idle?group:undefined} open={open} details={details}/>)}
   {group==='resolved'&&props.resolvedPaging&&!isCollapsed(ui,group)&&<>{props.resolvedPaging.more&&total===undefined&&<span className="wp-note">Total unknown</span>}{props.resolvedPaging.more&&<button type="button" disabled={props.resolvedPaging.busy} onClick={props.resolvedPaging.load}>{props.resolvedPaging.busy?'Loading…':'Load 5 more'}</button>}</>}
  </section>;
 })}</div>;
},(before,after)=>before.signature===after.signature&&before.resolvedPaging?.load===after.resolvedPaging?.load);
const STEP_STATE:Record<RowStep['status'],OwnerState>={needs_input:'needsYou',failed:'failed',in_progress:'working',pending:'waiting',completed:'resolved',skipped:'resolved'};
const SCRUB_MARK:Record<RowStep['status'],string>={completed:'✓',in_progress:'▸',needs_input:'?',failed:'✕',pending:'○',skipped:'−'};
function Glyph({state}:{state:RowStep['status']}){return state==='skipped'?<span className="wp-skipped-mark" role="img" aria-label={t('plans.skipped')}>−</span>:<StatusMark state={STEP_STATE[state]} size={12}/>;}
/** Half-filled ring for Stopped early; StatusMark's shared states stay unchanged. */
function StoppedMark(){return <svg role="img" aria-label={t('rows.stoppedEarly')} className="wp-status-mark" data-state="stopped" width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="8" cy="8" r="6.5" opacity=".7"/><path d="M8 1.5a6.5 6.5 0 0 0 0 13z" fill="currentColor" stroke="none" opacity=".7"/></svg>;}
type FoldKey='done'|'more';
export function Steps({items,live,highlight,renderStep}:{items:readonly RowStep[];live:readonly LiveSub[];highlight:ReadonlySet<string>;renderStep:(step:RowStep|LiveSub)=>ReactNode}){
 // Folds open in place and live only while the plan is open; nothing is persisted.
 const [open,setOpen]=useState<Record<FoldKey,boolean>>({done:false,more:false});
 const {done,shown,more}=expansionParts(items,live);
 const line=(step:RowStep|LiveSub)=>isLiveSub(step)?<li key={step.id} className="wp-helper-line" data-kind={step.kind} data-status="in_progress" data-scrub={highlight.has(step.id)||undefined}>{renderStep(step)}</li>
  :<li key={step.id} className={step.helper?'wp-helper-line':undefined} data-kind={step.helper?'helper':'step'} data-status={step.status} data-scrub={highlight.has(step.id)||undefined} title={step.text}>{!step.helper&&<Glyph state={step.status}/>}{renderStep(step)}</li>;
 const fold=(key:FoldKey,list:RowStep[],label:string)=>list.length>0&&<li key={'fold-'+key} className="wp-step-fold" data-scrub={!open[key]&&list.some(s=>highlight.has(s.id))||undefined}><button type="button" aria-expanded={open[key]} onClick={()=>setOpen(o=>({...o,[key]:!o[key]}))}><span className="wp-fold-pad" aria-hidden="true">{key==='done'&&<Glyph state="completed"/>}</span><span className="wp-step-text">{label}</span><ChevronRight size={12} aria-hidden="true"/></button></li>;
 return <ol className="wp-flat-steps" aria-label={t('plans.steps')}>{fold('done',done,t('rows.doneFold',{n:done.length}))}{open.done&&done.map(line)}{shown.map(line)}{fold('more',more,t('rows.moreFold',{n:more.length}))}{open.more&&more.map(line)}</ol>;
}
function Readout({bucket:{step,from,to},total}:{bucket:ProgressBucket;total:number}){
 return <span className="wp-scrub" data-testid="scrub-readout"><span className="wp-scrub-mark" data-status={step.status}>{SCRUB_MARK[step.status]} {from===to?from+1:`${from+1}–${to+1}`}/{total}</span><span className="wp-scrub-text">{step.text}</span>{to>from&&<span className="wp-scrub-more">+{to-from}</span>}</span>;
}
/** `● <lead> · <title> · <detail>…`; unknown parts are absent. The title shrinks first; details shrink only when it cannot. */
function SubReadout({sub:{lead,title,detail}}:{sub:LiveSub}){
 return <span className="wp-scrub" data-testid="scrub-readout"><span className="wp-scrub-mark" data-status="in_progress">{lead?'● '+lead:'●'}</span>{title&&<span className="wp-scrub-text">{lead&&'· '}{title}</span>}{detail.map((d,i)=><span key={i} className="wp-scrub-detail">· {d}</span>)}</span>;
}
const subText=(sub:LiveSub)=>[sub.title,...sub.detail].filter(Boolean).join(' · ');
type Scrub={at:'bar'|'dot'|'git';i:number};
export function ThreadRow(props:Props&{detailOnly?:boolean;git?:GitFacts;notes?:Readonly<Record<string,string>>;thread:ProjectThread;members:ProjectThread[];liveMembers:ProjectThread[];signal?:ProjectThread;failedHelpers:ProjectThread[];group:Group;steps:RowStep[];progressKnown:boolean;variant?:IdleSection;open:(id:string,options:OpenThreadOptions)=>OpenOutcome;details:Readonly<Record<string,Partial<ProjectThread>>>}){
 const {thread,members,group,steps,progressKnown,variant,open}=props;
 const adapter=useAdapter(),ThreadRowMenu=props.stale||props.blockedRows?.has(thread.id)?undefined:adapter.ThreadRowMenu;
 // One readout state: a bar bucket, a live sub-process dot or the git icon.
 const [expanded,setExpanded]=useState(false),[error,setError]=useState(false),[scrub,setScrub]=useState<Scrub|null>(null);
 const activate=(id:string,target:OpenThreadOptions['target']='auto')=>{setError(false);const result=open(id,{title:members.find(m=>m.id===id)?.title,target,onError:()=>setError(true)});if(!result.opened)setError(true);return result.opened;};
 const activityAt=thread.latestAttentionAt;
 const age=!activityAt||group==='resolved'?undefined:shortAge(Date.now()-activityAt);
 const ageText=age&&t(variant==='stoppedEarly'?'rows.stoppedAgo':'rows.ago',{age});
 const {done,total,segments}=rowProgress(steps),buckets=progressBuckets(segments);
 const finished=variant==='finished',live=finished?[]:liveSubprocesses({members:props.liveMembers,steps},props.plans,props.outcomes,props.marks);
 // Scrub reads exact positions only; a bucket highlights every step it covers, a dot its own line, in the open plan.
 const working=group==='working',icon=gitIcon(props.git,working),stage=gitStage(props.git,working);
 const reading=scrub?.at==='bar'&&progressKnown?buckets[scrub.i]:undefined,sub=scrub?.at==='dot'?live[scrub.i]:undefined,gitRead=scrub?.at==='git'?icon:null;
 // A Finished row with something left to land keeps its own action, worded for what it leaves behind.
 const hold=finished&&holds(props.git);
 const gitEl=icon&&<GitIcon stage={icon} active={!!gitRead} title={finished} onRead={on=>setScrub(on?{at:'git',i:0}:null)}/>;
 const highlight=new Set(reading?segments.slice(reading.from,reading.to+1).map(s=>s.id):sub?[sub.id]:[]);
 const stoppedAt=variant==='stoppedEarly'?buckets.findIndex(b=>b.step.status!=='completed'):-1;
 const dots=live.length>0&&<span className="wp-live-dots" aria-hidden="true">{live.slice(0,3).map((s,i)=><i key={s.id} data-kind={s.kind} data-scrub={sub===s||undefined} onPointerEnter={()=>setScrub({at:'dot',i})}/>)}{live.length>3&&<span className="wp-live-more">{t('rows.liveMore',{n:live.length-3})}</span>}</span>;
 const memberLine=(id:string,label:string,status:RowStep['status'],text:string,chip?:string)=><button type="button" className="wp-helper-open" aria-label={label} aria-current={props.selectedThreadId===id?'location':undefined} title={label} {...threadRowButton(target=>activate(id,target),members.find(m=>m.id===id)?.href,()=>setError(true))}><Glyph state={status}/><span className="wp-step-text">{text}</span>{chip&&<span className="wp-helper-role">{chip}</span>}</button>;
 const content=<>
  <div className="wp-thread-line">
   {!props.detailOnly&&<button type="button" data-testid="row" data-thread-id={thread.id} className="wp-thread-open" aria-label={thread.title} aria-current={props.selectedThreadId===thread.id?'location':undefined} title={thread.title} {...threadRowButton(target=>activate(thread.id,target),thread.href,()=>setError(true))}>
    {variant==='stoppedEarly'?<StoppedMark/>:<StatusMark state={group==='idle'?'ready':group} size={14}/>}
    <span className="wp-thread-title" data-testid="row-title">{thread.title}</span>
    {thread.isUnread&&group!=='unread'&&group!=='resolved'&&<span role="img" className="wp-thread-unread" aria-label={t('rows.unread')}/>}
   </button>}
   {finished?<>{gitEl}<span className="wp-finished-meta">{[progressKnown&&total>0?`${done}/${total}`:undefined,ageText].filter(Boolean).join(' · ')}</span></>
   :<div className="wp-thread-line2">{steps.length>0||live.length>0?<button type="button" className="wp-thread-metrics wp-progress-toggle" aria-label={t('rows.toggle',{title:thread.title})} aria-expanded={expanded} onClick={()=>setExpanded(!expanded)} onPointerLeave={()=>setScrub(null)}>
     {total>0?<span className={'wp-row-progress wp-progress-'+group} aria-label={progressKnown?t('rows.progress',{done,total}):t('plans.loading')}>
      <span className="wp-progress-segments">{buckets.map((b,i)=><i key={b.step.id} data-status={b.step.status} data-stopped={i===stoppedAt||undefined} data-scrub={reading&&i===scrub?.i||undefined} onPointerEnter={()=>setScrub({at:'bar',i})}/>)}</span>
      {dots}{progressKnown&&!reading&&!sub&&!gitRead&&<span className="wp-progress-count">{done}/{total}</span>}
     </span>:dots}
     <ChevronRight className="wp-progress-chevron" size={12} aria-hidden="true"/>
     {reading?<Readout bucket={reading} total={total}/>:sub?<SubReadout sub={sub}/>:gitRead?<GitReadout stage={gitRead}/>:ageText&&<span className="wp-thread-age">{ageText}</span>}
    </button>
   :<div className="wp-thread-metrics">{gitRead?<GitReadout stage={gitRead}/>:ageText&&<span className="wp-thread-age">{ageText}</span>}</div>}{gitEl}</div>}
  </div>
  {props.notes?.[thread.id]&&<p className="wp-thread-note" data-testid="row-note">{props.notes[thread.id]}</p>}
  {expanded&&!finished&&(steps.length>0||live.length>0)&&<div className="wp-thread-expanded"><Steps items={steps} live={live} highlight={highlight} renderStep={step=>isLiveSub(step)?memberLine(step.threadId,[step.lead,subText(step)].join(' · '),'in_progress',subText(step),step.lead)
   :step.helper?memberLine(step.threadId,step.text,step.status,step.text,live.find(s=>s.id===step.id)?.lead):<div className="wp-step-text">{step.text}</div>}/>{stage&&<LandingTrack stage={stage} highlight={!!gitRead}/>}</div>}

  {error&&<p role="alert" data-testid="row-error">{t('task.openError')}</p>}
 </>;
 if(props.detailOnly)return content;
 return <div data-unread={group!=='resolved'&&thread.isUnread||undefined} className={'wp-thread-card wp-row-'+group+(variant?' wp-row-'+variant:'')} data-open={thread.id===props.selectedThreadId||undefined} data-testid="thread-card" data-thread-id={thread.id} data-attention={group==='needsYou'?'needs_input':group==='failed'?'failed':'none'} data-git-hold={hold||undefined}>{ThreadRowMenu?<ThreadRowMenu threadId={thread.id} projectId={props.projectId} name={thread.title} archived={thread.archivedAt!=null} resolveLabel={hold?t('git.resolveAnyway'):undefined} onOpen={()=>activate(thread.id)}>{content}</ThreadRowMenu>:content}</div>;
}
