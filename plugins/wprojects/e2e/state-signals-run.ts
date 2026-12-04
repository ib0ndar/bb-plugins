// Run only after lab.sh up + exact source installation in verified data/tree.
import assert from 'node:assert/strict';
import {cp,mkdtemp,readFile,symlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {upgradeLab} from './upgrade-lab.ts';
import {missingDelivery,missingKindInputs,type SignalStep} from './state-signals-contract.ts';
import {scriptPrompt,PROVIDER} from './scripted-provider/bridge.ts';
const queueOnly=process.argv.includes('--queue-only');
const lab=upgradeLab(),root=join(lab.data,'tree/plugins/projects'),storage=process.env.BB_THREAD_STORAGE!;
assert(storage);const sha=process.env.WPROJECTS_SIGNAL_SHA??'';assert.match(sha,/^[a-f0-9]{40}$/);
const sourceRepo=resolve(import.meta.dirname,'../../..');
for(const file of execFileSync('git',['ls-tree','-r','--name-only',sha,'--','plugins/projects'],{cwd:sourceRepo,encoding:'utf8'}).trim().split('\n')){
 const expected=execFileSync('git',['show',`${sha}:${file}`],{cwd:sourceRepo,maxBuffer:8*1024*1024});
 assert((await readFile(join(lab.data,'tree',file))).equals(expected),`Installed source differs: ${file}`);
}
const fixture=await mkdtemp(join(lab.data,'state-signals-plugin-'));
await cp(join(root,'src'),join(fixture,'src'),{recursive:true});
await cp(join(root,'e2e'),join(fixture,'e2e'),{recursive:true});
await symlink(join(root,'node_modules'),join(fixture,'node_modules'),'dir');
const manifest=JSON.parse(await readFile(join(root,'e2e/scripted-provider/package.json'),'utf8'));
manifest.name='bb-plugin-wprojects-state-signals';manifest.bb.name='State signal lab';
manifest.bb.description='Isolated installed-SDK state delivery matrix';
manifest.bb.server='./e2e/state-signals-provider/server.ts';manifest.bb.host='./e2e/scripted-provider/host.ts';
await writeFile(join(fixture,'package.json'),JSON.stringify(manifest));
lab.cli(['plugin','install',fixture,'--yes']);
const repo=await mkdtemp(join(lab.data,'signal-repo-'));
execFileSync('git',['init','-q','-b','main',repo]);
execFileSync('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','init']);
// A local-path source is sufficient for a native thread environment.
const project=lab.json(['project','create','--name','Signal matrix','--root',repo,'--json']).id;
lab.project(project);lab.cli(['wprojects','enable',project],project);
const snapshot=()=>lab.json(['state-signals','snapshot'],project);
lab.cli(['state-signals','scope',project],project);
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until(read:()=>any,accept:(value:any)=>boolean){for(const end=Date.now()+90000;Date.now()<end;await sleep(200)){const v=read();if(accept(v))return v;}throw Error('Native fixture did not settle');}
const state=(id:string)=>lab.json(['thread','show',id,'--json'],project).thread;
const idle=(id:string)=>until(()=>state(id),t=>t.status==='idle');
const steps:SignalStep[]=[];
async function step(event:string,kind:string,run:()=>unknown|Promise<unknown>){
 await sleep(750);const before=snapshot();await run();await sleep(750);const after=snapshot();
 const row={event,kind,host:after.host.slice(before.host.length).filter((e:string)=>e===event).length,publishes:after.outputs.length-before.outputs.length};steps.push(row);console.log(JSON.stringify(row));
}
let thread='',parent='',suppressed:SignalStep|undefined;
let trace:any,missing:SignalStep[]=[],missingInputs:ReturnType<typeof missingKindInputs>=[];let detected=false;
const spawn=()=>lab.json(['thread','spawn','--project',project,'--provider',PROVIDER,'--model','scripted','--reasoning-level','low','--permission-mode','full','--prompt','fixture','--send-at','7d','--json'],project).id;
try{
if(queueOnly){
 thread=spawn();
 for(const q of lab.json(['thread','queue','list',thread,'--json'],project))lab.cli(['thread','queue','delete',thread,q.id],project);
 lab.cli(['thread','update',thread,'--model','scripted','--reasoning-level','low'],project);
 await step('message.queued','queued',()=>lab.cli(['thread','tell',thread,'fixture','--send-at','7d'],project));
}else{
await step('thread.created','created',()=>{thread=spawn();});
const queue=()=>lab.json(['thread','queue','list',thread,'--json'],project);
// Cancel the scheduled initial input, then exercise explicit queue send/cancel.
await step('message.cancelled','cancelled',()=>{for(const q of queue())lab.cli(['thread','queue','delete',thread,q.id],project);});
// Cancelling the deferred initial input also removes its execution options.
// Set sticky options before exercising the queue's stored-model path.
lab.cli(['thread','update',thread,'--model','scripted','--reasoning-level','low'],project);
await step('message.queued','queued',()=>lab.cli(['thread','tell',thread,'fixture','--send-at','7d'],project));
await step('message.dispatched','dispatched',async()=>{lab.cli(['thread','queue','send',thread,queue()[0].id],project);await idle(thread);});
await step('thread.active','active',async()=>{lab.cli(['thread','tell',thread,'fixture'],project);await idle(thread);});
// The same completed native turn supplies idle and active; isolate another turn for idle's output.
await step('thread.idle','idle',async()=>{lab.cli(['thread','tell',thread,'fixture'],project);await idle(thread);});
await step('thread.failed','failed',async()=>{lab.cli(['thread','tell',thread,'WPROJECTS_E2E_SCRIPT_V1={"kind":"invalid","prompt":"fixture"}'],project);await until(()=>state(thread),t=>t.status==='error');});
await step('thread.archived','archived',()=>lab.cli(['thread','archive',thread],project));
await step('thread.unarchived','unarchived',()=>lab.cli(['thread','unarchive',thread],project));
parent=spawn();for(const q of lab.json(['thread','queue','list',parent,'--json'],project))lab.cli(['thread','queue','delete',parent,q.id],project);
await step('experimental_thread.parentChanged','parent',()=>lab.cli(['thread','update',thread,'--parent-thread',parent],project));
async function interaction(){
 lab.cli(['thread','tell',thread,scriptPrompt({kind:'provider-question',prompt:'Fixture choice'})],project);
 const interactions=await until(()=>lab.json(['thread','interactions','list',thread,'--json'],project),v=>v.some((i:any)=>i.status==='pending'));
 const pending=interactions.find((i:any)=>i.status==='pending');
 await step('thread:changed/interactions-changed','interaction',async()=>{
  lab.cli(['thread','interactions','answer',pending.id,thread,'--choice','colour=blue'],project);
  await until(()=>lab.json(['thread','interactions','list',thread,'--json'],project),v=>!v.some((i:any)=>i.status==='pending'));
 });
}
await interaction();
lab.cli(['thread','tell',thread,scriptPrompt({kind:'card',prompt:'Dismiss fixture choice'})],project);await idle(thread);
const cards=await until(()=>lab.json(['thread','questions','list',thread,'--open','--limit','200','--json'],project),v=>v.questions.length>0);
const card=cards.questions[0];assert(card);
await step('thread:changed/interactions-changed','interaction',()=>lab.cli(['thread','questions','dismiss',card.id,thread,'--revision',String(card.revision)],project));
await step('thread:changed/title-changed','title',()=>lab.cli(['thread','update',thread,'--title','Signal fixture title'],project));
}
lab.cli(['state-signals','suppress','yes'],project);
const n=steps.length;await step('thread:changed/title-changed','title',()=>lab.cli(['thread','update',thread,'--title','Suppressed fixture title'],project));
suppressed=steps.splice(n,1)[0]!;
lab.cli(['state-signals','suppress','no'],project);
if(!queueOnly)await step('thread.deleted','deleted',()=>lab.cli(['thread','delete',thread,'--yes'],project));
// Wait for the real production sixty-second diagnostic flush, without forcing it.
const previousFlushes=snapshot().dirty.length;
trace=await until(snapshot,v=>v.dirty.length>previousFlushes);
const kinds:Record<string,number>={};for(const row of trace.dirty)if(row.projectId===project)for(const [kind,n]of Object.entries(row.kinds??{}))kinds[kind]=(kinds[kind]??0)+Number(n);
missing=missingDelivery(steps,kinds);detected=missingDelivery([suppressed],{}).length===1&&suppressed.host>0&&suppressed.publishes===0&&missingKindInputs(trace.host,kinds).some(row=>row.kind===suppressed!.kind&&row.expected-row.actual===suppressed!.host);

missingInputs=missingKindInputs(trace.host,kinds,suppressed);
assert.equal(missingInputs.length,0,'Installed kind counter inputs missing');
assert.equal(missing.length,0,'Installed delivery missing');assert(detected,'Suppression must be detected');console.log('PASS installed SDK matrix and deliberate suppression detection');

}finally{
 trace=snapshot();const kinds:Record<string,number>={};
 for(const row of trace.dirty)if(row.projectId===project)for(const [kind,n]of Object.entries(row.kinds??{}))kinds[kind]=(kinds[kind]??0)+Number(n);
 await writeFile(join(storage,queueOnly?'b1-lab-queue-matrix.json':'b1-lab-matrix.json'),JSON.stringify({sha,mode:queueOnly?'queue-suppression':'full',project,steps,kinds,suppressed,suppressionDetected:detected,missing,missingInputs,trace,sdk:JSON.parse(await readFile(join(root,'node_modules/@get-bb/plugin-sdk/package.json'),'utf8')).version},null,2));
}
