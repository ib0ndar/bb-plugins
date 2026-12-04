// Isolated-lab e2e for any-provider-spawn (tasks 4.3, 4.4). A scripted ACP agent (acp-fixture/agent.mjs, no network,
// no credentials) is registered as provider-acp custom agent `wpfx`; managed children start on it through the real
// wprojects_spawn path. Nothing answers a child's permission request; an ACP child's wprojects_outcome carries the provider
// turn origin (core c49ecff3) and reaches its parent exactly once (tasks 4.4(e)). The fixture logs each reasoning level
// bb sends and the role named in each prompt's session instructions, so (b) and the role delivery are checked, not assumed.
import {deliveryDescriptor} from './lab-descriptor.ts';
import assert from 'node:assert/strict';
import {copyFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {modelsFixture} from './models-fixture.ts';
import {upgradeLab} from './upgrade-lab.ts';
import {deliveryRecords} from './owner-first-delivery.ts';
import {labJson} from './question-consumer-density.ts';

const lab=upgradeLab(),out=process.argv[2];assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT),state=()=>lab.json(['wprojects','state',project,'--json'],project);
const coordinator=state().config.coordinatorThreadId,nonce=randomUUID().slice(0,8),provider='acp-wpfx';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(what,read,test,ms)=>{const end=Date.now()+ms;for(;;){const v=read();if(test(v))return v;assert(Date.now()<end,what+' timed out');await sleep(2000);}};
const receipt={project,coordinator,provider,nonce,scenarios:{}};
const save=()=>writeFileSync(join(out,'receipt.json'),JSON.stringify(receipt,null,2));
const pass=(name,evidence)=>{receipt.scenarios[name]={result:'PASS',...evidence};save();console.log(`PASS (${name})`,JSON.stringify(evidence));};

