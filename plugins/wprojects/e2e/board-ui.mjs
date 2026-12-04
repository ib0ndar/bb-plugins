// Bounded installed UI check. Synthetic parked threads and plan events stay in this verified lab.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdirSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {upgradeLab} from './upgrade-lab.ts';
const lab=upgradeLab(),out=process.argv[2],phase=process.argv[3]??'candidate';
if(!out)throw Error('Output directory required');mkdirSync(out,{recursive:true});
const project=process.env.WPROJECTS_E2E_PROJECT;lab.project(project);
let fixture;
if(existsSync(out+'/fixture.json'))fixture=JSON.parse(readFileSync(out+'/fixture.json','utf8'));
else {
 const coordinator=lab.json(['wprojects','state',project,'--json']).config.coordinatorThreadId;
 const existing=lab.json(['thread','list','--project',project,'--json']);
 const parked=(title,parent)=>{const found=existing.find(t=>t.title===title&&t.parentThreadId===parent);if(found)return found.id;const id=lab.json(['thread','spawn','--project',project,'--environment',lab.data+'/repo-e','--parent-thread',parent,'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Synthetic board fixture','--send-at','7d','--json']).id;for(const q of lab.json(['thread','queue','list',id,'--json']))lab.cli(['thread','queue','delete',id,q.id]);return id;};
 const task=parked('Rows and centered conversations',coordinator),other=parked('Verify native row affordances',coordinator),helper=parked('Check keyboard focus',task);
 fixture={project,coordinator,task,other,helper};
 const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
 for(const [id,role] of [[task,'builder'],[other,'reviewer'],[helper,'reviewer']])db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES(?,?,?)').run(id,'wprojects',JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,role,...(id===helper?{parentRole:'direction',directionThreadId:task}:{})}));
 for(const [thread,title] of [[task,'Root'],[other,'Other'],[helper,'Helper']]){
  const raw=lab.json(['thread','show',thread,'--json']).thread;
  let seq=Number(db.prepare('SELECT coalesce(max(sequence),0) n FROM events WHERE thread_id=?').get(thread).n);
  const eventId=randomUUID(),item='plan:'+eventId,data={providerThreadId:'synthetic-board',item:{type:'planSteps',id:item,planId:eventId,status:'completed',steps:['Read source','Diagnose navigation','Implement selected design','Verify result'].map((step,i)=>({id:'s'+i,step:title+': '+step,status:i<2?'completed':i===2?'active':'pending'}))}};
  db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eventId,thread,raw.environmentId,'turn','fixture-'+thread,null,++seq,'item/completed',item,'planSteps',JSON.stringify(data),Date.now());
 }
 db.close();writeFileSync(out+'/fixture.json',JSON.stringify(fixture,null,2));
}
assert.equal(fixture.project,project);
const {coordinator,task,helper,other}=fixture;
if(process.env.WPROJECTS_BOARD_ATTENTION==='1'){
 const pending=()=>lab.json(['thread','interactions','list',helper,'--json']).some(i=>i.status==='pending'&&i.payload?.kind==='user_question');
 if(!pending()){lab.cli(['thread','tell',helper,'This is an isolated UI fixture. Use AskUserQuestion to ask exactly one native question: Approve keyboard navigation? Give Approve and Revise as choices, then wait. Do not edit, spawn, send to other threads or access the network.','--model','claude-haiku-5-5'],project);const deadline=Date.now()+180000;while(!pending()){assert(Date.now()<deadline,'Native fixture question timed out');await new Promise(r=>setTimeout(r,1500));}}
}
const browser=await chromium.launch({headless:true}),results={phase,fixture,synthetic:['parked pending threads','saved plan events'],checks:[]};
let page;
try {
 const context=await browser.newContext({viewport:{width:1440,height:1000},colorScheme:'dark',reducedMotion:'reduce'});page=await context.newPage();page.setDefaultTimeout(20000);
 page.on('pageerror',error=>{(results.pageErrors??=[]).push(String(error));});
 const url=id=>`${process.env.BB_SERVER_URL}/projects/${project}/threads/${id}`;
 await page.goto(url(coordinator));
 const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.locator('[data-thread-window]').first()).first().waitFor();if(await skip.isVisible())await skip.click();
 const overview=page.getByTestId('overview');
 if(!await overview.isVisible())await page.getByRole('button',{name:/^(Tasks|Threads)(?:,|$)/}).first().click();
 await overview.waitFor();await overview.locator(`[data-testid=row][data-thread-id="${task}"]`).waitFor();
 await page.screenshot({path:`${out}/${phase}-01-compact.png`});
 if(phase==='task-board'){
  assert.equal(await overview.locator('.wp-task-heading').innerText(),'Task Board');
  const row=()=>overview.locator(`[data-testid=thread-card][data-thread-id="${task}"]`);
  const actions=()=>row().getByRole('button',{name:'Actions for Rows and centered conversations',exact:true});
  await actions().click();await page.getByRole('menuitem',{name:'Pin',exact:true}).waitFor();
  await page.getByRole('menu').evaluate(async el=>{await Promise.all(el.getAnimations({subtree:true}).map(animation=>animation.finished));});
  await page.screenshot({path:`${out}/task-board-menu.png`});
  await page.getByRole('menuitem',{name:'Pin',exact:true}).click();
  const pinned=()=>overview.getByTestId('group-pinned');
  await pinned().locator(`[data-testid=thread-card][data-thread-id="${task}"]`).waitFor();
  assert.equal(await row().count(),1,'pinned tasks must not duplicate');
  await page.waitForFunction(id=>{const card=document.querySelector(`[data-testid=group-pinned] [data-thread-id="${id}"]`);return card?.querySelector('.wp-row-actions')===document.activeElement;},task);
  await page.screenshot({path:`${out}/task-board-pinned.png`});
  await page.reload();await overview.waitFor();await pinned().locator(`[data-testid=thread-card][data-thread-id="${task}"]`).waitFor();
  await page.screenshot({path:`${out}/task-board-reloaded.png`});
  await actions().click();await page.getByRole('menuitem',{name:'Unpin',exact:true}).click();
  await pinned().waitFor({state:'detached'});await row().waitFor();
  await page.waitForFunction(id=>{const card=document.querySelector(`[data-testid=thread-card][data-thread-id="${id}"]`);return card?.querySelector('.wp-row-actions')===document.activeElement;},task);
  await page.screenshot({path:`${out}/task-board-unpinned.png`});
  results.checks.push('Task Board title; native menu Pin/Unpin; exclusive pinned grouping; native pin survives reload; final unpin hides Pinned');
 }
 results.before={url:page.url(),row:await overview.locator(`[data-testid=thread-card][data-thread-id="${task}"]`).evaluate(el=>{const line=el.querySelector('.wp-thread-line'),progress=el.querySelector('.wp-progress-toggle');return {grid:getComputedStyle(line).gridTemplateColumns,width:line.getBoundingClientRect().width,trailingGap:line.getBoundingClientRect().right-progress.getBoundingClientRect().right};})};
 // Reproduce sidebar controls against the same installed baseline, without changing unread.
 const sidebar=page.locator('.wp-sidebar');
 if(await sidebar.count())results.sidebar=await sidebar.evaluate(root=>[...root.querySelectorAll('.wp-project-menu>button,.wp-row-actions,.wp-slot,.wp-hd-chev')].slice(0,20).map(el=>{const r=el.getBoundingClientRect(),host=el.closest('.wp-project-link,.wp-chat-link,.wp-hd')?.getBoundingClientRect();return {className:el.className,x:r.x,y:r.y,width:r.width,height:r.height,glyphCenterX:el.querySelector('svg')?(()=>{const g=el.querySelector('svg').getBoundingClientRect();return g.x+g.width/2;})():null,centerOffset:host?r.y+r.height/2-host.y-host.height/2:null};}));
 await overview.locator(`[data-testid=row][data-thread-id="${task}"]`).click();
 if(phase==='baseline'){
  await page.getByText('Back to tasks',{exact:true}).first().waitFor({state:'attached'}).catch(()=>{});
  results.after={url:page.url(),boardVisible:await overview.isVisible()};assert.equal(page.url(),url(coordinator));
 }else {
  await page.waitForURL(url(task));await overview.waitFor();
  await overview.locator(`[data-testid=row][data-thread-id="${task}"][aria-current=location]`).waitFor();
  assert.equal(await page.locator('[data-thread-window]').count(),1);
  results.checks.push('plain task opens center and retains coordinator board with native selection');
  const primary=overview.locator(`[data-testid=row][data-thread-id="${other}"]`);
  const primaryBox=await primary.boundingBox();assert(primaryBox);
  const gap=await primary.evaluate(el=>{const b=el.getBoundingClientRect(),copy=el.querySelector('.wp-thread-copy').getBoundingClientRect(),line=el.closest('.wp-thread-line').getBoundingClientRect(),progress=el.closest('.wp-thread-line').querySelector('.wp-thread-trailing').getBoundingClientRect();return {primaryRight:b.right,progressLeft:progress.left,copyRight:copy.right,lineLeft:line.left,primaryLeft:b.left};});
  assert.equal(gap.primaryLeft,gap.lineLeft);assert(gap.progressLeft-gap.primaryRight<=11);
  await primary.locator('[data-state]').click();await page.waitForURL(url(other));await overview.waitFor();
  await overview.locator(`[data-testid=row][data-thread-id="${task}"]`).click();await page.waitForURL(url(task));await overview.waitFor();
  await primary.click({position:{x:phase==='task-board'?gap.progressLeft-gap.primaryLeft-4:primaryBox.width-3,y:primaryBox.height/2}});await page.waitForURL(url(other));await overview.waitFor();
  await overview.locator(`[data-testid=row][data-thread-id="${task}"]`).click();await page.waitForURL(url(task));await overview.waitFor();
  results.checks.push('status and blank primary area open center; progress remains a separate control');
  results.geometry=await overview.locator(`[data-testid=row][data-thread-id="${task}"]`).evaluate(el=>{const center=e=>{const b=e.getBoundingClientRect();return b.y+b.height/2;};return {status:center(el.querySelector('.wp-status-mark')),title:center(el.querySelector('.wp-thread-heading')),progress:center(el.closest('.wp-thread-line').querySelector('.wp-progress-toggle'))};});
  assert(Math.abs(results.geometry.status-results.geometry.title)<=1);assert(Math.abs(results.geometry.progress-results.geometry.title)<=1);
  await page.screenshot({path:`${out}/${phase}-02-selected.png`});
  await overview.getByRole('button',{name:'Expanded',exact:true}).click();
  const helperButton=overview.getByRole('button',{name:'Check keyboard focus',exact:true});await helperButton.waitFor();
  assert.equal(await overview.locator('.wp-helper-line .wp-row-answer').count(),0);
  await helperButton.click();await page.waitForURL(url(helper));await overview.waitFor();await overview.getByRole('button',{name:'Expanded',exact:true}).click();
  await overview.getByRole('button',{name:'Check keyboard focus',exact:true}).waitFor();
  await overview.getByRole('button',{name:'Check keyboard focus',exact:true}).scrollIntoViewIfNeeded();
  await page.screenshot({path:`${out}/${phase}-03-helper.png`});
  assert.equal(await overview.getByRole('button',{name:'Check keyboard focus',exact:true}).getAttribute('aria-current'),'location');
  const root=overview.locator(`[data-testid=row][data-thread-id="${task}"]`);
  assert.equal(await root.getAttribute('aria-current'),null);assert.equal(await root.locator('xpath=ancestor::*[@data-testid="thread-card"]').getAttribute('data-open'),null);
  assert(await overview.getByRole('button',{name:'Check keyboard focus',exact:true}).locator('.wp-role-chip').count());
  results.checks.push('exact helper selection does not fill its parent; role and status belong to helper action');
  const title=overview.locator(`[data-testid=row][data-thread-id="${other}"]`);
  await title.hover();await page.screenshot({path:`${out}/${phase}-04-hover.png`});
  await title.focus();await page.keyboard.press('Tab');await page.screenshot({path:`${out}/${phase}-05-focus.png`});
  for(const activation of ['Control','middle']){
   const before=page.url();const next=context.waitForEvent('page');await title.click(activation==='middle'?{button:'middle'}:{modifiers:[activation]});const tab=await next;await tab.waitForURL(url(other));assert.equal(page.url(),before);await tab.close();
  }
  results.checks.push('Ctrl and middle click open a browser tab without changing center selection');
  await title.focus();await page.keyboard.press('Enter');await page.waitForURL(url(other));await overview.waitFor();
  await page.goBack();await page.waitForURL(url(helper));await overview.waitFor();
  results.checks.push('Enter opens once; native Back restores helper and board');
  await page.route('**/api/v1/plugins/wprojects/rpc/cardTarget',route=>route.fulfill({json:{ok:true,result:'foreign'}}));
  const before=page.url();await overview.locator(`[data-testid=row][data-thread-id="${task}"]`).click();await overview.getByTestId('row-error').waitFor();assert.equal(page.url(),before);await page.unroute('**/api/v1/plugins/wprojects/rpc/cardTarget');
  results.checks.push('refused membership leaves native route/selection unchanged and shows retryable row error');
  const separator=page.getByRole('separator').first();const box=await separator.boundingBox();assert.ok(box);await page.mouse.move(box.x,500);await page.mouse.down();await page.mouse.move(1000,500,{steps:8});await page.mouse.up();
  await page.screenshot({path:`${out}/${phase}-06-narrow-board.png`});
  results.checks.push('native pane resize shows compact rows in a 440px board');
  if(phase==='task-board'){
   const narrowBox=await separator.boundingBox();assert(narrowBox);await page.mouse.move(narrowBox.x,500);await page.mouse.down();await page.mouse.move(1080,500,{steps:8});await page.mouse.up();
   results.narrowGrid=await overview.locator(`[data-testid=thread-card][data-thread-id="${task}"]`).evaluate(el=>{const rect=selector=>el.querySelector(selector).getBoundingClientRect();const title=rect('.wp-thread-heading'),progress=rect('.wp-progress-toggle'),menu=rect('.wp-row-actions');return {titleRight:title.right,progressLeft:progress.left,progressCenter:progress.y+progress.height/2,menuCenter:menu.y+menu.height/2,menuGap:menu.left-progress.right,menuWidth:parseFloat(getComputedStyle(el.querySelector('.wp-row-actions')).width),menuHeight:parseFloat(getComputedStyle(el.querySelector('.wp-row-actions')).height),scale:menu.height/parseFloat(getComputedStyle(el.querySelector('.wp-row-actions')).height)};});
   assert(results.narrowGrid.titleRight<=results.narrowGrid.progressLeft);assert.equal(results.narrowGrid.menuWidth,32);assert.equal(results.narrowGrid.menuHeight,32);assert(Math.abs(results.narrowGrid.menuGap/results.narrowGrid.scale-8)<=0.1);assert(Math.abs(results.narrowGrid.menuCenter-results.narrowGrid.progressCenter)<=1);
   results.toolbar=await overview.locator('header.wp-task-toolbar').evaluate(el=>{const box=node=>{const b=node.getBoundingClientRect();return {x:b.x,right:b.right,y:b.y,height:b.height};};return {header:box(el),items:[...el.children].map(box)};});
   const [heading,modes,create]=results.toolbar.items;assert(heading&&modes&&create);
   for(const item of results.toolbar.items){assert(Math.abs(item.y-heading.y)<=1);assert(Math.abs(item.height-heading.height)<=1);assert(item.right<=results.toolbar.header.right);}
   assert(heading.right<=modes.x);assert(modes.right<=create.x);
   assert.equal(await overview.getByRole('button',{name:/Next:/}).count(),0);
   await page.screenshot({path:`${out}/task-board-07-360-grid.png`});
   results.checks.push('360px grid: title/progress/menu do not overlap, 32px menu, 8px gap, same control center; no Next pill');
  }
 }
 writeFileSync(`${out}/${phase}-receipt.json`,JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}catch(error){console.log(JSON.stringify({...results,url:page?.url()}));if(page){await page.screenshot({path:`${out}/${phase}-failure.png`});writeFileSync(`${out}/${phase}-failure.html`,await page.content());}throw error;}finally{await browser.close();}
