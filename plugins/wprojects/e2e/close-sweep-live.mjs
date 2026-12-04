// Live lab case of openspec/changes/close-and-sweep (tasks 1.2, 1.3, 7.2), on an isolated lab only.
// A real Claude Haiku task ends a turn, the lab knob `close-config` is seeded to quiet 2 min / daily 1 min, and two plugin reloads stand in for the hourly
// tick (the 30 s start timer fires the daily pass). Expected: the first pass records a start point; the second leaves the quiet task open; a labelled historical close is then seeded,
// archives nothing; an owner message then reopens it. If the task reported a result it awaits coordinator verification and must NOT close (negative path).
// Usage (lab env from `scripts/lab.sh env` + fixture.env): node --experimental-strip-types e2e/close-sweep-live.mjs <outDir>
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {p4Custody} from './p4-archive-upgrade.ts';
import {completedP4TimerPass,heldP4Manifest,sameP4Custody,retainedP4Thread} from './p4-archive-observations.ts';
const lab=upgradeLab();const out=process.argv[2];if(!out)throw Error('Output dir required');mkdirSync(out,{recursive:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const db=new DatabaseSync(`${lab.data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
const kvGet=key=>{const r=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key);return r?JSON.parse(r.value):null;};
const kvPut=(key,value)=>db.prepare('INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES (?,?,?,?)').run('wprojects',key,JSON.stringify(value),Date.now());
const meta=id=>{const r=db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE thread_id=? AND plugin_id='wprojects'").get(id);return r?JSON.parse(r.metadata_json):{};};
const log=[];const note=(event,data={})=>{const row={at:new Date().toISOString(),event,...data};log.push(row);console.log(JSON.stringify(row));};
const until=async(what,test,seconds)=>{const end=Date.now()+seconds*1000;while(Date.now()<end){const v=test();if(v)return v;await sleep(5000);}note('timeout',{what});return null;};
const fail=[];const check=(name,ok,detail={})=>{note(ok?'pass':'FAIL',{name,...detail});if(!ok)fail.push(name);};
const openChat=async(page,id,title,reply,label)=>{
  await page.goto(process.env.BB_SERVER_URL);await page.waitForTimeout(1500);
  const skip=page.getByRole('button',{name:'Skip setup'});
  if(await skip.isVisible()){await skip.click();await skip.waitFor({state:'hidden'});}
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${id}`);
  await page.waitForLoadState('networkidle');
  try{
    await page.getByText(title,{exact:true}).first().waitFor();
    await page.getByText(reply,{exact:true}).first().waitFor();
  }finally{
    writeFileSync(join(out,label+'.txt'),JSON.stringify({url:page.url(),text:await page.locator('body').innerText()},null,2));
    await page.screenshot({path:join(out,label+'.png'),fullPage:true});
  }
};


const repo=join(lab.data,'close-live-'+Date.now());mkdirSync(repo,{recursive:true});execFileSync('git',['init','-q',repo]);
const project=lab.json(['project','create','--name','Close sweep live '+Date.now(),'--root',repo,'--json']).id;lab.project(project);lab.cli(['wprojects','enable',project]);
const spawn=(title,prompt,parent,extra=[])=>lab.json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt',prompt,...extra,'--json']).id;
const coordinator=spawn('Close live coordinator','Reply with the single word ready. Use no tools.',null,['--permission-mode','full']);
lab.cli(['thread','wait',coordinator,'--timeout','120']);
lab.cli(['wprojects','coordinator',project,'--thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
kvPut('close-config',{quietMinutes:2,dailyMinutes:1});
const task=spawn('Close live task','Reply with the single word done. Use no tools.',coordinator,['--permission-mode','full']);
db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)').run(task,'wprojects',JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,resolved:false,role:'close live task'}));
lab.cli(['thread','wait',task,'--timeout','120']);
note('setup',{project,coordinator,task});

// Probe 1.2: reading the thread does not advance its activity; record the host fields before and after.
const row=()=>lab.json(['thread','show',task,'--json']).thread??{};
const before=row();lab.cli(['thread','log',task]);const after=row();
check('CLI read does not move activity',before.updatedAt===after.updatedAt&&before.latestAttentionAt===after.latestAttentionAt,{before,after});
const resolveFile=join(out,'resolve.json');
for(const resolved of [true,false]){
  writeFileSync(resolveFile,JSON.stringify({threadId:task,resolved}));
  lab.cli(['plugin','rpc','call','wprojects','setResolved','--input-file',resolveFile,'--json'],project);
}
const patched=row();
check('plugin metadata patch does not move host activity',before.updatedAt===patched.updatedAt&&before.latestAttentionAt===patched.latestAttentionAt,{before,after:patched});
check('SDK exposes the stable attention field',typeof patched.latestAttentionAt==='number',{latestAttentionAt:patched.latestAttentionAt});
const browser=await chromium.launch({headless:true});
try{
  const page=await browser.newPage();
  await openChat(page,task,'Close live task','done','task-open');
  const opened=row();
  check('UI opening does not move attention',patched.latestAttentionAt===opened.latestAttentionAt,{before:patched,after:opened});
}finally{await browser.close();}

// Pass 1: first activation records the start point only.
lab.cli(['plugin','reload','wprojects']);
const started=await until('first activation',()=>kvGet('close-sweep:'+project),120);
check('first activation records a start point and closes nothing',!!started&&!meta(task).resolved,{state:started});

// Wait out the 1 min daily interval and 2 min quiet window, then trigger pass 2.
await sleep(150_000);
const sweep=()=>{try{return lab.json(['wprojects','invoke','wprojects_sweep','{}'],project,coordinator);}catch(error){return {error:String(error.message).slice(0,200)};}};
const reported=JSON.stringify(sweep()?.sections?.pendingVerification?.rows??[]).includes(task);
note('sweep-before',{pendingVerification:reported});
const coordinatorBefore=lab.json(['thread','show',coordinator,'--json']).thread;
lab.cli(['plugin','reload','wprojects']);
const closed=await until('daily observation',()=>{const s=kvGet('close-sweep:'+project);return s&&!s.cycle&&s.lastAt>started.lastAt;},150);
check('quiet time never resolves the task',!!closed&&!meta(task).resolved,{meta:meta(task)});
if(reported){
  check('fixture must exercise quiet close, not pendingVerification',false,{meta:meta(task)});
}else{
  // Explicitly labelled synthetic legacy state for the retained P4 custody checks.
  db.prepare("UPDATE thread_plugin_metadata SET metadata_json=? WHERE thread_id=? AND plugin_id='wprojects'").run(JSON.stringify({...meta(task),resolved:true,resolvedAt:Date.now(),resolvedBy:'tool',closeReason:'quiet',closedAt:Date.now()}),task);
  check('historical close fixture seeded',{...meta(task)}.resolved===true);
  check('closing archives nothing',row().archivedAt==null,{archivedAt:row().archivedAt});
  const st=kvGet('close-sweep:'+project);note('state-after-pass',{state:st});
  check('the pass is recorded',!!st&&st.lastAt>started.lastAt,{state:st});
  const listed=sweep();check('closedByPlugin lists it for rollback',JSON.stringify(listed?.sections?.closedByPlugin?.rows??[]).includes(task),{listed:listed?.sections?.closedByPlugin});
  // Probe 1.3: native accepted request, typed hidden descriptor, counts-only input and actual rendered chat.
  const request=await until('hidden sweep request',()=>lab.json(['thread','log',coordinator,'--all','--json']).findLast(e=>e.type==='client/turn/requested'&&e.data.serviceTurn?.reason==='coordinator-background'),120);
  writeFileSync(join(out,'coordinator-events.json'),JSON.stringify(lab.json(['thread','log',coordinator,'--all','--json']),null,2));
  check('sweep uses a hidden native service request',request?.data.serviceTurn.visibility==='hidden',{descriptor:request?.data.serviceTurn});
  const envelope=JSON.stringify(request?.data??{});
  check('service request carries the counts-only envelope',envelope.includes('wprojects.sweep/1')&&!envelope.includes('Close live task'),{request:request?.data});
  await until('hidden service settled',()=>!['active','starting','stopping'].includes(lab.json(['thread','show',coordinator,'--json']).thread.status),120);
  const coordinatorAfter=lab.json(['thread','show',coordinator,'--json']).thread;
  note('hidden-service-activity',{before:coordinatorBefore,after:coordinatorAfter});
  check('hidden service preserves attention clock',coordinatorBefore.latestAttentionAt===coordinatorAfter.latestAttentionAt,{before:coordinatorBefore.latestAttentionAt,after:coordinatorAfter.latestAttentionAt});
  const chatBrowser=await chromium.launch({headless:true});
  try{
    const page=await chatBrowser.newPage();
    const projectName=lab.json(['project','show',project,'--json']).name;
    await openChat(page,coordinator,projectName,'ready','coordinator-open');
    const text=await page.locator('body').innerText();writeFileSync(join(out,'coordinator-rendered.txt'),text);
    check('hidden envelope is absent from rendered chat',!text.includes('wprojects.sweep/1'));
    await page.screenshot({path:join(out,'hidden-sweep.png'),fullPage:true});
  }finally{await chatBrowser.close();}
  // P4 transition: both kinds remain held, even aged. Prove the shared timer ran
  // with a fresh daily-pass receipt; absence of archive after a timeout is not proof.
  const control=spawn('Owner archive control','Reply exactly done. Use no tools.',coordinator,['--permission-mode','full']);
  lab.cli(['thread','wait',control,'--timeout','120']);
  const old=Date.now()-10*86400000;
  const putMeta=(id,value)=>db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)').run(id,'wprojects',JSON.stringify(value));
  putMeta(task,{...meta(task),resolvedAt:old,closedAt:old});
  putMeta(control,{projectChild:true,coordinatorThreadId:coordinator,resolved:true,resolvedAt:old,resolvedBy:'app'});
  const expectedTask=meta(task),expectedControl=meta(control);
  const tickBefore={...kvGet('close-sweep:'+project),lastAt:Date.now()-120_000};
  if(tickBefore.cycle)throw Error('Fixture must begin with no pending daily cycle');
  kvPut('close-sweep:'+project,tickBefore);
  const beforeTimer=p4Custody(lab.data),timerStartedAt=Date.now();
  lab.cli(['plugin','reload','wprojects']);
  const ticked=await until('P4 shared timer receipt',()=>{const state=kvGet('close-sweep:'+project);return completedP4TimerPass(state,tickBefore,timerStartedAt)?state:null;},120);
  check('P4 shared timer completed the aged archive hook and daily pass',!!ticked,{before:tickBefore,after:ticked});
  try{const after=p4Custody(lab.data);assert.deepEqual(after.metadata,beforeTimer.metadata);assert.deepEqual(after.queues,beforeTimer.queues);assert.deepEqual(after.kv.filter(r=>r.key.startsWith('resolution-audit:')),beforeTimer.kv.filter(r=>r.key.startsWith('resolution-audit:')));check('P4 timer retains exact metadata, audit and queued custody',true);}
  catch(error){check('P4 timer retains exact metadata and queued custody',false,{error:String(error)});}
  for(const [id,expected,label] of [[control,expectedControl,'owner-resolved'],[task,expectedTask,'plugin-closed']]){
    try{retainedP4Thread(lab.json(['thread','show',id,'--json']).thread,meta(id),expected);check(`${label} remains retained after the aged timer`,true);}
    catch(error){check(`${label} remains retained after the aged timer`,false,{error:String(error)});}
  }
  // Remove only disposable fixture cursor rows to require a real native replay.
  // Reading must not recreate either journal, unlike the normal durable reader.
  for(const id of [task,control])db.prepare("DELETE FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").run('route-outcome-observed:host/'+id);
  check('P4 fixture has real work events to replay',lab.json(['thread','log',task,'--all','--json']).some(e=>e.type==='turn/started'));
  const custodyBefore=p4Custody(lab.data);
  try{
    const discovery=lab.json(['wprojects','invoke','wprojects_sweep',JSON.stringify({section:'archiveCandidates'})],project,coordinator);
    const manifest=heldP4Manifest(discovery);
    check('read-only discovery barrier completed after the archive pass',true);
    check('P4 discovery includes both resolved fixture kinds',manifest.rows.some(r=>r.id===control)&&manifest.rows.some(r=>r.id===task),{manifest});
    sameP4Custody(custodyBefore,p4Custody(lab.data));
    check('P4 discovery writes no journal/KV, metadata or queue bytes',true);
    writeFileSync(join(out,'p4-discovery.json'),JSON.stringify({manifest,custody:custodyBefore},null,2));
  }catch(error){check('P4 discovery writes no journal/KV, metadata or queue bytes',false,{error:String(error)});}
  // Reopen by an owner message: keys cleared, reopenedAt set.
  lab.cli(['thread','tell',task,'Reopened by the owner for the live check. Reply ok.']);
  const reopened=await until('reopen',()=>meta(task).resolved===false&&meta(task).closeReason===undefined,90);
  check('an owner message reopens it, clears the keys and stamps reopenedAt',!!reopened&&typeof meta(task).reopenedAt==='number',{meta:meta(task)});
}
writeFileSync(join(out,'log.jsonl'),log.map(r=>JSON.stringify(r)).join('\n')+'\n');
note('done',{out,failed:fail});
process.exit(fail.length?1:0);
