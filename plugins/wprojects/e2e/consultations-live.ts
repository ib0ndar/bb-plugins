// Native provider/tool round trips; run only against a lifecycle-verified disposable lab.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {upgradeLab} from './upgrade-lab.ts';
const {cli,json,project,data}=upgradeLab();
const p=project(process.env.WPROJECTS_E2E_PROJECT!);
const out=process.argv[2];if(!out)throw Error('Evidence directory required');mkdirSync(out,{recursive:true});
const coord=json(['wprojects','state',p,'--json']).config.coordinatorThreadId;
const started:string[]=[],rows:unknown[]=[];
const save=()=>writeFileSync(out+'/consultations.json',JSON.stringify({project:p,data,coordinator:coord,rows},null,2));
const invoke=(name:string,args:object,caller=coord)=>json(['wprojects','invoke','wprojects_'+name,JSON.stringify(args)],p,caller);
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(check:()=>boolean,ms=240000){const deadline=Date.now()+ms;while(Date.now()<deadline){if(check())return;await pause(1500);}throw Error('Native observation timed out');}
function log(id:string){return json(['thread','log',id,'--json','--all'],p);}
function snapshot(id:string){return json(['thread','show',id,'--json'],p);}
const parentPrompt=(tag:string)=>`Synthetic isolated acceptance. Do not edit files, spawn, resolve, or relay questions. For each hidden outcome batch containing questions with summary prefix ${tag}, call the selected wprojects_send tool once per record: threadId=askingChildId, replyToOutcomeId=consultationId, text=${tag}_ANSWER_N where N is the final digit of summary. For N=4 use replyDisposition=owner-required and text=${tag}_OWNER_REQUIRED; for N=1,2,3 use answered. Process all four questions including the fourth. Never create an outcome to relay these questions. Otherwise pause locally with wprojects_outcome(action=pause,summary=fixture waiting). End this setup turn after that pause.`;
const askerPrompt=(tag:string)=>`Synthetic isolated acceptance. Call the selected wprojects_outcome tool four times now, sequentially, with kind=question, summary=${tag}_Q1 then Q2 then Q3 then Q4, and question=Choose fixture option A or B. Supply no identity fields. After all four acknowledgements end. On answers 1,2,3 pause locally with wprojects_outcome(action=pause,summary=fixture answer received). On ${tag}_OWNER_REQUIRED ask the owner directly with the native AskUserQuestion tool (A and B options); never relay upward. Do not use a shell, CLI, spawn or edit. A reminder is only a local pause, never another question.`;
async function spawn(prompt:string,direction?:string){const r=invoke('spawn',{...(direction?{direction}:{}),providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',title:'Native consultation fixture',role:'acceptance fixture',prompt});assert(r.ok,JSON.stringify(r));started.push(r.threadId);return r.threadId as string;}
async function roundTrip(level:string,parent:string,source:()=>Promise<string>,tag:string){
 let child:string|undefined;
 try{
  child=await source();
  const batches=()=>log(parent).filter((e:any)=>e.type==='client/turn/requested').flatMap((e:any)=>(e.data.input??[]).flatMap((i:any)=>{try{return JSON.parse(i.text.slice(i.text.indexOf("{"))).records??[];}catch{return [];}})).filter((r:any)=>r.threadId===child&&r.summary.startsWith(tag));
  await until(()=>{const t=snapshot(child!).thread;if(t.status==='error')throw Error('Provider error: '+JSON.stringify(t));return batches().length===4;});
  const admitted=batches();
  assert.equal(new Set(admitted.map((q:any)=>q.outcomeId)).size,4);
  const replies=()=>log(child!).filter((e:any)=>e.type==='client/turn/requested'&&e.data.source!=='spawn').map((e:any)=>JSON.stringify(e.data.input)).join('\n');
  await until(()=>[1,2,3].every(n=>replies().includes(tag+'_ANSWER_'+n))&&replies().includes(tag+'_OWNER_REQUIRED'),300000);
  await until(()=>JSON.stringify(json(['thread','interactions','list',child!,'--json'],p)).includes('question'),120000);
  rows.push({level,status:'checked',child,parent,admitted,parentLog:log(parent),childLog:log(child),interactions:json(['thread','interactions','list',child,'--json'],p)});
 }catch(error){rows.push({level,status:'missing',child,parent,error:String(error),...(child?{childLog:log(child)}:{}),parentLog:log(parent)});process.exitCode=1;}
 finally{save();}
}
try{
 // Setup is owner-originated in the disposable fixture; outcome admission still uses native provider calls.
 if(!process.argv[3])cli(['thread','tell',coord,parentPrompt('NATIVE_T2'),'--json'],p);
 if(!process.argv[3])await until(()=>snapshot(coord).thread.status==='idle');
 await roundTrip('direction-to-coordinator',coord,()=>process.argv[3]?Promise.resolve(process.argv[3]):spawn(askerPrompt('NATIVE_T2')),'NATIVE_T2');
 const direction=await spawn(parentPrompt('NATIVE_T1'));
 await until(()=>snapshot(direction).thread.status==='idle');
 await roundTrip('helper-to-direction',direction,()=>spawn(askerPrompt('NATIVE_T1'),direction),'NATIVE_T1');
}finally{for(const id of [...started,coord])try{cli(['thread','stop',id],p);}catch{}save();}
