// Installed isolated-lab lifecycle and UI checks; all plan/time fixtures are synthetic.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {completedP4TimerPass} from './p4-archive-observations.ts';
const lab=upgradeLab(),out=process.argv[2];assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT),state=lab.json(['wprojects','state',project,'--json'],project),coordinator=state.config.coordinatorThreadId;
lab.cli(['thread','stop',coordinator],project);
const source=lab.json(['project','show',project,'--json']).sources[0].path;
const parked=(title,parent=coordinator)=>{
 const id=lab.json(['thread','spawn','--project',project,'--parent-thread',parent,'--environment',source,'--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','full','--title',title,'--prompt','Synthetic parked fixture.','--send-at','7d','--json'],project).id;
 for(const row of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,row.id],project);
 return id;
};
const task=parked('Completed plan, open conversation'),helper=parked('Completed helper',task),legacy=parked('Previously resolved conversation');
const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
const get=key=>{const r=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key);return r?JSON.parse(r.value):undefined;};
const put=(key,v)=>db.prepare("INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES ('wprojects',?,?,?)").run(key,JSON.stringify(v),Date.now());
const meta=id=>JSON.parse(db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE thread_id=? AND plugin_id='wprojects'").get(id).metadata_json);
const old=Date.now()-30*86400000;
for(const id of [task,helper,legacy]){
 db.prepare("INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,'wprojects',?)").run(id,JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,resolved:id===legacy,...(id===legacy?{resolvedAt:old,resolvedBy:'tool',closeReason:'quiet',closedAt:old}:{})}));
 db.prepare("UPDATE threads SET status='idle',latest_attention_at=?,updated_at=? WHERE id=?").run(old,old,id);
}
const raw=lab.json(['thread','show',task,'--json'],project).thread,seq=db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(task).seq;
const eventId='resolution-fixture-'+randomUUID(),data={providerThreadId:'synthetic-fixture',item:{type:'planSteps',id:'plan:'+eventId,planId:'completed-plan',status:'completed',steps:Array.from({length:5},(_,i)=>({id:'s'+i,step:'Completed step '+(i+1),status:'completed'}))}};
db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eventId,task,raw.environmentId,'turn','fixture-'+task,raw.providerThreadId??null,seq,'item/completed','plan:'+eventId,'planSteps',JSON.stringify(data),old);
const expectedLegacy=meta(legacy),before={task:meta(task),helper:meta(helper)},key='close-sweep:'+project;
const schedule={startedAt:old,lastAt:old,lastDeliveredAt:Date.now()};put(key,schedule);
const started=Date.now();lab.cli(['plugin','reload','wprojects'],project);
let pass;
for(const deadline=Date.now()+120000;Date.now()<deadline;await new Promise(r=>setTimeout(r,1000))){pass=get(key);if(completedP4TimerPass(pass,schedule,started))break;}
assert(completedP4TimerPass(pass,schedule,started),'Actual completed daily timer pass required');
for(const id of [task,helper])assert.equal(lab.json(['thread','show',id,'--json'],project).thread.status,'idle','Inactive fixture required');
assert.deepEqual(meta(task),before.task,'Quiet completed task was automatically resolved');
assert.deepEqual(meta(helper),before.helper,'Quiet helper changed');assert.deepEqual(meta(legacy),expectedLegacy,'Historical close changed');
const receipt={project,coordinator,task,helper,legacy,synthetic:['inactive status','plan events','30-day activity','historical close','daily schedule'],checks:['completed installed timer pass leaves inactive quiet task and helper open','historical resolved metadata unchanged'],pass};
writeFileSync(out+'/receipt.json',JSON.stringify(receipt,null,2));
console.log('PASS installed timer: quiet task and helper remain open; historical close unchanged');
if(process.argv.includes('--capture')){
 const browser=await chromium.launch({headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:1000},colorScheme:'dark'}),page=await context.newPage();
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
  const skip=page.getByRole('button',{name:'Skip setup'});await skip.waitFor({timeout:10000}).catch(()=>{});if(await skip.isVisible())await skip.click();
  const overview=page.getByTestId('overview');
  const showOverview=async()=>{if(!await overview.isVisible())await page.getByRole('button',{name:/^(Tasks|Threads)(?:,|$)/}).first().click();await overview.waitFor();await overview.getByText('Refreshing project state...',{exact:true}).waitFor({state:'hidden',timeout:60000});};
  await showOverview();
  // Task Board v1.2: the parked helper (idle, no plan, no outcome) is a pending helper step, so 5/6 lands in Stopped early.
  const idle=overview.getByTestId('group-stoppedEarly');await idle.getByRole('button',{name:'Completed plan, open conversation',exact:true}).waitFor();
  assert.equal(await idle.locator('[data-group-heading]').getAttribute('aria-expanded'),'true');assert((await idle.innerText()).includes('5/6'));
  const shot=async name=>{await page.screenshot({path:out+'/'+name+'.png',fullPage:true});writeFileSync(out+'/'+name+'.txt',await page.locator('body').innerText());};
  await shot('01-idle-desktop');await idle.getByRole('button',{name:'Toggle steps: Completed plan, open conversation',exact:true}).click();await idle.getByRole('button',{name:'5 done',exact:true}).click();await idle.getByText('Completed step 1',{exact:true}).waitFor();await shot('02-completed-steps');
  await page.setViewportSize({width:390,height:844});await showOverview();await idle.getByRole('button',{name:'Completed plan, open conversation',exact:true}).waitFor();await shot('03-idle-phone');await page.setViewportSize({width:1440,height:1000});
  const [owner]=await Promise.all([context.waitForEvent('page'),idle.getByRole('button',{name:'Completed plan, open conversation',exact:true}).click({modifiers:['Control']})]);
  const header=owner.locator('header:has([data-thread-header-workflow-actions])');
  await header.getByRole('button',{name:'Thread actions',exact:true}).click();
  await owner.getByRole('menuitem',{name:'Resolve',exact:true}).click();await owner.close();
  const resolved=overview.getByTestId('group-resolved');await resolved.getByRole('button',{name:/^Resolved/}).waitFor();
  assert.equal(await resolved.locator('[data-group-heading]').getAttribute('aria-expanded'),'false');
  await resolved.locator('[data-group-heading]').click();await resolved.getByRole('button',{name:'Completed plan, open conversation',exact:true}).waitFor();await shot('04-explicit-resolved');
  assert.equal(meta(task).resolved,true);assert.equal(meta(helper).resolved,true);
  receipt.checks.push('Stopped early expanded with 5/6 and folded accessible steps','native owner resolution cascades and moves row to Resolved','desktop and phone captures');
  writeFileSync(out+'/receipt.json',JSON.stringify(receipt,null,2));
 }finally{await browser.close();}
}
db.close();
