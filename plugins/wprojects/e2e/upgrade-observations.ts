import {emptyPageRewrite,restartAdvance,type CursorObservation} from './upgrade-service-cursor.ts';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import { recordCheck } from './upgrade-receipt.ts';
type Receipt = Parameters<typeof recordCheck>[0];
type Status = Parameters<typeof recordCheck>[2];
export const sidebarBugReference = 'docs/roadmap.md#daily-stability (shell-bugfix-threads-pin; CHATS project filter and OTHER THREADS descendants)';
export function observation(receipt: Receipt, name: string, status: Status, detail = '') {
  const before=receipt.checks[name];
  if(before?.status==='fail') return;
  if(status==='known-host-note')throw Error('Use the phase-checked cold reload note recorder');
  if(status==='pass'&&before?.status==='known-host-note')return;
  if(status==='pass'&&before?.status==='missing'&&before.detail!=='Not checked') return;
  recordCheck(receipt,name,status,detail);
}
/** Only the two owner-documented sidebar deviations are excepted; arbitrary extras fail. */
export function sidebarMembership(actual: string[], activeRoots: string[], foreignRoots: string[], descendants: string[], optionalActive: string[] = [], coordinatorIds: string[] = []) {
  assert.equal(new Set(actual).size,actual.length,'Duplicate Chats rows');
  for(const id of coordinatorIds)assert(!actual.includes(id),`Coordinator leaked into Chats: ${id}`);
  for(const title of activeRoots) assert(actual.includes(title),`Missing root chat: ${title}`);
  for(const title of descendants) assert(!actual.includes(title),`Descendant leaked into Chats: ${title}`);
  const extras=actual.filter(title=>!activeRoots.includes(title)&&!optionalActive.includes(title));
  for(const title of extras) assert(foreignRoots.includes(title),`Unknown root chat: ${title}`);
  return extras.length ? [{status:'known-bug',reference:sidebarBugReference,detail:`CHATS contains foreign project root ids: ${extras.join(', ')}`}]:[];
}

/** Accept complete legacy badges and canonical task labels; partial "shown" counts refuse. */
export function needsYouCount(text: string): number {
 const value=text.trim();
 const legacy=/^(?:.+ · )?(\d+)$/u.exec(value);
 const canonical=/^(\d+) (task|tasks)$/u.exec(value);
 const count=Number(legacy?.[1]??canonical?.[1]??NaN);
 assert(Number.isSafeInteger(count),'Needs you count unavailable');
 if(canonical)assert.equal(canonical[2],count===1?'task':'tasks','Needs you count label malformed');
 return count;
}

/** `expected` is the server aggregate; `pending` is the floor, since every pending interaction must be counted. */
export function needsYouObservation(receipt: Receipt, actual: number|undefined, expected: number, locatorError?: unknown, pending = 0) {
 if(locatorError!==undefined||actual===undefined)observation(receipt,'needs-you','missing',String(locatorError??'Count locator returned no value'));
 else if(expected<pending)observation(receipt,'needs-you','fail',`Needs you aggregate ${expected} below pending interactions ${pending}`);
 else observation(receipt,'needs-you',actual===expected?'pass':'fail',`Needs you actual=${actual}, expected=${expected}`);
}

