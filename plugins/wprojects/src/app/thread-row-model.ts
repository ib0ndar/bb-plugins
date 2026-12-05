import {RUNNING_CHILD_STATUSES,type ProjectThread} from '../types';
import type {PlanStepView,PlanStepStatus,ThreadPlanView,ThreadPlansResult} from './thread-plans';
import {hasFreshBackgroundWork} from '../background-activity';
import {t} from './strings';

export type HelperProgress=Readonly<Record<string,'result'|'failure'>>;
export interface RowStep extends Omit<PlanStepView,'status'> {threadId:string;helper:boolean;status:PlanStepStatus|'skipped'}
/** One presentation list owns both the expanded rows and their progress totals.
 * Actor is display text, never an executor identity. Native plans stay untouched.
 * The default retains the root-first contract for legacy callers. */
export function rowSteps(members:readonly (Pick<ProjectThread,'id'|'title'|'status'|'archivedAt'>&Partial<Pick<ProjectThread,'queuedWork'|'backgroundCommands'|'backgroundAgents'|'hasPendingInteraction'>>)[],plans:Readonly<Record<string,ThreadPlanView>>,marks:Readonly<Record<string,boolean>>,helperProgress:HelperProgress={},rootId=members[0]?.id):RowStep[]{
 const root=members.find(thread=>thread.id===rootId),rootClosed=!!root&&(root.archivedAt!=null||marks[root.id]===true);
 const ordered=root&&root!==members[0]?[root,...members.filter(thread=>thread.id!==rootId)]:members;
 return ordered.flatMap<RowStep>(thread=>{
  const plan=plans[thread.id],items=plan?.current?.items??[],stale=plan?.current?.staleSince!==undefined;
  const closed=thread.archivedAt!=null||marks[thread.id]===true;
  const attention=plan?.ownAttention;
  const failed=attention==='failed'||thread.status==='error'||(!stale||closed)&&items.some(s=>s.status==='failed');
  const active=thread.status!=='pending'&&RUNNING_CHILD_STATUSES.includes(thread.status);
  const terminal=thread.status==='idle'&&thread.queuedWork!=='waiting'&&!thread.backgroundCommands&&!thread.backgroundAgents&&!thread.hasPendingInteraction?helperProgress[thread.id]:undefined;
  const state:PlanStepStatus=attention==='needs_input'&&!closed?'needs_input':failed||terminal==='failure'?'failed':terminal==='result'?'completed':closed&&plan?'completed':active?'in_progress':items.length&&items.every(s=>s.status==='completed')?'completed':'pending';
  // A closed helper without proof or a readable plan is history, never open work.
  if(thread.id!==rootId)return [{id:'helper:'+thread.id,threadId:thread.id,helper:true,text:thread.title,status:(rootClosed||closed&&!plan)&&thread.status==='idle'&&state!=='completed'&&state!=='failed'?'skipped':state,interactionIds:plan?.attentionInteractionIds??[]}];
  return items.map(step=>{
   // Native anchors and current execution errors can outlive the saved plan.
   // Preserve only their bound/current step, never recolour unrelated history.
   const boundInput=attention==='needs_input'&&step.status==='needs_input'&&step.interactionIds.some(id=>plan?.attentionInteractionIds.includes(id));
   const currentAttention=step.status==='in_progress'&&(attention==='needs_input'||attention==='failed'||thread.status==='error');
   const status:RowStep['status']=closed?(step.status==='failed'||currentAttention&&failed?'failed':step.status==='completed'?'completed':'skipped'):boundInput?'needs_input':currentAttention?state:stale&&step.status!=='completed'?'pending':step.status==='in_progress'?state:step.status;
   return {...step,id:thread.id+':'+step.id,threadId:thread.id,helper:false,status};
  });
 });
}

const PROGRESS_ORDER:Record<RowStep['status'],number>={completed:0,failed:1,in_progress:2,needs_input:2,pending:3,skipped:4};
/** Skipped history stays navigable but has no segment or progress weight.
 * Only completed counted items are done. Bar order is monotonic; expanded order stays native.
 * Stable ties preserve source order: DTOs have no per-item completion timestamps. */
export function rowProgress(items:readonly RowStep[]){
 const segments=items.filter(s=>s.status!=='skipped').sort((a,b)=>PROGRESS_ORDER[a.status]-PROGRESS_ORDER[b.status]);
 return {done:segments.filter(s=>s.status==='completed').length,total:segments.length,segments};
}

export interface ProgressBucket {step:RowStep;from:number;to:number}
/** Compress visual buckets only; retain attention/failure in a bucket even among completed work.
 * `from`/`to` are inclusive indices into `segments`; `step` is the bucket's representative. */
