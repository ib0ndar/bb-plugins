import {toolStage} from './tool-deadline';
import {displayWorkPort} from './display-work';
import {type HelperProgress,rowProgress} from '../app/thread-row-model';
import {readHelperProgress,projectHelperSignals,nativeEdge} from './helper-progress';
import {readNativePlans,type NativePlanRead} from './native-plan-read';
import {Outcomes} from './outcomes';
import {readBatches} from './read-batches';
import {threadRow} from './thread-row';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {boardEntries,boardCounts,backgroundWorking,BOARD_LABELS,type BoardGroup} from '../tasks-board';
import type {ServerAdapter,ProjectConfig,ThreadInfo} from '../types';
import {threadGraph,type ThreadPlanView} from '../app/thread-plans';
const step=z.object({id:z.string(),text:z.string(),status:z.enum(['pending','in_progress','completed','failed','needs_input']),note:z.string().optional(),actor:z.string().optional(),interactionIds:z.array(z.string())});
const snapshot=z.object({sourceSeq:z.number().int().nonnegative(),updatedAt:z.number(),planId:z.string().optional(),staleSince:z.number().optional(),items:z.array(step)});
const planSchema=z.object({threadId:z.string(),revision:z.number().int().nonnegative(),current:snapshot.nullable(),previousPlans:z.array(snapshot),historyTruncated:z.boolean(),ownAttention:z.enum(['none','needs_input','failed']),attentionInteractionIds:z.array(z.string()),unboundInteractionIds:z.array(z.string())});
export interface BoardObservation {title:string;role:string|null;progress:{done:number;total:number}|null;threadId:string;rowThreadId:string;group:BoardGroup|null;label:string|null;ownAttention:ThreadPlanView['ownAttention']|null;signalThreadId:string|null;revision:string|null}
export interface TasksBoardRead {status:'available'|'partial'|'unavailable';counts:Record<BoardGroup,number>|null;rows?:BoardObservation[];total?:number;cursor?:string;observedAt?:number;reason?:string;inspect?:string}
const unavailable=(reason:string):TasksBoardRead=>({status:'unavailable',counts:null,reason,inspect:'Read Tasks in the app; do not infer Tasks groups from coordination fields.'});
interface BoardFacts {threads:ThreadInfo[];metadata:ReadonlyMap<string,import('../types').ThreadMetadata>;helperProgress:HelperProgress;plans?:NativePlanRead}
/** Read-only native plans and terminal helper proofs; no routing or writes. */
export async function readTasksBoard(adapter:ServerAdapter,config:ProjectConfig,args:{threadId?:string;cursor?:string},facts?:BoardFacts):Promise<TasksBoardRead>{
 // Supplied facts retain their caller's pass. Reports already name their full
 // archived subtree in Protocol.reportRows. A project board must name every
 // helper too: displayOutcomeHost may stamp/reuse only rows in this pass.
 if(!facts&&!args.threadId&&adapter.rowPass&&config.coordinatorThreadId){
  const threads=await toolStage('tasksBoard.members',async()=>{
   const graph=adapter.readBoardThreads?await adapter.readBoardThreads(config.projectId):null;
   return graph?threadGraph(config.coordinatorThreadId!,graph.map(t=>({...t,parentId:t.parentThreadId}))):await (adapter.listChildFacts??adapter.listChildren).call(adapter,config.coordinatorThreadId!,config.projectId);
  });
  // Re-read the indexed snapshot after rowPass heals raw host status and
  // membership; this is not another host listing. Reusing the pre-pass DTOs
  // would regress a member whose host row changed before its event arrived.
  return adapter.rowPass(config.projectId,[config.coordinatorThreadId,...threads.map(t=>t.id)],()=>readTasksBoardPass(adapter,config,args));
 }
 const read=()=>readTasksBoardPass(adapter,config,args,facts);
 return adapter.listingPass?adapter.listingPass(read):read();
}
async function readTasksBoardPass(adapter:ServerAdapter,config:ProjectConfig,args:{threadId?:string;cursor?:string},facts?:BoardFacts):Promise<TasksBoardRead>{
 if(!adapter.readThreadPlans)return unavailable('canonical-plan-read-unavailable');
 const coordinatorId=config.coordinatorThreadId;if(!coordinatorId)return unavailable('coordinator-unavailable');
 try{
  const threads=await toolStage('tasksBoard.threads',async()=>{
  let root:ThreadInfo|undefined;
  if(args.threadId){
   // Indexed rows (a report's row pass has just refreshed them); the walk makes no host read.
   let t=await threadRow(adapter,args.threadId);const seen=new Set<string>();
   while(t&&t.parentThreadId!==coordinatorId&&!seen.has(t.id)){seen.add(t.id);t=t.parentThreadId?await threadRow(adapter,t.parentThreadId):null;}
   if(!t||t.parentThreadId!==coordinatorId||t.projectId!==config.projectId)return unavailable('row-unavailable');
   root={...t,model:null,permissionMode:null,turn:null};
  }
  const boardThreads=facts?.threads??(adapter.readBoardThreads?await adapter.readBoardThreads(config.projectId):null);
  if(root&&boardThreads){root=boardThreads.find(t=>t.id===root!.id);if(!root)return unavailable('row-unavailable');}
  const children=boardThreads?threadGraph(root?.id??coordinatorId,boardThreads.map(t=>({...t,parentId:t.parentThreadId}))):await (adapter.listChildFacts??adapter.listChildren).call(adapter,root?.id??coordinatorId,config.projectId,root);
  return root?[root,...children]:children;
  });
  if(!Array.isArray(threads))return threads;
  const plans:Record<string,ThreadPlanView>={},errors:Record<string,string>={},marks:Record<string,boolean>={},roles:Record<string,string|null>={};
  await toolStage('tasksBoard.plans',async()=>{
  const raw=facts?.plans??await readNativePlans(adapter,threads.map(t=>t.id));
  for(const {id} of threads){
    const parsed=planSchema.safeParse(raw.plans[id]);
    if(parsed.success&&parsed.data.threadId===id&&!raw.errors[id])plans[id]=parsed.data;else errors[id]='plan-unavailable';
  }
  });
  await toolStage('tasksBoard.metadata',async()=>{
  for(let at=0;at<threads.length;at+=40){
   const ids=threads.slice(at,at+40).map(t=>t.id);
   let metadata:Awaited<ReturnType<ServerAdapter['metadataBatch']>>={};try{metadata=facts?Object.fromEntries(ids.map(id=>[id,facts.metadata.get(id)??null])):await adapter.metadataBatch(ids);}catch{/* individual fallback below */}
   await readBatches(ids,async id=>{
    try{const meta=metadata[id]??await adapter.getMetadata(id);marks[id]=meta.resolved===true;roles[id]=meta.role??null;}catch{errors[id]='metadata-unavailable';}
   });
  }
  });
  if(threads.length&&!Object.keys(plans).length)return unavailable('canonical-plan-read-unavailable');
  const outcomeReader=new Outcomes(adapter,Date.now);
  const helperProgress=facts?.helperProgress??await toolStage('tasksBoard.helperProgress',()=>readHelperProgress(config.projectId,coordinatorId,threads,displayWorkPort(adapter,outcomeReader),id=>outcomeReader.receipt(id),id=>adapter.idleSignals(id),!args.threadId?projectHelperSignals(adapter):undefined,undefined,nativeEdge(adapter),adapter.settled));
  // Background counts and the tracker's activity time come from the rows this read's row pass already holds.
  // A failed signal read degrades to grouping without background work; it never fails the board read.
  const signals=adapter.statusSignalsMany?await toolStage('tasksBoard.signals',()=>adapter.statusSignalsMany!(threads.map(t=>t.id)).catch(()=>({} as Awaited<ReturnType<NonNullable<ServerAdapter['statusSignalsMany']>>>))):{};
  const entries=boardEntries(coordinatorId,threads.map(t=>{const b=signals[t.id]?.background;return {...t,parentId:t.parentThreadId,title:t.title??t.id,...(b?{backgroundCommands:b.commands,backgroundAgents:b.agents,backgroundActivityAt:b.since}:{})};}),{plans,errors},marks,helperProgress);
  const rows=entries.map(entry=>{
   const complete=entry.members.every(t=>plans[t.id]&&!errors[t.id]);
   const id=args.threadId??entry.thread.id;
   const {done,total}=rowProgress(entry.steps);
   return {title:entry.thread.title,role:roles[entry.thread.id]??null,progress:entry.progressKnown&&total>0?{done,total}:null,threadId:id,rowThreadId:entry.thread.id,group:complete?entry.group:null,label:complete?BOARD_LABELS[entry.group]:null,ownAttention:plans[id]?.ownAttention??null,signalThreadId:complete?entry.signal?.id??null:null,revision:complete?createHash('sha256').update(JSON.stringify(entry.members.map(t=>[t.id,t.status,t.archivedAt,marks[t.id],plans[t.id]!.revision,helperProgress[t.id],entry.liveMembers.includes(t)&&backgroundWorking(t)]))).digest('hex'):null};
  });
  const complete=Object.keys(errors).length===0;
  const counts=boardCounts(entries);
  const offset=Number(args.cursor??0);
  return {status:complete?'available':'partial',counts:complete&&!args.threadId?counts:null,observedAt:Date.now(),total:rows.length,rows:rows.slice(offset,offset+20),...(offset+20<rows.length?{cursor:String(offset+20)}:{})};
 }catch{return unavailable('board-read-failed');}
}

/** A board-only view: no runtime/routing diagnostics or repeated per-row field names. */
export function compactTasksBoard(read:TasksBoardRead){
 return {status:read.status,counts:read.counts,columns:['id','title','group','role','progress'],
  rows:read.rows?.map(r=>[r.rowThreadId,r.title,r.label,r.role,r.progress?`${r.progress.done}/${r.progress.total}`:null]),
  ...(read.total!==undefined?{total:read.total}:{}),...(read.cursor?{cursor:read.cursor}:{}),
  ...(read.observedAt!==undefined?{observedAt:read.observedAt}:{}),...(read.reason?{reason:read.reason}:{}),...(read.inspect?{inspect:read.inspect}:{})};
}
