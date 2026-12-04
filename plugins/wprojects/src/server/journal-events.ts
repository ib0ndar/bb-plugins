import type {ChildFailedEvent} from '../types';

interface Pending {ids:Set<string>;failures:ChildFailedEvent[]}

/** Terminal thread events (idle, failed, archived, deleted, `turn.failed`) drive journal recovery. The host
 * handler only records the event's facts here and schedules one coalesced pass per project; it never awaits
 * the pass. Facts recorded while a pass runs are taken by its next round, so none is lost to coalescing. */
export class JournalEvents {
 private pending=new Map<string,Pending>();
 private closed=false;
 constructor(
  private readonly run:(key:string,job:()=>Promise<void>)=>Promise<void>,
  private readonly pass:(projectId:string,threadIds:readonly string[],failures:readonly ChildFailedEvent[])=>Promise<void>,
  /** Project of an event that carries only a thread id (`turn.failed`); index-served. */
  private readonly project:(threadId:string)=>Promise<string|undefined>,
  private readonly log:(error:unknown)=>void,
 ){}
 /** Synchronous: records and schedules, then returns. */
 notify(threadId:string,projectId?:string,failure?:ChildFailedEvent):void{
  if(this.closed)return;
  const lane=projectId??'thread:'+threadId;
  let entry=this.pending.get(lane);if(!entry)this.pending.set(lane,entry={ids:new Set(),failures:[]});
  entry.ids.add(threadId);if(failure)entry.failures.push(failure);
  void this.run('journal:'+lane,()=>this.drain(lane,projectId)).catch(this.log);
 }
 private async drain(lane:string,projectId?:string){
  for(let entry=this.pending.get(lane);entry&&!this.closed;entry=this.pending.get(lane)){
   this.pending.delete(lane);
   const id=projectId??await this.project([...entry.ids][0]!);
   if(id)await this.pass(id,[...entry.ids],entry.failures);
  }
 }
 close(){this.closed=true;this.pending.clear();}
}
