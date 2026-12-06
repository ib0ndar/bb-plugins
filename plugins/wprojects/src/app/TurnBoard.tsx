import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {ChevronDown,Plus} from 'lucide-react';
import type {EnabledProjectState,ProjectThread,OpenThreadOptions} from '../types';
import type {JudgedEnding,TurnGroup} from '../thread-turn';
import {boardTurns,useTurnEndings} from './board-turns';
import type {ThreadPlansResult} from './thread-plans';
import {useAdapter} from './adapter';
import {overviewStore,isCollapsed} from './store';
import {rowSteps,rowProgress,type HelperProgress} from './thread-row-model';
import {merged,NO_GIT} from './git-state';
import {t} from './strings';
import {TurnRow,rowSignature,type TurnRowProps} from './TurnRow';
import './turn-board.css';

const groups: TurnGroup[]=['Your turn','Continuing without you','On hold','Finished'];

export function TurnBoard({threads,coordinatorId,state,judged:engineEndings,marks,blockedRows,familyRoots,plans,freshPlans,sourceStale,refreshFailed,pendingMark,canShowEmpty,onNew,onError,resolve,helperProgress}:{
  threads:readonly ProjectThread[];coordinatorId:string;state?:EnabledProjectState;
  judged:Readonly<Record<string,JudgedEnding>>;marks:Readonly<Record<string,boolean>>;blockedRows:ReadonlySet<string>;familyRoots?:ReadonlyMap<string,string>;
  plans:ThreadPlansResult;freshPlans:ThreadPlansResult;sourceStale:boolean;refreshFailed?:boolean;pendingMark?:string;canShowEmpty:boolean;onNew?:()=>void;
  onError:(failed:boolean)=>void;resolve:(id:string)=>Promise<void>;helperProgress?:HelperProgress;
}) {
  const adapter=useAdapter();
  const store=useMemo(()=>overviewStore(coordinatorId),[coordinatorId]);
  const ui=useSyncExternalStore(store.subscribe,store.get,store.get);
  const nativeOpen=adapter.useOpenThread(coordinatorId,state?.projectId);
  const latestOpen=useRef(nativeOpen);
  latestOpen.current=nativeOpen;
  const open=useCallback((id:string,options:OpenThreadOptions)=>latestOpen.current(id,options),[]);
  const ownWrite=useRef<string|undefined>(undefined);
  // The calm line keeps its last fresh answer while a read refreshes or fails: no row comes and goes (owner rule).
  const lastCalm=useRef(false);
  // The pending mark of this batch's current target is not a stale inventory.
  // A foreign mutation, a failed read or incomplete membership still fences writes.
  const stale=sourceStale||pendingMark!==undefined&&pendingMark!==ownWrite.current;
  const {judged,rootIds,countdowns,continuations}=useTurnEndings(threads,engineEndings,adapter.useContinuations);
  const [now,setNow]=useState(Date.now);
  const ticking=!stale&&Object.values(judged).some(fact=>fact.kind==='scheduled');
  useEffect(()=>{
    if(!ticking)return;
    setNow(Date.now());
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[ticking]);
  // Ages read whole minutes; one quiet tick a minute keeps them true without re-rendering rows.
  useEffect(()=>{
    if(ticking)return;
    const timer=window.setInterval(()=>setNow(Date.now()),60_000);
    return ()=>window.clearInterval(timer);
  },[ticking]);
  const clock=ticking||stale?now:Date.now();
  const rows=boardTurns(threads,coordinatorId,state,judged,marks,clock,familyRoots);
  const selectedThreadId=adapter.useCurrentThreadId?.();
  const git=adapter.useGitFacts(rows.flatMap(({thread})=>thread.environmentId?[thread.environmentId]:[]));
  const judgedIds=new Set(rootIds);
  const requested=new Set(freshPlans.requestedThreadIds),loaded=new Set(freshPlans.loadedThreadIds);
  const models=rows.map(row=>{
    const members=row.members;
    const end=judged[row.thread.id], own=freshPlans.plans[row.thread.id]?.current;
    const completedPlan=row.thread.status==='idle'&&end?.kind==='finished'&&end.attentionAt===row.thread.latestAttentionAt
      ?end.completedPlan:undefined;
    const liveSteps=rowSteps(members,plans.plans,marks,helperProgress,row.thread.id);
    // The terminal root steps are read-only evidence. Never write them into the
    // active-todos DTO or use this display projection as fresh plan coverage.
    const steps=completedPlan?[...completedPlan.steps.map((text,index)=>({
      id:row.thread.id+':'+completedPlan.planRevision+':'+index,threadId:row.thread.id,helper:false,text,status:'completed' as const,interactionIds:[],
    })),...liveSteps.filter(step=>step.helper)]:liveSteps;
    const progressKnown=members.every(member=>plans.plans[member.id]?.threadId===member.id&&!plans.errors[member.id]);
    const facts=row.thread.environmentId===null?NO_GIT:git[row.thread.environmentId??''];
    const covered=freshPlans.status==='ready'&&members.every(({id})=>{
      const plan=freshPlans.plans[id];
      return requested.has(id)&&loaded.has(id)&&!freshPlans.errors[id]&&plan?.threadId===id&&Number.isSafeInteger(plan.revision)&&plan.revision>=0;
    });
    const progress=covered?rowProgress(rowSteps(members,freshPlans.plans,marks,helperProgress,row.thread.id)):undefined;
    const gateUnavailable=blockedRows.has(row.thread.id);
    const landedResult=!gateUnavailable && !!state && !members.some(member=>member.id===pendingMark) &&
      row.thread.id!==coordinatorId && row.thread.status==='idle' && judgedIds.has(row.thread.id) &&
      row.group==='Finished' && end?.kind==='finished' && !end.lastKnown && end.attentionAt===row.thread.latestAttentionAt &&
      // At idle stock has no current todos. A fresh head read plus the proven
      // terminal snapshot (not cached active todos) must agree.
      !stale && own===null && !!completedPlan?.steps.length &&
      progress!==undefined && progress.done===progress.total && merged(facts);
    return {...row,members,steps,progressKnown,facts,landedResult,gateUnavailable};
  });
  const eligible=models.filter(model=>model.landedResult).map(model=>model.thread.id);
  const scope=JSON.stringify([state?.projectId,coordinatorId]);
  const current=useRef<{scope:string;eligible:string[];resolve:typeof resolve}|undefined>(undefined);
  useLayoutEffect(()=>{
    current.current={scope,eligible,resolve};
    return ()=>{current.current=undefined;};
  });
  const [bulk,setBulk]=useState({busy:false,failed:0,total:0});
  const busy=useRef(false);
  const closeLanded=async()=>{
    if(busy.current)return;
    busy.current=true;setBulk({busy:true,failed:0,total:0});
    let failed=0,total=0;
    try{
      for(const id of eligible){
        const latest=current.current;
        if(latest?.scope!==scope||!latest.eligible.includes(id))continue;
        total++;
        ownWrite.current=id;
        try{await latest.resolve(id);}catch{failed++;}finally{ownWrite.current=undefined;}
      }
    }finally{busy.current=false;setBulk({busy:false,failed,total});}
  };
  const act=continuations?.act;
  // A Nudger countdown the owner can act on. Its seconds stay on the row through a stale read (no row changes
  // height on refresh); only the Now/Stop buttons wait for fresh facts.
  const counting=(id:string)=>!!act&&countdowns[id]?.state==='countdown'&&judged[id]?.kind==='scheduled'&&engineEndings[id]!==judged[id];
  const countdownOf=(id:string)=>act&&!stale&&counting(id)?{act:(action:'now'|'stop')=>act(id,action)}:undefined;
  // "+ New" lives in the first group header; with no group (only history below) it keeps that place alone.
  const newButton=<button type="button" className="wp-tb-new" aria-label={t('panel.new.aria')} title={t('panel.new.aria')} data-testid="new-direction-button" disabled={!onNew} onClick={onNew}><Plus size={14} aria-hidden="true"/></button>;
  if(!rows.length)return canShowEmpty?<div className="wp-turn-board" data-testid="overview-empty-board">
    <div className="wp-tb-empty" data-testid="overview-empty"><p><b>{t('overview.empty.title')}</b><br/>{t('overview.empty.hint')}</p>
      {onNew&&<button type="button" className="wp-tr-btn" data-testid="empty-new" onClick={onNew}><Plus size={12} aria-hidden="true"/>{t('panel.new')}</button>}</div>
  </div>:onNew?<div className="wp-turn-board"><div className="wp-tb-group wp-tb-group-bare">{newButton}</div></div>:null;
  const noTurn=!models.some(row=>row.group==='Your turn');
  if(!stale&&!refreshFailed)lastCalm.current=noTurn;
  const calm=lastCalm.current&&noTurn;
  return <div className="wp-turn-board" data-stale={stale||undefined} data-dim={refreshFailed||undefined}>
    {calm&&<p className="wp-tb-calm" data-testid="board-calm">{t('board.calm')}</p>}
    {groups.filter(group=>models.some(row=>row.group===group)).map((group,index)=>{
      const items=models.filter(row=>row.group===group);
      const collapsed=isCollapsed(ui,group);
      return <section key={group} aria-label={group} data-testid={'group-'+group}>
        <h3 className="wp-tb-group"><button type="button" className="wp-tb-head" data-mine={group==='Your turn'||undefined} data-group-heading={group} aria-expanded={!collapsed} onClick={()=>store.toggleGroup(group)}>
          <span>{group}</span><ChevronDown className="wp-tb-chev" size={10} aria-hidden="true"/>
        </button>{index===0&&newButton}</h3>
        {group==='Finished'&&!collapsed&&eligible.length>0&&<div className="wp-tb-tools"><button type="button" className="wp-tr-btn wp-tr-quiet" data-testid="resolve-landed" disabled={bulk.busy} onClick={()=>void closeLanded()}>{t('git.resolveLanded')}</button></div>}
        {group==='Finished'&&bulk.failed>0&&<p role="alert" className="wp-tb-error" data-testid="resolve-landed-error">{t('git.resolveFailed',{n:bulk.failed,total:bulk.total})}</p>}
        {!collapsed&&items.map(row=>{
          const props:TurnRowProps={row,coordinatorId,state,plans,marks,menu:!stale&&pendingMark===undefined&&!row.gateUnavailable&&!!adapter.ThreadRowMenu,
            selectedThreadId,now:clock,countdown:countdownOf(row.thread.id),counting:counting(row.thread.id),open,onError};
          return <TurnRow key={row.thread.id} {...props} signature={rowSignature(props,stale)}/>;
        })}
      </section>;
    })}
  </div>;
}
