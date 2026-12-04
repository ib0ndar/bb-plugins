// Two bounded scenarios on the retained exact-pair upgrade lab only.
// 1: real provider result + helper, current proof/refusals, audited close and native Reopen.
// 2: actual previous-build rollback, retention control, historical queue consumption and re-upgrade.
// Receipt contents below are explicitly synthetic fixture inputs, not product review attestation.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,writeFileSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {closeArgs} from './close-args.ts';
import {checkRetirementHistory,readRetirementFixture} from './retirement-history.ts';
const lab=upgradeLab(),fixture=readRetirementFixture(lab),[out,previous,candidate]=process.argv.slice(2);
assert(out&&/^[a-f0-9]{40}$/.test(previous??'')&&/^[a-f0-9]{40}$/.test(candidate??''),'Expected output previous-sha candidate-sha');mkdirSync(out,{recursive:true});
const project=fixture.normal,coordinator=fixture.coordinator,deadline=Date.now()+30*60000,rows:any[]=[];
const save=()=>writeFileSync(join(out,'verified-close-live.json'),JSON.stringify({previous,candidate,data:lab.data,project,coordinator,rows},null,2));
const note=(name:string,evidence:unknown)=>{rows.push({name,at:new Date().toISOString(),evidence});save();console.log('checked: '+name);};
const invoke=(name:string,args:object,caller=coordinator)=>lab.json(['wprojects','invoke','wprojects_'+name,JSON.stringify(args)],project,caller);
const rpc=(name:string,args:object)=>{const file=join(out,`rpc-${name}.json`);writeFileSync(file,JSON.stringify(args));return lab.json(['plugin','rpc','call','wprojects',name,'--input-file',file,'--json'],project);};
const native=(id:string)=>lab.json(['thread','show',id,'--json']).thread;
const events=(id:string)=>lab.json(['thread','log',id,'--all','--json']) as any[];
const report=(id:string)=>invoke('report',{threadId:id});
const db=new DatabaseSync(`${lab.data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
const meta=(id:string)=>JSON.parse((db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' AND thread_id=?").get(id) as any)?.metadata_json??'{}');
const putMeta=(id:string,value:object)=>db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)').run(id,'wprojects',JSON.stringify(value));
const kv=(key:string)=>JSON.parse((db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key) as any)?.value??'null');
const putKv=(key:string,value:object)=>db.prepare('INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES (?,?,?,?)').run('wprojects',key,JSON.stringify(value),Date.now());
async function until(label:string,fn:()=>any,ms=120000){const end=Math.min(deadline,Date.now()+ms);while(Date.now()<end){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,1000));}throw Error(`Timed out: ${label}`);}
const idle=(id:string)=>until('idle '+id,()=>{const status=native(id).status;assert.notEqual(status,'error','Provider failed: '+id);return status==='idle';});
const binding=(id:string)=>invoke('sweep',{section:'pendingVerification'}).sections?.pendingVerification?.rows.find((r:any)=>r.id===id&&r.revision);
const close=(args:{threadId:string;[k:string]:unknown})=>invoke('resolve',{...args,...closeArgs(invoke,args.threadId)});
const reject=(args:{threadId:string;[k:string]:unknown},reason:string)=>{let result:any;const custody=closeArgs(invoke,args.threadId);try{result=invoke('resolve',{...args,...custody});}catch(error){const stdout=(error as {stdout?:unknown}).stdout;assert(typeof stdout==='string'||Buffer.isBuffer(stdout),'A transport error is not a tool refusal');result=JSON.parse(String(stdout));}assert.equal(result.ok,false,JSON.stringify(result));assert.equal(typeof result.refusal,'string','Structured refusal required');assert(String(result.message).includes(reason),`Expected ${reason}: ${JSON.stringify(result)}`);return result;};
const install=(tree:'previous'|'tree')=>{const path=join(lab.data,tree,'plugins/projects');lab.cli(['plugin','install',path,'--yes']);lab.cli(['plugin','reload','wprojects']);note('installed isolated '+tree,{path});};
const started:string[]=[];
let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
try{
 checkRetirementHistory(lab,fixture.retirementHistory);
 const spawn=(title:string,prompt:string)=>{const r=invoke('spawn',{providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',role:'lifecycle fixture',title,prompt});assert(r.ok,JSON.stringify(r));started.push(r.threadId);return r.threadId as string;};
 const root=spawn('Verified completion fixture','Synthetic lifecycle task. Call wprojects_outcome once with kind=result and summary=VERIFIED_CLOSE_RESULT. Then finish. No edits, other tools, spawning or messaging.');
 await idle(root);
 const verifier=spawn('Independent verifier fixture','Synthetic verifier identity fixture. Reply VERIFIER_READY. No tools, edits, spawning or messaging.');await idle(verifier);
 const repo=lab.json(['project','show',project,'--json']).sources[0].path;
 const helper=lab.json(['thread','spawn','--project',project,'--environment',repo,'--parent-thread',root,'--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','full','--title','Verified helper fixture','--prompt','Synthetic helper. Reply HELPER_READY. No tools, edits, spawning or messaging.','--json']).id;
 started.push(helper);putMeta(helper,{projectChild:true,coordinatorThreadId:coordinator,role:'lifecycle helper fixture'});await idle(helper);
 const current=await until('safe current result binding',()=>binding(root));
 const receipt=join(out,'synthetic-proof-input.txt');writeFileSync(receipt,'Synthetic input exercises binding and field checks; it is not a product PASS receipt.\n');
 const proof={outcomeId:current.outcomeId,latestWorkTurn:current.latestWorkTurn,revision:current.revision,subject:{kind:'git',digest:candidate},review:{status:'PASS',threadId:verifier,subject:candidate,href:receipt},gates:{class:'logic',receipts:['unit','typecheck','build'].map(name=>({name,status:'PASS',subject:candidate,command:'Synthetic fixture input',href:receipt}))},release:{required:false,reason:'Disposable fixture task; no product release in its DoD'}};
 const refused=[reject({threadId:root,verification:{...proof,revision:'f'.repeat(64)}},'result or work revision changed'),reject({threadId:root,verification:{...proof,review:{...proof.review,threadId:root}}},'independent managed verifier required')];
 lab.cli(['thread','pin',helper]);refused.push(reject({threadId:root,verification:proof},'pinned or executor starting'));lab.cli(['thread','unpin',helper]);
 assert(!meta(root).resolved&&!meta(helper).resolved,'Refused close changed metadata');
 note('current result and subtree refusals have no effects',{root,helper,verifier,refused});
 const fresh=await until('binding after unpin',()=>binding(root));Object.assign(proof,{outcomeId:fresh.outcomeId,latestWorkTurn:fresh.latestWorkTurn,revision:fresh.revision});
 browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1680,height:1000},colorScheme:'dark'});
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
 const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('button',{name:/^Tasks/}).first()).first().waitFor();if(await skip.isVisible())await skip.click();
 if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();
 const rootRow=page.getByTestId('group-ready').locator(`button[data-thread-id="${root}"]`);await rootRow.waitFor();await rootRow.focus();
 const closed=close({threadId:root,verification:proof});assert(closed.ok&&closed.status==='complete',JSON.stringify(closed));
 await rootRow.waitFor({state:'hidden'});
 await page.waitForFunction(()=>{const panel=document.querySelector('[data-testid="overview"]');return document.activeElement!==document.body&&panel?.contains(document.activeElement);});
 await page.screenshot({path:join(out,'focus-after-coordinator-close.png'),animations:'disabled'});
 note('live panel preserves focus after coordinator close',{focus:await page.evaluate(()=>({tag:document.activeElement?.tagName,label:document.activeElement?.getAttribute('aria-label'),text:document.activeElement?.textContent}))});
 await browser.close();browser=undefined;
 const key=closed.auditKey,audit=kv(key);assert.equal(audit.status,'complete');
 for(const id of [root,helper]){assert.equal(meta(id).verifiedCloseId,closed.operationId);assert.equal(meta(id).closeReason,'quiet');assert.equal(meta(id).closedAt,audit.closedAt);}
 assert.equal(meta(root).closeCustodyId,closed.custody.recordId);assert.equal(meta(helper).closeCustodyId,undefined);assert(kv('close-custody/v1/'+closed.custody.recordId)?.verifiedCloseId===closed.operationId,'custody record must name the verified close');
 assert.equal(close({threadId:root,verification:proof}).operationId,closed.operationId);
 lab.cli(['plugin','reload','wprojects']);assert.equal(invoke('sweep',{section:'closedByPlugin'}).sections.closedByPlugin.rows.find((r:any)=>r.id===root)?.kind,'verified');
 rpc('setResolved',{threadId:root,resolved:false});assert.equal(meta(root).resolved,false);assert.equal(meta(root).verifiedCloseId,undefined);reject({threadId:root,verification:proof},'result or work revision changed');
 const reopened=await until('new reopened binding',()=>binding(root));Object.assign(proof,{outcomeId:reopened.outcomeId,latestWorkTurn:reopened.latestWorkTurn,revision:reopened.revision});
 const again=close({threadId:root,verification:proof});assert(again.ok,JSON.stringify(again));
 note('audited close, reload, idempotency and native Reopen',{root,helper,closed,again,oldOperationRejected:true});

 // Force only resolvedAt past the archive threshold: preserve closedAt/audit binding.
 const age=Date.now()-10*86400000;
 for(const id of [root,helper])putMeta(id,{...meta(id),resolvedAt:age});
 putMeta(fixture.completed,{...meta(fixture.completed),resolvedAt:age});
 const worktrees=[];
 for(const id of [root,helper]){
  const environmentId=native(id).environmentId;assert(environmentId,'Fixture environment required');
  const response=await fetch(`${process.env.BB_SERVER_URL}/api/v1/environments/${environmentId}`);assert(response.ok,'Environment read failed');const environment=await response.json() as any;
  assert.equal(environment.projectId,project);assert(environment.path,'Fixture worktree path required');
  const path=realpathSync(environment.path);assert(path.startsWith(lab.data+'/'),'Environment is outside isolated lab');
  worktrees.push({id,environmentId,path,inode:statSync(path).ino,head:execFileSync('git',['-C',path,'rev-parse','HEAD'],{encoding:'utf8'}).trim()});
 }
 const auditBytes=JSON.stringify(kv(again.auditKey));install('previous');
 await until('native owner-resolved archive control',()=>native(fixture.completed).archivedAt);
 for(const {id,environmentId,path,inode,head} of worktrees){assert.equal(native(id).archivedAt,null);assert.equal(native(id).environmentId,environmentId);assert(!meta(id).archiveBlockedReason);assert.equal(statSync(path).ino,inode,'Worktree directory replaced');assert.equal(execFileSync('git',['-C',path,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),head,'Worktree HEAD changed');}
 assert.equal(JSON.stringify(kv(again.auditKey)),auditBytes);checkRetirementHistory(lab,fixture.retirementHistory);
 note('previous build retains every aged plugin-closed member; owner control archives',{worktrees,control:fixture.completed,auditKey:again.auditKey});
 // Old native Reopen cannot know verifiedCloseId; the missing guard makes any leftover inactive.
 rpc('setResolved',{threadId:root,resolved:false});assert.equal(meta(root).closeReason,undefined);
 lab.cli(['thread','tell',root,'Synthetic quiet-housekeeping fixture. Reply QUIET_READY. Do not use any tools, report a result, edit files, spawn or message.']);await idle(root);
 const candidateAfterSeq=Math.max(0,...events(coordinator).map(e=>e.seq)),candidateInstalledAt=Date.now();
 install('tree');assert.notEqual(report(root).latestWork?.state,'outcome','Quiet fixture must have no current result');
 assert(!invoke('sweep',{section:'closedByPlugin'}).sections.closedByPlugin.rows.some((r:any)=>r.id===root));
 checkRetirementHistory(lab,fixture.retirementHistory);
 putKv('close-config',{quietMinutes:1,dailyMinutes:1});
 // Real elapsed quiet time; no fabricated idle event or production clock change.
 // Match the model's subtree clock, including the fresh Reopen epoch. A stale
 // latestAttentionAt alone can trigger the startup pass before Reopen is quiet.
 const quietAt=()=>Math.max(...[root,helper].map(id=>{const thread=native(id);return Math.max(thread.latestAttentionAt||thread.updatedAt||0,meta(id).reopenedAt??0);}));
 await until('one minute of real quiet',()=>Date.now()-quietAt()>65000,90000);
 // The startup pass may advance lastAt during that wait. Make this disposable
 // schedule due only once the real quiet window has elapsed, before reloading.
 const pass=kv('close-sweep:'+project)??{};assert(!pass.cycle,'Previous fixture pass must be settled');
 putKv('close-sweep:'+project,{...pass,startedAt:age,lastAt:Date.now()-120000});
 lab.cli(['plugin','reload','wprojects']);await until('quiet close after old reopen',()=>meta(root).resolved&&meta(root).closeReason==='quiet',150000);
 assert.equal(meta(root).verifiedCloseId,undefined);assert.equal(JSON.stringify(kv(again.auditKey)),auditBytes);
 note('re-upgrade and quiet close do not revive old verification',{root,metadata:meta(root)});

 // Test the actual previous parser against a newly emitted hidden native sweep request.
 const wake=await until('new hidden sweep request',()=>events(coordinator).reverse().find(e=>e.seq>candidateAfterSeq&&e.createdAt>=candidateInstalledAt&&e.type==='client/turn/requested'&&JSON.stringify(e.data.input).includes('wprojects.sweep/1')),120000);
 const part=wake.data.input.find((p:any)=>p.type==='text'&&p.text.includes('wprojects.sweep/1'));
 const lines=String(part.text).split('\n');const wire=lines.map(line=>{try{return JSON.parse(line);}catch{return null;}}).find(v=>v?.schema==='wprojects.sweep/1');assert(wire,'Typed sweep envelope not found');
 const old=await import(pathToFileURL(join(lab.data,'previous/plugins/projects/src/types.ts')).href);assert.equal(old.parseSweepEnvelope(wire).schema,'wprojects.sweep/1');
 assert(wire.counts.awaitingOwner!==undefined&&wire.counts.pendingVerification===undefined,'Wire alias changed');
 note('actual previous reader accepts candidate-emitted sweep/1',{requestId:wake.data.requestId,descriptor:wake.data.serviceTurn,counts:wire.counts});
 // Queued legacy requests retain identity through both installs, then execute exactly once.
 for(const [kind,{target,row}] of Object.entries(fixture.retirementHistory).filter(([k])=>['legacyReturn','wake'].includes(k)) as [string,any][]){
  lab.cli(['thread','stop',target]);
  await until('stopped queue target',()=>!['active','starting','stopping'].includes(native(target).status));
  lab.cli(['thread','queue','send',target,row.id]);await idle(target);
  const sent=events(target).filter(e=>e.type==='client/turn/requested'&&(kind==='legacyReturn'?JSON.stringify(e.data.input).includes('RETIREMENT_RETURN_ONCE'):e.data.serviceTurn?.deliveryId==='retirement-old-wake'));
  assert.equal(sent.length,1,`${kind} must execute once`);assert(!lab.json(['thread','queue','list',target,'--include-service','--json']).some((q:any)=>q.id===row.id));
  note('historical '+kind+' consumed once',{queueId:row.id,requestId:sent[0].data.requestId,input:sent[0].data.input});
 }
 note('two lifecycle scenarios complete',{root,helper,verifier});
}catch(error){rows.push({status:'FAIL',error:String(error)});save();throw error;}
finally{await browser?.close();db.close();for(const id of started)try{lab.cli(['thread','stop',id]);}catch{}save();}
