// Invoked by the reader direction in the core direction's already-kept exact-pair lab.
// Does not create/start/stop a lab or install/reload any plugin.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {resolve,join,relative} from 'node:path';
import {execFileSync} from 'node:child_process';
import {requireQuestionPair} from './question-pair.ts';
import {DatabaseSync} from 'node:sqlite';
import {upgradeLab} from './upgrade-lab.ts';
import {PROVIDER,scriptPrompt} from './scripted-provider/bridge.ts';
import {consumerManifestSchema,labJson,seedConsumerDensity,nativeConsumerCards,consumerSurfaces,measureConsumers,consumerFindings} from './question-consumer-density.ts';

const pluginSha=process.env.WPROJECTS_CONSUMER_PLUGIN_SHA??'';
assert.match(pluginSha,/^[a-f0-9]{40}$/,'Exact combined plugin SHA is required');
const pair=requireQuestionPair();
const {data,cli,json,project}=upgradeLab();
const manifest=consumerManifestSchema.parse(JSON.parse(readFileSync(join(data,'scripted-question-consumer.json'),'utf8')));
const p=project(manifest.projectId),repo=resolve(import.meta.dirname,'../../..');
assert.equal(new Set(manifest.askers.map(a=>a.threadId)).size,manifest.askers.length);
const output=resolve(process.argv[2]??'');
assert(process.env.BB_THREAD_STORAGE&&relative(realpathSync(process.env.BB_THREAD_STORAGE),output)==='question-consumer-density.json','Evidence belongs to the invoking reader thread storage');
const evidence:any={status:'running',pluginSha,...pair,projectId:p,manifest,phases:{},findings:[],
  namedGap:'Reverted questionAttention DTO and original-card UI navigation are absent on current main; this gate verifies actual reader references, existing needs-you projections and native answer delivery.'};
