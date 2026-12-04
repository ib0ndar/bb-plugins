/** Plain consumer DTOs, built from stock `pendingTodos` and pending interactions. No SDK or stored state. */
export type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'needs_input';
export type PlanOwnAttention = 'none' | 'needs_input' | 'failed';
export interface PlanStepView {id:string;text:string;status:PlanStepStatus;note?:string;actor?:string;interactionIds:readonly string[]}
export interface PlanSnapshotView {sourceSeq:number;updatedAt:number;planId?:string;staleSince?:number;items:readonly PlanStepView[]}
export interface ThreadPlanView {threadId:string;revision:number;current:PlanSnapshotView|null;previousPlans:readonly PlanSnapshotView[];historyTruncated:boolean;ownAttention:PlanOwnAttention;attentionInteractionIds:readonly string[];unboundInteractionIds:readonly string[]}
export interface ThreadPlansResult {status:'loading'|'ready'|'error'|'unavailable';requestedThreadIds:readonly string[];loadedThreadIds:readonly string[];plans:Readonly<Record<string,ThreadPlanView>>;errors:Readonly<Record<string,string>>;refresh(threadIds?:readonly string[]):Promise<void>}
interface PendingTodos {items:readonly {id:string;status:'pending'|'in_progress'|'completed';text:string}[];sourceSeq:number;updatedAt:number}
/** Stock keeps only the active turn's todos (null otherwise) and no plan history; a pending interaction is the thread's own question. */
export function todoPlanView(threadId:string,todos:PendingTodos|null,interactionIds:readonly string[]):ThreadPlanView{
 return {threadId,revision:todos?.sourceSeq??0,current:todos?{sourceSeq:todos.sourceSeq,updatedAt:todos.updatedAt,items:todos.items.map(({id,status,text})=>({id,status,text,interactionIds:[]}))}:null,
  previousPlans:[],historyTruncated:false,ownAttention:interactionIds.length?'needs_input':'none',attentionInteractionIds:[...interactionIds],unboundInteractionIds:[...interactionIds]};
}
export const unavailablePlans:ThreadPlansResult={status:'unavailable',requestedThreadIds:[],loadedThreadIds:[],plans:{},errors:{},refresh:async()=>{}};
/** Preorder is stable across status updates, and each identity occurs once. */
export function threadGraph<T extends {id:string;parentId:string|null}>(coordinatorId:string,threads:readonly T[]):T[]{
 const children=new Map<string,T[]>();const seen=new Set([coordinatorId]);
 for(const thread of threads){if(thread.parentId===null)continue;const list=children.get(thread.parentId)??[];list.push(thread);children.set(thread.parentId,list);}
 const result:T[]=[];const visit=(id:string)=>{for(const child of children.get(id)??[]){if(seen.has(child.id))continue;seen.add(child.id);result.push(child);visit(child.id);}};visit(coordinatorId);return result;
}
export function coveredPlans(ids:readonly string[],result:ThreadPlansResult,minimum:Readonly<Record<string,number>>={}):boolean{
 const expected=new Set(ids),requested=new Set(result.requestedThreadIds),loaded=new Set(result.loadedThreadIds);
 return result.status==='ready'&&expected.size===requested.size&&[...expected].every(id=>requested.has(id)&&loaded.has(id)&&!result.errors[id]&&result.plans[id]?.threadId===id&&Number.isSafeInteger(result.plans[id].revision)&&result.plans[id].revision>=0&&result.plans[id].revision>=(minimum[id]??0));
}
/** Native refresh keeps the last DTO but temporarily removes its loaded marker.
 * Reuse those records for display only; Next still requires fresh coveredPlans. */
export function displayPlans(ids:readonly string[],result:ThreadPlansResult):ThreadPlansResult{
 if(result.status!=='loading')return result;
 const display={...result,status:'ready' as const,loadedThreadIds:ids};
 return coveredPlans(ids,display)?display:result;
}
