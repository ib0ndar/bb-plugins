// Isolated-lab e2e for any-harness-coordinator (task 3.1). The scripted ACP agent (acp-fixture/agent.mjs, no network, no
// credentials) is registered as provider-acp custom agent `wpfx` and becomes the Project chat through the real replacement
// path. It drives project tools only through WPFX-CALL prompts, so every claim below is read back from bb or the agent log.
import {deliveryDescriptor} from './lab-descriptor.ts';
import assert from 'node:assert/strict';
import {copyFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {upgradeLab} from './upgrade-lab.ts';
import {deliveryRecords} from './owner-first-delivery.ts';

const lab=upgradeLab(),out=process.argv[2];assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT),state=()=>lab.json(['wprojects','state',project,'--json'],project);
const previous=state().config,nonce=randomUUID().slice(0,8),provider='acp-wpfx';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(what,read,test,ms)=>{const end=Date.now()+ms;for(;;){const v=read();if(test(v))return v;assert(Date.now()<end,what+' timed out');await sleep(2000);}};
const receipt={project,previousCoordinator:previous.coordinatorThreadId,provider,nonce,scenarios:{}};
const save=()=>writeFileSync(join(out,'receipt.json'),JSON.stringify(receipt,null,2));
const pass=(name,evidence)=>{receipt.scenarios[name]={result:'PASS',...evidence};save();console.log(`PASS (${name})`,JSON.stringify(evidence));};