const save=()=>writeFileSync(output,JSON.stringify(evidence,null,2));save();
const log=(id:string)=>json(['thread','log',id,'--all','--json'],p) as any[];
const turn=(id:string)=>Math.max(0,...log(id).filter(e=>e.type==='turn/completed').map(e=>e.seq));
async function idle(id:string,after:number){
  for(const deadline=Date.now()+180000;Date.now()<deadline;await new Promise(r=>setTimeout(r,1500))){
    const t=json(['thread','show',id,'--json'],p).thread;
    assert.notEqual(t.status,'error',`Scripted consumer thread ${id} failed`);
    if(t.status==='idle'&&turn(id)>after)return;
  }
  throw Error(`Consumer thread ${id} did not complete a new turn within 180s`);
}
let restoreDisabled=false;
try{
  // Verify the actual loaded plugin roots and all committed plugin source bytes,
  // not merely a caller-provided SHA label or a checkout outside the lab.
  const installed=(await labJson('/plugins')).plugins;
  const plugin=installed.find((item:any)=>item.id==='wprojects'),fixture=installed.find((item:any)=>item.id==='wprojects-e2e-scripted');
  assert(plugin?.enabled&&fixture?.enabled);assert.equal(plugin.status,'running');assert.equal(fixture.status,'running');
  const installedRoot=realpathSync(plugin.rootDir);
  assert.equal(installedRoot,join(data,'tree/plugins/projects'));
  assert.equal(realpathSync(fixture.rootDir),join(data,'scripted-question-plugin'));
  const files=execFileSync('git',['ls-tree','-r','--name-only',pluginSha,'--','plugins/projects'],{cwd:repo,encoding:'utf8'}).trim().split('\n');
  for(const file of files){
    const expected=execFileSync('git',['show',`${pluginSha}:${file}`],{cwd:repo,maxBuffer:8*1024*1024});
    const local=relative('plugins/projects',file);
    assert(readFileSync(join(installedRoot,local)).equals(expected),`Installed source mismatch: ${file}`);
    if(local.startsWith('src/')||local.startsWith('e2e/scripted-provider/'))
      assert(readFileSync(join(fixture.rootDir,local)).equals(expected),`Installed fixture source mismatch: ${file}`);
  }
  evidence.installedSource={root:installedRoot,fixture:fixture.rootDir,files:files.length};save();
  const prior=json(['wprojects','state',p],p);
  restoreDisabled=prior.enabled===false;
  if(restoreDisabled)cli(['wprojects','enable',p],p);
  const coord=json(['thread','show',manifest.coordinatorThreadId,'--json'],p).thread;
  assert.equal(coord.providerId,PROVIDER);assert(coord.environmentId);
  const original=await nativeConsumerCards(manifest),history=manifest.askers.find(a=>a.kind==='history');assert(history);
  assert.equal(original.get(history.threadId)!.length,201,'Keep the existing 201-card scenario intact before adding density');
  const originalCard=original.get(history.threadId)!.find(c=>c.prompts.includes(history.prompt));assert(originalCard);
  evidence.density=await seedConsumerDensity(manifest,coord.environmentId);save();
  for(const id of [evidence.density.first,evidence.density.last].filter(Boolean))assert(!log(id).some(e=>e.type==='client/turn/requested'),'Empty drafts must not start models');
  // Reuse the already-reserved native worker: spawning after draft density would
  // hit the task cap. Exercise a fresh duplicate at density, against the same
  // original that remains beyond 200 newer history records.
  const asker=json(['thread','show',history.threadId,'--json'],p).thread;assert.equal(asker.providerId,PROVIDER);
  const db=new DatabaseSync(join(data,'bb.db'),{readOnly:true});
  try{
    const records=()=>db.prepare("SELECT key,value FROM plugin_kv WHERE plugin_id='wprojects' AND key LIKE ?").all(`route-outcome:${p}/${history.threadId}/%`) as {key:string;value:string}[];
    const before=new Set(records().map(r=>r.key)),afterTurn=turn(history.threadId);
    cli(['thread','tell',history.threadId,scriptPrompt({kind:'duplicate',prompt:history.prompt}),'--json'],p);
    await idle(history.threadId,afterTurn);
    const fresh=records().filter(r=>!before.has(r.key)).map(r=>JSON.parse(r.value));
    assert.equal(fresh.length,1);const outcome=fresh[0];assert.equal(outcome.kind,'question');assert.equal(outcome.question,history.prompt);
    let receipt:any;
    for(const deadline=Date.now()+180000;Date.now()<deadline;await new Promise(r=>setTimeout(r,1500))){
      const row=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get('route-outcome-delivery:'+outcome.outcomeId) as {value:string}|undefined;
      receipt=row&&JSON.parse(row.value);if(receipt?.state==='terminal-obsolete')break;
    }
    assert.equal(receipt?.state,'terminal-obsolete');assert.equal(receipt.reason,'native-owner-question');
    assert.equal(db.prepare("SELECT count(*) AS n FROM plugin_kv WHERE plugin_id='wprojects' AND key LIKE ?").get(`route-outcome-open-q:${p}/%/${encodeURIComponent(outcome.outcomeId)}`)?.n,0);
    evidence.duplicateAtDensity={outcomeId:outcome.outcomeId,receipt,originalCardId:originalCard.id};save();
  }finally{db.close();}
  const before=await nativeConsumerCards(manifest);
  assert.equal(before.get(history.threadId)!.length,202);assert(before.get(history.threadId)!.some(c=>c.id===originalCard.id));
  const historical=json(['thread','questions','list',history.threadId,'--json'],p);
  assert.equal(historical.length,200);assert(!historical.some((c:any)=>c.id===originalCard.id));
  evidence.seededCards=Object.fromEntries(before);save();
  evidence.phases.before=[];
  await measureConsumers(consumerSurfaces(manifest,before),20,()=>performance.now(),metric=>{evidence.phases.before.push(metric);save();});
  evidence.findings.push(...consumerFindings(evidence.phases.before));save();
  const single=manifest.askers.find(a=>before.get(a.threadId)?.length===1);assert(single,'Reserve one single-card asker for a real answer');
  const card=before.get(single.threadId)![0]!,answerFile=join(data,'question-consumer-answer.json');
  writeFileSync(answerFile,JSON.stringify({revision:card.revision,answers:{decision:{selected:['approve']}}}));
  const beforeAnswer=turn(single.threadId);
  cli(['thread','questions','answer',card.id,single.threadId,'--file',answerFile,'--json'],p);
  assert.equal(json(['thread','questions','show',card.id,single.threadId,'--json'],p).status,'answered');
  await idle(single.threadId,beforeAnswer);
  const after=await nativeConsumerCards(manifest);assert.equal(after.get(single.threadId)!.length,0);
  for(const [id,cards] of before)if(id!==single.threadId)assert.deepEqual(after.get(id),cards);
  evidence.answer={threadId:single.threadId,questionId:card.id,status:'answered'};evidence.phases.afterAnswer=[];save();
  await measureConsumers(consumerSurfaces(manifest,after),1,()=>performance.now(),metric=>{evidence.phases.afterAnswer.push(metric);save();});
  evidence.findings.push(...consumerFindings(evidence.phases.afterAnswer));
  evidence.status=evidence.findings.length?'FAIL':'PASS';save();
  for(const [phase,metrics] of Object.entries(evidence.phases) as [string,any[]][])for(const metric of metrics)
    console.log(`${phase} ${metric.name}: n=${metric.samples.length} p95=${metric.p95.toFixed(1)}ms max=${metric.max.toFixed(1)}ms errors=${metric.failures}`);
  assert.equal(evidence.findings.length,0,evidence.findings.join('\n'));
  console.log(`PASS consumer density=${evidence.density.total}, original=${originalCard.id}, real answer=${card.id}`);
}catch(error){evidence.status='FAIL';evidence.error=String(error);save();throw error;}
finally{if(restoreDisabled)cli(['wprojects','disable',p],p);}
