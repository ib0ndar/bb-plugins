import { t } from '../app/strings';
// Pure owner-attention projection, shared by project reads and the panel. No storage or SDK.
import {z} from 'zod';
import type {ModelNode, ThreadRole} from './direction-model';
import {RUNNING_CHILD_STATUSES} from '../types';
import {finishedOutcome} from './work-outcome-view';
export const questionSchema=z.object({kind:z.enum(['user_question','plugin','approval']),text:z.string().max(120).optional(),createdAt:z.number().optional()});
export type NativeQuestion=z.infer<typeof questionSchema>;
export const waitingEntrySchema=z.object({id:z.string(),kind:z.enum(['question','failure','loop','result']),threadId:z.string(),title:z.string(),role:z.string(),text:z.string().max(2200),at:z.number(),openId:z.string(),earlier:z.boolean().optional(),mark:z.enum(['!','×','✓'])});
export type WaitingEntry=z.infer<typeof waitingEntrySchema>;
export const waitingSchema=z.object({revision:z.string(),attention:z.array(waitingEntrySchema),ready:z.array(waitingEntrySchema)});
export type WaitingProjection=z.infer<typeof waitingSchema>;
export function nativeQuestion(payload:{kind:string;questions?:readonly {prompt:string}[];title?:string}):NativeQuestion|undefined {
  if(payload.kind==='approval')return {kind:'approval',text:t('waiting.approval')};
  const text=(payload.kind==='user_question'?payload.questions?.[0]?.prompt:payload.title)?.split('\n')[0]?.trim().slice(0,120);
  return payload.kind==='user_question'||payload.kind==='plugin'?{kind:payload.kind,...(text?{text}:{})}:undefined;
}
const rank={question:0,failure:1,loop:2,result:3};
export function buildWaiting(nodes:readonly ModelNode[],roles:Readonly<Record<string,{role:ThreadRole;rootId:string}>>,coordinator?:ModelNode):WaitingProjection {
  const byId=new Map(nodes.map(n=>[n.id,n]));
  const attention:WaitingEntry[]=[],ready:WaitingEntry[]=[]; // Empty legacy snapshot field; no terminal owner projection.
  for(const n of [...nodes,...(coordinator?[coordinator]:[])]) {
    const role=n===coordinator?undefined:roles[n.id];
    if(n.archived||n.resolved||n!==coordinator&&!role)continue;
    const base={threadId:n.id,title:n===coordinator?t('coordinator.title'):byId.get(role!.rootId)?.title??n.title,role:n===coordinator?'coordinator':n.role??role!.role,openId:n.id,...(role?.role==='earlier'?{earlier:true}:{})};
    const failedOwn=role?.role==='direction'&&n.route?.failedTwice&&!n.route.retrying&&!RUNNING_CHILD_STATUSES.includes(n.status);
    const reported=finishedOutcome(n.id,n.turnOutcome);
    // Missing legacy timestamps stay unknown (0), never derived from unrelated thread activity.
    if(n.pending)attention.push({...base,at:n.nativeQuestion?.createdAt??0,id:`question:${n.id}`,kind:'question',mark:'!',text:n===coordinator?t('waiting.asksYou'):n.nativeQuestion?.text??n.question??t('waiting.choice')});
    else if(failedOwn)attention.push({...base,at:reported?.kind==='failure'?reported.createdAt:n.route?.failureAt??0,id:`failure:${n.id}:${n.route?.failureId??(reported?.kind==='failure'?reported.outcomeId:'unknown')}`,kind:'failure',mark:'×',text:t('waiting.failedTwice',{reason:reported?.kind==='failure'?reported.summary:t('waiting.executionError')}).slice(0,2200)});
  }
  attention.sort((a,b)=>rank[a.kind]-rank[b.kind]||a.at-b.at||a.id.localeCompare(b.id));
  // Browser-safe stable hash of the canonical ordered payload; no clock-derived revision.
  const body=JSON.stringify([attention,ready]);let hash=2166136261;
  for(let i=0;i<body.length;i++)hash=Math.imul(hash^body.charCodeAt(i),16777619);
  return {revision:(hash>>>0).toString(16),attention,ready};
}
