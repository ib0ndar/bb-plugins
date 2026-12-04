// Three-question entry for the lifecycle owner's kept exact-pair lab.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {requireQuestionPair} from './question-pair.ts';
import {upgradeLab} from './upgrade-lab.ts';
import {scriptedQuestions} from './scripted-questions.ts';
import {scriptedQuestionProbes} from './scripted-question-probes.ts';
import {commandOutput,isAssertionEvent} from './command.ts';
import {labCommandEnv} from './safety.ts';
import {labJson} from './question-consumer-density.ts';

const sha=process.env.WPROJECTS_CONSUMER_PLUGIN_SHA??'';
assert.match(sha,/^[a-f0-9]{40}$/,'Require corrected exact combined SHA');
const pair=requireQuestionPair();
assert(process.env.BB_THREAD_STORAGE,'Evidence storage is required');
const lab=upgradeLab(),root=join(lab.data,'tree/plugins/projects'),repo=resolve(import.meta.dirname,'../../..');
const installed=(await labJson('/plugins')).plugins.find((p:any)=>p.id==='wprojects');
assert(installed?.enabled&&installed.status==='running');
assert.equal(realpathSync(installed.rootDir),root);assert.equal(root,join(lab.data,'tree/plugins/projects'));
for(const file of execFileSync('git',['ls-tree','-r','--name-only',sha,'--','plugins/projects'],{cwd:repo,encoding:'utf8'}).trim().split('\n')) {
  const expected=execFileSync('git',['show',`${sha}:${file}`],{cwd:repo,maxBuffer:8*1024*1024});
  assert(readFileSync(join(lab.data,'tree',file)).equals(expected),`Installed source mismatch: ${file}`);
}
for(const name of ['scripted-question-plugin','scripted-question-consumer.json'])
  assert(!existsSync(join(lab.data,name)),`Lifecycle owner must preserve/rename prior ${name} before running; no automatic cleanup`);
const command=(args:string[],caller?:string,project?:string,allowFailure=false)=>commandOutput(args,
  spawnSync(process.env.WPROJECTS_LAB_CLI!,args,{cwd:root,encoding:'utf8',timeout:180000,maxBuffer:4*1024*1024,
    env:labCommandEnv(process.env,project??'',caller)}),allowFailure);
const json=(args:string[],caller?:string,project?:string,allowFailure=false)=>JSON.parse(command(args,caller,project,allowFailure));
const cache=new Map<string,{seq:number;events:any[]}>();
function logEvents(id:string):any[]{
  const row=cache.get(id)??{seq:0,events:[]};cache.set(id,row);
  for(;;){
    const page=json(['thread','log',id,'--after-seq',String(row.seq),'--limit','100','--json']);assert(Array.isArray(page));
    for(const event of page){assert(event.seq>row.seq);row.seq=event.seq;if(isAssertionEvent(event))row.events.push(event);}
    if(page.length<100)return row.events;
  }
}
const turn=(id:string)=>Math.max(0,...logEvents(id).filter(e=>e.type==='turn/completed').map(e=>e.seq));
async function idle(id:string,_deny=false,after?:number){
  for(const deadline=Date.now()+180000;Date.now()<deadline;await new Promise(r=>setTimeout(r,1500))){
    const t=json(['thread','show',id,'--json']).thread;
    if(t.status==='idle'&&(after===undefined||turn(id)>after))return;
    if(t.status==='error')throw Error(`Thread ${id} entered error`);
  }
  throw Error(`Thread ${id} did not finish in three minutes`);
}
let fixture:ReturnType<typeof scriptedQuestions>|undefined;
const questionFixture=()=>fixture??=scriptedQuestions({data:lab.data,root,command,json,idle,turn});
const results:{name:string;status:'PASS'|'FAIL';error?:string}[]=[];
const output=join(process.env.BB_THREAD_STORAGE!,'scripted-question-results.json');
const save=()=>writeFileSync(output,JSON.stringify({sha,...pair,results},null,2));
try{
  for(const check of scriptedQuestionProbes({data:lab.data,json,logEvents,questionFixture})){
    try{await check.run();results.push({name:check.name,status:'PASS'});console.log(`PASS ${check.name}`);}
    catch(error){results.push({name:check.name,status:'FAIL',error:String(error)});process.exitCode=1;console.error(`FAIL ${check.name}: ${String(error)}`);}
    save();
  }
}finally{
  if(fixture)try{(await fixture).cleanup();}catch(error){process.exitCode=1;console.error(`Fixture cleanup failed: ${String(error)}`);}
  save();console.log(`RESULT ${results.filter(r=>r.status==='PASS').length}/3 PASS; failed=${results.filter(r=>r.status==='FAIL').length}`);
}
