import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,symlinkSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {quiet,ownedDirectory,assetFile,assertZeroProviderTurns} from './harness.mjs';
import {durable} from './intake/pending-send-intake-contract.mjs';
import {DatabaseSync} from 'node:sqlite';
test('held preparation shares a 7s budget across pages and fails explicitly at the boundary',async()=>{
 const {heldBudget}=await import('./intake/pending-send-intake-contract.mjs');let now=1000;
 const budget=heldBudget(now,()=>now),timeouts=[];
 const page={setDefaultTimeout:ms=>timeouts.push(ms),setDefaultNavigationTimeout:ms=>timeouts.push(ms)};
 assert.equal(budget.remaining(),7000);
 await budget.step(page,async()=>{now+=4000;});assert.equal(budget.remaining(),3000);
 await budget.step(page,async()=>{now+=2999;});assert.equal(budget.remaining(),1);
 await assert.rejects(()=>budget.step(page,async()=>{now++;throw Error('selector timeout');}),error=>error.code==='CONTROLLED_FIXTURE_BUDGET_EXHAUSTED'&&error.message.includes('7s'));
 assert.throws(budget.remaining,error=>error.code==='CONTROLLED_FIXTURE_BUDGET_EXHAUSTED');
 assert.deepEqual(timeouts,[7000,7000,3000,3000,1,1]);
});
test('trace setup precedes arm and failure still retains diagnostics',async()=>{
 const {admissionScenario}=await import('./intake/pending-send-intake-driver.mjs');
 const out=mkdtempSync(join(tmpdir(),'held-release-'));let released=0,closed=0;
 const root={waitFor:async()=>{}},page={goto:async()=>{},getByRole:()=>({isVisible:async()=>false}),locator:()=>({filter:()=>({last:()=>root})}),context:()=>({newCDPSession:async()=>{throw Error('trace setup failed');}}),close:async()=>{closed++;}};
 const fixture={project:'proj_fixture',out,lab:{},parked:()=> 'thr_fixture',arm:()=>({release(){released++;}})};
 try{
  await assert.rejects(()=>admissionScenario({newPage:async()=>({...page,on(){}})},fixture,'native'),/trace setup failed/);
  assert.equal(released,0);assert.equal(closed,2);const receipt=JSON.parse(readFileSync(join(out,'native-admission.json')));assert.equal(receipt.thread,'thr_fixture');assert(receipt.journalEvidence.A.snapshot.error);assert(receipt.journalEvidence.B.snapshot.error);
 }finally{rmSync(out,{recursive:true,force:true});}
});
function durableFixture(){
 const proof=JSON.parse(readFileSync(new URL('./test-fixtures/live-8-transferred.json',import.meta.url),'utf8'));
 const {row,event,request}=proof,admission=JSON.parse(row.admission_receipt).admission;
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE events(thread_id TEXT,type TEXT,data TEXT,sequence INTEGER); CREATE TABLE queued_thread_messages(id TEXT,thread_id TEXT,content TEXT)');
 db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(event.thread_id,event.type,event.data,event.sequence);
 const check=()=>durable(row,admission,row.thread_id,row.client_submission_id,'pending-proof-A1-369f320d-4459-4d3b-9c72-eadad6ff4175',{db,request});
 return {...proof,admission,db,check};
}
test('durable accepts the actual compacted live-8 intake only with independently stored native input',()=>{
 const f=durableFixture();try{
  assert.equal(f.check(),f.row);
  assert.throws(()=>durable(f.row,f.admission,f.row.thread_id,f.row.client_submission_id,'pending-proof-A1-369f320d-4459-4d3b-9c72-eadad6ff4175'));
 }finally{f.db.close();}
});
test('durable never accepts NULL envelopes for sealed preparation, failure or cancellation',()=>{
 const f=durableFixture();try{for(const state of ['pending','preparing','failed','cancelled']){f.row.state=state;assert.throws(f.check);}}finally{f.db.close();}
});
test('compacted durable rejects missing, mismatched or fabricated native custody',()=>{
 const mutations=[
  f=>{f.row.native_handoff=null;},f=>{f.row.native_receipt=null;},
  f=>{f.row.original_fingerprint='0'.repeat(64);},f=>{f.row.admission_receipt=null;},
  f=>{f.row.native_handoff=JSON.stringify({kind:'clear',id:'op_other'});},
  f=>{f.request.mode='start';},
  f=>{f.db.exec('DELETE FROM events');},
  f=>{f.db.exec('INSERT INTO events SELECT * FROM events');},
  f=>{f.db.exec("UPDATE events SET thread_id='thr_other'");},
  f=>{f.db.exec("UPDATE events SET type='client/thread/start'");},
  f=>{const d=JSON.parse(f.event.data);d.requestId='creq_other';f.db.prepare('UPDATE events SET data=?').run(JSON.stringify(d));},
  f=>{const d=JSON.parse(f.event.data);d.clientSubmissions=[];f.db.prepare('UPDATE events SET data=?').run(JSON.stringify(d));},
  f=>{const d=JSON.parse(f.event.data);d.input[0].text+=' altered';f.db.prepare('UPDATE events SET data=?').run(JSON.stringify(d));},
  f=>{const d=JSON.parse(f.row.native_receipt);d.requested.sequence++;f.row.native_receipt=JSON.stringify(d);},
  f=>{const d=JSON.parse(f.row.native_receipt);d.submissionIds=[];f.row.native_receipt=JSON.stringify(d);},
 ];
 for(const mutate of mutations){const f=durableFixture();try{mutate(f);assert.throws(f.check,String(mutate));}finally{f.db.close();}}
});
test('durable keeps envelope marker and fingerprint checks before handoff',async()=>{
 const {createHash}=await import('node:crypto');const f=durableFixture();
 try{
  f.row.state='preparing';f.row.original_envelope=JSON.stringify(f.request);f.row.original_fingerprint=createHash('sha256').update(f.row.original_envelope).digest('hex');
  f.row.native_handoff=null;f.row.native_receipt=null;f.db.exec('DELETE FROM events');assert.equal(f.check(),f.row);
  f.row.original_fingerprint='0'.repeat(64);assert.throws(f.check);
 }finally{f.db.close();}
});
test('compacted durable checks direct request and native queue custody; absent queue refuses',()=>{
 const f=durableFixture();try{
  const h=JSON.parse(f.row.native_handoff);f.row.native_handoff=JSON.stringify({...h,kind:'request',sequence:f.event.sequence});
  const data=JSON.parse(f.event.data);data.target={kind:'turn-start'};f.db.prepare('UPDATE events SET data=?').run(JSON.stringify(data));assert.equal(f.check(),f.row);
  f.row.native_handoff=JSON.stringify({kind:'queue',id:f.row.id});
  f.row.native_receipt=JSON.stringify({ok:true,delivery:'queued',submissionIds:[f.row.client_submission_id],queuedMessage:{id:f.row.id}});
  f.db.prepare('INSERT INTO queued_thread_messages VALUES(?,?,?)').run(f.row.id,f.row.thread_id,JSON.stringify(f.request.input));assert.equal(f.check(),f.row);
  f.db.exec("UPDATE queued_thread_messages SET thread_id='thr_other'");assert.throws(f.check);
  f.db.exec('DELETE FROM queued_thread_messages');assert.throws(f.check);
 }finally{f.db.close();}
});
test('fixed-tab name selects the actual retained host button rather than its display title',async()=>{
 const {JSDOM}=await import('jsdom'),{getByRole,queryByRole}=await import('@testing-library/react');
 const {fixedTabButtonName}=await import('./browser.mjs');
 const dom=new JSDOM(readFileSync(new URL('./test-fixtures/pending-proof-fixed-tab.html',import.meta.url),'utf8'));
 try{
  const button=getByRole(dom.window.document.body,'button',{name:fixedTabButtonName('Pending proof'),exact:true});
  assert.equal(button.getAttribute('aria-pressed'),'false');assert(!button.disabled);
  assert.equal(queryByRole(dom.window.document.body,'button',{name:'Pending proof',exact:true}),null);
 }finally{dom.window.close();}
});
test('entry and stages require both quiet load windows',()=>{
 assert(!quiet([9,10,0]));assert(!quiet([10,9,0]));assert(quiet([9,9,100]));
});
test('quiet budget sleeps through spikes, bounds each stage and shares total wait',async()=>{
 const {QuietBudget}=await import('./harness.mjs');let time=0;const sleeps=[];
 const budget=new QuietBudget({totalMs:40000,now:()=>time,sleep:async ms=>{sleeps.push(ms);time+=ms;},load:()=>time<10000?[20,20,0]:[1,1,0]});
 const admitted=await budget.wait(15000);assert.equal(admitted.waitMs,10000);assert.equal(budget.spentMs,10000);assert.equal(sleeps.length,10);
 budget.load=()=>[1,10,0];
 await assert.rejects(()=>budget.wait(15000),/quiet wait expired/);assert.equal(budget.spentMs,25000);
 await assert.rejects(()=>budget.wait(15000),/quiet wait expired/);assert.equal(budget.spentMs,40000);assert.equal(sleeps.at(-1),1000);
 budget.load=()=>[1,1,0];await assert.rejects(()=>budget.wait(15000),/quiet wait expired/);assert.equal(budget.spentMs,40000);
});
test('stage expiry prevents spawn; cleanup bypasses quiet admission',async()=>{
 const {LiveLab}=await import('./harness.mjs');const out=mkdtempSync(join(tmpdir(),'quiet-stage-'));let waits=0;
 const lab={out,env:process.env,receipt:{phases:[]},save(){},admission:{async wait(ms){waits++;assert.equal(ms,900000);throw Error('quiet wait expired');}}};
 try{
  await assert.rejects(()=>LiveLab.prototype.command.call(lab,'scenario',['/usr/bin/true']),/quiet wait expired/);
  assert.equal(lab.receipt.phases[0].exit,undefined);assert.equal(lab.receipt.phases[0].error,'Error: quiet wait expired');
  await LiveLab.prototype.command.call(lab,'cleanup',['/usr/bin/true'],1000,{guard:false});assert.equal(waits,1);assert.equal(lab.receipt.phases[1].exit,0);
 }finally{rmSync(out,{recursive:true,force:true});}
});
test('fixture directory is idempotent but refuses symlink and non-directory',()=>{
 const root=mkdtempSync(join(tmpdir(),'live-test-'));
 try {const bin=join(root,'bin');ownedDirectory(root,bin);ownedDirectory(root,bin);
 symlinkSync(bin,join(root,'redirect'));assert.throws(()=>ownedDirectory(root,join(root,'redirect')));
 writeFileSync(join(root,'file'),'');assert.throws(()=>ownedDirectory(root,join(root,'file')));
 assert.throws(()=>ownedDirectory(root,root+'/../escape'));
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('dynamic plugin assets have explicit provenance; unknown and traversal refuse',()=>{
 const base='http://127.0.0.1:38920',core='/package/app/dist';
 const map={'/api/v1/plugin-app-assets/0123456789abcdef/app.js':'/lab/fixture/dist/app.js'};
 assert.equal(assetFile(base+'/assets/main.js',base,core,map),core+'/assets/main.js');
 assert.equal(assetFile(base+Object.keys(map)[0],base,core,map),Object.values(map)[0]);
 assert.throws(()=>assetFile(base+'/api/v1/plugin-app-assets/unknown/app.js',base,core,map));
 assert.throws(()=>assetFile('http://example.invalid/assets/main.js',base,core,map));
 assert.throws(()=>assetFile(base+'/%2e%2e%2fsecret',base,core,map));
});
test('zero provider turns rejects requested turns even for scripted provider',()=>{
 const db={prepare:()=>({all:()=>[{id:'event'}]})};assert.throws(()=>assertZeroProviderTurns(db));
 const empty={prepare:()=>({all:()=>[]})};assert.deepEqual(assertZeroProviderTurns(empty),[]);
});
test('served plugin bytes are compared rather than skipped',async()=>{
 const {verifyAssets}=await import('./harness.mjs');
 const root=mkdtempSync(join(tmpdir(),'asset-test-')),file=join(root,'app.js'),base='http://127.0.0.1:38920',path='/api/v1/plugin-app-assets/0123456789abcdef/app.js';writeFileSync(file,'expected');
 const page={locator:()=>({evaluateAll:async()=>[base+path]}),request:{get:async()=>({ok:()=>true,body:async()=>Buffer.from('wrong')})}};
 try{await assert.rejects(()=>verifyAssets(page,{base,core:root,plugins:{[path]:file}}),/Served asset differs/);}finally{rmSync(root,{recursive:true,force:true});}
});
test('read-only status reaches quiet admission even when stage load would refuse',async()=>{
 const {LiveLab}=await import('./harness.mjs');const stop=Error('status reached');
 await assert.rejects(()=>LiveLab.prototype.up.call({command:async(name,argv,ms,options)=>{
  assert.equal(name,'status');assert.equal(options?.guard,false,'Status must precede quiet admission without load refusal');throw stop;
 }}),error=>error===stop);
});
test('CDP ordering uses actual click dispatch; action failure retains evidence',async()=>{
 const {EventEmitter}=await import('node:events');const {clickTrace}=await import('./browser.mjs');
 class CDP extends EventEmitter{
  async send(method){
   if(method==='Performance.getMetrics')return {metrics:[{name:'Timestamp',value:1}]};
   if(method==='Tracing.end'){this.emit('Tracing.dataCollected',{value:[{name:'EventDispatch',ph:'X',ts:2000000,args:{data:{type:'click'}}}]});queueMicrotask(()=>this.emit('Tracing.tracingComplete'));}
  }
  async detach(){}
 }
 const cdp=new CDP(),page={context:()=>({newCDPSession:async()=>cdp}),evaluate:async()=>{}};
 const action=async()=>{for(const timestamp of [1.5,2.5])cdp.emit('Network.requestWillBeSent',{timestamp,requestId:String(timestamp),request:{url:'http://fixture/api'}});};
 const proof=await clickTrace(page,action);assert.equal(proof.clickAt,2);assert.deepEqual(proof.afterClick.map(r=>r.timestamp),[2.5]);
 await assert.rejects(()=>clickTrace(page,async()=>{await action();throw Error('action failed');}),error=>error.message==='action failed'&&error.evidence?.events.length===1&&error.evidence.afterClick.length===1);
});
test('imported plugin bundles are verified without requiring script DOM tags',async()=>{
 const {verifyAssets}=await import('./harness.mjs');const root=mkdtempSync(join(tmpdir(),'import-asset-test-'));
 const base='http://127.0.0.1:38920',path='/api/v1/plugin-app-assets/0123456789abcdef/app.js';
 writeFileSync(join(root,'core.js'),'core');writeFileSync(join(root,'app.js'),'plugin');
 const page={locator:()=>({evaluateAll:async()=>[base+'/core.js']}),request:{get:async url=>({ok:()=>true,body:async()=>Buffer.from(url.endsWith('/core.js')?'core':'plugin')})}};
 try{const receipt=await verifyAssets(page,{base,core:root,plugins:{[path]:join(root,'app.js')}});assert(receipt.some(r=>r.kind==='plugin'));}finally{rmSync(root,{recursive:true,force:true});}
});
test('fixture install has its own cold-toolchain budget and no inherited sender',async()=>{
 const {LiveLab}=await import('./harness.mjs');const top=mkdtempSync(join(tmpdir(),'install-test-')),root=join(top,'thr_fixture');mkdirSync(root);mkdirSync(join(root,'data'));mkdirSync(join(root,'data/fixture'));
 const env={BB_SERVER_URL:'http://127.0.0.1:38920',BB_HOST_DAEMON_PORT:'38921',WPROJECTS_LAB_THREAD:'thr_fixture',WPROJECTS_LAB_ROOT:root,WPROJECTS_LAB_DATA:root+'/data',WPROJECTS_LAB_UNIT:'bb-lab-thr_fixture.service',WPROJECTS_LAB_CLI:root+'/data/bin/bbl',WPROJECTS_E2E_PROJECT:'proj_fixture',WPROJECTS_LIVE_FIXTURE:root+'/data/fixture'};
 try{
  let call;
  await LiveLab.prototype.installFixture.call({env,out:top,command:async(...args)=>{call=args;return JSON.stringify({ok:true,plugin:{rootDir:env.WPROJECTS_LIVE_FIXTURE}});}});
  assert.equal(call[0],'install-fixture');assert.equal(call[2],600000);
  assert.deepEqual(call[1].slice(0,9),['env','-u','BB_CLI','-u','BB_THREAD_ID','-u','BB_PROJECT_ID','-u','BB_ENVIRONMENT_ID']);
  assert(call[1].includes(env.WPROJECTS_LAB_CLI));assert(call[1].includes('--json'));
  await assert.rejects(()=>LiveLab.prototype.installFixture.call({env:{...env,BB_SERVER_URL:'http://127.0.0.1:38900'},command:async()=>{throw Error('must not execute');}}));
  await assert.rejects(()=>LiveLab.prototype.installFixture.call({env:{...env,WPROJECTS_LIVE_FIXTURE:top},command:async()=>{throw Error('must not execute');}}));
 }finally{rmSync(top,{recursive:true,force:true});}
});

test('install diagnostics retain timing without config or URL credentials',async()=>{
 const {LiveLab}=await import('./harness.mjs');const root=mkdtempSync(join(tmpdir(),'install-diag-'));mkdirSync(join(root,'logs'));mkdirSync(join(root,'npm-cache/_logs'),{recursive:true});
 writeFileSync(join(root,'logs/server.1.log'),JSON.stringify({time:1,msg:'downloading the plugin build toolchain (first plugin build on this machine)'})+'\n'+JSON.stringify({msg:'irrelevant'}));
 writeFileSync(join(root,'npm-cache/_logs/a.log'),'1 http fetch GET 200 https://example:example@registry.npmjs.org/esbuild?example=omit 38ms\n2 silly config example=omit');
 try{LiveLab.prototype.captureInstallDiagnostics.call({identity:{WPROJECTS_LAB_DATA:root},out:root});const value=JSON.parse(readFileSync(join(root,'install-diagnostics.json')));assert.equal(value.toolchain.length,1);assert.deepEqual(value.npm[0].fetches,[{method:'GET',status:200,host:'registry.npmjs.org',path:'/esbuild',elapsedMs:38}]);}finally{rmSync(root,{recursive:true,force:true});}
});
test('parked synthetic thread supplies supported reasoning instead of CLI medium default',async()=>{
 const {parkedThread}=await import('./intake/pending-send-driver.mjs');const removed=[];let storedModel;
 const lab={json(args){
  if(args[0]==='project')return {sources:[{path:'/synthetic/repo'}]};
  if(args[1]==='spawn'){
   const index=args.indexOf('--reasoning-level'),reasoning=index===-1?'medium':args[index+1];
   assert(['low'].includes(reasoning),'Synthetic provider supports low; CLI defaults medium');
   assert.equal(args[args.indexOf('--send-at')+1],'7d','Fixture creation must be parked');return {id:'thr_synthetic'};
  }
  if(args[1]==='update'){storedModel=args[args.indexOf('--model')+1];assert.equal(args[args.indexOf('--reasoning-level')+1],'low');return {id:'thr_synthetic'};}
  return [{id:'queued_seed',model:'proof',reasoningLevel:'low',sendAt:Date.now()+86400000}];
 },cli(args){assert.equal(storedModel,'proof','Do not delete the only execution model before persisting an override');removed.push(args);}};
 assert.equal(parkedThread(lab,'proj_fixture','Fixture'),'thr_synthetic');assert.equal(removed.length,1);
});
test('parked seed is retained if execution settings cannot be preserved',async()=>{
 const {clearParkedSeed}=await import('./harness.mjs');let removed=false;
 const lab={json(args){if(args[1]==='update')throw Error('Update refused');return [{id:'seed',model:'proof',reasoningLevel:'low',sendAt:Date.now()+86400000}];},cli(){removed=true;}};
 assert.throws(()=>clearParkedSeed(lab,'proj_fixture','thr_fixture'),/Update refused/);assert(!removed);
});

function readyJournal(){
 const key='bb-pending-send/'+JSON.stringify(['http://127.0.0.1:38920','host_fixture','/lab/data','signed-out']);
 const journalId='b5651d3b-a557-4f05-86cb-a345bd9aec42';
 return {origin:'http://127.0.0.1:38920',freshDocument:true,rawCandidates:[[key,JSON.stringify({version:1,journalId,entries:[]})]],locks:{held:[{name:`bb-pending-send/${key}/${journalId}`,mode:'exclusive',clientId:'fresh-document-client'}],pending:[]},banners:[]};
}
test('journal preflight requires one valid own-scope envelope and real exclusive lock',async()=>{
 const {assertJournalReady}=await import('./intake/pending-send-custody.mjs');
 const ready=readyJournal();assert.equal(assertJournalReady(ready,'/lab/data').journalId,'b5651d3b-a557-4f05-86cb-a345bd9aec42');
 for(const mutate of [
  s=>{s.rawCandidates=[];},s=>{s.rawCandidates[0][1]='broken';},s=>{s.rawCandidates[0][1]='{}';},s=>{s.rawCandidates[0][1]=s.rawCandidates[0][1].replace('version\":1','version\":2');},
  s=>{const parsed=JSON.parse(s.rawCandidates[0][1]);parsed.entries=[{}];s.rawCandidates[0][1]=JSON.stringify(parsed);},
  s=>{s.rawCandidates.push(s.rawCandidates[0]);},s=>{s.locks.held=[];},s=>{s.locks.held.push(s.locks.held[0]);},
  s=>{s.locks.held[0].mode='shared';},s=>{s.freshDocument=false;},s=>{s.storageError='denied';},s=>{s.locksError='unsupported';},
  s=>{s.rawCandidates[0][0]=s.rawCandidates[0][0].replace('/lab/data','/foreign');},
  s=>{s.rawCandidates[0][0]=s.rawCandidates[0][0].replace('signed-out','');},
  s=>{s.locks.pending=[s.locks.held[0]];},
 ]){const value=structuredClone(ready);mutate(value);assert.throws(()=>assertJournalReady(value,'/lab/data'),error=>error.code==='JOURNAL_PREFLIGHT_REFUSED');}
});
test('passive custody retains raw updates, malformed values and partial setup failure',async()=>{
 const {EventEmitter}=await import('node:events');const {custodyTrace}=await import('./intake/pending-send-custody.mjs');
 class CDP extends EventEmitter{
  detached=0;
  async send(method){if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'frame'}}};if(method==='Storage.getStorageKeyForFrame')return {storageKey:'key'};if(method==='DOMStorage.getDOMStorageItems')return {entries:[]};}
  async detach(){this.detached++;}
 }
 const cdp=new CDP(),page={url:()=> 'http://127.0.0.1:38920',context:()=>({newCDPSession:async()=>cdp})};
 const trace=await custodyTrace(page,'marker');
 const update=raw=>cdp.emit('DOMStorage.domStorageItemUpdated',{storageId:{isLocalStorage:false,storageKey:'key'},key:'bb-pending-send/scope',newValue:raw});
 const raw=JSON.stringify({entries:[{id:'entry',submissionIds:['submission'],intake:{id:'intake'},row:{text:'marker'}}]});update(raw);update('malformed');
 const samples=await trace.finish();assert.equal(samples[1].rawCandidates[0][1],raw);assert.equal(samples[1].entries[0].intake.id,'intake');assert(samples[2].parseErrors.length);assert.equal((await trace.finish()).length,samples.length);assert.equal(cdp.detached,1);
 const failed=new CDP();failed.send=async()=>{throw Error('cdp unavailable');};await assert.rejects(()=>custodyTrace({...page,context:()=>({newCDPSession:async()=>failed})},'marker'),/cdp unavailable/);assert.equal(failed.detached,1);
});

