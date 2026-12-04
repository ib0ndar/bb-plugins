// Coordination fields keep their meaning; explicit Tasks reads use the shared UI projection.
import {z} from 'zod';

export const readStatusFields = {
  readSemantics:z.object({scope:z.literal('coordination'),fields:z.array(z.string()),message:z.string()}),
  tasksBoard:z.object({status:z.enum(['available','partial','unavailable']),counts:z.record(z.enum(['needsYou','failed','unread','working','waiting','idle','resolved']),z.number()).nullable(),reason:z.string().optional(),inspect:z.string().optional(),observedAt:z.number().optional(),total:z.number().optional(),cursor:z.string().optional(),rows:z.array(z.object({title:z.string().optional(),role:z.string().nullable().optional(),progress:z.object({done:z.number(),total:z.number()}).nullable().optional(),threadId:z.string(),rowThreadId:z.string(),group:z.enum(['needsYou','failed','unread','working','waiting','idle','resolved']).nullable(),label:z.string().nullable(),ownAttention:z.enum(['none','needs_input','failed']).nullable(),signalThreadId:z.string().nullable(),revision:z.string().nullable()})).optional()}),
};
export type ReadStatus = z.infer<z.ZodObject<typeof readStatusFields>>;

const coordinationFields = {
  state:['rows','agents','attentionCount','outcomes.taskStatus','outcomes.nextActor'],
  report:['derived','outcome.taskStatus','outcome.nextActor'],
  sweep:['sections.failed','sections.pendingVerification','sections.quietSoon','sections.autoClosed','sections.closedByPlugin','sections.endedWithoutReport','sections.openQuestions','sections.queues'],
} as const;

export function readStatus(read:keyof typeof coordinationFields):ReadStatus {
  return {
    readSemantics:{scope:'coordination',fields:[...coordinationFields[read]],message:(read==='state'?'Needs-you counts equal question-kind targets in waiting, including canonical nonblocking questions; failure targets remain in waiting; agents retain their own execution disposition. ':'')+'These fields describe coordination, routing and custody, not visible Tasks board groups. A ready task or zero coordination failures does not mean the board has no Failed rows.'},
    tasksBoard:{status:'unavailable',counts:null,reason:'tasks-board-not-read-in-this-view',inspect:'The Tasks board is not read in this coordination view. Use wprojects_report for a thread or wprojects_sweep section tasksBoard for grouped rows/counts. Own attention is the thread\'s pending interactions (`bb thread interactions list <threadId> --json`); coordination fields are not board groups.'},
  };
}
