// Derived display DTO. The port stays verbatim; all identity/turn decisions belong to 2a.
import {z} from 'zod';
import type {WorkOutcomePort,OutcomeView} from './work-outcome-port';
import {isProgress,OUTCOME_NEXT} from './outcome-next';
export const workOutcomeSchema=z.object({outcomeId:z.string(),threadId:z.string(),kind:z.enum(['result','failure','question','scope-change']),summary:z.string(),question:z.string().optional(),next:z.enum(OUTCOME_NEXT).optional(),createdAt:z.number()});
export const latestWorkSchema=z.object({latestWorkTurn:z.string().optional(),running:z.boolean(),state:z.enum(['outcome','ended-without-report','none']),outcome:workOutcomeSchema.optional(),hasAnyOutcome:z.boolean()});
export type TurnOutcome=z.infer<typeof latestWorkSchema>;
export async function readWorkOutcome(port:WorkOutcomePort,projectId:string,threadId:string):Promise<TurnOutcome> {
 const [latest,hasAnyOutcome]=await Promise.all([port.latestWorkOutcome(projectId,threadId),port.hasAnyOutcome(projectId,threadId)]);
 const ref=latest.outcome;
 const record=ref?await port.readOutcome(projectId,ref.outcomeId):undefined;
 const outcome=record?.threadId===threadId&&record.outcomeId===ref?.outcomeId&&record.kind===ref.kind?record:undefined;
 return {latestWorkTurn:latest.latestWorkTurn,running:latest.running,state:latest.state,hasAnyOutcome,...(outcome?{outcome:workOutcomeSchema.parse(outcome)}:{})};
}
/** The caveat the server writes before an automatic report taken from a thread's last message. Agents read it; the owner's board does not. */
export const AUTOMATIC_REPORT_PREFIX="Automatic report from the thread's last message (unverified, not a checked result, may not be this turn's output): ";
/** The summary as the owner reads it: without the automatic-report caveat. */
export function ownerSummary(summary:string|null|undefined):string|undefined {
 const text=summary?.startsWith(AUTOMATIC_REPORT_PREFIX)?summary.slice(AUTOMATIC_REPORT_PREFIX.length):summary;
 return text?.trim()||undefined;
}
/** The ended turn's own result or failure, progress included: the row's result line. */
export function reportedOutcome(id:string,read:TurnOutcome|undefined):OutcomeView|undefined {
 const o=read?.outcome;
 return read&&!read.running&&read.latestWorkTurn!==undefined&&read.state==='outcome'&&o?.threadId===id&&(o.kind==='result'||o.kind==='failure')?o:undefined;
}
/** A finished turn's result or failure; progress (`next` self or helper) is not finished. */
export function finishedOutcome(id:string,read:TurnOutcome|undefined):OutcomeView|undefined {
 const o=reportedOutcome(id,read);
 return o&&!isProgress(o)?o:undefined;
}