test('failure after arm releases the barrier before retaining both journals and closing pages',async()=>{
 const {EventEmitter}=await import('node:events');const {admissionScenario}=await import('./intake/pending-send-intake-driver.mjs');
 const out=mkdtempSync(join(tmpdir(),'journal-release-')),order=[];
 const editor={evaluate:async()=>true,fill:async()=>{throw Error('compose failed');},filter:()=>({last:()=>editor})};
 const root={waitFor:async()=>{},locator:()=>editor};
 const page=()=>({on(){},goto:async()=>{},getByRole:()=>({isVisible:async()=>false}),locator:()=>({filter:()=>({last:()=>root})}),url:()=> 'http://127.0.0.1:38920',
  evaluate:async()=>{order.push('snapshot');return readyJournal();},bringToFront:async()=>{},request:{get:async()=>({ok:()=>true,json:async()=>({pendingSendIntake:{version:1}})})},
  context:()=>({newCDPSession:async()=>Object.assign(new EventEmitter(),{send:async method=>method==='Page.getFrameTree'?{frameTree:{frame:{id:'frame'}}}:method==='Storage.getStorageKeyForFrame'?{storageKey:'key'}:method==='DOMStorage.getDOMStorageItems'?{entries:[]}:undefined,detach:async()=>{}})}),close:async()=>{order.push('close');}});
 const fixture={project:'proj_fixture',out,lab:{data:'/lab/data'},parked:()=> 'thr_fixture',arm(){order.push('arm');return {release(){order.push('release');}};}};
 try{
  await assert.rejects(()=>admissionScenario({newPage:async()=>page()},fixture,'native'),/compose failed/);
  assert.deepEqual(order,['snapshot','snapshot','arm','release','snapshot','snapshot','close','close']);
  const receipt=JSON.parse(readFileSync(join(out,'native-admission.json')));assert(receipt.journalEvidence.A.snapshot.rawCandidates.length);assert(receipt.journalEvidence.B.snapshot.locks.held.length);assert.equal(receipt.failureEvidence.message,'compose failed');
 }finally{rmSync(out,{recursive:true,force:true});}
});
test('early page or parked-thread setup failure retains receipt and closes every created page',async()=>{
 const {admissionScenario}=await import('./intake/pending-send-intake-driver.mjs');
 for(const failAt of ['page1','page2','parked1','parked2']){
  const out=mkdtempSync(join(tmpdir(),'journal-early-'));let pages=0,parked=0,closed=0,snapshots=0,armed=0;
  const page={on(){},evaluate:async()=>{snapshots++;return readyJournal();},close:async()=>{closed++;}};
  const context={newPage:async()=>{if('page'+(++pages)===failAt)throw Error(failAt);return {...page};}};
  const fixture={out,lab:{},parked:()=>{if('parked'+(++parked)===failAt)throw Error(failAt);return 'thr_'+parked;},arm(){armed++;}};
  try{
   await assert.rejects(()=>admissionScenario(context,fixture,'native'),new RegExp(failAt));
   const created=failAt==='page1'?0:failAt==='page2'?1:2;
   assert.equal(closed,created,failAt);assert.equal(snapshots,created,failAt);assert.equal(armed,0);
   const receipt=JSON.parse(readFileSync(join(out,'native-admission.json')));assert.equal(receipt.failureEvidence.message,failAt);
   for(const [i,side]of ['A','B'].entries()){const evidence=receipt.journalEvidence[side];assert.deepEqual(evidence.samples,[]);if(i<created)assert.equal(evidence.snapshot.rawCandidates.length,1);else assert.equal(evidence.snapshot.status,'NOT_CREATED');}
  }finally{rmSync(out,{recursive:true,force:true});}
 }
});

