import {aggregateStatusLabel} from './project-facts';
import "./thread-card.css";
import {groupTotals} from './group-totals';
import {useAgentsFocus} from './agents-focus';
import {ThreadCards} from './ThreadCards';
import {coveredPlans,displayPlans,threadGraph,unavailablePlans} from './thread-plans';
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

  const [historyFor,setHistoryFor]=useState<string>();
  const threadsRes = adapter.useProjectThreads(coordinatorId, true, true,adapter.useBoardArchive?false:historyFor===coordinatorId);
  const archive=adapter.useBoardArchive?.(coordinatorId);
  const [resolvedWindow,setResolvedWindow]=useState({coordinatorId,count:5});
  const resolvedLimit=Math.max(resolvedWindow.coordinatorId===coordinatorId?resolvedWindow.count:5,archive?.target??5);
  const marks = adapter.useResolved(threadsRes.threads.map(t=>t.id),false,false);
  const projectState = adapter.useProjectState(coordinatorId, true);
  const [openError,setOpenError]=useState(false);
  const actions = adapter.useProjectActions(coordinatorId);
  const controls = useCoordinatorControls(projectState, actions);
  const [creating, setCreating] = useState(false);
  const scroller = useRef<HTMLDivElement | null>(null);
  const freshOutcomes = projectState.state?.enabled ? projectState.state.outcomes : undefined;
  const verifiedMarks=useMemo(()=>Object.fromEntries(Object.entries(marks.marks).filter(([id])=>marks.verified?.[id] ?? marks.status === 'ready')),[marks.marks,marks.verified,marks.status]);
  const snapshot=projectState.status !== 'ready' ? taskSnapshots.get(coordinatorId) : undefined;
  const display=snapshot ? reconcileTaskSnapshot(snapshot,threadsRes.threads,verifiedMarks) : undefined;
  const outcomes=freshOutcomes ?? display?.outcomes;
  const displayMarks=display?.marks ?? verifiedMarks;
  const enabledState = projectState.state?.enabled ? projectState.state : undefined;
  // Terminal proofs are fresh transient facts, never display snapshot data.
  const helperProgress=projectState.status==='ready'?enabledState?.helperProgress:undefined;
  const lastResults = enabledState?.lastResults ?? display?.lastResults;
  const cutover = enabledState?.directionCutover ?? display?.cutover;
  const waitingFacts={questions:enabledState?.questions??display?.questions,turnOutcomes:enabledState?.turnOutcomes??display?.turnOutcomes};
  // A read pending over held fresh facts persists nothing: the loading flip alone is no new fact (versioned-project-state).
  const snapshotToPersist=projectState.status !== 'ready'
    ? (!freshOutcomes && threadsRes.status === 'ready' && !threadsRes.stale ? display : undefined)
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
  const closed=(thread:import('../types').ProjectThread)=>thread.archivedAt!=null||displayMarks[thread.id]===true;
  const combined=[...new Map([...(archive?.rows??[]),...threadsRes.threads].map(t=>[t.id,t])).values()];
  const ordered=combined.slice().sort((a,b)=>Number(closed(a))-Number(closed(b))||(closed(a)&&closed(b)?(b.archivedAt??b.updatedAt)-(a.archivedAt??a.updatedAt)||b.id.localeCompare(a.id):0));
  const graph=threadGraph(coordinatorId,ordered);
  const resolvedRoots=graph.filter(t=>t.parentId===coordinatorId&&closed(t)&&![t,...threadGraph(t.id,graph)].some(m=>m.hasPendingInteraction));
  const hiddenResolved=new Set(resolvedRoots.slice(archive?resolvedLimit:Infinity).flatMap(t=>[t.id,...threadGraph(t.id,graph).map(h=>h.id)]));
  const threads=graph.filter(t=>!hiddenResolved.has(t.id));
  const resolvedMore=resolvedRoots.length>resolvedLimit||archive?.more===true;
  const loadResolved=async()=>{const count=resolvedLimit+5;if(resolvedRoots.length>=count||await archive?.morePage(count))setResolvedWindow({coordinatorId,count});};
  const ids=useMemo(()=>[coordinatorId,...threads.map(t=>t.id)],[coordinatorId,threads]);
  const read=adapter.useThreadPlans?.(ids) ?? unavailablePlans;
  const plans=read;
  const visiblePlans=displayPlans(ids,plans);
  // Active counts need a complete active graph, current marks and native plans;
  // history coverage remains a separate proof.
  const activeComplete=threadsRes.activeComplete===true&&threadsRes.status==='ready'&&!threadsRes.stale&&marks.status==='ready'&&coveredPlans(ids,plans);
  const displayComplete=activeComplete&&(!threadsRes.archive||threadsRes.archive.status==='ready');
  // Status totals are the canonical counts exactly as read; Pinned is an extra projection, known only with the complete inventory.
  const archiveKnown=archive?!archive.more&&!archive.error&&!archive.busy:!threadsRes.archive||(threadsRes.archive.status==='ready'&&!threadsRes.archive.deferred);
  const pinnedKnown=threadsRes.activeComplete===true&&threadsRes.status==='ready'&&!threadsRes.stale&&archiveKnown;
  const countsKnown=enabledState?.agents!==undefined;
  const totals=groupTotals(countsKnown?enabledState?.agents:undefined,countsKnown&&pinnedKnown?graph.filter(t=>t.parentId===coordinatorId&&t.pinnedAt!=null).length:undefined);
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
  const retry=()=>{onRetry?.();void projectState.refresh();void marks.refresh();void plans.refresh();if(threadsRes.archive?.status==='error')threadsRes.archive.retry();if(archive?.error)archive.reload();};
  const disabled=projectState.state?.enabled===false;
  const ready=(threadsRes.status==='ready'||threadsRes.stale===true)&&!disabled;
  const needsRetry=!disabled&&(threadsRes.status==='error'||projectState.status==='error'||marks.status==='error'||threadsRes.archive?.status==='error'||archive?.error===true||plans.status==='error');
  // Cold rows appear once their final groups, plan slots and banners are known.
  // Already painted rows remain usable throughout subsequent refreshes.
  const painted=useRef<string|undefined>(undefined);
  const knownMarks=threads.every(thread=>thread.archivedAt!=null||thread.id in verifiedMarks);
  const knownPlans=coveredPlans(ids,visiblePlans)||plans.status==='unavailable';
  if(ready&&knownMarks&&knownPlans&&(projectState.state||projectState.status==='error'||display))painted.current=coordinatorId;
  const showRows=ready&&painted.current===coordinatorId;
  const countStatus=aggregateStatusLabel(projectState);
  const readNotice=openError?t('task.openError'):archive?.error?'Could not load resolved tasks.':
    threadsRes.status==='error'?t(threadsRes.stale?'task.refreshError':'task.loadError'):
    projectState.status==='error'||marks.status==='error'?t('task.refreshError'):
    threadsRes.archive?.status==='error'?t('task.archiveError'):plans.status==='error'?t('plans.error'):
    threadsRes.stale?t('task.refreshing'):
    ready&&!displayComplete&&!threadsRes.archive?.deferred?t(plans.status==='unavailable'?'plans.unavailable':!coveredPlans(ids,visiblePlans)?'plans.loading':threadsRes.archive?.status==='loading'?'rows.archiveLoading':'rows.stateLoading'):'';
  const notice=[readNotice,enabledState?.agents?countStatus:''].filter(Boolean).join(' ');
  const projectId=projectState.state?.projectId;
  useAgentsFocus(title,coordinatorId);
  return <div ref={panelRef} className="wp-task-panel wp-panel flex h-full min-h-0 flex-col overflow-hidden text-sm text-foreground" data-testid="overview" onBlurCapture={()=>{focused.current=null;}} onFocusCapture={event=>{
    const el=event.target as HTMLElement;focused.current=el;const row=el.closest<HTMLElement>('[data-testid=thread-card]');position.current={...position.current,row:row?.dataset.threadId,action:el.classList.contains('wp-row-actions')};positions.set(coordinatorId,position.current);
  }}>
   <header className="wp-task-toolbar flex shrink-0 items-center gap-2"><span ref={title} tabIndex={-1} className="wp-task-heading">{t('panel.heading')}</span>
    {!disabled&&!archive&&threadsRes.archive?.deferred&&<button type="button" className="text-xs text-muted-foreground" onClick={()=>setHistoryFor(coordinatorId)}>{t('rows.loadHistory')}</button>}
    {!disabled&&<button type="button" className="wp-new-button" aria-label={t('panel.new.aria')} data-testid="new-direction-button" disabled={!projectState.state?.enabled} onClick={()=>setCreating(true)}><Plus size={14}/><span>{t('panel.new')}</span></button>}
   </header>

   {creating&&<NewDirection coordinatorId={coordinatorId} projectId={projectId} onClose={()=>setCreating(false)}/>}
   <OverlayScrollArea viewportRef={scroller} onScroll={event=>{if(pendingScroll.current!==null)return;position.current={...position.current,top:event.currentTarget.scrollTop};positions.set(coordinatorId,position.current);}}>
    <div className="wp-task-load-notice" role={openError||needsRetry?'alert':'status'} title={notice}><span>{notice}</span><span>{notice&&(openError||needsRetry)&&<button type="button" onClick={retry}>{t('task.retry')}</button>}</span></div>
    {disabled?<section role="status" data-testid="banner-disabled"><p>{t('banner.disabled.title')}</p><code>{t('banner.disabled.command',{projectId:projectId!})}</code></section>:showRows&&<Banners hideImplicit state={projectState.state} configurationError={projectState.error} controls={controls}/>}
    {showRows&&projectState.state?.enabled&&projectState.state.implicitProfile&&<ProfilesLink projectId={projectState.state.projectId}/>}
    {!disabled&&!showRows&&!needsRetry&&<Skeleton/>}
    {!disabled&&threadsRes.status==='error'&&!threadsRes.stale&&<div role="alert" data-testid="overview-error">{t('overview.error.body')}</div>}

    {showRows&&!archive?.error&&!archive?.busy&&threads.length===0&&(!threadsRes.archive||threadsRes.archive.status==='ready')&&<div data-testid="overview-empty"><p>{t('panel.empty.title')}</p><p>{t('panel.empty.hint')}</p></div>}
    {showRows&&<ThreadCards {...{threads,coordinatorId,outcomes,cutover,projectId,lastResults,helperProgress}} plans={visiblePlans} marks={displayMarks} totals={totals} resolve={id=>marks.setResolved(id,true)} resolvedPaging={archive?{more:resolvedMore,busy:archive.busy,load:loadResolved}:undefined}/>}
   </OverlayScrollArea>
  </div>;
}
