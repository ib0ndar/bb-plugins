import type {ProjectThread} from '../types';
import {boardEntries} from '../tasks-board';
import type {HelperProgress} from './thread-row-model';
import type {CardView} from './direction-panel';
import type {ThreadPlansResult} from './thread-plans';
export interface CardStateResult {status:'loading'|'ready'|'error'|'unavailable';view?:CardView;refresh():Promise<void>}
/** Inline cards use the containing Tasks row, including descendant attention. */
export function boardCardView(coordinatorId:string,id:string,threads:readonly ProjectThread[],plans:Pick<ThreadPlansResult,'plans'|'errors'>,marks:Readonly<Record<string,boolean>>,helperProgress:HelperProgress={}):CardView|undefined {
 const entry=boardEntries(coordinatorId,threads,plans,marks,helperProgress).find(row=>row.members.some(member=>member.id===id));
 return entry?{dot:entry.group==='idle'?'ready':entry.group,wordKey:`rows.${entry.group}`}:undefined;
}