test('UI refresh evidence requires a valid packet whose request started after mutation completion',async()=>{
 const {EventEmitter}=await import('node:events');const {observeTimelineReads}=await import('./timeline-reads.mjs');
 const page=new EventEmitter();let clock=1;const trace=observeTimelineReads(page,'thr_test',{now:()=>clock});
 const request=()=>({url:()=> 'http://127.0.0.1:38920/api/v1/threads/thr_test/timeline?segmentLimit=8',method:()=> 'GET'});
 const respond=async(req,packet)=>{page.emit('response',{request:()=>req,ok:()=>true,status:()=>200,json:async()=>packet});await Promise.resolve();await Promise.resolve();};
 try{
  const stale=request();page.emit('request',stale);clock=2;const boundary=trace.mark();clock=3;
  await respond(stale,{tag:'old',maxSeq:0,rows:[]});assert.equal(trace.after(boundary),undefined,'Late response from pre-PATCH request must not pass');
  const full=request();page.emit('request',full);await respond(full,{tag:'full',maxSeq:0,rows:[]});assert.equal(trace.after(boundary).kind,'full');assert.equal(trace.after(boundary).startedAt,3);assert.equal(trace.after(boundary).url,full.url());
  clock=4;const deltaBoundary=trace.mark();clock=5;const delta=request();page.emit('request',delta);await respond(delta,{tag:'next',maxSeq:1,delta:{afterTag:'full',upsertRows:[],fields:{}}});assert.equal(trace.after(deltaBoundary).kind,'delta');
  clock=6;const invalid=request();page.emit('request',invalid);await respond(invalid,{delta:true});assert.equal(trace.errors.length,1);
  await respond(request(),{tag:'unobserved',maxSeq:0,rows:[]});assert.equal(trace.reads.length,3,'Unobserved request has no proven start');
 }finally{trace.stop();}
 assert.equal(page.listenerCount('request'),0);assert.equal(page.listenerCount('response'),0);
});

