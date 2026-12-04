// Read-only browser audit over the installed, endpoint-verified daily-size lab.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {installLayoutProbe,assertLayoutStable} from './layout-probe.mjs';
import {auditAdvancedReads,seedReadArtifacts} from './layout-read-details.mjs';
export async function auditReadSurfaces(out){
 const lab=upgradeLab(),project=lab.project(process.env.WPROJECTS_E2E_PROJECT);mkdirSync(out,{recursive:true});seedReadArtifacts(lab,project);
 const cases=[
  ['projects','', ['roster'],'.wp-welcome'],
  ['catalog','profiles',['globalProfileRead'],'.wp-content'],
  ['instructions',`p/${project}/context/instructions`,['brainContext'],'.wp-instructions'],
  ['memory',`p/${project}/context/memory`,['brainContext','memoryInbox'],'.wp-memory'],
  ['files',`p/${project}/context/files`,['projectSources'],'.wp-files'],
  ['library',`p/${project}/context/library`,['libraryList'],'.wp-library'],
  ['roles',`p/${project}/context/roles`,['profileRead','globalProfileRead'],'.wp-profiles'],
  ['new-project','new',[],'.wp-form'],
  ['start',`start/${project}`,['project','catalog'],'.wp-content'],
 ];
 const browser=await chromium.launch({headless:true});
 try{for(const width of [1680,1024])for(const [name,path,methods,selector] of cases){
  const page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
  const anchorSelector='[data-testid=plugin-panel-body]';
  await installLayoutProbe(page,[{name:'core-page-host',selector:anchorSelector,scope:'core'},{name,selector,anchorSelector,fillAnchorHeight:['projects','catalog','new-project','start'].includes(name)},{name:'read-viewports',selector:'.wp-content .wp-read-viewport',anchorSelector},{name:'context-tabs',selector:'.wp-context-tabs',anchorSelector},{name:'fields',selector:'.wp-instructions textarea',anchorSelector},{name:'field-sections',selector:'.wp-instructions>section',anchorSelector}]);
  let release;const gate=new Promise(resolve=>{release=resolve;});let pending=0;const receipts=[];
  await page.route('**/api/v1/plugins/wprojects/rpc/*',async route=>{const method=route.request().url().split('/').at(-1);if(methods.includes(method)){pending++;await gate;await route.continue();pending--;}else await route.continue();});
  page.on('response',response=>{if(response.url().includes('/plugins/wprojects/rpc/'))receipts.push({method:response.url().split('/').at(-1),status:response.status()});});
  await page.goto(`${process.env.BB_SERVER_URL}/plugins/wprojects/projects/${path}`);
  const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.locator('.wp-content').first()).or(page.getByText('Loading project…',{exact:true})).first().waitFor();if(await skip.isVisible())await skip.click();
  // Project must settle before its context children can mount. The start page
  // itself intentionally reserves one viewport while that project read loads.
  if(!['start','catalog','projects'].includes(name))await page.locator(selector).first().waitFor();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.__wpLayout.mark('loading'));
  await page.screenshot({path:`${out}/${width}-${name}-first.png`});release();
  if(methods.length)await page.waitForResponse(response=>response.url().includes('/plugins/wprojects/rpc/')&&response.ok()).catch(()=>{});
  await page.waitForFunction(()=>!Array.from(document.querySelectorAll('.wp-content [role=status]')).some(el=>/Loading/.test(el.textContent??'')),null,{timeout:20000});
  await page.evaluate(()=>document.fonts.ready);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:`${out}/${width}-${name}-loaded.png`});
  const receipt=await page.evaluate(()=>window.__wpLayout.finish());
  writeFileSync(`${out}/${width}-${name}.json`,JSON.stringify({receipts,...receipt},null,2));
  assert(!pending,'Read gate leaked an outstanding intercepted request');
  if(process.env.WPROJECTS_LAYOUT_AUDIT!=='1')assertLayoutStable(receipt,{label:`${width}-${name}`,required:[name],requiredEarly:[name,...(name==='instructions'?['fields','context-tabs']:['new-project'].includes(name)?[]:['read-viewports'])]});
  await page.close();
 }}finally{await browser.close();}
 await auditAdvancedReads(out+'/details');
}
if(process.argv[1]?.endsWith('layout-surfaces.mjs'))await auditReadSurfaces(process.argv[2]);
