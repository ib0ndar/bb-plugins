// Real provider acceptance of the four-state read model (needs you / working / ready / resolved); only the lifecycle-verified synthetic lab.
import {execFileSync} from 'node:child_process';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
import assert from 'node:assert/strict';
const {json,cli,project,data}=upgradeLab();
project(process.env.WPROJECTS_E2E_PROJECT!);
const root=`${data}/status-live-${Date.now()}`;mkdirSync(root);execFileSync('git',['init','-q',root]);execFileSync('git',['-C',root,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','init']);
const p=project(json(['project','create','--name','Status live acceptance','--root',root,'--json']).id);
cli(['wprojects','enable',p]);cli(['models','use-pack','default','--project',p]);
const out=process.argv[2];if(!out)throw Error('Evidence directory required');mkdirSync(out,{recursive:true});
cli(['wprojects','coordinator',p,'--new','--provider','codex','--model','gpt-5.6-luna','--effort','low','--permission-mode','full']);
const coord=json(['wprojects','state',p,'--json']).config.coordinatorThreadId;
cli(['thread','wait',coord,'--status','idle','--timeout','120s']);
const invoke=(name:string,args:object,caller=coord)=>json(['wprojects','invoke','wprojects_'+name,JSON.stringify(args)],p,caller);
// Expected tool refusals use CLI exit 1; preserve their structured body, not a transport exception.
function refused(name:string,args:object,caller:string){
 try{return invoke(name,args,caller);}catch(error){
  const stdout=(error as {stdout?:unknown}).stdout;
  if(typeof stdout!=='string'&&!Buffer.isBuffer(stdout))throw error;
  const result=JSON.parse(String(stdout));if(result.ok!==false||typeof result.refusal!=='string')throw error;
  return result;
 }
}
function ownerResolve(threadId:string,resolved:boolean){
 const input=root+'/owner-resolve.json';writeFileSync(input,JSON.stringify({threadId,resolved}));
 try{return json(['plugin','rpc','call','wprojects','setResolved','--input-file',input,'--json'],p);}finally{unlinkSync(input);}
}
const rows:any[]=[];const started:string[]=[];
const save=()=>writeFileSync(out+'/status-live.json',JSON.stringify({data,project:p,coordinator:coord,rows},null,2));
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(fn:()=>any,ms=180000){const end=Date.now()+ms;while(Date.now()<end){const v=fn();if(v)return v;await pause(1000);}throw Error('Observation timed out');}
function report(id:string){return invoke('report',{threadId:id});}
async function spawn(title:string,prompt:string){const r=invoke('spawn',{providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',role:'acceptance fixture',title,prompt});assert(r.ok,JSON.stringify(r));started.push(r.threadId);return r.threadId;}
async function check(name:string,fn:()=>Promise<any>){try{rows.push({name,status:'checked',at:new Date().toISOString(),evidence:await fn()});}catch(e){rows.push({name,status:'missing',error:String(e)});process.exitCode=1;}finally{save();}}
try{
 await check('a finished turn is Idle with coordinator as next actor and does not resolve itself',async()=>{
  const id=await spawn('Gate Ready','Synthetic accepted task: reply exactly STATUS_READY_OK and end. Do not edit, spawn, or message.');
  await until(()=>{const t=json(['thread','show',id,'--json']).thread;if(t.status==='error')throw Error('Provider error');return t.status==='idle';});
  const r=report(id);
  assert.equal(r.outcome.taskStatus,'ready');assert.equal(r.outcome.nextActor,'coordinator');assert(!r.metadata?.resolved,'A finished turn must not resolve itself');
  return {id,report:r};
 });
 await check('owner resolve and reopen follow the owner, not the agent',async()=>{
  const id=started[0]!;
  ownerResolve(id,true);const closed=report(id);assert.equal(closed.outcome.taskStatus,'done');
  ownerResolve(id,false);const reopened=report(id);assert.equal(reopened.outcome.taskStatus,'ready');
  return {id,closed,reopened};
 });
 await check('a selected helper reports its own native turn and cannot spoof another task',async()=>{
  const parent=started[0];assert(parent,'Direction fixture required');
  const spawned=invoke('spawn',{direction:parent,providerId:'codex',model:'gpt-5.6-luna',effort:'low',permissionMode:'full',role:'acceptance fixture',title:'Outcome helper acceptance',prompt:'Synthetic acceptance task. Call the selected wprojects_outcome tool with kind=result and summary=STATUS_OUTCOME_OK. Supply no identity fields. After its successful acknowledgement end with STATUS_OUTCOME_ACK. Do not use the CLI to report, edit, spawn, or message.'});
  assert(spawned.ok,JSON.stringify(spawned));const id=spawned.threadId;started.push(id);
  await until(()=>{const t=json(['thread','show',id,'--json']).thread;if(t.status==='error')throw Error('Provider error');return t.status==='idle';});
  const own=report(id);assert.equal(own.latestWork?.state,'outcome');
  assert.equal(own.latestWork.outcome.summary,'STATUS_OUTCOME_OK');assert.equal(own.latestWork.outcome.threadId,id);assert.equal(own.latestWork.outcome.parentId,parent);
  let spoofRefused=false;try{spoofRefused=!invoke('outcome',{kind:'result',summary:'FORGED',threadId:parent},id)?.ok;}catch{spoofRefused=true;}
  assert(spoofRefused,'Server must reject supplied identity');
  assert.equal(report(id).latestWork.outcome.outcomeId,own.latestWork.outcome.outcomeId,'Rejected spoof must not replace the native report');
  const foreign=refused('report',{threadId:parent},id);assert(!foreign.ok,'Helper must not acquire parent report authority');
  return {id,own,spoofRefused,foreign};
 });
}finally{for(const id of [...started,coord])try{cli(['thread','stop',id]);}catch{}save();}
