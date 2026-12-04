import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {chromium} from 'playwright';
import {openUpgradeReport} from './upgrade-report.ts';
import {upgradeLab} from './upgrade-lab.ts';
import {installLayoutProbe,assertLayoutStable,layoutRoots} from './layout-probe.mjs';
export function seedReadArtifacts(lab,project){
 const state=lab.json(['wprojects','state',project,'--json']),brain=resolve(state.brainPath);
 assert(brain.startsWith(resolve(lab.data)+'/'),'Read fixtures must stay inside the verified lab');
 for(const folder of ['memory','handoff'])mkdirSync(join(brain,folder),{recursive:true});
 writeFileSync(join(brain,'memory','MEMORY.md'),'# Layout fixture\n[Geometry](geometry.md) — synthetic read fixture\n');
 writeFileSync(join(brain,'memory','geometry.md'),'# Geometry\n'+('A synthetic note with stable read geometry.\n'.repeat(40)));
 writeFileSync(join(brain,'handoff','layout-fixture.md'),'# Layout evidence\n'+('Synthetic library preview line.\n'.repeat(40)));
 writeFileSync(join(lab.data,'repo-e','layout-fixture.md'),'# File preview\n'+('Synthetic source preview line.\n'.repeat(40)));
}
export async function auditAdvancedReads(out){
 const lab=upgradeLab(),project=lab.project(process.env.WPROJECTS_E2E_PROJECT),coordinator=lab.json(['wprojects','state',project,'--json']).config.coordinatorThreadId;
 mkdirSync(out,{recursive:true});const browser=await chromium.launch();
 try{for(const width of [1680,1024])for(const name of ['source-browser','file-preview','library-preview','memory-note','appearance']){
  const page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
  const method={'source-browser':'projectFiles','file-preview':'projectFile','library-preview':'libraryFile','memory-note':'brainContext',appearance:'appearanceRead'}[name];
  const root=name==='memory-note'?'.wp-memory-content':name==='appearance'?'.wp-identity':name==='library-preview'?'.wp-library-preview':'.wp-files';
  await installLayoutProbe(page,[{name:'core-page-host',selector:'[data-testid=plugin-panel-body]',scope:'core'},{name,selector:root,anchorSelector:'[data-testid=plugin-panel-body]'},{name:'viewports',selector:'.wp-read-viewport',anchorSelector:'[data-testid=plugin-panel-body]'}]);
  let release;const gate=new Promise(resolve=>{release=resolve;});
  await page.route(`**/api/v1/plugins/wprojects/rpc/${method}`,async route=>{if(name!=='memory-note'||route.request().postData()?.includes('geometry.md'))await gate;await route.continue();});
  if(name==='appearance'){
   await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
   await page.locator('.wp-project-row').first().hover();
   await page.getByRole('button',{name:'Actions for E2E',exact:true}).click();
   await page.getByRole('button',{name:'Appearance',exact:true}).click();
   await page.locator(root).waitFor();
  }else{
   await page.goto(`${process.env.BB_SERVER_URL}/plugins/wprojects/projects/p/${project}/context/${name==='memory-note'?'memory':name==='library-preview'?'library':'files'}`);
   const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
   if(name==='memory-note')await page.locator('.wp-memory-content [aria-label="Loading note"]').waitFor();
   else if(name==='library-preview')await page.locator('.wp-library-row').filter({hasText:'layout-fixture.md'}).first().click();
   else{
    await page.locator('.wp-files-source').first().click();
    if(name==='file-preview')await page.locator('.wp-files-list button').filter({hasText:'layout-fixture.md'}).first().click();
   }
  }
  // Explicit disclosure/popover opening precedes the asynchronous read phase.
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.__wpLayout.reset());
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.__wpLayout.mark('loading'));
  await page.screenshot({path:`${out}/${width}-${name}-first.png`});const loaded=page.waitForResponse(response=>response.url().endsWith('/rpc/'+method)&&response.ok());release();await loaded;
  await page.waitForFunction(()=>!Array.from(document.querySelectorAll('.wp-files [role=status],.wp-library-preview [role=status]')).some(el=>/Loading/.test(el.textContent??'')));
  if(name==='appearance')await page.waitForFunction(()=>[...document.querySelectorAll('.wp-identity button')].some(button=>button.textContent?.trim()==='Save'&&!button.disabled));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:`${out}/${width}-${name}-loaded.png`});
  const receipt=await page.evaluate(()=>window.__wpLayout.finish());writeFileSync(`${out}/${width}-${name}.json`,JSON.stringify(receipt,null,2));
  if(process.env.WPROJECTS_LAYOUT_AUDIT!=='1')assertLayoutStable(receipt,{label:`${width}-${name}`,required:[name],requiredEarly:[name]});await page.close();
 }}finally{await browser.close();}
 await auditReport(out+'/report');
}

export async function auditReport(out){
 const lab=upgradeLab(),project=lab.project(process.env.WPROJECTS_E2E_PROJECT),coordinator=lab.json(['wprojects','state',project,'--json']).config.coordinatorThreadId;
 mkdirSync(out,{recursive:true});const browser=await chromium.launch();
 try{for(const width of [1680,1024]){
  const page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
  await installLayoutProbe(page,[{name:'task',selector:'[data-testid=child-tab],div.p-4:has(>p[role=status])'},{name:'task-body',selector:'.wp-child-body'},{name:'task-footer',selector:'.wp-child-footer'},{name:'report',selector:layoutRoots.report},{name:'report-viewport',selector:'[aria-label=Report] .wp-read-viewport'}]);
  let releaseAccess,releaseReport;const access=new Promise(resolve=>{releaseAccess=resolve;}),report=new Promise(resolve=>{releaseReport=resolve;});
  await page.route('**/api/v1/plugins/wprojects/rpc/childAccess',async route=>{await access;await route.continue();});
  await page.route('**/api/v1/plugins/wprojects/rpc/reportAt',async route=>{await report;await route.continue();});
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
  const opening=openUpgradeReport(page,out+'/'+width+'-open.jsonl',true);
  await page.getByText('Checking task…',{exact:true}).waitFor();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.__wpLayout.reset());
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:`${out}/${width}-access-first.png`});releaseAccess();
  await opening;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.__wpLayout.mark('loading'));
  await page.screenshot({path:`${out}/${width}-report-first.png`});
  const loaded=page.waitForResponse(response=>response.url().endsWith('/rpc/reportAt')&&response.ok());releaseReport();await loaded;
  await page.getByText('Loading report…',{exact:true}).waitFor({state:'hidden'});
  await page.getByText('Synthetic report geometry fixture',{exact:false}).waitFor();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:`${out}/${width}-loaded.png`});
  const receipt=await page.evaluate(()=>window.__wpLayout.finish());writeFileSync(`${out}/${width}.json`,JSON.stringify(receipt,null,2));
  if(process.env.WPROJECTS_LAYOUT_AUDIT!=='1')assertLayoutStable(receipt,{label:`${width}-task-report`,required:['task','task-body','task-footer','report','report-viewport'],requiredEarly:['task','task-body','task-footer','report','report-viewport']});await page.close();
 }}finally{await browser.close();}
}
