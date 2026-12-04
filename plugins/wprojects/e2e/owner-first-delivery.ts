// Real isolated native turns. No clock acceleration, KV writes or fabricated events.
import {deliveryDescriptor} from './lab-descriptor.ts';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {consumerRpc} from './question-consumer-density.ts';
import {COORDINATOR_CADENCE as C} from '../src/server/outcome-cadence.ts';
import type {QuestionProbePorts} from './scripted-question-probes.ts';
// Native CLI-origin messages may prefix a text block with the host sender envelope.
// Parse payload blocks individually: separate native/rider blocks are not JSON.
export function deliveryRecords(input:readonly {type:string;text?:string}[]) {
 for(const block of input) {
  if(block.type!=='text'||!block.text)continue;
  const body=block.text.replace(/^\[bb message from thread:[^;\]\s]+(?:;[^\]]*)?\]\s*/, '');
  try {const value=JSON.parse(body);if(value.version===1&&Array.isArray(value.records))return value.records;} catch {}
 }
 throw new Error('Native direction-result input has no typed outcome envelope');
}
export async function ownerFirstDeliveryProbe({data,json,questionFixture}:QuestionProbePorts) {
 const f=await questionFixture(),evidence:unknown[]=[];
 const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
 // Full service export is necessary; ordinary visible logs omit hidden turns.
 const events=()=>json(['thread','log',f.coordinator,'--format','json','--all'],undefined,f.project) as any[];
 const read=()=>{
  const deliveries=events().filter(e=>e.type==='client/turn/requested'&&deliveryDescriptor(e.data)?.reason==='direction-result');
  return deliveries.map(e=>({at:e.createdAt,requestId:e.data.requestId,records:deliveryRecords(e.data.input)}));
 };
 const queue=()=>json(['thread','queue','list',f.coordinator,'--json'],undefined,f.project) as any[];
 const activity=()=>consumerRpc('wprojects-e2e-scripted','ownerActivity',{projectId:f.project,threadId:f.coordinator});
 const until=async(test:()=>boolean|Promise<boolean>,ms:number)=>{const end=Date.now()+ms;while(!await test()){assert(Date.now()<end,'bounded owner-first probe expired');await sleep(1500);}};
 try {
  f.ownerHold();await until(async()=>(await activity())?.runningOwner===true,30000);
  for(let i=0;i<C.routineCount;i++)await f.child('result',`owner-first routine ${i}`);
  assert.equal(read().length,0,'five routine records must remain unfrozen while owner runs');
  await until(async()=>(await activity())?.runningOwner===false,230000);
  const terminal=(await activity())?.lastOwnerTerminalAt;assert.equal(typeof terminal,'number');
  while(Date.now()<terminal+C.ownerQuiet-2000){assert.equal(read().length,0,'routine cannot reach a service turn during quiet');assert.equal(queue().length,0,'routine must not be queued during quiet');await sleep(1500);}
  await until(()=>read().length===1,30000);
  assert(read()[0]!.at>=terminal+C.ownerQuiet);assert.equal(read()[0]!.records.length,5);
  evidence.push({scenario:'routine',ownerTerminal:terminal,deliveryAt:read()[0]!.at,count:5});
  f.ownerHold();await until(async()=>(await activity())?.runningOwner===true,30000);
  const ownerStart=events().filter(e=>e.type==='turn/started').at(-1);assert(ownerStart);
  await f.child('failure','owner-first urgent');
  await until(()=>read().length===2,230000);
  const urgent=read()[1]!;assert.equal(urgent.records[0].kind,'failure');
  assert(urgent.at>=urgent.records[0].createdAt+C.fast);
  // Service is accepted into the native queue while owner still runs; execution follows its terminal.
  await until(async()=>(await activity())?.runningOwner===false,60000);
  await until(()=>events().some(e=>e.type==='turn/input/accepted'&&e.data.clientRequestId===urgent.requestId),60000);
  const all=events(),accepted=all.find(e=>e.type==='turn/input/accepted'&&e.data.clientRequestId===urgent.requestId);
  const ownerEnd=all.find(e=>e.type==='turn/completed'&&e.scope?.turnId===ownerStart.scope?.turnId);assert(ownerEnd);
  assert(accepted.createdAt>=ownerEnd.createdAt);
  const ids=read().flatMap(d=>d.records.map((r:any)=>r.outcomeId));assert.equal(ids.length,6);assert.equal(new Set(ids).size,6,'every outcome delivered exactly once');
  evidence.push({scenario:'urgent',deliveryAt:urgent.at,acceptedAt:accepted.createdAt,ownerTerminal:ownerEnd.createdAt,count:1});
 } finally {await writeFile(join(data,'owner-first-delivery-evidence.json'),JSON.stringify(evidence,null,2));}
}
