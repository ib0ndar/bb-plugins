// Explicit isolated fixture only. See the change's evidence.md for reproduction.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {upgradeLab} from './upgrade-lab.ts';
const lab=upgradeLab();
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT);
const coordinator=process.env.WPROJECTS_NAV_COORDINATOR;
const child=process.env.WPROJECTS_NAV_CHILD;
for(const id of [coordinator,child]) assert.match(id??'',/^thr_[a-zA-Z0-9]+$/);
const record=lab.json(['thread','show',child,'--json']).thread;
assert.equal(record.projectId,project);assert.equal(record.parentThreadId,coordinator);
const out=`${lab.data}/navigation-evidence`;mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true});
const results=[];
try {
 for(const width of [1680,390]) for(const theme of ['light','dark']) {
  const context=await browser.newContext({viewport:{width,height:width===390?844:1000},colorScheme:theme});
  const page=await context.newPage();page.setDefaultTimeout(30000);
  try {
   await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
   const skip=page.getByRole('button',{name:'Skip setup'});
   await skip.or(page.getByRole('button',{name:/^Tasks(?: \(\d+\))?$/}).first()).first().waitFor();
   if(await skip.isVisible())await skip.click();
   if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks(?: \(\d+\))?$/}).first().click();
   const row=page.locator(`[data-testid=row][data-thread-id="${child}"]`);await row.waitFor();
   await row.scrollIntoViewIfNeeded();
   const hits=await row.evaluate(el=>{const r=el.getBoundingClientRect();return [.2,.5,.8].map(f=>el.contains(document.elementFromPoint(r.x+r.width*f,r.y+r.height/2)));});
   if(!hits.every(Boolean))await page.screenshot({path:`${out}/hit-failure-${width}-${theme}.png`});
   assert(hits.every(Boolean),`Row must receive pointer activation across its content: ${hits}`);
   // A slow aggregate read must have no influence on child navigation.
   await page.route('**/api/v1/plugins/wprojects/rpc/state',async route=>{await new Promise(r=>setTimeout(r,10000));await route.continue().catch(()=>{});});
   let release;const accessGate=new Promise(r=>release=r);
   await page.route('**/api/v1/plugins/wprojects/rpc/childAccess',async route=>{await accessGate;await route.continue().catch(()=>{});});
   let start=Date.now();await row.click();
   await page.getByText('Checking thread…',{exact:true}).waitFor({timeout:1500});const pendingMs=Date.now()-start;
   await page.screenshot({path:`${out}/pending-${width}-${theme}.png`});
   start=Date.now();await page.getByRole('button',{name:'Back to tasks'}).click();await row.waitFor({timeout:1500});const pendingBackMs=Date.now()-start;
   await row.click();start=Date.now();release();
   const back=page.getByRole('button',{name:'Back to tasks'});await back.waitFor();
   await page.getByText('Checking thread…',{exact:true}).waitFor({state:'hidden'});
   const editor=page.getByTestId('child-tab').locator('[contenteditable="true"],textarea').first();
   await editor.waitFor();await editor.click({trial:true});assert(await editor.isEditable());const chatMs=Date.now()-start;
   await page.screenshot({path:`${out}/child-${width}-${theme}.png`});
   start=Date.now();await back.click();await row.waitFor({timeout:1500});const backMs=Date.now()-start;
   assert(page.url().endsWith(coordinator),'Back must preserve the center conversation');
   // Repeated trusted clicks on a settled list must always open the same child tab.
   for(let i=0;i<3;i++){await row.dblclick();await back.waitFor();await back.click();await row.waitFor();}
   await page.screenshot({path:`${out}/threads-${width}-${theme}.png`});
   await page.unroute('**/api/v1/plugins/wprojects/rpc/childAccess');
   await page.route('**/api/v1/plugins/wprojects/rpc/childAccess',route=>route.abort());
   await page.reload();
   const restoredBack=page.getByRole('button',{name:'Back to tasks'});
   const threadsButton=page.getByRole('button',{name:/^Tasks(?: \(\d+\))?$/}).first();
   await restoredBack.or(row).or(threadsButton).first().waitFor();
   if(await restoredBack.isVisible())await restoredBack.click();
   else if(!await row.isVisible())await threadsButton.click();
   await row.waitFor();await row.click();
   await page.getByRole('alert').filter({hasText:'Could not open the thread'}).waitFor();
   await page.screenshot({path:`${out}/error-${width}-${theme}.png`});
   await page.getByRole('button',{name:'Back to tasks'}).click();await row.waitFor();
   results.push({width,theme,pendingMs,pendingBackMs,chatMs,backMs,hits});console.log('PASS',JSON.stringify(results.at(-1)));
  }catch(error){await page.screenshot({path:`${out}/failure-${width}-${theme}.png`});throw error;}finally{await context.close();}
 }
 writeFileSync(`${out}/timings.json`,JSON.stringify(results,null,2));
}finally{await browser.close();}