// The agent and its log live under lab data: the lab unit's home and /tmp are read-only.
const dir=join(lab.data,'acp-fixture-'+nonce),agent=join(dir,'agent.mjs'),logPath=join(dir,'agent.log');
mkdirSync(dir,{recursive:true});copyFileSync(new URL('./acp-fixture/agent.mjs',import.meta.url),agent);
// Evidence survives a failure: the lab data (and this log) may be purged after the run.
process.on('exit',()=>{try{copyFileSync(logPath,join(out,'agent.log'));}catch{}});
const agentLog=()=>existsSync(logPath)?readFileSync(logPath,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
lab.cli(['plugin','config','provider-acp','set','customAgents',JSON.stringify([{id:'wpfx',displayName:'WProjects ACP fixture',command:process.execPath,args:[agent],env:{WPFX_LOG:logPath}}])],project);

// 4.3: bb lists all three models; refining fx-plain makes it `known` with no efforts, fx-later stays `unknown`.
const models=selected=>lab.json(['provider','models',provider,'--json',...(selected?['--selected-model',selected]:[])],project);
const byId=list=>Object.fromEntries(list.map(m=>[m.model,{discovery:m.reasoningDiscovery,efforts:m.supportedReasoningEfforts.map(e=>e.reasoningEffort)}]));
await until('ACP fixture listing',()=>{try{return byId(models());}catch{return {};}},m=>['fx-effort','fx-plain','fx-later'].every(id=>m[id]),120000);
models('fx-plain');
const listed=byId(models());
assert.deepEqual(listed['fx-effort'],{discovery:'known',efforts:['low','medium','high']},JSON.stringify(listed));
assert.deepEqual(listed['fx-plain'],{discovery:'known',efforts:[]},JSON.stringify(listed));
assert.deepEqual(listed['fx-later'],{discovery:'unknown',efforts:[]},JSON.stringify(listed));
// A fresh WProjects catalog read: the plugin sees the refined host catalog and the provider's agent-enforced modes.
const wp=lab.json(['wprojects','profiles',project,'providers','--json'],project).providers.find(p=>p.id===provider);
assert(wp,'WProjects lists the ACP fixture provider');assert.equal(wp.state,'ready');assert.equal(wp.permissionEnforcement,'agent-enforced');
assert.deepEqual([...wp.models].sort(),['fx-effort','fx-later','fx-plain']);
pass('4.3 listing',{listed,wprojects:wp});

const spawn=(scenario,args,body='Reply ok.')=>{
 const input={providerId:provider,role:'echo',title:`ACP fixture ${scenario} ${nonce}`,prompt:`WPFX-CASE:${scenario}-${nonce} ${body}`,...args};
 try{return lab.json(['wprojects','invoke','wprojects_spawn',JSON.stringify(input)],project,coordinator);}
 catch(error){if(error.stdout)return JSON.parse(error.stdout);throw error;}
};
const prompts=scenario=>agentLog().filter(e=>e.method==='session/prompt'&&e.scenario===`${scenario}-${nonce}`);
const ran=async scenario=>(await until(`${scenario} prompt`,()=>prompts(scenario),p=>p.length>0,180000))[0];

// S3: card selection uses the same real ACP provider, with no paid model call.
if(process.env.WPROJECTS_MODELS_CUTOVER==='1') {
 const models=modelsFixture(),id='cutover-card';
 models.edit({kind:'saveCard',projectId:project,card:{id,name:'Cutover card',recommendedUse:'Synthetic card spawn',providerId:provider,model:'fx-effort',effort:{min:'low',default:'low',max:'high'},permissionMode:'full',enabled:true,fallback:[],autoFallback:false,explicitOnly:false}});
 const card=lab.json(['wprojects','invoke','wprojects_spawn',JSON.stringify({profile:id,role:'echo',title:'S3 card spawn',prompt:`WPFX-CASE:card-${nonce} Reply ok.`})],project,coordinator);
 assert.equal(card.ok,true,JSON.stringify(card));assert.equal(card.profile,id);
 const execution=await ran('card');assert.equal(execution.model,'fx-effort');assert.equal(execution.effort,'low');
 await until('Card child idle',()=>lab.json(['thread','show',card.threadId,'--json']).thread,t=>t.status==='idle',180000);
 pass('S3 card spawn',{spawn:card,ran:execution});
}

// (c) before any spawn, so the counters compare only this call.
const before=state();
const refused=spawn('c',{model:'fx-effort',permissionMode:'auto'});
const after=state();
assert.equal(refused.ok,false,JSON.stringify(refused));
assert.match(refused.message,/permission mode auto is not supported by acp-wpfx; supported: accept-edits, full \(agent-enforced/);
assert.deepEqual(after.counters,before.counters,'counters changed');assert.deepEqual(after.state.rateWindows,before.state.rateWindows,'rate windows changed');
assert.equal(prompts('c').length,0);
pass('c',{refused,counters:after.counters});

// (e) first: its routine delivery takes the longest.
const tag=`WPFX-OUTCOME-${nonce}`;
const e=spawn('e',{model:'fx-effort',effort:'low',permissionMode:'full'},`WPFX-DO-OUTCOME:${tag}`);
assert.equal(e.ok,true,JSON.stringify(e));

const a=spawn('a',{model:'fx-effort',effort:'high',permissionMode:'full'});
assert.equal(a.ok,true,JSON.stringify(a));assert.equal(a.effort,'high');
for(const k of ['effortIgnored','effortRequested','effortUnverified'])assert(!(k in a),k+' on (a)');
const aRun=await ran('a');assert.equal(aRun.model,'fx-effort');assert.equal(aRun.effort,'high');
pass('a',{spawn:a,ran:aRun});

const b=spawn('b',{model:'fx-plain',effort:'high',permissionMode:'full'});
assert.equal(b.ok,true,JSON.stringify(b));assert.equal(b.effort,null);assert.equal(b.effortIgnored,'high');
const bRun=await ran('b');assert.equal(bRun.model,'fx-plain');assert.equal(bRun.effort,null);
const bEffort=agentLog().filter(x=>x.method==='session/set_config_option'&&x.configId==='effort'&&x.sessionId===bRun.sessionId);
assert.deepEqual(bEffort,[],'bb sent a reasoning level to a model without one');
pass('b',{spawn:b,ran:bRun,effortRequests:bEffort.length});

const f=spawn('f',{model:'fx-later',effort:'high',permissionMode:'full'});
assert.equal(f.ok,true,JSON.stringify(f));assert.equal(f.effort,null);assert.equal(f.effortRequested,'high');assert.equal(f.effortUnverified,true);
const fRun=await ran('f');assert.equal(fRun.model,'fx-later');
// Discovery completes for fx-later; the receipt never claimed a level, whatever the session actually ran at.
const discovered=byId(models('fx-later'))['fx-later'];
assert.deepEqual(discovered,{discovery:'known',efforts:['low','medium','high']});
pass('f',{spawn:f,ran:fRun,sessionRanAtHigh:fRun.effort==='high',discoveredAfter:discovered,receiptClaimed:f.effort});

// (d) Nothing answers a child's permission request. In the agent-started spawn turn bb denies it by its own policy
// (resolvePermissionEscalation: initiator agent → deny), so no interaction exists; in an owner-started turn it stays pending.
const d=spawn('d',{model:'fx-effort',effort:'low',permissionMode:'accept-edits'},'WPFX-DO-PERMISSION');
assert.equal(d.ok,true,JSON.stringify(d));
const interactions=()=>lab.json(['thread','interactions','list',d.threadId,'--json'],project);
const answers=scenario=>agentLog().filter(x=>x.event==='permission-response'&&x.scenario===`${scenario}-${nonce}`);
receipt.scenarios.d={result:'RUNNING',spawn:d};save();
process.on('exit',()=>{if(receipt.scenarios.d.result==='PASS')return;try{receipt.scenarios.d.interactions=interactions();receipt.scenarios.d.agent=agentLog().filter(x=>/^d2?-/.test(x.scenario??''));save();}catch{}});
await ran('d');
const denied=(await until('(d1) bb policy answer',()=>answers('d'),v=>v.length>0,60000))[0];
assert.equal(denied.answer?.outcome?.optionId,'no',JSON.stringify(denied));assert.deepEqual(interactions(),[],'agent-started turn created an interaction');
lab.cli(['thread','tell',d.threadId,`WPFX-CASE:d2-${nonce} WPFX-DO-PERMISSION`],project);
await ran('d2');
const open=await until('(d2) pending permission',interactions,v=>v.some(i=>i.status==='pending'),120000);
const pendingId=open.find(i=>i.status==='pending').id;
await sleep(30000);
assert(interactions().some(i=>i.id===pendingId&&i.status==='pending'),'permission request was answered');
assert.equal(answers('d2').length,0,'a permission response reached the agent');
const plan=(await labJson('/threads/plans',{threadIds:[d.threadId]})).plans[d.threadId];
assert.equal(plan.ownAttention,'needs_input');
const row=lab.json(['wprojects','invoke','wprojects_report',JSON.stringify({threadId:d.threadId})],project,coordinator).tasksBoard.rows.find(r=>r.threadId===d.threadId);
assert(row&&row.ownAttention==='needs_input'&&row.group==='needsYou','wprojects_report does not show the held request: '+JSON.stringify(row));
const told=lab.json(['thread','log',d.threadId,'--format','json','--all'],project).filter(x=>x.type==='client/turn/requested').map(x=>x.data.initiator);
assert.equal(told[0],'agent','spawn turn not agent-started');assert.equal(told.at(-1),'user','tell turn not owner-started');
pass('d',{spawn:d,agentStarted:{initiators:told,answer:denied.answer,interactions:0},ownerStarted:{pendingInteraction:pendingId,heldMs:30000,ownAttention:plan.ownAttention,attentionInteractionIds:plan.attentionInteractionIds,report:{group:row.group,ownAttention:row.ownAttention}}});

// (e) 4.4(e): the ACP bridge carries the provider turn origin on item/tool/call (core c49ecff3, daily 0.50.1+werserk.10),
// so the child's wprojects_outcome is accepted and the parent receives that outcome exactly once, with no last-message fallback.
const sent=await until('(e) outcome call',()=>agentLog().filter(x=>x.event==='outcome'&&x.tag===tag),v=>v.length>0,180000);
assert.equal(sent.length,1);
assert(sent[0].isError===false&&!sent[0].error,`4.4(e): the ACP child's wprojects_outcome was refused (${JSON.stringify(sent[0])})`);
const fromE=()=>lab.json(['thread','log',coordinator,'--format','json','--all'],project)
 .filter(x=>x.type==='client/turn/requested'&&deliveryDescriptor(x.data)?.reason==='direction-result')
 .flatMap(x=>deliveryRecords(x.data.input)).filter(r=>r.threadId===e.threadId||JSON.stringify(r).includes(tag));
receipt.scenarios.e={result:'RUNNING',spawn:e,outcomeCall:sent[0]};save();
process.on('exit',()=>{if(receipt.scenarios.e.result==='PASS')return;try{receipt.scenarios.e.delivered=fromE();receipt.scenarios.e.thread=lab.json(['thread','show',e.threadId,'--json'],project).thread;
 receipt.scenarios.e.agent=agentLog().filter(x=>x.pid===sent[0].pid);save();}catch{}});
await until('(e) outcome at the parent',fromE,v=>v.length>0,8*60000);
await sleep(30000);
const records=fromE();
assert.equal(records.length,1,'the parent did not receive exactly one record from the ACP child: '+JSON.stringify(records));
assert.equal(records[0].kind,'result');
assert.equal(records[0].summary,tag,'the parent did not receive the child\'s own outcome: '+JSON.stringify(records[0]));
assert.doesNotMatch(records[0].outcomeId,/\/final-message$/,'the parent received the last-message fallback, not the outcome');
const eRole=prompts('e')[0];assert.equal(eRole.role,'echo','role instructions did not reach the ACP child: '+JSON.stringify(eRole));
pass('e',{spawn:e,outcomeCall:sent[0],parentReceived:records[0],childRole:eRole.role,instructionsHead:eRole.instructionsHead});

lab.cli(['thread','stop',d.threadId],project);
console.log('PASS any-provider-spawn: (a)-(f) on the scripted ACP agent');
