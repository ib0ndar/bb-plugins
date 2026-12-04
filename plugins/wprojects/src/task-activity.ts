import {RUNNING_CHILD_STATUSES,type ThreadStatus} from './types';
export interface TaskMember {id:string;parentId:string|null;status:ThreadStatus;archivedAt?:number|null}
/** A task is a direct coordinator child; its descendants are work inside that task.
 * Closed branches cannot contribute activity. Shared by Board and admission. */
export function taskActivity<T extends TaskMember>(coordinatorId:string,threads:readonly T[],marks:Readonly<Record<string,boolean>>={}) {
 const children=new Map<string,T[]>();
 for(const thread of threads)if(thread.parentId){const list=children.get(thread.parentId)??[];list.push(thread);children.set(thread.parentId,list);}
 const closed=(t:T)=>t.archivedAt!=null||marks[t.id]===true;
 return (children.get(coordinatorId)??[]).map(thread=>{
  const members:T[]=[],live:T[]=[];const seen=new Set<string>();
  const visit=(t:T,open:boolean)=>{if(seen.has(t.id))return;seen.add(t.id);members.push(t);open=open&&!closed(t);if(open)live.push(t);for(const child of children.get(t.id)??[])visit(child,open);};
  visit(thread,true);
  const running=live.some(t=>t.status!=='pending'&&RUNNING_CHILD_STATUSES.includes(t.status));
  const waiting=live.some(t=>t.status==='pending');
  return {thread,members,live,running,waiting,occupied:running||waiting};
 });
}
