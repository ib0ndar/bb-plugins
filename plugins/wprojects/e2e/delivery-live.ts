// Live delivery check on real isolated native turns: a child's report reaches the coordinator in each case.
// No clock acceleration, KV writes or fabricated events; the only inputs are native CLI commands and the plugin's own tools.
// Scenarios: (d) control, (c) child resolved inside the delivery window (DP5), (a) host retry after a failed turn,
// (b) coordinator replaced while a report is undelivered. Evidence: delivery-live-evidence.json in the lab data dir.
import {deliveryDescriptor} from './lab-descriptor.ts';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {deliveryRecords} from './owner-first-delivery.ts';
import {closeArgs} from './close-args.ts';
import {COORDINATOR_CADENCE as C} from '../src/server/outcome-cadence.ts';
import type {QuestionProbePorts} from './scripted-question-probes.ts';

interface Row {scenario:string;child:string;outcomeId:string;kind:string;reportCreatedAt:number;deliveredAt:number;delayMs:number;coordinator:string;note?:string}
export async function deliveryLiveProbe({data,json,questionFixture}:QuestionProbePorts) {
 const f=await questionFixture() as any,rows:Row[]=[],notes:string[]=[];
 const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
 const events=(id:string)=>json(['thread','log',id,'--format','json','--all'],undefined,f.project) as any[];
 const deliveries=(id:string)=>events(id).filter(e=>e.type==='client/turn/requested'&&deliveryDescriptor(e.data)?.reason==='direction-result')
  .map(e=>({at:e.createdAt as number,records:deliveryRecords(e.data.input) as any[]}));
 const find=(coordinator:string,child:string,kind?:string)=>{
  for(const d of deliveries(coordinator))for(const r of d.records)if(r.threadId===child&&(!kind||r.kind===kind))return {at:d.at,record:r};
 };
 const until=async<T>(test:()=>T|undefined|Promise<T|undefined>,ms:number,what:string)=>{
  const end=Date.now()+ms;for(;;){const v=await test();if(v)return v;assert(Date.now()<end,`timed out: ${what}`);await sleep(2000);}
 };
 const row=(scenario:string,coordinator:string,child:string,hit:{at:number;record:any},note?:string)=>{
  const r:Row={scenario,child,outcomeId:hit.record.outcomeId,kind:hit.record.kind,reportCreatedAt:hit.record.createdAt,deliveredAt:hit.at,
   delayMs:hit.at-hit.record.createdAt,coordinator,...(note?{note}:{})};
  rows.push(r);console.log('DELIVERY',JSON.stringify(r));return r;
 };
 let replacement='';
 const bound=C.routineAge+C.ownerQuiet+60000; // window plus owner quiet and one scheduling slack
 const want=new Set((process.env.WPROJECTS_DELIVERY_SCENARIOS||'d,c,a,b').split(','));
 const diagnose=(label:string,ids:string[])=>{ // evidence at a timeout: the lab data is purged afterwards, so it goes to stdout
  for(const id of ids){
   try{const t=json(['thread','show',id,'--json'],undefined,f.project).thread;console.log('DIAG',label,id,JSON.stringify(t).slice(0,1800));}catch(e){console.log('DIAG',label,id,'show failed',String(e).slice(0,200));}
   try{const ev=events(id).slice(-12).map(e=>({type:e.type,at:e.createdAt,reason:deliveryDescriptor(e.data??{})?.reason}));console.log('DIAG',label,id,'events',JSON.stringify(ev));}catch(e){console.log('DIAG',label,id,'log failed',String(e).slice(0,200));}
  }
  try{console.log('DIAG',label,'state',JSON.stringify(json(['wprojects','state',f.project],undefined,f.project)).slice(0,1500));}catch(e){console.log('DIAG state failed',String(e).slice(0,200));}
 };
 try {
  // (d) control: an ordinary report.
  if(want.has('d')){const control=await f.child('result','delivery-live control report') as string;
  const d=await until(()=>find(f.coordinator,control),bound+60000,'control delivery');
  assert(d.at-d.record.createdAt>=C.routineAge-5000,'routine report must wait the window');
  assert(d.at-d.record.createdAt<=bound,'control delivery exceeded the bound');
  row('d-control',f.coordinator,control,d);}

  // (c) DP5: the child is resolved inside the delivery window.
  if(want.has('c')){const early=await f.child('result','delivery-live resolved in window') as string;
  const resolved=f.invoke('resolve',{threadId:early,resolved:true,...closeArgs(f.invoke,early)});assert(resolved.ok,`resolve refused: ${JSON.stringify(resolved)}`);
  const resolvedAt=Date.now();
  const c=await until(()=>find(f.coordinator,early),bound+60000,'resolved-source delivery');
  assert(c.at>=resolvedAt,'the report must arrive after the resolve (inside the window)');
  row('c-resolved-in-window',f.coordinator,early,c,`resolved at ${resolvedAt}`);}

  // (a) host retry: a failed work turn is retried by the host; the continuation is reported like the original work.
  if(want.has('a')){const retried=await f.child('fail','delivery-live fails once',false) as string;
  await until(()=>json(['thread','show',retried,'--json'],undefined,f.project).thread?.status==='error'||undefined,60000,'failed turn');
  // The host usually has its own retry queued already (HTTP 409 "already has a retry waiting"); either way the retry runs.
  f.command(['thread','retry',retried],true);
  const a=await until(()=>find(f.coordinator,retried,'result'),bound+120000,'retry delivery');
  row('a-retry',f.coordinator,retried,a,'automatic report after a host retry of a failed turn');}

  // (b) coordinator replacement while a report is undelivered (last: it stops the old coordinator).
  if(want.has('b')){const pending=await f.child('result','delivery-live coordinator replaced') as string;
  const old=f.coordinator as string;
  // WProjects catalogs only Codex/Claude, so the replacement is a real catalog Project chat.
  f.command(['wprojects','coordinator',f.project,'--replace','--provider','claude-code','--model','claude-haiku-5-5','--yes']);
  const next=json(['wprojects','state',f.project],undefined,f.project).config.coordinatorThreadId as string;
  assert(next&&next!==old,'coordinator was not replaced');replacement=next;
  // A replacement that never leaves the pre-execution status cannot receive anything: fail fast with its queue.
  // Known core defect (2026-11-18): its bootstrap service turn yields to the reparent notice waiting on provisioning.
  await until(()=>json(['thread','show',next,'--json'],undefined,f.project).thread?.status!=='pending'||undefined,120000,'replacement Project chat left pending')
   .catch(e=>{diagnose('b',[next]);try{console.log('DIAG b queue',JSON.stringify(json(['thread','queue','list',next,'--json'],undefined,f.project)).slice(0,3000));}catch(q){console.log('DIAG b queue failed',String(q).slice(0,200));}throw e;});
  const b=await until(()=>find(next,pending),bound+120000,'delivery to the replacement coordinator').catch(e=>{diagnose('b',[pending,next,old]);throw e;});
  assert(!find(old,pending),'the stopped coordinator must not receive the report');
  row('b-coordinator-replaced',next,pending,b,`replaced ${old} -> ${next}`);}
 } finally {
  if(replacement)f.command(['thread','stop',replacement],true);
  console.log('EVIDENCE',JSON.stringify({cadence:C,rows,notes}));
  await writeFile(join(data,'delivery-live-evidence.json'),JSON.stringify({cadence:C,rows,notes},null,2));
 }
}