test('queue reveal uses the retained disclosure, exact portal ownership and legacy native toggle',async()=>{
 const {chromium}=await import('playwright'),{revealQueueRow}=await import('./browser.mjs');
 const browser=await chromium.launch({executablePath:'/opt/google/chrome/chrome',headless:true});
 try{
  const page=await browser.newPage(),button=readFileSync(new URL('./test-fixtures/bundle-queue-button.html',import.meta.url),'utf8');
  await page.setContent('<div id="chat"><div role="toolbar" aria-label="Thread context summary">'+button+'</div></div><div data-queued-message-id="qmsg_target">Foreign row</div>');
  await page.evaluate(()=>document.querySelector('button').onclick=()=>{
   const panel=document.createElement('div');panel.id='_r_2c_';panel.setAttribute('role','region');panel.setAttribute('aria-label','Thread context');panel.innerHTML='<div data-queued-message-id="qmsg_target">Owned row</div>';document.body.append(panel);document.querySelector('button').setAttribute('aria-expanded','true');
  });
  const row=await revealQueueRow(page,page.locator('#chat'),'qmsg_target',{timeout:1000});
  assert.equal(await row.innerText(),'Owned row');assert.equal(await page.locator('button').getAttribute('aria-expanded'),'true');
  await assert.rejects(()=>revealQueueRow(page,page.locator('#chat'),'qmsg_missing',{timeout:100}),/Timeout/);
  await page.setContent('<div id="chat"><button aria-label="Toggle queued messages" aria-expanded="false">Queue</button><div hidden data-queued-message-id="qmsg_old">Legacy row</div></div>');
  await page.evaluate(()=>document.querySelector('button').onclick=()=>{document.querySelector('button').setAttribute('aria-expanded','true');document.querySelector('[hidden]').hidden=false;});
  assert.equal(await (await revealQueueRow(page,page.locator('#chat'),'qmsg_old',{timeout:1000})).innerText(),'Legacy row');
  // Already visible legacy rows must not be collapsed by a second call.
  await revealQueueRow(page,page.locator('#chat'),'qmsg_old',{timeout:1000});
 }finally{await browser.close();}
});

