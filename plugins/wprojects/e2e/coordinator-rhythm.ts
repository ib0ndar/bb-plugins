// coordinator-rhythm targeted e2e (design.md § Gates): real isolated native turns on a lab core, the scripted
// coordinator and project.json edits through the brain watcher. No clock acceleration, KV writes or fabricated events.
// Stock bb (wprojects-on-stock-sdk): a delivery is an ordinary send whose reason is its agent-only descriptor; no turn
// is hidden (L1/L2), so a quiet turn's reply is recorded, not asserted hidden, and a post is an ordinary tool row (L3).
// The probe also records how often deliveries wake the coordinator (the rhythm keep/off evidence).
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {COORDINATOR_CADENCE as C} from '../src/server/outcome-cadence.ts';
import {deliveryDescriptor} from './lab-descriptor.ts';
import type {QuestionProbePorts} from './scripted-question-probes.ts';

const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const hhmm=(ms:number)=>new Date(ms).toISOString().slice(11,16);

export async function coordinatorRhythmProbe({data,json,questionFixture}:QuestionProbePorts) {
 const f=await questionFixture(),evidence:Record<string,unknown>[]=[];
 const events=()=>json(['thread','log',f.coordinator,'--format','json','--all'],undefined,f.project) as any[];
 const owner=()=>f.command(['thread','log',f.coordinator]);
 const text=(e:any)=>(e.data.input??[]).map((b:any)=>b.text??'').join('\n');
 const requests=(reason:string,tag?:string)=>events().filter(e=>e.type==='client/turn/requested'&&deliveryDescriptor(e.data)?.reason===reason&&(!tag||text(e).includes(`rhythm-e2e:${tag}`)));
 const until=async<T>(what:string,test:()=>T|undefined|false,ms:number):Promise<T>=>{const end=Date.now()+ms;for(;;){const v=test();if(v)return v;assert(Date.now()<end,`bounded rhythm probe expired: ${what}`);await sleep(2000);}};
 /** The turn that ran this request has ended. */
 const settled=(request:any,ms=120000)=>until(`turn of ${request.data.requestId} ended`,()=>{
  const all=events(),accepted=all.find(e=>e.type==='turn/input/accepted'&&e.data.clientRequestId===request.data.requestId);
  return accepted&&all.some(e=>['turn/completed','turn/failed','turn/interrupted'].includes(e.type)&&e.scope?.turnId===accepted.scope?.turnId)&&accepted;
 },ms);
 /** Position of the turn's end in the log, or Infinity while it runs. */
 const endAt=(all:any[],turnId:string)=>{const i=all.findIndex(e=>['turn/completed','turn/failed','turn/interrupted'].includes(e.type)&&e.scope?.turnId===turnId);return i<0?Infinity:i;};
 const state=()=>json(['wprojects','state',f.project],undefined,f.project);
 const configFile=join(state().brainPath,'project.json');
 const setRhythm=async(rhythm:unknown)=>{const c=JSON.parse(await readFile(configFile,'utf8'));if(rhythm===undefined)delete c.rhythm;else c.rhythm=rhythm;await writeFile(configFile,JSON.stringify(c,null,2)+'\n');await sleep(3000);};
 /** Replies the owner timeline shows for a quiet turn: recorded for the loss report, never hidden on stock. */
 const quietShown:Record<string,boolean>={};
 /** Completed `wprojects_post` calls whose result says Posted (an ordinary tool row on stock). */
 const posted=()=>events().filter(e=>e.type==='item/completed'&&e.data.item?.tool==='wprojects_post'&&String(e.data.item?.result).includes('Posted.'));
 const startedAt=Date.now(),routine=C.routineAge+90000,urgent=C.fast+90000,HOLD_MS=120000; // HOLD_MS: the bridge's `hold` tag
 try {
  // 1. No block: unchanged — a routine result is a `direction-result` turn whose final reply the owner sees.
  await f.child('result','rhythm-e2e:noblock');
  const control=await until('control delivery',()=>requests('direction-result','noblock')[0],routine);
  await settled(control);
  await until('control reply shown',()=>owner().includes('SCRIPT_OK noblock'),30000);
  assert.equal(requests('direction-quiet').length,0);
  evidence.push({scenario:'no-block',requestId:control.data.requestId,shown:true});

  // 2. Block on (ceiling 1, no quiet hours, a slot far away): a routine result is a quiet turn; its reply is hidden.
  // The scripted coordinator keeps this quiet turn running (tag `hold`), and an urgent failure filed meanwhile is
  // sent while it runs (task 3.2): it runs as its own turn and its final reply is shown. No plugin send hold exists.
  const far=hhmm(Date.now()+12*3600000);
  await setRhythm({timezone:'UTC',slots:[far],quietHours:null,urgentCeiling:1});
  assert(!JSON.stringify(state().configurationNotices??[]).includes('rhythm'),'the rhythm block must be valid');
  await f.child('result','rhythm-e2e:quiet-hold');
  const quiet=await until('quiet delivery',()=>requests('direction-quiet','quiet-hold')[0],routine);
  const quietTurn=await until('quiet turn accepted',()=>events().find(e=>e.type==='turn/input/accepted'&&e.data.clientRequestId===quiet.data.requestId)?.scope?.turnId,60000);
  await f.child('failure','rhythm-e2e:urgent-a');
  // Core records `client/turn/requested` only when it dispatches a queued request, so "sent while the quiet turn
  // runs" is the coordinator's queue row of the visible batch (`queue-if-active`), seen before the quiet turn ended.
  await until('visible batch queued while the quiet turn runs',()=>{
   assert(endAt(events(),quietTurn)===Infinity,'the visible batch was not sent while the quiet turn ran');
   return (json(['thread','queue','list',f.coordinator,'--json'],undefined,f.project) as unknown[]).some(row=>JSON.stringify(row).includes('rhythm-e2e:urgent-a'));
  },urgent);
  const visible=await until('visible delivery',()=>requests('direction-result','urgent-a')[0],HOLD_MS+60000);
  const accepted=await settled(visible,120000);
  assert.notEqual(accepted.scope?.turnId,quietTurn,'the visible batch runs as its own turn');
  await settled(quiet);
  await until('visible reply shown',()=>owner().includes('SCRIPT_OK urgent-a'),30000);
  await sleep(5000);
  quietShown['quiet-hold']=owner().includes('SCRIPT_OK quiet-hold');
  assert(JSON.stringify(events()).includes('SCRIPT_OK quiet-hold'),'the quiet turn ran');
  evidence.push({scenario:'quiet-hidden',requestId:quiet.data.requestId,turnId:quietTurn});
  evidence.push({scenario:'visible-while-quiet-runs',requestId:visible.data.requestId,turnId:accepted.scope?.turnId,quietTurn});

  // 3. A post from a quiet turn refuses with quiet-turn and never reaches the owner.
  await f.child('result','rhythm-e2e:post-quiet');
  const refused=await until('quiet post delivery',()=>requests('direction-quiet','post-quiet')[0],routine);
  await settled(refused);
  assert(JSON.stringify(events()).includes('quiet-turn'),'the quiet-turn refusal is in the tool result');
  assert(!posted().some(e=>String(e.data.item?.arguments?.text).includes('post-quiet')),'a refused post is not posted');
  evidence.push({scenario:'quiet-turn-refusal',requestId:refused.data.requestId});

  // 4. The ceiling (1) is used: the next urgent failure is frozen quiet and held for the slot.
  await f.child('failure','rhythm-e2e:urgent-b');
  const held=await until('held delivery',()=>requests('direction-quiet','urgent-b')[0],urgent);
  await settled(held);await sleep(5000);
  quietShown['urgent-b']=owner().includes('SCRIPT_OK urgent-b');
  assert.equal(requests('direction-result','urgent-b').length,0);
  evidence.push({scenario:'ceiling-held',requestId:held.data.requestId});
  // Counted before any slot is armed: the slot turn can post before its request is first seen.
  assert.equal(posted().length,0,'nothing is posted before the slot (the quiet-turn post was refused)');

  // 5. A slot two minutes ahead, armed through the watcher and kept across a plugin reload, is sent once,
  // lists the period with the held failure marked, and its one summary post reaches the owner.
  const slotAt=Math.ceil((Date.now()+150000)/60000)*60000;
  await setRhythm({timezone:'UTC',slots:[hhmm(slotAt),far],quietHours:null,urgentCeiling:1});
  f.command(['plugin','reload','wprojects']);
  const slot=await until('slot turn',()=>requests('coordinator-slot')[0],slotAt-Date.now()+120000);
  const envelope=JSON.parse(String(slot.data.input[0]?.text??'').replace(/^\[bb message from thread:[^\]]*\]\s*/,''));
  assert.equal(envelope.schema,'wprojects.slot/1');assert.equal(envelope.slot,new Date(slotAt).toISOString());
  assert.equal(deliveryDescriptor(slot.data)?.deliveryId,`slot/${f.project}/${new Date(slotAt).toISOString()}`);
  const items=envelope.items as {summary:string;held?:boolean;shown?:boolean}[];
  for(const tag of ['quiet-hold','post-quiet','urgent-a','urgent-b'])assert(items.some(i=>i.summary.includes(`rhythm-e2e:${tag}`)),`slot lists ${tag}`);
  assert(items.find(i=>i.summary.includes('rhythm-e2e:urgent-b'))?.held,'the held failure is marked');
  assert(items.find(i=>i.summary.includes('rhythm-e2e:urgent-a'))?.shown,'the visible failure is marked shown');
  const slotTurn=(await settled(slot)).scope?.turnId;
  const post=posted().find(e=>e.scope?.turnId===slotTurn)?.data.item;
  assert(post&&String(post.arguments?.text).startsWith('Rhythm post'),'the slot turn posts once');
  f.command(['plugin','reload','wprojects']);
  await sleep(90000);
  assert.equal(requests('coordinator-slot').length,1,'one slot turn across reloads');
  assert.equal(posted().length,1,'one slot summary post across reloads');
  evidence.push({scenario:'slot-once',requestId:slot.data.requestId,deliveryId:deliveryDescriptor(slot.data)?.deliveryId,items:items.length});
 } finally {
  // Wake rate: every coordinator turn and the plugin deliveries among them, per hour of this probe.
  try{
   const at=(v:unknown)=>typeof v==='number'?v:Date.parse(String(v)),all=events(),hours=(Date.now()-startedAt)/3600000;
   const requested=all.filter(e=>e.type==='client/turn/requested'&&at(e.createdAt)>=startedAt);
   const byReason:Record<string,number>={};
   for(const e of requested){const r=deliveryDescriptor(e.data)?.reason??'other';byReason[r]=(byReason[r]??0)+1;}
   const turns=all.filter(e=>e.type==='turn/started'&&at(e.createdAt)>=startedAt).length;
   evidence.push({scenario:'wake-rate',hours:Number(hours.toFixed(3)),turns,turnsPerHour:Number((turns/hours).toFixed(1)),requestsByReason:byReason,quietRepliesShown:quietShown});
  }catch(error){evidence.push({scenario:'wake-rate',error:String(error)});}
  await setRhythm(undefined).catch(()=>{});
  await writeFile(join(data,'coordinator-rhythm-evidence.json'),JSON.stringify(evidence,null,2));
 }
}
