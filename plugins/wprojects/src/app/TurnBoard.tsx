import {memo,useCallback,type ReactNode,useId,useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import type {EnabledProjectState,ProjectThread,OpenThreadOptions} from '../types';
import {eligibleJudgedThreadIds,projectTurns,type JudgedEnding,type TurnGroup} from '../thread-turn';
import type {ThreadPlansResult} from './thread-plans';
import {useAdapter} from './adapter';
import {overviewStore,isCollapsed} from './store';
import {ThreadRow} from './ThreadCards';
import {rowSteps,rowProgress,type HelperProgress} from './thread-row-model';
import {landed,holds,gitStage,NO_GIT} from './git-state';
import {t} from './strings';
import {threadRowButton} from './open-thread';

const groups: TurnGroup[]=['Your turn','Continuing without you','On hold','Finished'];

// The previous render's handlers use the live adapter opener. Pure clock and
// revision changes need not recreate a menu under the owner's pointer.
const StableTurnRow=memo(function StableTurnRow({children}:{signature:string;children:ReactNode}){
  return children;
},(previous,next)=>previous.signature===next.signature);

function TurnDetails({children}:{children:ReactNode}) {
  const [open,setOpen]=useState(false);
  const id=useId();
  return <details className="wp-turn-disclosure" open={open}>
    <summary tabIndex={-1} onClick={event=>{event.preventDefault();setOpen(!open);}}>
    <button type="button" aria-expanded={open} aria-controls={id}>Details</button></summary>
    <div id={id}>{children}</div>
  </details>;
}

export function TurnBoard({threads,coordinatorId,state,judged,marks,blockedRows,familyRoots,plans,freshPlans,sourceStale,pendingMark,canShowEmpty,onError,resolve,helperProgress}:{
  threads:readonly ProjectThread[];coordinatorId:string;state?:EnabledProjectState;
  judged:Readonly<Record<string,JudgedEnding>>;marks:Readonly<Record<string,boolean>>;blockedRows:ReadonlySet<string>;familyRoots?:ReadonlyMap<string,string>;
  plans:ThreadPlansResult;freshPlans:ThreadPlansResult;sourceStale:boolean;pendingMark?:string;canShowEmpty:boolean;onError:(failed:boolean)=>void;resolve:(id:string)=>Promise<void>;helperProgress?:HelperProgress;
}) {
  const adapter=useAdapter();
  const store=useMemo(()=>overviewStore(coordinatorId),[coordinatorId]);
  const ui=useSyncExternalStore(store.subscribe,store.get,store.get);
  const nativeOpen=adapter.useOpenThread(coordinatorId,state?.projectId);
  const latestOpen=useRef(nativeOpen);
  latestOpen.current=nativeOpen;
  const open=useCallback((id:string,options:OpenThreadOptions)=>latestOpen.current(id,options),[]);
  const ownWrite=useRef<string|undefined>(undefined);
  // The pending mark of this batch's current target is not a stale inventory.
  // A foreign mutation, a failed read or incomplete membership still fences writes.
  const stale=sourceStale||pendingMark!==undefined&&pendingMark!==ownWrite.current;
  const [now,setNow]=useState(Date.now);
  const ticking=!stale&&Object.values(judged).some(fact=>fact.kind==='scheduled');
  useEffect(()=>{
    if(!ticking)return;
    setNow(Date.now());
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[ticking]);
  const resolved=Object.fromEntries(Object.entries(marks).filter(([,marked])=>marked));
  const rows=projectTurns(threads,coordinatorId,state,judged,resolved,ticking||stale?now:Date.now(),familyRoots);
  const details=adapter.useThreadDetails(rows.flatMap(row=>row.members.map(member=>member.id)));
  const selectedThreadId=adapter.useCurrentThreadId?.();
  const git=adapter.useGitFacts(rows.flatMap(({thread})=>thread.environmentId?[thread.environmentId]:[]));
  const judgedIds=new Set(eligibleJudgedThreadIds(threads));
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
      progress!==undefined && progress.done===progress.total && landed(facts);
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
  const chatButton=(thread:ProjectThread,label:string,primary=false)=><button type="button" className={primary?'wp-turn-title':'wp-turn-action'}
    title={primary?thread.title:undefined} data-testid={primary?'row':undefined} data-thread-id={thread.id} {...threadRowButton(target=>{
      onError(false);
      if(!open(thread.id,{target,title:thread.title,onError:()=>onError(true)}).opened)onError(true);
    },thread.href,()=>onError(true))}>{label}</button>;
  return <div className="wp-turn-board" data-stale={stale||undefined}>
    {!rows.length&&canShowEmpty&&<p data-testid="overview-empty">No threads yet</p>}
    {groups.map(group=>{
      const items=models.filter(row=>row.group===group);
      if (!items.length)return null;
      return <section key={group} aria-label={group} data-testid={'group-'+group}><h3>
        <button type="button" data-group-heading={group} aria-expanded={!isCollapsed(ui,group)} onClick={()=>store.toggleGroup(group)}>{group}</button>
      </h3>
        {group==='Finished'&&!isCollapsed(ui,group)&&eligible.length>0&&<button type="button" data-testid="resolve-landed" disabled={bulk.busy} onClick={()=>void closeLanded()}>{t('git.resolveLanded')}</button>}
        {group==='Finished'&&bulk.failed>0&&<p role="alert" data-testid="resolve-landed-error">{t('git.resolveFailed',{n:bulk.failed,total:bulk.total})}</p>}
        {!isCollapsed(ui,group)&&items.map(({thread,details:reasons,members,facts,steps,progressKnown,gateUnavailable})=>{
        const Menu=stale||pendingMark!==undefined||gateUnavailable?undefined:adapter.ThreadRowMenu;
        const title=chatButton(thread,thread.id===coordinatorId?'Coordinator':thread.title,true);
        const signature=JSON.stringify([state?.projectId,coordinatorId,group,thread.title,progressKnown,facts,steps,selectedThreadId,!!Menu,stale,
          reasons.map(({thread:source,fact})=>[source.id,fact,state?.outcomes?.[source.id]?.route?.deliveryFailed]),
          members.map(member=>[member.id,member.title,member.href,member.status,member.isUnread,member.hasPendingInteraction,
            member.model,member.effort,member.serviceTier,member.queuedWork,member.backgroundActivityAt,member.backgroundCommands,member.backgroundAgents,
            marks[member.id]===true,details[member.id],state?.outcomes?.[member.id]?.role,plans.plans[member.id]?.current?.items])]);
        const actionable=reasons.filter(({fact})=>fact.group===group);
        const requests=actionable.filter(({fact})=>fact.mark==='needsYou'&&!fact.checkOnly);
        const primary=requests.length?requests:actionable.filter(({fact,thread:source})=>!(fact.mark==='failed'&&source.id!==thread.id&&group!=='Your turn'));
        const secondary=reasons.filter(entry=>!primary.includes(entry));
        const background=members.some(member=>(member.backgroundCommands>0||(member.backgroundAgents??0)>0)&&member.status!=='active'&&member.archivedAt==null&&!marks[member.id]);
        const extra=reasons.flatMap(({thread:source,fact})=>(fact.details??[]).map(detail=>({id:source.id,text:source.id===thread.id?detail:source.title+' · '+detail})));
        const followUps=reasons.flatMap(({thread:source,fact})=>fact.followUp?[{source,...fact.followUp}]:[]);
        const showReason=({thread:source,fact}:typeof reasons[number])=>{
          const helper=source.id!==thread.id;
          const step=fact.mark==='working'?plans.plans[source.id]?.current?.items.find(item=>item.status==='in_progress')?.text:undefined;
          const reason=helper&&fact.mark==='working'&&thread.status==='idle'?'Waiting for '+source.title:
            helper&&fact.mark==='failed'?(fact.reason==='Failed'?source.title+' failed':source.title+' · '+fact.reason):
            helper?source.title+(fact.action==='Answer'?' asks: ':' · ')+fact.reason:fact.reason;
          return <div className="wp-turn-detail" key={source.id}><span>{reason}{step&&' · '+step}</span>
            {chatButton(source,fact.action)}
            {state?.outcomes?.[source.id]?.route?.deliveryFailed&&fact.group==='Finished'&&<span>Result not delivered</span>}
          </div>;
        };
        return <StableTurnRow key={thread.id} signature={signature}><article data-thread-id={thread.id} data-testid="thread-card" key={thread.id}>
          {Menu?<Menu threadId={thread.id} projectId={state?.projectId} name={thread.title} resolveLabel={group==='Finished'&&holds(facts)?t('git.resolveAnyway'):undefined} onOpen={()=>open(thread.id,{title:thread.title,onError:()=>onError(true)})}>{title}</Menu>:title}
          {primary.map(showReason)}
        <div className="wp-turn-details-slot">{(steps.length>0||gitStage(facts,thread.status==='active')||secondary.length>0||extra.length>0||followUps.length>0||background)&&<TurnDetails>
            {secondary.map(showReason)}
            {extra.map(({id,text})=><p key={id+':'+text}>{text}</p>)}
            {followUps.map(({source,reason,action})=><div className="wp-turn-detail" key={source.id}>
              <span>{source.id===thread.id?reason:source.title+' · '+reason}</span>
              {chatButton(source,action)}
            </div>)}
            {background&&<p>Background task still open</p>}
            <ThreadRow detailOnly {...{thread,threads,coordinatorId,members,steps,plans,marks,progressKnown,open,details,selectedThreadId}}
              git={facts} liveMembers={members} failedHelpers={[]} outcomes={state?.outcomes}
              group={group==='Your turn'?'needsYou':thread.status==='active'?'working':'idle'}/>
          </TurnDetails>}</div>
        </article></StableTurnRow>;
      })}</section>;
    })}
  </div>;
}