export function progressBuckets(segments:readonly RowStep[]):ProgressBucket[]{
 const count=Math.min(10,segments.length);
 const priority:Record<RowStep['status'],number>={needs_input:0,failed:1,in_progress:2,pending:3,completed:4,skipped:5};
 return Array.from({length:count},(_,i)=>{
  const from=Math.floor(i*segments.length/count),to=Math.floor((i+1)*segments.length/count)-1;
  return {from,to,step:segments.slice(from,to+1).reduce((a,b)=>priority[a.status]<=priority[b.status]?a:b)};
 });
}
export function progressSegments(segments:readonly RowStep[]):RowStep[]{return progressBuckets(segments).map(bucket=>bucket.step);}

/** Compact age token (`5m`, `3h`, `2d`); one format for row ages and sub-process readouts. */
export const shortAge=(ms:number)=>{const m=Math.max(0,Math.floor(ms/60000));return m<60?`${m}m`:m<1440?`${Math.floor(m/60)}h`:`${Math.floor(m/1440)}d`;};

/** A live sub-process of one row. `lead` is the role (helper, when known) or `background`;
 * `title` shrinks first, `detail` parts (already formatted) only after it. */
export interface LiveSub {kind:'helper'|'background';id:string;threadId:string;lead?:string;title?:string;detail:string[]}
type SubMember=Pick<ProjectThread,'id'|'title'|'archivedAt'|'backgroundCommands'|'updatedAt'>&Partial<Pick<ProjectThread,'backgroundAgents'|'backgroundActivityAt'>>;
/** The one definition: a running helper step, or fresh background work (shared policy) of any open member.
 * Member order, root first; a helper's own background follows its helper entry. Rows pass `boardEntries`' `liveMembers`,
 * so a closed member and everything under it are excluded exactly as the Board's activity excludes them. */
export function liveSubprocesses({members,steps}:{members:readonly SubMember[];steps:readonly RowStep[]},plans:Pick<ThreadPlansResult,'plans'|'errors'>,outcomes:Readonly<Record<string,{role?:string}>>={},marks:Readonly<Record<string,boolean>>={},now=Date.now()):LiveSub[]{
 return members.flatMap((m,index)=>{
  if(m.archivedAt!=null||marks[m.id]===true)return [];
  const out:LiveSub[]=[],title=index>0?m.title:undefined;
  if(index>0&&steps.some(s=>s.helper&&s.threadId===m.id&&s.status==='in_progress')){
   const plan=plans.plans[m.id],items=plan?.threadId===m.id&&!plans.errors[m.id]?plan.current?.items??[]:[];
   out.push({kind:'helper',id:'helper:'+m.id,threadId:m.id,lead:outcomes[m.id]?.role||undefined,title,detail:items.length?[`${items.filter(s=>s.status==='completed').length}/${items.length}`]:[]});
  }
  if(hasFreshBackgroundWork(m,now)){
   const c=m.backgroundCommands,a=m.backgroundAgents??0;
   out.push({kind:'background',id:'background:'+m.id,threadId:m.id,lead:t('rows.background'),title,detail:[c>0?t(c===1?'rows.commandOne':'rows.commandMany',{n:c}):'',a>0?t(a===1?'rows.agentOne':'rows.agentMany',{n:a}):'',m.backgroundActivityAt?shortAge(now-m.backgroundActivityAt):''].filter(Boolean)});
  }
  return out;
 });
}

export const isLiveSub=(item:RowStep|LiveSub):item is LiveSub=>'kind' in item;

const settled=(step:RowStep)=>step.status==='completed'||step.status==='skipped';
/** Expanded order: folded history, live root items, live sub-processes, other live helpers, the next two pending, folded rest;
 * native order inside each part. A running helper is listed once, as its own step. A settled-only plan is listed whole, live sub-processes after it. */
export function expansionParts(items:readonly RowStep[],live:readonly LiveSub[]=[]){
 const subs=live.flatMap<RowStep|LiveSub>(sub=>sub.kind==='background'?[sub]:items.filter(s=>s.id===sub.id));
 if(items.every(settled))return {done:[] as RowStep[],shown:[...items,...subs],more:[] as RowStep[]};
 const pending=items.filter(s=>s.status==='pending'),current=items.filter(s=>!settled(s)&&s.status!=='pending'&&!subs.includes(s));
 return {done:items.filter(settled),shown:[...current.filter(s=>!s.helper),...subs,...current.filter(s=>s.helper),...pending.slice(0,2)],more:pending.slice(2)};
}

export type IdleSection='stoppedEarly'|'finished';
/** Presentation split of the canonical Idle group; grouping and counts stay in tasks-board.ts. */
export function idleSection({steps,progressKnown}:{steps:readonly RowStep[];progressKnown:boolean}):IdleSection{
 const {done,total}=rowProgress(steps);
 return progressKnown&&total>0&&done<total?'stoppedEarly':'finished';
}