test('continuity follows only the chosen roots controlled queue portal and still refuses hidden content',async()=>{
 const {chromium}=await import('playwright'),{observeContinuity,finishContinuity,assertContinuous}=await import('./intake/pending-send-proof.mjs');
 const browser=await chromium.launch({executablePath:'/opt/google/chrome/chrome',headless:true});
 try{
  const page=await browser.newPage(),button=readFileSync(new URL('./test-fixtures/bundle-queue-button.html',import.meta.url),'utf8'),marker='pending-proof-portal-owner';
  const painted=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await page.setContent('<div id="chat"><div contenteditable="true">Draft</div><div role="toolbar" aria-label="Thread context summary">'+button+'</div><div data-queued-message-row data-queued-message-id="qmsg_owned">'+marker+'</div></div>');
  await observeContinuity(page,{rootSelector:'#chat',itemSelector:'[data-queued-message-row]',marker});
  await page.locator('[contenteditable]').press('Enter');
  await painted();
  await page.evaluate(marker=>{
   const panel=document.createElement('div');panel.id='_r_2c_';panel.setAttribute('role','region');panel.setAttribute('aria-label','Thread context');document.body.append(panel);panel.append(document.querySelector('[data-queued-message-row]'));
   const foreign=document.createElement('div');foreign.setAttribute('data-queued-message-row','');foreign.textContent=marker;document.body.append(foreign);
  },marker);
  await painted();
  const trace=await finishContinuity(page);assertContinuous(trace);assert.equal(trace.samples.at(-1).count,1);
  assert.equal(trace.samples.at(-1).identities[0].attributes['data-queued-message-id'],'qmsg_owned');
  await observeContinuity(page,{rootSelector:'#chat',itemSelector:'[data-queued-message-row]',marker});
  await page.locator('[contenteditable]').press('Enter');await painted();
  await page.locator('[role="region"]').evaluate(el=>{el.hidden=true;});await painted();
  const hidden=await finishContinuity(page);assert.throws(()=>assertContinuous(hidden),/Final representation/);
 }finally{await browser.close();}
});
