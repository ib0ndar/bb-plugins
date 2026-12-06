import { FadeText } from './clip-fade';
import {memo,useState} from 'react';
import type {EnabledProjectState,OpenThreadOptions,OpenOutcome,ProjectThread} from '../types';
import type {BoardTurn,TurnGroup} from '../thread-turn';
import type {ThreadPlansResult} from './thread-plans';
import {useAdapter} from './adapter';
import {StatusMark} from './StatusMark';
import {rowProgress,progressBuckets,shortAge,type RowStep} from './thread-row-model';
import {gitStage,holds,type GitFacts} from './git-state';
import {threadRowButton} from './open-thread';
import type {CountdownAction} from './continuations';
import {t} from './strings';

type Entry=BoardTurn['details'][number];
export interface TurnRowModel {thread:ProjectThread;group:TurnGroup;members:ProjectThread[];details:Entry[];steps:RowStep[];progressKnown:boolean;facts:GitFacts|undefined;gateUnavailable:boolean}
/** A Nudger countdown on this row: the seconds left are already in the reason line. */
export interface RowCountdown {act:(action:CountdownAction)=>Promise<void>}
export interface TurnRowProps {
  row:TurnRowModel;coordinatorId:string;state?:EnabledProjectState;plans:ThreadPlansResult;marks:Readonly<Record<string,boolean>>;
  menu:boolean;selectedThreadId?:string|null;now:number;countdown?:RowCountdown;
  /** A Nudger countdown runs on this row (its reason shows even while the buttons wait for fresh facts). */
  counting?:boolean;
  open:(id:string,options:OpenThreadOptions)=>OpenOutcome;onError:(failed:boolean)=>void;
}

/** The row glyph: whose turn it is, and for "Your turn" whether something stopped. */
function glyphState(row:TurnRowModel,lead:Entry|undefined){
  if(row.group==='Your turn')return lead?.fact.mark==='failed'?'failed':'needsYou';
  // The shared working rule already marked each open member's fact (src/working.ts).
  if(row.group==='Continuing without you')return row.details.some(entry=>entry.fact.mark==='working')?'working':'waiting';
  return row.group==='Finished'?'resolved':'ready';
}

/** The reason as one line of text; a helper is named in bold. */
export function reasonParts(row:TurnRowModel,entry:Entry):{helper?:string;before?:string;after:string} {
  const {fact,thread:source}=entry;
  if(source.id===row.thread.id)return {after:fact.reason};
  if(fact.mark==='working'&&row.thread.status==='idle')return {before:'Waiting for ',helper:source.title,after:''};
  return {helper:source.title,after:(fact.action==='Answer'?' asks: ':' · ')+fact.reason};
}
const reasonText=(parts:ReturnType<typeof reasonParts>)=>(parts.before??'')+(parts.helper??'')+parts.after;

/** The entry the row's reason line and its one button come from. */
export function leadEntry(row:TurnRowModel):Entry|undefined {
  const actionable=row.details.filter(({fact})=>fact.group===row.group);
  return actionable.find(({fact})=>fact.mark==='needsYou'&&!fact.checkOnly)
    ??actionable.find(({fact,thread})=>!(fact.mark==='failed'&&thread.id!==row.thread.id&&row.group!=='Your turn'))
    ??row.details[0];
}

/** One line per row (two in "Your turn"): the whole row opens the thread, where the detail lives (owner, 2026-12-05).
 * No Open or More buttons and no fold; progress is a 2px bar under the title; the reason shows only where the owner acts. */
