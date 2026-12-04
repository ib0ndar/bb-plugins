import type {DirectionQueue,ItemStatus,QueueItem,QueuesView} from '../types';
import type {LatestWorkOutcome,OutcomeRef} from './work-outcome-port';
export interface QueueNode {resolved?:boolean;archived?:boolean}
export interface QueueFacts {work:LatestWorkOutcome;terminal?:OutcomeRef & {kind:'result'|'failure'};acceptanceRework?:boolean}
export function itemStatus(item:QueueItem,node:QueueNode|undefined,fact:QueueFacts|undefined):ItemStatus {
 if(item.cancelledAt!==undefined)return 'cancelled';
 if(!item.start)return item.refusal && item.refusal.scope!=='project'?'blocked':'queued';
 if(!item.start.executorThreadId)return 'starting';
 // Ordinary questions retain the latest terminal result (3a). Only a typed owner return
 // starting this exact work turn holds the old terminal's slot through rework without a new terminal.
 if(fact?.terminal && !fact.work.running && !fact.acceptanceRework)return fact.terminal.kind==='result'?'finished':'failed';
 if(!node || node.resolved || node.archived)return 'closed';
 return 'running';
}
export function projectQueues(queues:DirectionQueue[],limit:number,paused:boolean,nodes:ReadonlyMap<string,QueueNode>,facts:ReadonlyMap<string,QueueFacts>):QueuesView {
 let occupied=0;
 const views=queues.map(q=>{
  const counts:Record<ItemStatus,number>={cancelled:0,blocked:0,queued:0,starting:0,finished:0,failed:0,closed:0,running:0};
  const items=q.items.map(i=>{
   const id=i.start?.executorThreadId;const fact=id?facts.get(id):undefined;const status=itemStatus(i,id?nodes.get(id):undefined,fact);
   counts[status]++;if(status==='starting'||status==='running')occupied++;
   return {id:i.id,title:i.title,role:i.role,profile:i.profile,status,...(id?{executorThreadId:id}:{}),...(i.refusal?{refusal:i.refusal}:{}),...(i.start?.unconfirmed?{unconfirmed:true,unconfirmedDetail:i.start.unconfirmed}:{}),...(fact?.terminal?{outcome:{outcomeId:fact.terminal.outcomeId,kind:fact.terminal.kind,at:fact.terminal.createdAt}}:{})};
  });
  return {id:q.id,name:q.name,goal:q.goal,createdAt:q.createdAt,counts,items};
 });
 return {concurrency:{limit,occupied,free:Math.max(0,limit-occupied),paused},total:queues.length,truncated:queues.length>20,queues:views.sort((a,b)=>b.createdAt-a.createdAt).slice(0,20)};
}
/** A queue is closed when it has items, every item is terminal and every bound executor is resolved or archived (`close-and-sweep` D9). */
export function queueClosed(q:DirectionQueue,nodes:ReadonlyMap<string,QueueNode>,facts:ReadonlyMap<string,QueueFacts>):boolean {
 if(!q.items.length)return false;
 return q.items.every(i=>{const id=i.start?.executorThreadId,node=id?nodes.get(id):undefined;
  if(!['finished','failed','cancelled','closed'].includes(itemStatus(i,node,id?facts.get(id):undefined)))return false;
  return !node||!!node.resolved||!!node.archived;});
}
