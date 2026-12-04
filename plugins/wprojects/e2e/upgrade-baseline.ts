import {DatabaseSync} from 'node:sqlite';
import {comparePluginKv,compareThreadMetadata,type PluginKvRow,type ThreadMetaRow} from './upgrade-observations.ts';
import {collectCursorObservation,type CursorObservation} from './upgrade-service-cursor.ts';
// The KV comparison attributes a change to the candidate only when the previous plugin, reloaded on the
// same data, changes nothing. Live fixture work (a coordinator's service turn, an outcome drain, a rotation
// sample, recovery catching its cursor up to journalled terminals) otherwise lands after install and reads
// as a candidate rewrite. So the baseline is settled to the previous plugin's fixed point first: wait for
// quiet, reload the previous plugin, and repeat until a reload passes the very comparison the candidate faces.
// A reload may only absorb a removal or rewrite that the native event log explains; every absorbed change is
// returned for the receipt, and an unexplained one fails the before stage (a defect of the previous plugin).
export interface BaselineRead {rows:PluginKvRow[];meta:ThreadMetaRow[];cursors?:CursorObservation;
 /** Highest native event sequence per thread, read in the same transaction. */
 events:Record<string,number>;
 /** Thread id → project id, so a project-scoped key is explained only by its own project's events. */
 projects:Record<string,string>}
export interface BaselinePorts {
 /** One consistent read; `start` is the reload whose cursor rewrites the read may witness. */
 read(start:number):BaselineRead;
 /** Changes whenever plugin rows, plugin metadata or thread events change. */
 stamp():string;
 reload():void;
 /** Waits for live threads (the fixture coordinators) to stop running. */
 settle():Promise<void>;
 now():number;
 sleep(ms:number):Promise<void>;
}
/** `admitted`: cursor rows a measured rule of the comparison accepted (comparePluginKv), listed like absorbed ones. */
export interface BaselineRound {round:number;reloadAt:number;quietAt:number;absorbed?:string[];admitted?:string[];unexplained?:string[]}
// afterReloadMs: activation recovery rewrote every cursor 41.5 s after a lab reload (control c2e7455, 2026-11-18).
export const BASELINE_LIMITS={rounds:4,quietMs:15_000,afterReloadMs:60_000,waitMs:5*60_000,pollMs:1_000};
/** `deadline` (epoch ms): the settle ends there, failing as out of time, so the run stays inside its tracked bound. */
export type BaselineLimits=typeof BASELINE_LIMITS&{deadline?:number};
/** The run after the before stage (install, after-install, cold reload, after): 3 min 47 s in P0 8cb0fe6 (2026-11-18); 15 min reserved. */
export const AFTER_BEFORE_RESERVE_MS=15*60_000;
/** A settle that ran out of the run's time: accept.sh reports exit 75 as an infra failure, not a candidate's defect. */
export class BaselineOutOfTime extends Error {}
/** The deadline of one settle, from the run's deadline (accept.sh, after admission): the start settle may use half of
 * what is left before the reserve, so the observations and the snapshot settle keep the other half. */
export function settleDeadline(runDeadline:number|undefined,now:number,label:string):number|undefined{
 if(runDeadline===undefined)return undefined;
 const end=runDeadline-AFTER_BEFORE_RESERVE_MS;
 return label==='start'?now+Math.floor((end-now)/2):end;
}
const message=(error:unknown)=>(error instanceof Error?error.message:String(error)).split('\n')[0]!;
/** Every finding of one comparison, not only its first: a found row is set aside and the comparison repeats. */
function findings<T>(rows:T[],compare:(rows:T[])=>unknown,owner:(finding:string,row:T)=>boolean,admitted:string[]=[]):string[]{
 const out:string[]=[];
 for(let left=rows;;){
  try{const result=compare(left);if(Array.isArray(result))admitted.push(...result);return out;}catch(error){
   const finding=message(error),rest=left.filter(row=>!owner(finding,row));out.push(finding);
   if(rest.length===left.length)return out;
   left=rest;
  }
 }
}
const CURSOR='service-turn/v1/cursor/';
const REWRITE=/^(?:Removed KV row|Changed immutable KV row|Unmeasured mutable KV change|Removed thread metadata|Changed thread metadata|Changed close metadata): /;
const fresh=(before:BaselineRead,after:BaselineRead,thread:string)=>(after.events[thread]??0)>(before.events[thread]??0);
/** A removal or rewrite is the previous plugin consuming native events: new ones in the threads the key names, else in
 * the threads of the projects it names, or, for a recovery cursor, an advance to an event already in that thread's log.
 * A key naming neither (a global row) is never explained by events. */
