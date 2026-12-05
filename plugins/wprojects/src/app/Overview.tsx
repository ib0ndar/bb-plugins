import {useTasksReadPolicy} from './tasks-read-policy';
import {TurnBoard} from './TurnBoard';
import "./thread-card.css";
import {useAgentsFocus} from './agents-focus';
import {ThreadCards} from './ThreadCards';
import {coveredPlans,displayPlans,unavailablePlans} from './thread-plans';
import {boardThreadRoot} from '../thread-turn';
import type {ProjectThread} from '../types';
// Threads presentation consumes native plan facts; routing and closure stay in the backend.
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Banners } from "./Banners";
import { NewDirection } from "./NewDirection";
import { useCoordinatorControls } from "./Controls";
import { useAdapter } from "./adapter";


import { t } from "./strings";
import { useGuardedNavigation } from "./navigation-guard";
import { taskSnapshots, reconcileTaskSnapshot } from "./task-snapshot";
import {OverlayScrollArea} from './OverlayScrollArea';

const SKELETON_ROWS = 3;

/** Scroll position of the list, kept across Back so the owner returns where they were. */
// Display only; native opening and input keep their fresh adapter checks.
const positions = new Map<string, {top:number; row?:string; group?:string; action?:boolean}>();

function Skeleton() {
  return (
    <div role="status" className="wp-skeleton" data-testid="overview-loading">
      <span>{t("task.loading")}</span>
      {Array.from({ length: SKELETON_ROWS }, (_, i) => (
        <div key={i} className="wp-skeleton-row">
          <div className="size-3.5 animate-pulse rounded-full bg-muted" />
          <div className="h-4 flex-1 animate-pulse rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}

function ProfilesLink({ projectId }: { projectId: string }) {
  const nav = useGuardedNavigation();
  return <p className="px-3 py-2 text-xs text-muted-foreground">{t('threads.defaultSettings')} · <button type="button" className="underline" onClick={() => nav.route(`p/${projectId}/context/profiles`)}>{t('threads.setupProfiles')}</button></p>;
}

export function Overview({ coordinatorId, onRetry }: { coordinatorId: string; onRetry?: () => void }) {
  const adapter = useAdapter();
  const {retryIdentity}=useTasksReadPolicy();

  const [historyFor,setHistoryFor]=useState<string>();
  const threadsRes = adapter.useProjectThreads(coordinatorId, true, true,adapter.useBoardArchive?false:historyFor===coordinatorId);
  const archive=adapter.useBoardArchive?.(coordinatorId);
  const [resolvedWindow,setResolvedWindow]=useState({coordinatorId,count:5});
  const resolvedLimit=Math.max(resolvedWindow.coordinatorId===coordinatorId?resolvedWindow.count:5,archive?.target??5);
  const projectState = adapter.useProjectState(coordinatorId, true);
  const membership=adapter.useBoardMembers?.(projectState.state?.projectId);
  const members=membership?.threads??threadsRes.threads;
  const memberStatus=membership?.status??threadsRes.status;
  const judgments=adapter.useJudgedEndings?.(members);
  const markIds=members.filter(thread=>thread.id!==coordinatorId&&thread.archivedAt==null).map(thread=>thread.id);
  const marks=adapter.useResolved(markIds.sort(),false,false);
  const [openError,setOpenError]=useState(false);
  const actions = adapter.useProjectActions(coordinatorId);
  const controls = useCoordinatorControls(projectState, actions);
  const [creating, setCreating] = useState(false);
  const scroller = useRef<HTMLDivElement | null>(null);
  const freshOutcomes = projectState.state?.enabled ? projectState.state.outcomes : undefined;
  const rowErrors=new Set(marks.rowErrors);
  const familyRoots=marks.families?new Map<string,string>():undefined;
  const blockedRows=new Set(marks.rowErrors);
  for(const [id,family] of Object.entries(marks.families??{})){
    const refused=family.some(member=>rowErrors.has(member));
    for(const member of family){
      familyRoots?.set(member,id);
      if(refused)blockedRows.add(member);
    }
  }
  const pendingMarks=marks.pending?.filter(id=>markIds.includes(id));
  const marksStatus=marks.boardStatus??marks.status;
  const verifiedMarks=useMemo(()=>Object.fromEntries(Object.entries(marks.marks).filter(([id])=>marks.verified?.[id] ?? marks.status === 'ready')),[marks.marks,marks.verified,marks.status]);
  const snapshot=projectState.status!=='ready'||memberStatus!=='ready'||marksStatus!=='ready'?taskSnapshots.get(coordinatorId):undefined;
  const display=snapshot ? reconcileTaskSnapshot(snapshot,members,verifiedMarks) : undefined;
  const outcomes=freshOutcomes ?? display?.outcomes;
  const displayMarks=display?.marks ?? verifiedMarks;
  const enabledState = projectState.state?.enabled ? projectState.state : undefined;
  // Terminal proofs are fresh transient facts, never display snapshot data.
  const helperProgress=projectState.status==='ready'?enabledState?.helperProgress:undefined;
  const lastResults = enabledState?.lastResults ?? display?.lastResults;
  const cutover = enabledState?.directionCutover ?? display?.cutover;
  const waitingFacts={questions:enabledState?.questions??display?.questions,turnOutcomes:enabledState?.turnOutcomes??display?.turnOutcomes};
  // A read pending over held fresh facts persists nothing: the loading flip alone is no new fact (versioned-project-state).
  const snapshotToPersist=marks.status!=='ready'||memberStatus!=='ready'||(!membership&&threadsRes.stale)?undefined:projectState.status !== 'ready'
    ? (!freshOutcomes ? display : undefined)
    : freshOutcomes ? {...waitingFacts,waiting:enabledState?.waiting,outcomes:freshOutcomes,marks:verifiedMarks,lastResults:lastResults ?? {},...(cutover!==undefined?{cutover}:{})} : undefined;
  // Hook results can have new object identities on a clock tick; persist only changed facts.
  const snapshotSignature=snapshotToPersist ? JSON.stringify(snapshotToPersist) : undefined;
  const discardSnapshot=projectState.status === 'ready' && projectState.state?.enabled === false;
  const persisted=useRef<string|undefined>(undefined);
  useLayoutEffect(()=>{
    if(discardSnapshot){taskSnapshots.clear(coordinatorId);persisted.current=undefined;return;}
    const mark=`${coordinatorId}\n${snapshotSignature}`;
    if(!snapshotToPersist||persisted.current===mark)return;
    persisted.current=mark;taskSnapshots.set(coordinatorId,snapshotToPersist);
  },[coordinatorId,discardSnapshot,snapshotSignature]);
  const closed=(thread:ProjectThread)=>thread.archivedAt!=null||displayMarks[thread.id]===true;
  // The native project list is the membership boundary, including standalones
  // and members whose former parent moved elsewhere. Only archive pages add rows.
  const inventory=new Map([...(archive?.rows??[]),...members].map(thread=>[thread.id,thread]));
  const families=new Map<string,ProjectThread[]>();
  for(const thread of inventory.values()){
    const root=boardThreadRoot(thread,coordinatorId,inventory,familyRoots);
    if(root.id===coordinatorId)continue;
    const family=families.get(root.id)??[];
    family.push(thread);families.set(root.id,family);
  }
  const resolvedRoots=[...families].flatMap(([id,family])=>{
    const root=inventory.get(id)!;
    return closed(root)&&!family.some(member=>member.hasPendingInteraction||member.status==='active')?[root]:[];
  }).sort((a,b)=>(b.archivedAt??b.updatedAt)-(a.archivedAt??a.updatedAt)||b.id.localeCompare(a.id));
  const historyRows=resolvedRoots.slice(0,resolvedLimit).flatMap(root=>[
    // The legacy history renderer takes a coordinator-rooted projection.
    {...root,parentId:coordinatorId}, ...families.get(root.id)!.filter(member=>member.id!==root.id).map(member=>member.parentId && inventory.has(member.parentId)?member:{...member,parentId:root.id}),
  ]);
  const resolvedMore=resolvedRoots.length>resolvedLimit||archive?.more===true;
  const loadResolved=async()=>{const count=resolvedLimit+5;if(resolvedRoots.length>=count||await archive?.morePage(count))setResolvedWindow({coordinatorId,count});};
  const ids=[...new Set([coordinatorId,...members.filter(thread=>!closed(thread)||thread.hasPendingInteraction||thread.status==='active').map(thread=>thread.id),...historyRows.map(thread=>thread.id)])].sort();
  const plans=adapter.useThreadPlans?.(ids) ?? unavailablePlans;
  const visiblePlans=displayPlans(ids,plans);
  // Active counts need a complete active graph, current marks and native plans;
  // history coverage remains a separate proof.
  const knownMarks=markIds.every(id=>rowErrors.has(id)||id in verifiedMarks);
  const pendingMark=marksStatus==='loading'&&pendingMarks?.length===1&&knownMarks?pendingMarks[0]:undefined;
  const sourceStale=!!retryIdentity||memberStatus!=='ready'||(!membership&&!!threadsRes.stale)||membership?.updating===true||
    projectState.status!=='ready'||!!projectState.displayFreshness||judgments?.status==='loading'||judgments?.status==='error'||!knownMarks||
    (marksStatus!=='ready'&&pendingMark===undefined);
  const stale=sourceStale||pendingMark!==undefined;
  const activeComplete=(membership?memberStatus==='ready':threadsRes.activeComplete===true&&threadsRes.status==='ready'&&!threadsRes.stale)&&marksStatus==='ready'&&coveredPlans(ids,plans);
  const displayComplete=activeComplete&&(archive||!threadsRes.archive||threadsRes.archive.status==='ready');
  const position=useRef(positions.get(coordinatorId) ?? {top:0});
  const panelRef=useRef<HTMLDivElement|null>(null);
  const title=useRef<HTMLSpanElement|null>(null);
  const focused=useRef<HTMLElement|null>(null);
  const restoring=useRef(true);
  const pendingScroll=useRef<number|null>(position.current.top);
  useLayoutEffect(()=>{
    const el=scroller.current, top=pendingScroll.current;
    if(el && top !== null && (el.scrollHeight-el.clientHeight >= top || projectState.status === 'ready' && threadsRes.status === 'ready')){
      el.scrollTop=top;pendingScroll.current=null;
    }
  });
  useLayoutEffect(()=>{
    // Restore a moved/disappearing focused row without stealing focus from outside the panel.
    const saved=position.current;
    const restore=restoring.current;restoring.current=false;
    if(document.activeElement !== document.body && !panelRef.current?.contains(document.activeElement))return;
    if(document.activeElement === document.body && saved.row && (restore || focused.current && !focused.current.isConnected)){
      const card=Array.from(panelRef.current!.querySelectorAll<HTMLElement>('[data-testid=thread-card]')).find(el=>el.dataset.threadId===saved.row);
      const row=card?.querySelector<HTMLButtonElement>(saved.action?'.wp-row-actions':'button[data-thread-id]');
      const heading=panelRef.current!.querySelector<HTMLButtonElement>(`[data-group-heading="${saved.group}"]`);
      (row ?? heading ?? title.current)?.focus({preventScroll:true});
    }
    restoring.current=false;
  });
  const retry=()=>{if(retryIdentity){retryIdentity();return;}onRetry?.();membership?.refresh?.();void projectState.refresh();void marks.refresh();void plans.refresh();void judgments?.refresh?.();if(threadsRes.archive?.status==='error')threadsRes.archive.retry();if(archive?.error)archive.reload();};
  const disabled=projectState.state?.enabled===false;
  const ready=(memberStatus==='ready'||(membership?members.length>0:threadsRes.stale===true))&&!disabled;
  const disconnected=projectState.displayFreshness==='disconnected';
  const needsRetry=!disabled&&(!!retryIdentity||disconnected||memberStatus==='error'||judgments?.status==='error'||projectState.status==='error'||marksStatus==='error'||threadsRes.archive?.status==='error'||archive?.error===true||plans.status==='error');
  // Cold rows appear once their final groups, plan slots and banners are known.
  // Already painted rows remain usable throughout subsequent refreshes.
  const painted=useRef<string|undefined>(undefined);
  const knownPlans=coveredPlans(ids,visiblePlans)||plans.status==='unavailable';
  if(ready&&(knownMarks||marksStatus==='error')&&knownPlans&&judgments?.status!=='loading'&&(projectState.state||projectState.status==='error'||display))painted.current=coordinatorId;
  const showRows=!disabled&&(ready||!!membership)&&painted.current===coordinatorId;
  const readNotice=openError?t('task.openError'):retryIdentity?t('task.refreshError'):membership?.updating?'Updating…':marksStatus==='error'?t('task.refreshError'):archive?.error?'Could not load resolved tasks.':
    memberStatus==='error'?t(showRows||threadsRes.stale?'task.refreshError':'task.loadError'):
    disconnected||projectState.status==='error'||judgments?.status==='error'?t('task.refreshError'):
    threadsRes.archive?.status==='error'?t('task.archiveError'):plans.status==='error'?t('plans.error'):
    showRows&&stale?t('task.refreshing'):
    ready&&!displayComplete&&!threadsRes.archive?.deferred?t(plans.status==='unavailable'?'plans.unavailable':!coveredPlans(ids,visiblePlans)?'plans.loading':threadsRes.archive?.status==='loading'?'rows.archiveLoading':'rows.stateLoading'):'';
  const notice=readNotice;
  const projectId=projectState.state?.projectId;
  useAgentsFocus(title,coordinatorId);
  return <div ref={panelRef} className="wp-task-panel wp-panel flex h-full min-h-0 flex-col overflow-hidden text-sm text-foreground" data-testid="overview" onBlurCapture={()=>{focused.current=null;}} onFocusCapture={event=>{
    const el=event.target as HTMLElement;focused.current=el;const row=el.closest<HTMLElement>('[data-testid=thread-card]');position.current={...position.current,row:row?.dataset.threadId,action:el.classList.contains('wp-row-actions')};positions.set(coordinatorId,position.current);
  }}>
   <header className="wp-task-toolbar flex shrink-0 items-center gap-2"><span ref={title} tabIndex={-1} className="wp-task-heading">{t('panel.heading')}</span>
    {!disabled&&!archive&&threadsRes.archive?.deferred&&<button type="button" className="text-xs text-muted-foreground" onClick={()=>setHistoryFor(coordinatorId)}>{t('rows.loadHistory')}</button>}
    {!disabled&&<button type="button" className="wp-new-button" aria-label={t('panel.new.aria')} data-testid="new-direction-button" disabled={!!retryIdentity||!projectState.state?.enabled} onClick={()=>setCreating(true)}><Plus size={14}/><span>{t('panel.new')}</span></button>}
   </header>

   {creating&&<NewDirection coordinatorId={coordinatorId} projectId={projectId} onClose={()=>setCreating(false)}/>}
   <OverlayScrollArea viewportRef={scroller} onScroll={event=>{if(pendingScroll.current!==null)return;position.current={...position.current,top:event.currentTarget.scrollTop};positions.set(coordinatorId,position.current);}}>
    <div className="wp-task-load-notice" role={openError||needsRetry?'alert':'status'} title={notice}><span>{notice}</span><span>{notice&&(openError||needsRetry&&(!membership?.updating||retryIdentity))&&<button type="button" onClick={retry}>{readNotice===t('task.refreshError')?'Try again':t('task.retry')}</button>}</span></div>
    {disabled?<section role="status" data-testid="banner-disabled"><p>{t('banner.disabled.title')}</p><code>{t('banner.disabled.command',{projectId:projectId!})}</code></section>:showRows&&<Banners hideImplicit state={projectState.state} configurationError={projectState.error} controls={controls}/>}
    {showRows&&projectState.state?.enabled&&projectState.state.implicitProfile&&<ProfilesLink projectId={projectState.state.projectId}/>}
    {!disabled&&!showRows&&!needsRetry&&<Skeleton/>}
    {!disabled&&memberStatus==='error'&&!showRows&&<div role="alert" data-testid="overview-error">{t('overview.error.body')}</div>}

    {showRows&&<TurnBoard threads={members} coordinatorId={coordinatorId} state={enabledState} judged={judgments?.data??{}} marks={displayMarks} blockedRows={blockedRows} familyRoots={familyRoots}
      resolve={id=>marks.setResolved(id,true,projectId)} helperProgress={helperProgress} plans={visiblePlans} freshPlans={plans} sourceStale={sourceStale} pendingMark={pendingMark} canShowEmpty={!stale&&!needsRetry&&!archive?.busy&&historyRows.length===0} onError={setOpenError}/>}
    {showRows&&(historyRows.length>0||archive?.more)&&<ThreadCards {...{coordinatorId,outcomes,cutover,projectId,lastResults,helperProgress}}
      threads={historyRows} plans={visiblePlans} marks={displayMarks} historyOnly stale={stale} blockedRows={blockedRows}
      resolvedPaging={resolvedMore||archive?{more:resolvedMore,busy:archive?.busy??false,load:loadResolved}:undefined}/>}
   </OverlayScrollArea>
  </div>;
}
