// Two bounded installed scenarios. Run only through accept.sh on a fresh isolated lab.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {seedPlans,assertNativeFormPair,coordinatorPlanPane,nativePaneActionName} from './thread-plan-fixture.ts';
const lab=upgradeLab(),out=process.argv[2];assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
// Prove the installed process again, independently of accept's runtime receipt.
const lifecycle={...process.env,BB_THREAD_ID:process.env.WPROJECTS_LAB_THREAD};delete lifecycle.BB_CLI;delete lifecycle.WPROJECTS_LAB_BB;
const identity=execFileSync(resolve(import.meta.dirname,'../../../scripts/lab.sh'),['env'],{encoding:'utf8',env:lifecycle});
const runtime=Object.fromEntries(identity.trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
const entry=runtime.WPROJECTS_LAB_RUNTIME_ENTRY,hash=runtime.WPROJECTS_LAB_RUNTIME_SHA256;
assert(entry&&hash&&realpathSync(entry)===entry,'Runtime identity required');
assert.equal(createHash('sha256').update(readFileSync(entry)).digest('hex'),hash);
assert.equal(hash,process.env.WPROJECTS_PLAN_RUNTIME_SHA,'Exact expected installed runtime required');
const provider=process.env.WPROJECTS_PLAN_PROVIDER,model=process.env.WPROJECTS_PLAN_MODEL;
assert(provider&&model,'Explicit fixture provider and model required');
assert(lab.cli(['provider','models',provider]).includes(model),'Fixture model absent from installed provider');
const checks=[],errors=[],coverage={};let browser,context,page,f;
for(const path of ['waiting','failure-zero-needs','quiet-history','narrow-first-mount','resize-manual','phone-long-form','reduced-motion-glyph','page-panel-custody','hidden-owner-release','second-context-resolution'])coverage[path]={status:'source-prepared'};
for(const [path,reason] of Object.entries({
 'pending-restart-rollback':'Requires a parent-invoked guarded replay stage; this runner has no service authority.',
 'empty-plan-context-clear':'No verified public context-clear fixture path in this two-conversation harness; synthetic lifecycle is not native proof.',
 'archive-environment-guards':'No verified disposable environment lifecycle transition in this harness; source checks are separate.',
 'expired-question':'Duplicate same-ID resolution is idempotent200, not expiry; no verified native expiry transition supplied.',
 'embedded-window-custody':'Native Open path may create an embedded window; record its observed surface, never assume it from panel placement.',
 'phone-touch':'Viewport resizing retains desktop input capabilities; a touch-device context/draft transfer is not claimed.',
 'baseline-pixel-match':'No baseline run performed by this source-only follow-up.'
}))coverage[path]={status:'missing',reason};
const save=()=>writeFileSync(out+'/receipt.json',JSON.stringify({runtime:{entry,hash,version:runtime.WPROJECTS_LAB_RUNTIME_VERSION},provider,model,fixture:f,coverage,checks,errors},null,2));
const note=(name,data)=>{checks.push({name,data});save();console.log('checked '+name);};
const covered=(path,data)=>{coverage[path]={status:'checked',data};save();};
const missing=(path,reason)=>{coverage[path]={status:'missing',reason};save();};
const capture=async(name,png=true)=>{
 const geometry=await page.evaluate(()=>{
  const rect=el=>{if(!el)return null;const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
  const chat=document.querySelector('[data-thread-chat]');
  return {viewport:{width:innerWidth,height:innerHeight},chat:rect(chat),composer:rect(chat?.querySelector('[data-app-composer]')),overflow:document.documentElement.scrollWidth>innerWidth,
   plans:[...document.querySelectorAll('[data-thread-plan]')].filter(el=>el.getBoundingClientRect().height>0).map(el=>({overlay:!!el.closest('[data-thread-chat],[data-thread-window]'),bounds:rect(el),maxHeight:getComputedStyle(el).getPropertyValue('--thread-plan-max-height'),
    snapshots:[...el.querySelectorAll('[data-plan-snapshot]')].map(s=>({sourceSeq:s.dataset.planSnapshot,expanded:s.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')})),
    rows:[...el.querySelectorAll('[data-plan-step]')].map(row=>({id:row.dataset.planStep,status:row.dataset.planStepStatus,...rect(row)})),
    scrollRegions:[...el.querySelectorAll('[role=region]')].map(region=>({height:region.clientHeight,scrollHeight:region.scrollHeight,scrollTop:region.scrollTop,top:region.getBoundingClientRect().top,bottom:region.getBoundingClientRect().bottom}))}))};
 });
 assert.equal(geometry.overflow,false,'Horizontal document overflow');
 for(const plan of geometry.plans){if(plan.overlay){assert(plan.bounds.width<=340.5,'Overlay exceeds approved width');if(geometry.composer&&geometry.composer.height>0)assert(plan.bounds.bottom<=geometry.composer.y+1,'Plan overlaps composer');}for(const row of plan.rows)assert(Math.abs(row.height-32)<0.5,'Compact row height changed');}
 if(name==='5-resize-manual')for(const plan of geometry.plans){const active=plan.rows.find(row=>row.status==='needs_input'||row.status==='in_progress');const region=plan.scrollRegions[0];if(active&&region)assert(active.y>=region.top-1&&active.bottom<=region.bottom+1,'Current compact step was not revealed');}
 if(name==='nested-question')assert(geometry.plans.some(plan=>!plan.overlay&&plan.scrollRegions.some(region=>region.height>128)),'Nested form remains clipped to a short self-sized region');
 writeFileSync(out+'/'+name+'.dom.json',JSON.stringify(geometry,null,2));
 if(png)await page.screenshot({path:out+'/'+name+'.png',animations:'disabled'});writeFileSync(out+'/'+name+'.html',await page.content());
 return geometry;
};
const question=id=>page.locator(`[data-plan-interaction="${id}"]`).filter({visible:true});
const overlay=()=>page.locator('[data-thread-chat] [data-thread-plan]').first();
const trigger=()=>overlay().locator('[data-plan-snapshot] > button').first();
const counts=()=>page.getByTestId('overview-counts');
const next=()=>page.getByRole('button',{name:'Next ↓',exact:true}).click();
const plans=async()=>{const r=await page.request.post(process.env.BB_SERVER_URL+'/api/v1/threads/plans',{data:{threadIds:[f.coordinator,f.child,f.quiet,f.failed]}});assert(r.ok());return r.json();};
const focused=async id=>page.waitForFunction(id=>[...document.querySelectorAll('[data-plan-interaction]')].some(el=>el.getAttribute('data-plan-interaction')===id&&el.contains(document.activeElement)),id);
async function nextTo(id){
 for(let attempt=0;attempt<3;attempt++){
  await next();
  try{await page.waitForFunction(id=>[...document.querySelectorAll('[data-plan-interaction]')].some(el=>el.getAttribute('data-plan-interaction')===id&&el.contains(document.activeElement)),id,{timeout:1500});return;}
  catch(error){if(attempt===2)throw error;}
 }
}
async function resizeChat(width){const chat=await page.locator('[data-thread-chat]').first().boundingBox(),box=await page.getByRole('separator',{name:'Resize thread and right panel'}).boundingBox();assert(chat&&box);const y=Math.max(box.y+40,180);await page.mouse.move(box.x+box.width/2,y);await page.mouse.down();await page.mouse.move(chat.x+width,y,{steps:8});await page.mouse.up();await page.waitForFunction(w=>Math.abs(document.querySelector('[data-thread-chat]').getBoundingClientRect().width-w)<1.5,width);return page.locator('[data-thread-chat]').first().evaluate(el=>el.getBoundingClientRect().width);}
async function openOverview(){await page.goto(`${process.env.BB_SERVER_URL}/projects/${f.project}/threads/${f.coordinator}`);const skip=page.getByRole('button',{name:'Skip setup'}),tab=page.getByRole('button',{name:/^Tasks(?:,|$)/}).first();await skip.or(tab).first().waitFor();if(await skip.isVisible())await skip.click();if(!await page.getByTestId('overview').isVisible())await tab.click();await counts().waitFor();}
try{
 f=await seedPlans(lab,out,provider,model);save();
 browser=await chromium.launch({headless:true});context=await browser.newContext({viewport:{width:1680,height:900},colorScheme:'dark',reducedMotion:'reduce'});page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(String(e)));
 assert.equal(f.pending[f.coordinator].length,1);assert.equal(f.pending[f.child].length,1);
 const longForm=assertNativeFormPair(f.pending[f.coordinator][0],f.pending[f.child][0]);
 note('actual native long-form target',{threadId:f.child,...longForm});

 const c=f.pending[f.coordinator][0].id,h=f.pending[f.child][0].id;
 // Scenario 1: real provider Ask, stable Next/draft custody, native failure and actual pane cutoff.
 await openOverview();assert.match(await counts().innerText(),/2 need you/);assert.match(await counts().innerText(),/1 failed/);
 await resizeChat(768);if(await trigger().getAttribute('aria-expanded')==='false')await trigger().click();
 await question(c).getByRole('button',{name:'Answer',exact:true}).waitFor();await capture('1-waiting');covered('waiting',{nativeId:c});
 await question(c).getByRole('button',{name:/Other/}).first().click();await question(c).locator('textarea').first().fill('DRAFT_PRESERVE');const url=page.url();
 await question(c).getByRole('button',{name:'Skip',exact:true}).click();await next();await focused(c);assert.equal(page.url(),url);assert.equal(await question(c).locator('textarea').first().inputValue(),'DRAFT_PRESERVE');
 await next();await question(h).getByRole('button',{name:'Answer',exact:true}).waitFor();await focused(h);
 const nativeEditor=await question(h).locator('button').first().elementHandle();assert(nativeEditor);await capture('nested-question',false);
 await question(h).getByRole('button',{name:/Other/}).first().click();await question(h).locator('textarea').first().fill('CHILD_DRAFT');
 await next();await next();await next();await focused(h);assert(await nativeEditor.evaluate(el=>el.isConnected),'Next remounted native editor');
 // A normal native Open is the only route used for the panel-to-window handoff.
 await page.locator(`[data-testid="subthread"][data-thread-id="${f.child}"] [data-testid="row"]`).click();
 const embedded=page.locator(`[data-thread-window] [data-plan-interaction="${h}"]`).filter({visible:true});
 if(await embedded.count()){
  await embedded.locator('textarea').first().waitFor();assert.equal(await embedded.locator('textarea').first().inputValue(),'CHILD_DRAFT');
  assert.equal(await page.locator(`[data-plan-interaction="${h}"] textarea`).filter({visible:true}).count(),1,'Duplicate same-ID visible editor');
  covered('embedded-window-custody',{nativeId:h,surface:'data-thread-window',visibleEditors:1});
  const hiddenSameID=await page.locator(`[data-plan-interaction="${h}"]`).evaluateAll(els=>els.some(el=>el.getBoundingClientRect().height===0));
  if(hiddenSameID)covered('hidden-same-ID-fallback',{nativeId:h,visibleEditors:1});
  else missing('hidden-same-ID-fallback','Open retained no inspectable hidden same-ID surface; draft handoff alone does not prove hidden ownership.');
 }else missing('embedded-window-custody','Guarded Open did not expose a data-thread-window question on this installed layout.');
 // Return through the ordinary page URL; restored native draft must survive handoff.
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${f.project}/threads/${f.child}`);await trigger().waitFor();if(await trigger().getAttribute('aria-expanded')==='false')await trigger().click();
 await question(h).locator('textarea').first().waitFor();assert.equal(await question(h).locator('textarea').first().inputValue(),'CHILD_DRAFT');
 covered('page-panel-custody',{nativeId:h,draft:'retained'});
 await openOverview();await nextTo(h);await question(h).getByRole('button',{name:'Answer',exact:true}).waitFor();
 const owner=await page.evaluate(coordinatorPlanPane,c);
 const ownPane=owner.selector?page.locator(owner.selector):undefined;
 const maximize=ownPane?.getByRole('button',{name:nativePaneActionName('maximize')});
 const maximizeCount=maximize?await maximize.count():0;
 note('coordinator maximize availability',{owner,maximizeCount});
 if(maximize&&maximizeCount===1){
  await maximize.click();
  await page.waitForFunction(id=>![...document.querySelectorAll(`[data-plan-interaction="${id}"] textarea`)].some(el=>el.getBoundingClientRect().height>0),h);
  await question(c).getByRole('button',{name:'Answer',exact:true}).waitFor();assert.equal(await question(c).getByRole('button',{name:'Answer',exact:true}).count(),1);
  const restore=ownPane.getByRole('button',{name:nativePaneActionName('restore')});assert.equal(await restore.count(),1,'Coordinator native Restore split control missing or ambiguous after maximize');await restore.click();await nextTo(h);await question(h).locator('textarea').first().waitFor();assert.equal(await question(h).locator('textarea').first().inputValue(),'CHILD_DRAFT');
  covered('hidden-owner-release',{hiddenNativeId:h,visibleNativeId:c,draft:'retained after restore',scope:'hidden panel suppression and restore only'});if(coverage['hidden-same-ID-fallback']?.status!=='checked')missing('hidden-same-ID-fallback','Maximized coordinator and hidden helper have different native IDs; same-ID simultaneous custody must be checked through observed embedded handoff.');
 }else {
  const labels=ownPane?await ownPane.getByRole('button').evaluateAll(buttons=>buttons.slice(0,20).map(b=>(b.getAttribute('aria-label')??b.textContent??'').slice(0,100))):[];
  missing('hidden-owner-release',owner.reason??`Coordinator pane ${owner.paneId}: ${maximizeCount} matching native Maximize controls; scoped labels=${JSON.stringify(labels)}`);
 }
 await next();
 // Query the card by its own attribute; nested thread IDs must not select another card.
 const failedCard=page.locator(`[data-testid="thread-card"][data-thread-id="${f.failed}"]`);
 await page.waitForFunction(id=>document.querySelector(`[data-testid="thread-card"][data-thread-id="${id}"] [data-plan-snapshot] > button`)?.getAttribute('aria-expanded')==='true',f.failed);
 assert.equal(await failedCard.locator('[data-plan-step-status="failed"]').count(),1);await page.waitForFunction(id=>document.querySelector(`[data-testid="thread-card"][data-thread-id="${id}"]`)?.contains(document.activeElement),f.failed);await capture('failure-before-answer',false);
 await next();await focused(c);assert.equal(await question(c).locator('textarea').first().inputValue(),'DRAFT_PRESERVE');await next();await focused(h);assert.equal(await question(h).locator('textarea').first().inputValue(),'CHILD_DRAFT');
 const width=await resizeChat(480);await page.reload();await trigger().waitFor();assert.equal(await trigger().getAttribute('aria-expanded'),'false');assert(width<640);await capture('4-narrow-first-mount');covered('narrow-first-mount',{width});
 await resizeChat(642);await trigger().click();assert.equal(await trigger().getAttribute('aria-expanded'),'true');const crossing=await resizeChat(639);assert(crossing<=640,'Must cross the measured cutoff, not nominal splitter width');
 await page.waitForFunction(()=>document.querySelector('[data-thread-chat] [data-thread-plan] [data-plan-snapshot] > button')?.getAttribute('aria-expanded')==='false');
 await trigger().click();await page.keyboard.press('Escape');assert.equal(await trigger().getAttribute('aria-expanded'),'false');assert(await trigger().evaluate(el=>el===document.activeElement));await resizeChat(768);assert.equal(await trigger().getAttribute('aria-expanded'),'false');
 await trigger().click();await question(c).getByRole('button',{name:'Answer',exact:true}).waitFor();await capture('5-resize-manual');covered('resize-manual',{width,crossing});
 note('scenario 1: Ask/Skip/Next/wrap/native editor identity/failure/real pane/Escape',{initialPane:width,crossingPane:crossing});
 // Scenario 2: synthetic transport refusal, real native Answer and duplicate-ID idempotence, quiet history/phone.
 await question(c).getByRole('button',{name:/^Proceed/}).click();
 const endpoint=process.env.BB_SERVER_URL+`/api/v1/threads/${f.coordinator}/interactions/${c}/resolve`;let body;
 const refuse=async route=>{body=route.request().postDataJSON();await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'Synthetic acceptance refusal'})});};
 await page.route(endpoint,refuse);const refused=page.waitForResponse(r=>r.url()===endpoint&&r.status()===409);await question(c).getByRole('button',{name:'Answer',exact:true}).click();await refused;await page.unroute(endpoint,refuse);
 assert(body);assert.equal(await question(c).locator('textarea').first().inputValue(),'DRAFT_PRESERVE');assert.equal((await plans()).plans[f.coordinator].ownAttention,'needs_input');note('synthetic HTTP409 refusal preserves native pending/draft',{interactionId:c});
 const accepted=page.waitForResponse(r=>r.url()===endpoint&&r.status()===200);await question(c).getByRole('button',{name:'Answer',exact:true}).click();await accepted;
 await page.waitForFunction(()=>document.querySelector('[data-testid="overview-counts"]')?.textContent.includes('1 needs you'));
 const duplicate=await page.request.post(endpoint,{data:body});assert.equal(duplicate.status(),200);assert.equal((await duplicate.json()).id,c);assert.equal((await plans()).plans[f.child].ownAttention,'needs_input');
 await next();await question(h).getByRole('button',{name:'Answer',exact:true}).waitFor();
 await page.setViewportSize({width:390,height:844});
 if(!await question(h).getByRole('button',{name:'Answer',exact:true}).isVisible()){
  missing('phone-panel-form','Right panel form not visible at phone width; checking standalone native page.');
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${f.project}/threads/${f.child}`);await trigger().waitFor();assert.equal(await trigger().getAttribute('aria-expanded'),'false');await trigger().click();
 }
 await question(h).getByRole('button',{name:'Answer',exact:true}).waitFor();
 const longControls=question(h).getByRole('button',{name:'Answer',exact:true});await longControls.scrollIntoViewIfNeeded();assert(await longControls.isVisible());
 assert.equal(await question(h).locator('textarea').first().inputValue(),'CHILD_DRAFT');
 assert(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches));
 if(page.url().endsWith('/'+f.coordinator)&&await trigger().getAttribute('aria-expanded')==='false')await trigger().click();
 const glyph=page.locator('[data-plan-step-status="in_progress"] [class~="motion-safe:animate-spin"]').filter({visible:true});
 // A media query or a quiet Circle cannot prove a static executing glyph.
 await glyph.first().waitFor({timeout:5000}).catch(()=>{});
 if(await glyph.count()){
  const motion=await glyph.first().evaluate(el=>({name:getComputedStyle(el).animationName,animations:el.getAnimations().length}));assert.equal(motion.name,'none');assert.equal(motion.animations,0);covered('reduced-motion-glyph',motion);
 }else missing('reduced-motion-glyph','No factual executing spinner visible alongside phone form; never substitute a quiet glyph/media query.');
 await capture('6-phone-reduced-motion');covered('phone-long-form',{nativeId:h});
 await page.setViewportSize({width:1680,height:900});await openOverview();await resizeChat(768);await next();await question(h).getByRole('button',{name:'Answer',exact:true}).waitFor();
 // Resolve the SAME real native ID from a second browser context, retaining the first editor.
 const otherContext=await browser.newContext({viewport:{width:1680,height:900},reducedMotion:'reduce'});
 try{
  const other=await otherContext.newPage();other.setDefaultTimeout(15000);await other.goto(`${process.env.BB_SERVER_URL}/projects/${f.project}/threads/${f.child}`);
  const otherTrigger=other.locator('[data-thread-chat] [data-plan-snapshot] > button').first();await otherTrigger.waitFor();if(await otherTrigger.getAttribute('aria-expanded')==='false')await otherTrigger.click();
  const form=other.locator(`[data-plan-interaction="${h}"]`).filter({visible:true});
  await form.getByRole('button',{name:/^Small/}).click();await form.getByRole('button',{name:/^Proceed/}).click();
  const answer=other.waitForResponse(r=>r.url().endsWith(`/interactions/${h}/resolve`)&&r.status()===200);await form.getByRole('button',{name:'Answer',exact:true}).focus();await other.keyboard.press('Enter');const resolved=await answer;assert.equal((await resolved.json()).id,h);
  await page.waitForFunction(id=>![...document.querySelectorAll(`[data-plan-interaction="${id}"]`)].some(el=>el.querySelector('textarea')),h);
  covered('second-context-resolution',{nativeId:h,staleEditor:'disappeared'});
 }finally{await otherContext.close();}
 await page.waitForFunction(()=>!document.querySelector('[data-testid="overview-counts"]')?.textContent.includes('need'));
 await next();assert.equal(await failedCard.locator('[data-plan-snapshot] > button').getAttribute('aria-expanded'),'true');assert.equal((await plans()).plans[f.failed].ownAttention,'failed');await failedCard.getByText('Failed · Fixture unavailable',{exact:true}).waitFor();await capture('2-failed');covered('failure-zero-needs',{needs:0});
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${f.project}/threads/${f.quiet}`);const quiet=page.locator('[data-thread-chat] [data-plan-snapshot] > button');await quiet.first().waitFor();assert.equal(await quiet.count(),2);for(const b of await quiet.all())assert.equal(await b.getAttribute('aria-expanded'),'false');await capture('3-quiet');covered('quiet-history',{identities:2});
 await quiet.first().click();assert.equal(await quiet.first().getAttribute('aria-expanded'),'true');await page.reload();await quiet.first().waitFor();assert.equal(await quiet.first().getAttribute('aria-expanded'),'false');
 await quiet.first().click();const quietRegion=page.locator('[data-thread-chat] [role="region"]').first();
 const scroll=await quietRegion.evaluate(el=>({height:el.clientHeight,range:el.scrollHeight-el.clientHeight}));assert(scroll.height<=128.5);assert(scroll.range>0,'Six compact rows must scroll in four-row region');
 note('scenario 2: real Answer/count2-1-0/idempotent200/quiet history/phone',{coordinatorInteraction:c,childInteraction:h});assert.equal(errors.length,0);note('screen matrix status',coverage);
}catch(error){errors.push(String(error.stack??error));if(page){await page.screenshot({path:out+'/failure.png'}).catch(()=>{});writeFileSync(out+'/failure.html',await page.content().catch(()=>''));}throw error;}
finally{if(browser)await browser.close();if(f)for(const id of [f.coordinator,f.direction,f.child,f.quiet,f.failed])try{lab.cli(['thread','stop',id],f.project);}catch{}save();}