function explained(finding:string,before:BaselineRead,after:BaselineRead):boolean{
 if(!REWRITE.test(finding))return false;
 const key=finding.slice(finding.indexOf(': ')+2);
 if(key.startsWith(CURSOR)&&finding.startsWith('Changed immutable KV row: ')){
  const thread=key.slice(CURSOR.length),seq=(rows:PluginKvRow[])=>{try{return Number(JSON.parse(rows.find(r=>r.key===key)?.value??'null')?.seq);}catch{return NaN;}};
  const from=seq(before.rows),to=seq(after.rows);
  if(Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&to>=from&&to<=(after.events[thread]??0))return true;
 }
 const named=key.match(/thr_[A-Za-z0-9]+/g),projects=new Set(key.match(/proj_[A-Za-z0-9]+/g)??[]);
 const threads=named??Object.keys(after.events).filter(thread=>projects.has(after.projects[thread]!));
 return threads.some(thread=>fresh(before,after,thread));
}
/** 78bbdf81 Outcomes.open/close repairs an accepted, already closed result's stale pending marker.
 * No native event is needed: receipt and decision are the evidence. Only the baseline may absorb this;
 * candidate comparisons remain strict. Require unchanged body and exact marker custody, never a prefix exemption. */
function closedPendingRepair(finding:string,before:BaselineRead,after:BaselineRead):boolean {
 const prefix='Removed KV row: route-outcome-pending:';
 if(!finding.startsWith(prefix))return false;
 const key=finding.slice('Removed KV row: '.length);
 const old=new Map(before.rows.map(r=>[r.key,r.value])),next=new Map(after.rows.map(r=>[r.key,r.value]));
 try {
  const marker=JSON.parse(old.get(key)!);
  const body=JSON.parse(old.get(marker.outcomeId)!);
  if(next.get(marker.outcomeId)!==old.get(marker.outcomeId)||body.kind==='question'||
     body.outcomeId!==marker.outcomeId||body.threadId!==marker.threadId||body.parentId!==marker.parentId||body.createdAt!==marker.createdAt||
     key!==`route-outcome-pending:${encodeURIComponent(body.projectId)}/${encodeURIComponent(body.outcomeId)}`)return false;
  const receiptKey=`route-outcome-delivery:${body.outcomeId}`,decisionKey=`route-outcome-decision:${encodeURIComponent(body.outcomeId)}`;
  const receipt=JSON.parse(next.get(receiptKey)!),decision=JSON.parse(next.get(decisionKey)!);
  if(old.has(receiptKey)&&old.get(receiptKey)!==next.get(receiptKey)||old.has(decisionKey)&&old.get(decisionKey)!==next.get(decisionKey))return false;
  return receipt.state==='accepted'&&Number.isFinite(receipt.at)&&decision.outcomeId===body.outcomeId&&decision.decision==='closed'&&Number.isFinite(decision.at);
 }catch{return false;}
}
/** What a reload changed against the gate's own comparison, split into changes the event log explains and the rest. */
export function reloadDelta(before:BaselineRead,after:BaselineRead):{absorbed:string[];admitted:string[];unexplained:string[]}{
 const admitted:string[]=[];
 const all=[
  ...findings(before.rows,rows=>comparePluginKv(rows,after.rows,undefined,after.cursors),(f,row)=>f.endsWith(`: ${row.key}`),admitted),
  ...findings(before.meta,meta=>compareThreadMetadata(meta,after.meta),(f,row)=>f.includes(row.thread_id)),
 ];
 const known=new Set(before.rows.map(r=>r.key)),threads=new Set(before.meta.map(r=>r.thread_id));
 const added=[...after.rows.filter(r=>!known.has(r.key)).map(r=>`Added KV row: ${r.key}`),...after.meta.filter(r=>!threads.has(r.thread_id)).map(r=>`Added thread metadata: ${r.thread_id}`)];
 const unexplained=all.filter(f=>!explained(f,before,after)&&!closedPendingRepair(f,before,after));
 return {absorbed:[...all.filter(f=>!unexplained.includes(f)),...added],admitted,unexplained};
}
const outOfTime=(limits:BaselineLimits,now:number,need=0)=>limits.deadline!==undefined&&now+need>limits.deadline;
async function quiet(p:BaselinePorts,since:number,limits:BaselineLimits){
 let last=p.stamp(),changed=p.now();
 for(;;){
  await p.settle();await p.sleep(limits.pollMs);
  const stamp=p.stamp(),now=p.now();
  if(stamp!==last){last=stamp;changed=now;}
  else if(now-changed>=limits.quietMs&&now-since>=limits.afterReloadMs)return now;
  if(now-since>limits.waitMs)throw Error(`Baseline never went quiet within ${limits.waitMs} ms`);
  if(outOfTime(limits,now))throw new BaselineOutOfTime(`Baseline ran out of the run's time at ${new Date(limits.deadline!).toISOString()}`);
 }
}
/** Settles the previous plugin to a fixed point; throws, naming the change, when a reload changes what no event
 * explains or the reloads do not converge. Each round lists what it absorbed. */
