// Bounded evidence shape and audit matching; no authority or SDK access.
import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ThreadMetadata} from '../types';
import {RpcRefusal} from './rpc-refusal';

const text=z.string().trim().min(1).max(400);
const digest=z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const href=z.string().min(1).max(2048).refine(v=>{
 if(v.startsWith('/')&&!v.includes('\0'))return true;
 try{const u=new URL(v);return (u.protocol==='https:'&&!u.username&&!u.password)||(u.protocol==='file:'&&!u.hostname&&u.pathname.startsWith('/'));}catch{return false;}
},'Use an absolute local or HTTPS report reference');
const receipt=z.object({name:z.enum(['unit','typecheck','build','e2e','upgrade']),status:z.literal('PASS'),subject:digest,command:text,href,previous:digest.optional(),candidate:digest.optional()}).strict();
export const verificationSchema=z.object({
 outcomeId:z.string().min(1).max(600),latestWorkTurn:text,revision:z.string().regex(/^[a-f0-9]{64}$/),
 subject:z.discriminatedUnion('kind',[z.object({kind:z.literal('git'),digest:z.string().regex(/^[a-f0-9]{40}$/)}).strict(),z.object({kind:z.literal('artifact'),digest:z.string().regex(/^[a-f0-9]{64}$/)}).strict()]),
 // `review` is optional (owner 2026-11-18): the coordinator may close on its own judgment; a supplied review is still validated.
 review:z.object({status:z.literal('PASS'),threadId:text,subject:digest,href}).strict().optional(),
 // Retired input: kept only so audits written while waivers existed still parse; close() refuses a new one.
 waiver:z.object({deviation:z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),taskClass:text}).strict().optional(),
 gates:z.object({class:z.enum(['logic','lifecycle','stored-data']),receipts:z.array(receipt).min(3).max(5)}).strict(),
 release:z.discriminatedUnion('required',[z.object({required:z.literal(false),reason:text}).strict(),z.object({required:z.literal(true),previous:digest,new:digest,rollback:digest,href}).strict()]),
}).strict().superRefine((p,c)=>{
 const bad=(message:string)=>c.addIssue({code:'custom',message});
 const required=['unit','typecheck','build',...(p.gates.class!=='logic'?['e2e']:[]),...(p.gates.class==='stored-data'?['upgrade']:[])];
 if(required.some(name=>!p.gates.receipts.some(r=>r.name===name)))bad('Missing required class gate');
 if(new Set(p.gates.receipts.map(r=>r.name)).size!==p.gates.receipts.length)bad('Duplicate gate');
 if(p.review&&p.review.subject!==p.subject.digest||p.gates.receipts.some(r=>r.subject!==p.subject.digest))bad('Review and gates must name the exact subject');
 const upgrade=p.gates.receipts.find(r=>r.name==='upgrade');
 if(upgrade&&(!upgrade.previous||upgrade.candidate!==p.subject.digest))bad('Upgrade requires the exact previous/candidate pair');
 if(p.release.required&&(p.release.new!==p.subject.digest||p.release.rollback!==p.release.previous))bad('Release must bind the subject and rollback');
 if(upgrade&&p.release.required&&upgrade.previous!==p.release.previous)bad('Upgrade and release must name the same previous build');
 if(Buffer.byteLength(JSON.stringify(p))>16000)bad('Verification exceeds 16000 bytes');
});
export type Verification=z.infer<typeof verificationSchema>;
export interface WorkBinding {outcomeId:string;latestWorkTurn:string;revision:string}
const memberSchema=z.object({id:text,state:z.enum(['pending','closed','skipped']),closedAt:z.number().optional(),reopenedAt:z.number().optional()}).strict();
export const auditSchema=z.object({version:z.literal(1),kind:z.literal('verified'),operationId:text,projectId:text,threadId:text,callerId:text,createdAt:z.number(),closedAt:z.number(),verification:verificationSchema,verifier:z.object({id:text,role:text.optional(),profileId:text.optional()}).strict().optional(),waiverStamp:digest.optional(),reopened:z.object({at:z.number(),by:z.literal('coordinator-recent'),callerId:text,reason:text}).strict().optional(),members:z.array(memberSchema).max(200),status:z.enum(['intent','partial','complete']),error:z.string().max(400).optional()}).strict();
/** How long after a verified close the coordinator may reopen alone (owner-approved default, 7 days). */
export const REOPEN_WINDOW_MS=7*24*3600*1000;
export type CloseAudit=z.infer<typeof auditSchema>;
export const auditKey=(projectId:string,operationId:string)=>`resolution-audit:${projectId}:${operationId}`;
export const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function refusal(message:string):never{throw new RpcRefusal('conflict',`Verified close refused: ${message}`);}
export async function activeVerifiedClose(get:(key:string)=>Promise<unknown>,projectId:string,id:string,meta:ThreadMetadata):Promise<string|undefined>{
 if(!meta.resolved||meta.closeReason!=='quiet'||!meta.verifiedCloseId||meta.closedAt===undefined)return;
 const read=auditSchema.safeParse(await get(auditKey(projectId,meta.verifiedCloseId)));
 if(!read.success)return;
 const a=read.data;
 if(a.projectId!==projectId||a.operationId!==meta.verifiedCloseId||a.closedAt!==meta.closedAt)return;
 // Intent survives a lost final audit write. The atomic metadata patch is the member receipt.
 if(a.members.some(m=>m.id===id&&(m.state==='closed'&&m.closedAt===meta.closedAt||m.state==='pending')))return a.operationId;
}