export interface PluginKvRow {key:string;value:string;updated_at?:number}
interface KvChangeContext {key:string;before:ReadonlyMap<string,PluginKvRow>;after:ReadonlyMap<string,PluginKvRow>;providerRestart?:ProviderRestartWitness}
export interface MutableKvPrefix {prefix:string;reason:string;readable:(value:unknown)=>boolean;changeAllowed?:(before:unknown,after:unknown,ctx?:KvChangeContext)=>boolean}
// Snapshot of ab2cf2e7's CompletionEvents cursorSchema; tests also exercise that
// unchanged reader. A pending turn's cold-reload retry advances this native cursor
// even on baseline -> baseline (baseline-cursor-ab2cf2e/proof.json).
const previousCompletionCursor=z.object({seq:z.number(),since:z.number(),items:z.array(z.string()),epoch:z.number(),expectedClear:z.object({epoch:z.number(),afterSeq:z.number()}).optional()});
// D123: snapshot the persisted journal shape; unknown fields stay immutable.
const outcomeKind=z.enum(['work','owner','wake','internal','reminder']);
const outcomeRequest=z.object({kind:outcomeKind,seq:z.number().int().nonnegative(),logicalTurn:z.string().optional(),originRequestId:z.string().optional()}).strict();
const outcomeTurn=outcomeRequest.extend({id:z.string(),running:z.boolean(),endedAt:z.number().optional(),requestId:z.string().optional()}).strict();
const ownerEpisode=z.object({requestId:z.string(),seq:z.number().int().nonnegative(),turnId:z.string().optional(),closed:z.boolean()}).strict();
const outcomeJournal=z.object({seq:z.number().int().nonnegative(),requests:z.record(z.string(),outcomeRequest),turns:z.array(outcomeTurn),ownerEpisode:ownerEpisode.optional(),active:outcomeTurn.optional(),latest:outcomeTurn.optional(),latestWork:outcomeTurn.optional(),queuedOwner:z.boolean().optional(),
 // Display stamp of an idle row (plugin HostJournal.rowAt); authority replay drops it.
 rowAt:z.number().int().nonnegative().optional()}).strict();