export async function settleBaseline(p:BaselinePorts,limits:BaselineLimits=BASELINE_LIMITS):Promise<BaselineRound[]>{
 const rounds:BaselineRound[]=[];
 const fail=(text:string)=>Object.assign(Error(text),{rounds});
 try{await quiet(p,p.now()-limits.afterReloadMs,limits);}catch(error){throw Object.assign(error as Error,{rounds});}
 let before=p.read(p.now());
 for(let round=1;round<=limits.rounds;round++){
  // A round needs at least the post-reload wait and a quiet period; one that cannot fit is not started.
  if(outOfTime(limits,p.now(),limits.afterReloadMs+limits.quietMs))throw Object.assign(new BaselineOutOfTime(`Baseline ran out of the run's time before reload ${round} (deadline ${new Date(limits.deadline!).toISOString()})`),{rounds});
  const reloadAt=p.now();p.reload();
  let quietAt:number;try{quietAt=await quiet(p,reloadAt,limits);}catch(error){throw Object.assign(error as Error,{rounds});}
  const after=p.read(reloadAt),{absorbed,admitted,unexplained}=reloadDelta(before,after);
  rounds.push({round,reloadAt,quietAt,...(absorbed.length?{absorbed}:{}),...(admitted.length?{admitted}:{}),...(unexplained.length?{unexplained}:{})});
  if(unexplained.length)throw fail(`Previous plugin's own reload changed what no new event explains: ${unexplained.join('; ')}`);
  if(!absorbed.length)return rounds;
  before=after;
 }
 throw fail(`Previous plugin reached no fixed point in ${limits.rounds} reloads: ${rounds.at(-1)?.absorbed?.[0]}`);
}
/** One receipt line per absorbed change, `<label> round <n>: <change>`. */
export const absorbedLines=(label:string,rounds:readonly BaselineRound[])=>rounds.flatMap(r=>(r.absorbed??[]).map(a=>`${label} round ${r.round}: ${a}`));
/** One receipt line per admitted cursor row, `before <label> round <n>: <line>`. */
export const admittedLines=(label:string,rounds:readonly BaselineRound[])=>rounds.flatMap(r=>(r.admitted??[]).map(a=>`before ${label} round ${r.round}: ${a}`));
/** Lab ports over the verified isolated database. */
export function labBaselinePorts(data:string,project:(id:string)=>void,reload:()=>void,settle:()=>Promise<void>):BaselinePorts{
 const open=()=>{const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});db.exec('PRAGMA busy_timeout=5000');return db;};
 return {
  read(start){
   const db=open();db.exec('BEGIN');
   try{
    const rows=db.prepare("SELECT key,value,updated_at FROM plugin_kv WHERE plugin_id='wprojects' ORDER BY key").all() as unknown as PluginKvRow[];
    const meta=db.prepare("SELECT thread_id,metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' ORDER BY thread_id").all() as unknown as ThreadMetaRow[];
    const events=Object.fromEntries((db.prepare('SELECT thread_id t,max(sequence) s FROM events GROUP BY thread_id').all() as Array<{t:string;s:number}>).map(r=>[r.t,r.s]));
    const projects=Object.fromEntries((db.prepare('SELECT id t,project_id p FROM threads').all() as Array<{t:string;p:string}>).map(r=>[r.t,r.p]));
    return {rows,meta,cursors:collectCursorObservation(db,rows,start,project),events,projects};
   }finally{db.close();}
  },
  stamp(){
   const db=open();
   try{return JSON.stringify([
    db.prepare("SELECT count(*) n,max(updated_at) u,total(length(value)) l FROM plugin_kv WHERE plugin_id='wprojects'").get(),
    db.prepare("SELECT count(*) n,total(length(metadata_json)) l FROM thread_plugin_metadata WHERE plugin_id='wprojects'").get(),
    db.prepare('SELECT count(*) n,max(created_at) c FROM events').get()]);}finally{db.close();}
  },
  reload,settle,now:()=>Date.now(),sleep:ms=>new Promise(r=>setTimeout(r,ms)),
 };
}
