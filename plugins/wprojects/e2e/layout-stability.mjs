// Invoked only inside an endpoint-verified installed lab. No core writes.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs';
import {chromium} from 'playwright';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {upgradeLab} from './upgrade-lab.ts';
import {installLayoutProbe,assertLayoutStable} from './layout-probe.mjs';
import {auditReadSurfaces} from './layout-surfaces.mjs';
const lab=upgradeLab(),out=process.argv[2];assert(out);mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT);
const coordinator=lab.json(['wprojects','state',project,'--json']).config.coordinatorThreadId;
lab.cli(['thread','stop',coordinator],project);
const configPath=lab.data+'/projects/'+project+'/project.json';
const config=JSON.parse(readFileSync(configPath,'utf8'));config.paused=true;writeFileSync(configPath,JSON.stringify(config));
// Synthetic parked inventory is lab-only; archived rows model daily history.
let reportReferenceText='';
const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
const template=db.prepare('SELECT provider_id,environment_id FROM threads WHERE id=?').get(coordinator);
assert(template,'Fixture coordinator must exist');
for(const row of db.prepare("SELECT id FROM threads WHERE project_id=? AND title LIKE 'Layout history %'").all(project))assert.match(row.id,/^thr_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/,'Fixture IDs must obey the native contract');
for(const prefix of ['layout-','layout-report-'])db.prepare('DELETE FROM events WHERE thread_id=? AND turn_id=?').run(coordinator,prefix+coordinator);
db.prepare("DELETE FROM events WHERE thread_id=? AND type='client/turn/requested' AND json_extract(data,'$.input[0].text')='Synthetic layout fixture'").run(coordinator);
const active=db.prepare('SELECT id FROM threads WHERE project_id=? AND parent_thread_id=? AND archived_at IS NULL AND title LIKE ? ORDER BY title').all(project,coordinator,'Layout history %').map(row=>row.id);
const before=db.prepare('SELECT count(*) n FROM threads WHERE project_id=?').get(project).n;
db.exec('BEGIN IMMEDIATE');
try {
 for(let i=before;i<1000;i++) {
  const id='thr_'+randomUUID().replaceAll('-','').slice(0,10).replace(/[01]/g,'2'),now=Date.now();
  db.prepare(`INSERT INTO threads(id,project_id,environment_id,provider_id,title,status,parent_thread_id,parent_notifications,archived_at,latest_attention_at,created_at,updated_at)
   VALUES(?,?,?,?,?,'idle',?,'off',?,?,?,?)`).run(id,project,template.environment_id,template.provider_id,`Layout history ${i}`,coordinator,i<before+12?null:now,now,now,now);
  if(i<before+12)active.push(id);
  db.prepare("INSERT INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,'wprojects',?)").run(id,JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,role:'builder',resolved:i>=before+12}));
 }
 const emit=(thread,type,data,item=null,kind=null,turn='layout-'+thread)=>{
  const seq=db.prepare('SELECT coalesce(max(sequence),0)+1 n FROM events WHERE thread_id=?').get(thread).n;
  db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),thread,template.environment_id,type==='client/turn/requested'?'thread':'turn',type==='client/turn/requested'?null:turn,seq,type,item,kind,JSON.stringify(data),Date.now());
 };
 for(const id of active){
  db.prepare("UPDATE thread_plugin_metadata SET metadata_json=? WHERE thread_id=? AND plugin_id='wprojects'").run(JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,role:'builder',resolved:false}),id);
  const item=randomUUID();emit(id,'item/completed',{providerThreadId:'layout-fixture',item:{type:'planSteps',id:item,planId:'layout-'+id,status:'completed',steps:[{id:'s1',step:'Read the source',status:'completed'},{id:'s2',step:'Check loading geometry',status:'active'}]}},item,'planSteps');
 }
 const reportThread=active[1],reportItem=randomUUID();
 emit(reportThread,'turn/started',{providerThreadId:reportThread});
 emit(reportThread,'item/completed',{providerThreadId:reportThread,item:{type:'agentMessage',id:reportItem,text:'Synthetic report geometry fixture\n'+('A report line.\n'.repeat(40))}},reportItem,'agentMessage');
 emit(reportThread,'turn/completed',{providerThreadId:reportThread,status:'completed'});
 const reportTurn=db.prepare("SELECT max(sequence) n FROM events WHERE thread_id=? AND type='turn/completed'").get(reportThread).n;
 reportReferenceText=`[Project child report: ${reportThread}; turn ${reportTurn}]`;
 const message=randomUUID();
 emit(coordinator,'client/turn/requested',{direction:'outbound',source:'tell',initiator:'user',request:{method:'thread/start',params:{}},requestId:'creq_'+randomUUID().replaceAll('-','').slice(0,10).replace(/[01]/g,'2'),senderThreadId:null,input:[{type:'text',text:'Synthetic layout fixture',mentions:[]}],target:{kind:'thread-start'},execution:{model:'claude-haiku-5-5',permissionMode:'full',reasoningLevel:'low',serviceTier:'default',source:'client/turn/requested'}});
 emit(coordinator,'turn/started',{providerThreadId:coordinator});
 emit(coordinator,'item/completed',{providerThreadId:coordinator,item:{type:'agentMessage',id:message,text:active.slice(0,3).map(id=>`::thread{id=${id}}`).join('\n\n')}},message,'agentMessage');
 emit(coordinator,'turn/completed',{providerThreadId:coordinator,status:'completed'});
 const reference=randomUUID(),reportId='layout-report-'+coordinator;
 emit(coordinator,'turn/started',{providerThreadId:coordinator},null,null,reportId);
 emit(coordinator,'item/completed',{providerThreadId:coordinator,item:{type:'agentMessage',id:reference,text:`[Project child report: ${reportThread}; turn ${reportTurn}]`}},reference,'agentMessage',reportId);
 emit(coordinator,'turn/completed',{providerThreadId:coordinator,status:'completed'},null,null,reportId);
 db.exec('COMMIT');
}catch(error){db.exec('ROLLBACK');throw error;}
const threadCount=db.prepare('SELECT count(*) n FROM threads WHERE project_id=?').get(project).n;db.close();
assert(threadCount>=1000,'Layout acceptance requires >=1000 native threads');
if(process.argv.includes('--seed-only'))process.exit(0);
// Append through the native event path so repeated runs invalidate the native
// transcript projection as well as the plugin graph. Stop the synthetic dispatch.
lab.cli(['thread','tell',coordinator,reportReferenceText]);
lab.cli(['thread','stop',coordinator]);
// Refresh the installed plugin's graph after the synthetic lab transaction.
lab.cli(['plugin','reload','wprojects']);
const installed=lab.json(['plugin','list','--json']).plugins.find(plugin=>plugin.id==='wprojects');
assert(installed?.status==='running');assert.equal(realpathSync(installed.rootDir),realpathSync(lab.data+'/tree/plugins/projects'));
const archiveIdentity=installed.rootDir+'/../../.wprojects-accept-sha';
const installedSha=existsSync(archiveIdentity)?readFileSync(archiveIdentity,'utf8').trim():execFileSync('git',['-C',installed.rootDir,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
if(process.env.WPROJECTS_LAYOUT_PLUGIN_SHA)assert.equal(installedSha,process.env.WPROJECTS_LAYOUT_PLUGIN_SHA,'Wrong installed layout candidate');
writeFileSync(out+'/installed.json',JSON.stringify({installedSha,rootDir:installed.rootDir,bundleHash:installed.app.bundle.hash,project,coordinator,threadCount},null,2));
const audits=[];
const matrix=[1680,1024];
const browser=await chromium.launch({headless:true});
try {
 for(const width of matrix) {
  const page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
  await installLayoutProbe(page,[
   {name:'inline-host',selector:'[data-timeline-row-id]',scope:'core',keyAttribute:'data-timeline-row-id',textIncludes:'::thread{id=',contentSelector:'.wp-inline-card'},
   {name:'inline',selector:'.wp-inline-card',anchorSelector:'[data-timeline-row-id]'},
   {name:'overview',selector:'[data-testid=overview]'},
   {name:'toolbar',selector:'.wp-task-toolbar'},
   {name:'read-notice',selector:'.wp-task-load-notice'},
   {name:'groups',selector:'.wp-thread-group'},
   {name:'rows',selector:'[data-testid=thread-card]'},
   {name:'progress',selector:'.wp-row-progress',ownerSelector:'.wp-thread-card'},
   {name:'counters',selector:'.wp-pulse'},
   {name:'sidebar',selector:'.wp-sidebar'},
   {name:'sidebar-sections',selector:'.wp-sidebar .wp-sec'},
   {name:'banners',selector:'[data-testid^="banner-"]'},
   {name:'question',selector:'[data-plan-interaction]',scope:'core'},
  ]);
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
  const board=page.getByTestId('overview'),skip=page.getByRole('button',{name:'Skip setup'});
  const open=page.getByRole('button',{name:/^(Tasks|Threads)(?:,|$)/}).first();
  await skip.or(open).or(board).first().waitFor();if(await skip.isVisible())await skip.click();
  if(!await board.isVisible())await open.click();
  await board.waitFor();
  // Persist native panel selection, then measure a new document without user resize/open shifts.
  await page.reload({waitUntil:'domcontentloaded'});
  await page.evaluate(()=>window.__wpLayout.mark('early-document'));
  await board.waitFor();
  await page.locator('.wp-inline-card').first().waitFor();
  await page.evaluate(()=>window.__wpLayout.mark('loading'));
  await page.screenshot({path:`${out}/${width}-first.png`});
  await board.getByTestId('row').first().waitFor();
  await page.waitForFunction(()=>!document.querySelector('[data-testid=overview-loading]')&&!document.querySelector('[data-testid=overview]')?.textContent.includes('Loading plans'));
  await page.getByTestId('banner-paused').waitFor();
  await page.locator('.wp-row-progress').first().waitFor();
  if(process.env.WPROJECTS_LAYOUT_AUDIT!=='1')await page.locator('.wp-sidebar[aria-busy=false]').waitFor();
  await page.evaluate(()=>document.fonts.ready);
  await page.screenshot({path:`${out}/${width}-loaded.png`});
  const statusAgreement=await page.evaluate(()=>[...document.querySelectorAll('[data-testid=card][data-thread-id]')].map(card=>{const id=card.getAttribute('data-thread-id');const row=[...document.querySelectorAll('.wp-thread-card')].find(row=>row.getAttribute('data-thread-id')===id);return {id,inline:card.getAttribute('data-state'),board:row?.className.match(/wp-row-(\w+)/)?.[1]};}));
  if(process.env.WPROJECTS_LAYOUT_AUDIT!=='1')for(const status of statusAgreement)assert.equal(status.inline,status.board==='idle'?'ready':status.board,'Inline and Board must share the same task-status projection');
  const receipt=await page.evaluate(()=>window.__wpLayout.finish());
  writeFileSync(`${out}/${width}-boxes-cls.json`,JSON.stringify({project,coordinator,threads:threadCount,statusAgreement,...receipt},null,2));
  audits.push(receipt);
  await page.close();
 }
 for(const width of matrix){
  const page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
  await installLayoutProbe(page,[{name:'new-form',selector:'[data-testid=new-direction]'},{name:'profile-field',selector:'[data-testid=new-profile]'},{name:'new-actions',selector:'.wp-new-actions'}]);
  let releaseProfile;const profileGate=new Promise(resolve=>{releaseProfile=resolve;});
  await page.route('**/api/v1/plugins/wprojects/rpc/profileSummary',async route=>{await profileGate;await route.continue();});
  const profiles=page.waitForResponse(response=>response.url().endsWith('/rpc/profileSummary')&&response.ok());
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
  const skip=page.getByRole('button',{name:'Skip setup'});
  await skip.or(page.locator('[data-thread-window]').first()).first().waitFor();if(await skip.isVisible())await skip.click();
  const board=page.getByTestId('overview');
  if(!await board.isVisible())await page.getByRole('button',{name:/^(Tasks|Threads)(?:,|$)/}).first().click();
  await page.getByTestId('new-direction-button').click();
  await page.getByTestId('new-direction').waitFor();
  await page.getByTestId('new-direction').evaluate(async el=>{const motions=[];for(let node=el;node;node=node.parentElement)motions.push(...node.getAnimations());await Promise.all(motions.map(motion=>motion.finished.catch(()=>{})));});
  const nativeOpen=await page.evaluate(()=>window.__wpLayout.reset());writeFileSync(`${out}/${width}-native-modal-open.json`,JSON.stringify(nativeOpen,null,2));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.__wpLayout.mark('loading'));
  await page.screenshot({path:`${out}/${width}-new-first.png`});
  releaseProfile();await profiles;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:`${out}/${width}-new-loaded.png`});
  const receipt=await page.evaluate(()=>window.__wpLayout.finish());
  writeFileSync(`${out}/${width}-new-boxes-cls.json`,JSON.stringify(receipt,null,2));
  audits.push(receipt);await page.close();
 }
} finally {await browser.close();}
if(process.env.WPROJECTS_LAYOUT_AUDIT!=='1')for(const [index,receipt] of audits.entries())assertLayoutStable(receipt,{label:index<matrix.length?`${matrix[index]}-board`:`${matrix[index-matrix.length]}-new`,required:index<matrix.length?['inline-host','inline','overview','toolbar','rows','groups','progress','read-notice','counters','banners','sidebar','sidebar-sections']:['new-form','profile-field','new-actions'],requiredEarly:index<matrix.length?['inline','overview','toolbar','read-notice','sidebar']:['new-form','profile-field','new-actions']});

await auditReadSurfaces(out+'/reads');