/** The snapshot's shapes; a type test keeps them covering every field of the plugin's HostJournal. */
export type OutcomeJournalShape=z.infer<typeof outcomeJournal>;
export type OutcomeTurnShape=z.infer<typeof outcomeTurn>;
export type OutcomeRequestShape=z.infer<typeof outcomeRequest>;
const outcomeActivity=z.object({updatedAt:z.number(),status:z.string()}).strict();
const providerRestartSchema=z.object({phase:z.literal('after'),threadId:z.string().regex(/^thr_[a-zA-Z0-9]+$/),turnId:z.string().min(1),interactionId:z.string().regex(/^pint_[a-zA-Z0-9]+$/),startedAt:z.number().int().nonnegative(),interruptedAt:z.number().int().nonnegative(),observedAt:z.number().int().nonnegative()}).strict();
export type ProviderRestartWitness=z.infer<typeof providerRestartSchema>;
function outcomeProgress(before:unknown,after:unknown):boolean {
 const old=outcomeJournal.parse(before),next=outcomeJournal.parse(after);
 if(next.seq<=old.seq||old.queuedOwner!==next.queuedOwner||next.turns.length<old.turns.length)return false;
 for(const [id,r] of Object.entries(old.requests))if(!isDeepStrictEqual(r,next.requests[id]))return false;
 for(const [id,r] of Object.entries(next.requests))if(!(id in old.requests)&&(r.seq<=old.seq||r.seq>next.seq))return false;
 for(let i=0;i<old.turns.length;i++){
  const a=old.turns[i]!,b=next.turns[i]!;
  if(isDeepStrictEqual(a,b))continue;
  const {running:_,endedAt:__,...oldFields}=a,{running:___,endedAt:____,...newFields}=b;
  if(!a.running||b.running||a.endedAt!==undefined||b.endedAt===undefined||!isDeepStrictEqual(oldFields,newFields))return false;
 }
 if(new Set(next.turns.map(t=>t.id)).size!==next.turns.length)return false;
 for(const t of next.turns.slice(old.turns.length))if(t.seq<=old.seq||t.seq>next.seq)return false;
 // Projections may follow settled/appended turns, but cannot invent new content.
 for(const key of ['active','latest','latestWork'] as const){
  const turn=next[key];
  if(turn&&!next.turns.some(t=>isDeepStrictEqual(t,turn)))return false;
 }
 if(!isDeepStrictEqual(next.active,[...next.turns].reverse().find(t=>t.running))||
    !isDeepStrictEqual(next.latest,next.turns.at(-1))||
    !isDeepStrictEqual(next.latestWork,[...next.turns].reverse().find(t=>t.kind==='owner'||t.kind==='work')))return false;
 if(!isDeepStrictEqual(old.ownerEpisode,next.ownerEpisode)){
  const a=old.ownerEpisode,b=next.ownerEpisode;
  if(!b)return false;
  if(a?.requestId===b.requestId){
   if(a.closed||!b.closed||!isDeepStrictEqual({...a,closed:true},b))return false;
  }else if(b.seq<=old.seq||next.requests[b.requestId]?.kind!=='owner'||next.requests[b.requestId]?.seq!==b.seq)return false;
 }
 return true;
}
/** Status changes require the native journal; error also requires this phase's interrupted provider question. */
function settledActivity(old:z.infer<typeof outcomeActivity>,next:z.infer<typeof outcomeActivity>,ctx?:KvChangeContext):boolean {
 const prefix='route-outcome-observed:activity/';
 if(!ctx?.key.startsWith(prefix))return false;
 const id=ctx.key.slice(prefix.length);if(!id)return false;
 const key='route-outcome-observed:host/'+id,before=ctx.before.get(key),after=ctx.after.get(key);
 if(!before||!after||before.value===after.value)return false;
 let previous,current;
 try{previous=outcomeJournal.safeParse(JSON.parse(before.value));current=outcomeJournal.safeParse(JSON.parse(after.value));}catch{return false;}
 if(!previous.success||!current.success||!outcomeProgress(previous.data,current.data))return false;
 const a=previous.data,b=current.data;
 const running=a.turns.flatMap((turn,i)=>turn.running?[i]:[]);
 if(!running.length||b.active!==undefined)return false;
 if(b.turns.some(turn=>turn.running||turn.endedAt===undefined))return false;
 // A settled status follows its turn end, except the error of an interrupted question, which the witness bounds below.
 const witnessed=next.status==='error'&&running.length===1?running[0]:undefined;
 if(b.turns.some((turn,i)=>i!==witnessed&&turn.endedAt!>next.updatedAt))return false;
 if(next.status==='error'){
  const parsed=providerRestartSchema.safeParse(ctx.providerRestart);if(!parsed.success)return false;
  const w=parsed.data;
  // The host writes the turn end, the status change and its interrupted event within one restart, in no fixed
  // millisecond order (measured: end = interrupted < status; and status < end < interrupted). All three must
  // fall inside this phase's restart window, for the interrupted question's own thread and turn.
  const inWindow=(at:number|undefined)=>at!==undefined&&w.startedAt<=at&&at<=w.observedAt;
  if(w.threadId!==id||old.updatedAt>w.startedAt||!inWindow(w.interruptedAt)||!inWindow(next.updatedAt)||running.length!==1)return false;
  const i=running[0]!;
  if(a.turns[i]!.id!==w.turnId||!inWindow(b.turns[i]!.endedAt))return false;
 }
 return running.every(i=>b.turns[i]!.endedAt!>=old.updatedAt);
}
const outcomeProgressReason='Native outcome journal progress of a live child across cold reload';
export const DIRECTION_QUEUE_MUTABLE_PREFIXES:readonly MutableKvPrefix[]=[{
 prefix:'route-event:',reason:'Native completion journal progress during pending-turn restart; reproduced on unchanged ab2cf2e7',
 readable:value=>previousCompletionCursor.safeParse(value).success,
 changeAllowed:(before,after)=>{
  const {seq:oldSeq,...oldFields}=before as z.infer<typeof previousCompletionCursor>;
  const {seq:newSeq,...newFields}=after as z.infer<typeof previousCompletionCursor>;
  return newSeq>oldSeq&&isDeepStrictEqual(oldFields,newFields);
 },
},{
 prefix:'route-outcome-observed:host/',reason:outcomeProgressReason,
 readable:value=>outcomeJournal.safeParse(value).success,changeAllowed:outcomeProgress,
},{
 prefix:'route-outcome-observed:activity/',reason:outcomeProgressReason,
 readable:value=>outcomeActivity.safeParse(value).success,
 changeAllowed:(before,after,ctx)=>{
  const old=outcomeActivity.parse(before),next=outcomeActivity.parse(after);
  if(next.updatedAt<=old.updatedAt)return false;
  return next.status===old.status||(old.status==='active'&&['idle','error'].includes(next.status)&&settledActivity(old,next,ctx));
 },
}];
/** Returns one line per cursor row a measured rule admitted, so no rule accepts a change silently. */
export function comparePluginKv(before:PluginKvRow[],after:PluginKvRow[],mutable:readonly MutableKvPrefix[]=DIRECTION_QUEUE_MUTABLE_PREFIXES,cursors?:CursorObservation,providerRestart?:ProviderRestartWitness):string[]{
 const previous=new Map(before.map(r=>[r.key,r])),current=new Map(after.map(r=>[r.key,r])),admitted:string[]=[];
 for(const row of [...before,...after])assert(!/^dq(?:-|:)/.test(row.key),`Queue row before first tool call: ${row.key}`);
 for(const old of before){
  const row=current.get(old.key);assert(row,`Removed KV row: ${old.key}`);
  if(row.value===old.value&&row.updated_at===old.updated_at)continue;
  const cursorRule=emptyPageRewrite(old,row,cursors)?'rewritten on an empty page':restartAdvance(old,row,cursors,providerRestart)?'advanced across the provider restart':'';
  if(cursorRule){admitted.push(`Cursor ${cursorRule}: ${old.key} ${old.value} -> ${row.value}`);continue;}
  const rule=mutable.find(p=>old.key.startsWith(p.prefix));
  assert(rule&&rule.reason,`Changed immutable KV row: ${old.key}`);
  let oldValue:unknown,newValue:unknown;
  try{oldValue=JSON.parse(old.value);newValue=JSON.parse(row.value);}catch{assert.fail(`Unreadable mutable KV row: ${old.key}`);}
  assert(rule.readable(oldValue)&&rule.readable(newValue),`Previous reader cannot read mutable KV row: ${old.key}`);
  assert(!rule.changeAllowed||rule.changeAllowed(oldValue,newValue,{key:old.key,before:previous,after:current,providerRestart}),`Unmeasured mutable KV change: ${old.key}`);
 }
 return admitted;
}
/** close-and-sweep adds only `close-sweep:<projectId>` state rows; the lab-only `close-config` knob never appears on upgraded data. */
export function closeSweepRows(after:PluginKvRow[]){
 assert(!after.some(r=>r.key==='close-config'),'Lab-only close-config row on upgraded data');
 for(const row of after.filter(r=>r.key.startsWith('close-sweep:'))){
  let state:any;try{state=JSON.parse(row.value);}catch{assert.fail(`Unreadable close-sweep row: ${row.key}`);}
  for(const field of ['startedAt','lastAt','lastDeliveredAt'])assert(Number.isFinite(state?.[field]),`close-sweep row lacks ${field}: ${row.key}`);
 }
}
/** Thread metadata of the plugin, as stored (`thread_plugin_metadata`). */
export type ThreadMetaRow={thread_id:string;metadata_json:string};
/** Keys close-and-sweep adds to thread metadata; everything else must survive an upgrade untouched. */
export const CLOSE_SWEEP_META_KEYS:readonly string[]=['closeReason','closedAt','reopenedAt'];
export function compareThreadMetadata(before:ThreadMetaRow[],after:ThreadMetaRow[],added:readonly string[]=CLOSE_SWEEP_META_KEYS){
 const current=new Map(after.map(r=>[r.thread_id,r]));
 const strip=(row:ThreadMetaRow)=>{let m:Record<string,unknown>;try{m=JSON.parse(row.metadata_json);}catch{assert.fail(`Unreadable thread metadata: ${row.thread_id}`);}
  return Object.fromEntries(Object.entries(m).filter(([k])=>!added.includes(k)));};
 for(const old of before){
  const row=current.get(old.thread_id);assert(row,`Removed thread metadata: ${old.thread_id}`);
  assert.deepStrictEqual(strip(row),strip(old),`Changed thread metadata: ${old.thread_id}`);
  const previous=JSON.parse(old.metadata_json),next=JSON.parse(row.metadata_json);
  for(const key of added)if(key in previous)assert.deepStrictEqual(next[key],previous[key],`Changed close metadata: ${old.thread_id} (${key})`);
 }
}
