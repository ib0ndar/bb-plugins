import {type ProjectThread} from './types';
import {taskActivity} from './task-activity';
import {hasFreshBackgroundWork} from './background-activity';
import {type ThreadPlansResult} from './app/thread-plans';
import {rowSteps,type HelperProgress} from './app/thread-row-model';
export type BoardGroup='needsYou'|'failed'|'unread'|'working'|'idle'|'waiting'|'resolved';
export type BoardThread=Pick<ProjectThread,'id'|'parentId'|'title'|'status'|'archivedAt'>&Partial<Pick<ProjectThread,'backgroundCommands'|'backgroundAgents'|'backgroundActivityAt'|'updatedAt'>>&{isUnread?:boolean};
/** An idle member's fresh background work, by the shared policy of the other surfaces. Absent counts are no work. */
export const backgroundWorking=(t:BoardThread):boolean=>t.status==='idle'&&hasFreshBackgroundWork({backgroundCommands:t.backgroundCommands??0,backgroundAgents:t.backgroundAgents,updatedAt:t.updatedAt??0,backgroundActivityAt:t.backgroundActivityAt});
export const BOARD_LABELS:Record<BoardGroup,string>={needsYou:'Needs you',failed:'Failed',unread:'Unread',working:'Working',waiting:'Waiting',idle:'Idle',resolved:'Resolved'};
/** Exact Tasks row projection shared by React and server reads. */
export function boardEntries<T extends BoardThread>(coordinatorId:string,threads:readonly T[],plans:Pick<ThreadPlansResult,'plans'|'errors'>,marks:Readonly<Record<string,boolean>>,helperProgress:HelperProgress={}){
 const closed=(thread:T)=>thread.archivedAt!=null||marks[thread.id]===true;
 // Coverage gates Next, not facts already known for a member.
 const own=(id:string)=>plans.plans[id]?.ownAttention;
 return taskActivity(coordinatorId,threads,marks).map(({thread,members,live,running:executing,waiting})=>{
  // Board-only: admission keeps taskActivity's running/occupied contract.
  const running=executing||live.some(backgroundWorking);
  const steps=rowSteps(members,plans.plans,marks,helperProgress,thread.id);
  const progressKnown=members.every(m=>plans.plans[m.id]?.threadId===m.id&&!plans.errors[m.id]);
  const asking=members.find(m=>(m.id===thread.id||!closed(m))&&(own(m.id)==='needs_input'||steps.some(s=>s.threadId===m.id&&s.status==='needs_input')));
  const failed=!closed(thread)&&(own(thread.id)==='failed'||thread.status==='error'||steps.some(s=>!s.helper&&s.status==='failed'))?thread:undefined;
  const failedHelpers=members.filter(m=>m.id!==thread.id&&steps.some(s=>s.threadId===m.id&&s.helper&&s.status==='failed'));
  const group:BoardGroup=asking?'needsYou':closed(thread)?'resolved':failed?'failed':running?'working':thread.isUnread?'unread':waiting?'waiting':'idle';
  return {thread,members,liveMembers:live,signal:asking??failed,failedHelpers,group,steps,progressKnown};
 });
}

export function boardCounts(entries:readonly {group:BoardGroup}[]):Record<BoardGroup,number>{
 const counts:Record<BoardGroup,number>={needsYou:0,failed:0,unread:0,working:0,waiting:0,idle:0,resolved:0};
 for(const entry of entries)counts[entry.group]++;
 return counts;
}
