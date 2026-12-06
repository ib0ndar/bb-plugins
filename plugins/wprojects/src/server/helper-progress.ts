import type {IdleSignals,ServerAdapter} from '../types';
import type {HelperProgress} from '../app/thread-row-model';
import type {WorkOutcomePort} from './work-outcome-port';
import type {OutcomeReceipt} from './outcomes';
import {finishedOutcome,readWorkOutcome} from './work-outcome-view';
import {readBatches,turnEventLoop} from './read-batches';
import type {HelperMark,SettledReads} from './settled-reads';

/** The full-project display proof includes service queue rows; report subtrees keep per-thread reads. */
export function projectHelperSignals(adapter:ServerAdapter){
 return adapter.idleSignalsMany?(ids:string[])=>adapter.idleSignalsMany!(ids,'workspace'):undefined;
}

export const NATIVE_EDGE_TTL_MS=10*60_000,NATIVE_EDGE_MAX=4096;
/** The board's view of `usesNativeChildNotice` (the one edge predicate outcome delivery uses), kept per thread for a bounded
 * time: an edge leaves `auto` only when core marks it stuck. A failed read is not kept. */
export function nativeEdgeReader(read:(id:string)=>Promise<boolean>,now:()=>number=Date.now){
 const kept=new Map<string,{at:number;native:boolean}>();
 return async(id:string)=>{
  const hit=kept.get(id);if(hit&&now()-hit.at<=NATIVE_EDGE_TTL_MS)return hit.native;
  const native=await read(id);kept.delete(id);kept.set(id,{at:now(),native});
  if(kept.size>NATIVE_EDGE_MAX)kept.delete(kept.keys().next().value!);
  return native;
 };
}
const edges=new WeakMap<ServerAdapter,(id:string)=>Promise<boolean>>();
/** Process-wide memo per adapter; absent without the port (no native edges). */
export function nativeEdge(adapter:ServerAdapter){
 if(!adapter.usesNativeChildNotice)return undefined;
 let read=edges.get(adapter);if(!read)edges.set(adapter,read=nativeEdgeReader(async id=>!!await adapter.usesNativeChildNotice!(id)));
 return read;
}

type HelperThread={id:string;parentThreadId:string|null;status:string;archivedAt?:number|null;updatedAt?:number};
/** The row facts an archived helper's kept mark stands for (README § Settled reads, helper marks), and its signal source:
 * the project batch includes workspace queue rows, a per-thread read does not. */
const helperFingerprint=(t:HelperThread,batched:boolean)=>JSON.stringify([t.archivedAt,t.updatedAt??null,t.status,batched]);

/** Read-only, transient presentation facts. Missing delivery/work facts never close a helper on a plugin edge.
 * On the native child-notice edge the host's notice is the delivery: an ended turn closes it (README intro, "Task progress uses …").
 * `marks`: archived helpers take their kept mark instead of re-reading their facts. */
export async function readHelperProgress(projectId:string,coordinatorId:string,threads:readonly HelperThread[],port:WorkOutcomePort|undefined,receipt:(id:string)=>Promise<OutcomeReceipt|undefined>,signals:(id:string)=>Promise<IdleSignals>,signalsMany?:(ids:string[])=>Promise<Record<string,IdleSignals>>,scope:<T>(thread:{archivedAt?:number|null},job:()=>Promise<T>)=>Promise<T>=(_thread,job)=>job(),native?:(id:string)=>Promise<boolean>,marks?:Pick<SettledReads,'helperMark'|'keptHelperMark'>):Promise<HelperProgress>{
 const result:Record<string,'result'|'failure'>={};if(!port)return result;
 const candidates=threads.filter(t=>t.parentThreadId!==null&&t.parentThreadId!==coordinatorId&&t.status==='idle');
 const kept=(t:HelperThread)=>marks&&t.archivedAt!=null;
 // The shared signals batch covers only helpers that read their facts.
 const reading=candidates.filter(t=>!kept(t)||!marks!.keptHelperMark(t.id,helperFingerprint(t,!!signalsMany)));
 const readingIds=new Set(reading.map(t=>t.id));
 let batch:Promise<Record<string,IdleSignals>>|undefined;
 /** The helper's mark; undefined when a fact is unreadable. */
 const read=async(t:HelperThread):Promise<HelperMark|null|undefined>=>{
  try{
   // Only this thread's KV facts (work outcome, receipt) are scoped; the shared signals batch stays fresh.
   const work=await scope(t,()=>readWorkOutcome(port,projectId,t.id)),outcome=finishedOutcome(t.id,work);
   // A helper whose kept mark went between the filter and its turn is not in the batch: it reads its own signals.
   const idleFacts=()=>signalsMany&&readingIds.has(t.id)?(batch??=signalsMany(reading.map(t=>t.id))).then(rows=>rows[t.id]??{pending:false,busy:true}):signals(t.id);
   const quiet=(idle:IdleSignals)=>idle.pending===false&&idle.busy===false&&idle.queuedWork==='none'&&!idle.backgroundRunning;
   if(!outcome){
    // Native edge only: a leaf's final message reached its direction as the host's notice. Archived rows are closed already.
    return native&&t.archivedAt==null&&!work.running&&work.state==='ended-without-report'&&await native(t.id)&&quiet(await idleFacts())?'result':null;
   }
   const [delivery,idle]=await Promise.all([scope(t,()=>receipt(outcome.outcomeId)),idleFacts()]);
   const delivered=delivery?.state==='accepted'||delivery?.state==='terminal-obsolete'&&delivery.reason==='native-child-notice';
   return delivered&&quiet(idle)?outcome.kind as HelperMark:null;
  }catch{return undefined;/* Unknown facts retain the native plan projection. */}
 };
 // Turn the event loop between batches: the per-helper reads are synchronous KV inside the bb server, and a large board
 // (~1300 archived helpers) held the loop for 5-18 s per read without a turn (daily stalls, 2026-12-05; see turnEventLoop).
 // An archived helper's result is kept between reads (`marks`), so only a cold read or an owner refresh walks them all.
 await readBatches(candidates,async t=>{
  const mark=kept(t)?await marks!.helperMark(t.id,helperFingerprint(t,!!signalsMany),()=>read(t)):await read(t);
  if(mark)result[t.id]=mark;
 },8,turnEventLoop);
 return result;
}