// The agent and its log live under lab data: the lab unit's home and /tmp are read-only.
const dir=join(lab.data,'acp-fixture-'+nonce),agent=join(dir,'agent.mjs'),logPath=join(dir,'agent.log');
mkdirSync(dir,{recursive:true});copyFileSync(new URL('./acp-fixture/agent.mjs',import.meta.url),agent);
process.on('exit',()=>{try{copyFileSync(logPath,join(out,'agent.log'));}catch{}});
const agentLog=()=>existsSync(logPath)?readFileSync(logPath,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
lab.cli(['plugin','config','provider-acp','set','customAgents',JSON.stringify([{id:'wpfx',displayName:'WProjects ACP fixture',command:process.execPath,args:[agent],env:{WPFX_LOG:logPath}}])],project);
await until('ACP fixture listing',()=>{try{return lab.json(['provider','models',provider,'--json'],project).map(m=>m.model);}catch{return [];}},m=>m.includes('fx-later'),120000);
const prompts=()=>agentLog().filter(e=>e.method==='session/prompt');
const cli=args=>{try{return {ok:true,out:lab.cli(args,project)};}catch(error){return {ok:false,out:`${error.stdout??''}${error.stderr??''}`};}};
const replace=extra=>cli(['wprojects','coordinator',project,'--replace','--provider',provider,'--model','fx-later','--effort','medium',...extra,'--yes']);

// (a) The old Claude coordinator's mode is not carried over: no explicit mode, no replacement, nothing created.
const a=replace([]),afterA=state();
assert.equal(a.ok,false,'replacement without a permission mode was accepted: '+a.out);
assert.match(a.out,/needs an explicit permission mode: accept-edits or full \(agent-enforced/);
assert.equal(afterA.config.coordinatorThreadId,previous.coordinatorThreadId,'coordinator changed');
assert.equal(afterA.config.coordinator.providerId,previous.coordinator.providerId);
assert.equal(prompts().length,0,'a prompt reached the fixture');
pass('a',{refusal:a.out.trim().split('\n').at(-1),coordinator:afterA.config.coordinatorThreadId});

// (b) With an explicit mode the ACP agent becomes the Project chat, and its first prompt assigns the coordinator role.
const b=replace(['--permission-mode','full']);
assert.equal(b.ok,true,'replacement failed: '+b.out);
const config=state().config,coordinator=config.coordinatorThreadId;
assert(coordinator&&coordinator!==previous.coordinatorThreadId,'no new coordinator');
assert.deepEqual([config.coordinator.providerId,config.coordinator.model,config.coordinator.effort,config.coordinator.permissionMode],[provider,'fx-later','medium','full']);
const thread=lab.json(['thread','show',coordinator,'--json'],project).thread;
assert.equal(thread.providerId,provider);
const first=(await until('(b) first prompt',prompts,p=>p.length>0,180000))[0];
assert.equal(first.coordinator,true,'the first prompt does not assign the Project chat role: '+JSON.stringify(first));
assert.equal(first.model,'fx-later');
const session=first.sessionId;
const ready=await until('(b) ready',state,s=>s.coordinatorStatus==='ready',180000);
assert.equal(ready.config.coordinatorThreadId,coordinator);
pass('b',{coordinator,thread:{providerId:thread.providerId},config:config.coordinator,firstPrompt:first});

const call=async(scenario,tool,args)=>{
 lab.cli(['thread','tell',coordinator,`WPFX-CASE:${scenario}-${nonce} WPFX-CALL:${tool}:${Buffer.from(JSON.stringify(args)).toString('base64url')}`],project);
 return (await until(`(${scenario}) ${tool}`,()=>agentLog().filter(e=>e.event==='call'&&e.scenario===`${scenario}-${nonce}`),v=>v.length>0,180000))[0];
};

// (c) The ACP Project chat spawns a child on the lab's other provider; the child's outcome reaches it exactly once.
const tag=`WPFX-CHILD-${nonce}`;
const spawned=await call('c','wprojects_spawn',{providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',role:'echo',title:`Child of ACP Project chat ${nonce}`,
 prompt:`Call the wprojects_outcome tool exactly once with kind "result" and summary "${tag}". Do nothing else. Then reply with ${tag}.`});
assert(spawned.isError===false&&spawned.result?.ok===true,'(c) spawn refused: '+JSON.stringify(spawned));
assert.equal(spawned.sessionId,session,'(c) the spawn did not come from the Project chat session');
const child=spawned.result.threadId;assert(child,'(c) no child thread id');
const childThread=lab.json(['thread','show',child,'--json'],project).thread;
assert.equal(childThread.providerId,'claude-code');assert.equal(childThread.parentThreadId,coordinator);
const delivered=()=>lab.json(['thread','log',coordinator,'--format','json','--all'],project)
 .filter(x=>x.type==='client/turn/requested'&&deliveryDescriptor(x.data)?.reason==='direction-result')
 .flatMap(x=>deliveryRecords(x.data.input)).filter(r=>r.threadId===child);
receipt.scenarios.c={result:'RUNNING',spawn:spawned};save();
process.on('exit',()=>{if(receipt.scenarios.c.result==='PASS')return;try{receipt.scenarios.c.delivered=delivered();receipt.scenarios.c.child=lab.json(['thread','show',child,'--json'],project).thread;save();}catch{}});
await until('(c) delivery to the ACP Project chat',delivered,v=>v.length>0,8*60000);
await sleep(30000);
const records=delivered();
assert.equal(records.length,1,'the ACP Project chat did not receive exactly one record from its child: '+JSON.stringify(records));
assert.equal(records[0].kind,'result');
assert.doesNotMatch(records[0].outcomeId,/\/final-message$/,'the delivery is the last-message fallback, not the child\'s outcome');
assert.match(records[0].summary,new RegExp(tag));
const seen=await until('(c) delivery prompt at the agent',()=>prompts().filter(p=>p.sessionId===session&&p.threads.includes(child)&&!p.call),v=>v.length>0,180000);
pass('c',{spawn:spawned.result,child:{providerId:childThread.providerId,parent:childThread.parentThreadId},delivered:records[0],agentPrompt:seen[0]});

// (d) The ACP Project chat speaks to the owner with wprojects_post.
const text=`ACP Project chat post ${nonce}`;
const posted=await call('d','wprojects_post',{text});
assert(posted.isError===false&&posted.result?.ok===true,'(d) post refused: '+JSON.stringify(posted));
assert.equal(posted.sessionId,session);
pass('d',{post:posted.result});

console.log('PASS any-harness-coordinator: (a)-(d) on the scripted ACP agent');
