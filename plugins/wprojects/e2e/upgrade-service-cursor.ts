import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import type {PluginKvRow} from './upgrade-observations.ts';
const prefix='service-turn/v1/cursor/';
// Stricter subset of 9c's reader: unknown fields cannot silently disappear.
const cursor=z.object({seq:z.number().int().nonnegative().safe(),requestId:z.string().min(1).optional()}).strict();
const event=z.object({threadId:z.string(),seq:z.number().int().positive().safe(),type:z.enum(['client/turn/requested','turn/completed','system/thread/interrupted']),createdAt:z.number().int().nonnegative().safe(),requestId:z.string().min(1).optional()}).strict();
export interface CursorObservation {
 window:{start:number;end:number};
 cursors:Array<{key:string;threadId:string;row:PluginKvRow;selectedCount:number;events:z.infer<typeof event>[]} >;
}
// Only this process's complete collector reads confer credit. Serialized receipts
// are diagnostics, never a caller-supplied permission to relax custody.
const collected=new WeakMap<CursorObservation,string>();
/** Caller owns a read transaction and the verified isolated-lab database. */
export function collectCursorObservation(db:DatabaseSync,rows:PluginKvRow[],start:number,verifyProject:(id:string)=>void):CursorObservation {
 const cursors:CursorObservation['cursors']=[];
 for(const row of rows.filter(r=>r.key.startsWith(prefix))){
  const threadId=row.key.slice(prefix.length);
  if(!/^thr_[a-zA-Z0-9]+$/.test(threadId))continue;
  const thread=db.prepare('SELECT project_id FROM threads WHERE id=?').get(threadId) as {project_id:string}|undefined;
  const meta=db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE thread_id=? AND plugin_id='wprojects'").get(threadId) as {metadata_json:string}|undefined;
  if(!thread||!meta)continue;
  const metadata=JSON.parse(meta.metadata_json);
  if(metadata.projectChild!==true&&metadata.coordinator!==true)continue;
  verifyProject(thread.project_id);
  const types="('client/turn/requested','turn/completed','system/thread/interrupted')";
  const count=db.prepare(`SELECT count(*) AS n FROM events WHERE thread_id=? AND type IN ${types}`).get(threadId) as {n:number};
  // No paging/limit/time filter: include even future or out-of-window advancing
  // events, rather than turning a partial read into an empty-page assertion.
  const events=db.prepare(`SELECT thread_id,sequence,type,data,created_at FROM events WHERE thread_id=? AND type IN ${types} ORDER BY sequence`).all(threadId).map(r=>{
   const data=JSON.parse(String(r.data));
   return event.parse({threadId:r.thread_id,seq:r.sequence,type:r.type,createdAt:r.created_at,...(r.type==='client/turn/requested'?{requestId:data.requestId}:{})});
  });
  cursors.push({key:row.key,threadId,row:{...row},selectedCount:count.n,events});
 }
 const observation={window:{start,end:Date.now()},cursors};
 collected.set(observation,JSON.stringify(observation));
 return observation;
}
export function emptyPageRewrite(old:PluginKvRow,next:PluginKvRow,proof?:CursorObservation):boolean {
 if(!proof||collected.get(proof)!==JSON.stringify(proof)||!old.key.startsWith(prefix)||old.key!==next.key||old.value!==next.value)return false;
 let parsed;try{parsed=cursor.safeParse(JSON.parse(old.value));}catch{return false;}
 if(!parsed.success)return false;
 const {seq,requestId}=parsed.data,{start,end}=proof.window,a=old.updated_at,b=next.updated_at;
 if(![start,end,a,b].every(n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0)||a===undefined||b===undefined||start<a||end<start||b<=a||b<start||b>end)return false;
 const witnesses=proof.cursors.filter(p=>p.key===old.key);
 if(witnesses.length!==1)return false;
 const witness=witnesses[0]!;
 if(witness.threadId!==old.key.slice(prefix.length)||(witness.row.key!==next.key||witness.row.value!==next.value||witness.row.updated_at!==next.updated_at)||witness.selectedCount!==witness.events.length)return false;
 let lastSeq=0,lastRequest:string|undefined;
 for(const e of witness.events){
  if(e.threadId!==witness.threadId||e.seq<=lastSeq||e.seq>seq||e.createdAt>a)return false;
  lastSeq=e.seq;
  if(e.type==='client/turn/requested'){
   if(!e.requestId)return false;
   lastRequest=e.requestId;
  }
 }
 return lastSeq===seq&&lastRequest===requestId;
}
/** The harness's own provider restart (its witness) interrupts a running service turn; recovery then moves that turn's
 * cursor to the interruption. Measured only when the advance consumes exactly the restart's events: same request, no new
 * request in the range, the range ends at the restart's interruption, and the row was written after it in this phase. */
export function restartAdvance(old:PluginKvRow,next:PluginKvRow,proof?:CursorObservation,restart?:{threadId:string;startedAt:number;interruptedAt:number}):boolean {
 if(!proof||!restart||collected.get(proof)!==JSON.stringify(proof)||!old.key.startsWith(prefix)||old.key!==next.key)return false;
 const thread=old.key.slice(prefix.length);if(restart.threadId!==thread)return false;
 let a,b;try{a=cursor.safeParse(JSON.parse(old.value));b=cursor.safeParse(JSON.parse(next.value));}catch{return false;}
 if(!a.success||!b.success||!a.data.requestId||b.data.requestId!==a.data.requestId||b.data.seq<=a.data.seq)return false;
 const {start,end}=proof.window,written=next.updated_at,before=old.updated_at;
 if(written===undefined||before===undefined||before>=start||written<start||written>end||written<restart.interruptedAt)return false;
 const witnesses=proof.cursors.filter(p=>p.key===old.key);if(witnesses.length!==1)return false;
 const w=witnesses[0]!;
 if(w.threadId!==thread||w.row.key!==next.key||w.row.value!==next.value||w.row.updated_at!==next.updated_at||w.selectedCount!==w.events.length)return false;
 const owner=w.events.filter(e=>e.seq<=a.data.seq&&e.type==='client/turn/requested').at(-1);
 if(owner?.requestId!==a.data.requestId)return false;
 const range=w.events.filter(e=>e.seq>a.data.seq&&e.seq<=b.data.seq);
 const last=range.at(-1);
 return !!last&&last.seq===b.data.seq&&last.type==='system/thread/interrupted'&&last.createdAt===restart.interruptedAt&&
  range.every(e=>e.type!=='client/turn/requested'&&e.createdAt>=restart.startedAt&&e.createdAt<=restart.interruptedAt);
}