export const TurnRow=memo(function TurnRow({row,coordinatorId,state,menu,selectedThreadId,now,countdown,counting,open,onError}:SignedTurnRowProps){
  const adapter=useAdapter();
  const Menu=menu?adapter.ThreadRowMenu:undefined;
  const {thread,group,members,steps,facts}=row;
  const [busy,setBusy]=useState(false),[actError,setActError]=useState(false);
  const activate=(id:string,target:OpenThreadOptions['target']='auto')=>{
    onError(false);
    if(!open(id,{target,title:members.find(member=>member.id===id)?.title,onError:()=>onError(true)}).opened)onError(true);
  };
  const lead=leadEntry(row);
  // "Your turn" lands on the question or the failed turn, which may be a helper's.
  const target=group==='Your turn'&&lead?lead.thread.id:thread.id;
  const {total,segments}=rowProgress(steps);
  const buckets=progressBuckets(segments);
  const stage=gitStage(facts,thread.status==='active');
  const merged=group==='Finished'&&stage?.shape==='merged'&&!stage.badge;
  const notDelivered=group==='Finished'&&state?.outcomes?.[thread.id]?.route?.deliveryFailed===true;
  // Elsewhere the glyph is the state. A live countdown keeps its seconds beside Now/Stop; a lost result stays visible.
  const parts=lead&&(group==='Your turn'||(countdown||counting)&&group==='Continuing without you')?reasonParts(row,lead):undefined;
  const why=parts&&reasonText(parts)||notDelivered?<p className="wp-tr-why" data-testid="row-reason">
    {parts?.before}{parts?.helper&&<b>{parts.helper}</b>}{parts?.after}{notDelivered&&(parts&&reasonText(parts)?' · ':'')+t('board.notDelivered')}</p>:null;
  const age=shortAge(now-(thread.latestAttentionAt||thread.updatedAt));
  const act=async(which:CountdownAction)=>{
    if(!countdown||busy)return;
    setBusy(true);setActError(false);
    try{await countdown.act(which);}catch{setActError(true);}finally{setBusy(false);}
  };
  const countdownButtons=countdown&&group==='Continuing without you'?<div className="wp-tr-act">
    <button type="button" className="wp-tr-btn" data-testid="countdown-now" disabled={busy} onClick={()=>void act('now')}>{t('board.continueNow')}</button>
    <button type="button" className="wp-tr-btn wp-tr-quiet" data-testid="countdown-stop" disabled={busy} onClick={()=>void act('stop')}>{t('board.stop')}</button>
  </div>:null;
  const grid=<div className="wp-tr-grid">
    <span className="wp-tr-glyph"><StatusMark state={glyphState(row,lead)} size={16}/></span>
    <button type="button" className="wp-tr-title" data-testid="row" data-thread-id={target} title={thread.title}
      aria-current={selectedThreadId===thread.id?'location':undefined} {...threadRowButton(where=>activate(target,where),members.find(member=>member.id===target)?.href,()=>onError(true))}>
      <FadeText className="wp-tr-name" text={thread.id===coordinatorId?'Coordinator':thread.title}/></button>
    {total>0&&<span className="wp-tr-bar" data-testid="row-progress" aria-hidden="true">{buckets.map(bucket=><i key={bucket.step.id} data-status={bucket.step.status}/>)}</span>}
    {why}
    {countdownButtons}
    <span className="wp-tr-trail">
      {merged&&<span className="wp-tr-badge" data-tone="ok">{t('board.merged')}</span>}
      <span className="wp-tr-age">{age==='0m'?'now':age}</span>
    </span>
    {actError&&<p role="alert" className="wp-tr-error" data-testid="countdown-error">{t('board.countdownError')}</p>}
  </div>;
  return <article className="wp-tr" data-testid="thread-card" data-thread-id={thread.id} data-group={group}
    data-unread={thread.isUnread||undefined} data-has-act={!!countdownButtons||undefined} data-open={selectedThreadId===thread.id||undefined}>
    {Menu?<Menu threadId={thread.id} projectId={state?.projectId} name={thread.title} resolveLabel={group==='Finished'&&holds(facts)?t('git.resolveAnyway'):undefined}
      onOpen={()=>activate(thread.id)}>{grid}</Menu>:grid}
  </article>;
},(before,after)=>before.signature===after.signature);

/** Everything a row shows; clock and revision changes that alter nothing keep the menu under the pointer. */
export type SignedTurnRowProps=TurnRowProps&{signature:string};
export function rowSignature(props:TurnRowProps,extra:unknown):string {
  const {row,state,plans,marks,menu,selectedThreadId,now,countdown,counting}=props;
  return JSON.stringify([state?.projectId,props.coordinatorId,row.group,row.progressKnown,row.facts,row.steps,selectedThreadId,menu,!!countdown,!!counting,
    shortAge(now-(row.thread.latestAttentionAt||row.thread.updatedAt)),
    row.details.map(({thread,fact})=>[thread.id,fact,state?.outcomes?.[thread.id]?.route?.deliveryFailed]),
    row.members.map(member=>[member.id,member.title,member.href,member.status,member.isUnread,member.hasPendingInteraction,member.queuedWork,
      member.backgroundActivityAt,member.backgroundCommands,member.backgroundAgents,member.archivedAt,marks[member.id]===true,state?.outcomes?.[member.id]?.role,
      plans.plans[member.id]?.current?.items,plans.errors[member.id]]),extra]);
}
