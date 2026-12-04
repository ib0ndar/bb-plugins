// Installed isolated surface. Synthetic error responses are labelled; successful saves use real RPC.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const lab=upgradeLab();const out=process.argv[2];if(!out)throw Error('Output required');mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_STATES_PROJECT);const base=process.env.BB_SERVER_URL;lab.cli(['wprojects','enable',project]);
const browser=await chromium.launch({headless:true});const results=[];
try {
 for(const [width,height,theme] of [[1680,1000,'dark'],[390,844,'dark'],[1680,1000,'light'],[390,844,'light']]){
  const context=await browser.newContext({viewport:{width,height},colorScheme:theme,reducedMotion:'reduce',hasTouch:width===390});const page=await context.newPage();page.setDefaultTimeout(15000);
  const rpc=async(method,data)=>{const response=await page.request.post(`${base}/api/v1/plugins/wprojects/rpc/${method}`,{data});const envelope=await response.json();if(!envelope.ok)throw Error(JSON.stringify(envelope));return envelope.result;};
  const entity={kind:'project',id:project};const read=async()=> (await rpc('appearanceRead',{entities:[entity]})).records[`project:${project}`];
  const save=async visual=>{const record=await read();return rpc('appearanceSave',{entity,baseVersion:record.revision,value:{visual,color:'teal'}});};
  async function open(){await page.goto(base);const skip=page.getByRole('button',{name:'Skip setup'});await page.waitForTimeout(800);if(await skip.isVisible())await skip.click();
   if(width===390){const main=page.locator('main[data-sidebar-shelf]');await main.waitFor();if(await main.getAttribute('data-sidebar-shelf')!=='open')await page.getByRole('button',{name:/Toggle Sidebar/i}).first().click();await page.locator('main[data-sidebar-shelf=open]').waitFor();}
   let trigger=page.getByRole('button',{name:'Actions for States',exact:true});try{await trigger.waitFor({state:'visible',timeout:5000});}catch{await page.getByRole('button',{name:/Toggle Sidebar/i}).first().click();await trigger.waitFor({state:'visible'});}
   await trigger.focus();await page.waitForTimeout(200);if(await trigger.getAttribute('aria-expanded')!=='true'){if(width===390)await trigger.tap();else await trigger.click();}await page.waitForTimeout(200);await page.getByRole('button',{name:'Appearance',exact:true}).click();await page.getByRole('dialog',{name:'Appearance'}).waitFor();await page.waitForFunction(()=>!document.querySelector('[role=dialog][aria-label=Appearance] button:last-child')?.disabled);
  }
  const dialog=page.getByRole('dialog',{name:'Appearance'});
  async function capture(state){const box=await dialog.boundingBox();assert(box&&box.x>=0&&box.y>=0&&box.x+box.width<=width+1&&box.y+box.height<=height+1);await page.screenshot({path:join(out,`${theme}-${width}-${state}.png`)});results.push({theme,width,state,bounds:box});}
  await save({kind:'default'});await open();await capture('empty');
  await dialog.getByRole('button',{name:'Image',exact:true}).click();
  const png=await page.evaluate(()=>{const c=document.createElement('canvas');c.width=192;c.height=48;const x=c.getContext('2d');x.fillStyle='#30a080';x.fillRect(24,8,144,32);return c.toDataURL('image/png').split(',')[1];});
  await dialog.locator('input[type=file]').setInputFiles({name:'transparent.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
  await dialog.locator('img').waitFor();await page.waitForFunction(()=>{const img=document.querySelector('[role=dialog] img');return img?.complete&&img.naturalWidth===96&&img.naturalHeight===24;});
  const alpha=await dialog.locator('img').evaluate(img=>{const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;const x=c.getContext('2d');x.drawImage(img,0,0);return x.getImageData(0,0,1,1).data[3];});assert.equal(alpha,0);
  await capture('image');await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.equal((await read()).visual.kind,'image');
  // A separate client sees the same persisted normalized image under the actual plugin surface CSP.
  const phone=await browser.newContext({viewport:{width:390,height:844},colorScheme:theme});const check=await phone.newPage();await check.goto(base);await check.waitForTimeout(800);
  const same=await check.request.post(`${base}/api/v1/plugins/wprojects/rpc/appearanceRead`,{data:{entities:[entity]}});assert.equal((await same.json()).result.records[`project:${project}`].visual.kind,'image');await phone.close();
  if(theme==='dark'){
   await save({kind:'emoji',emoji:'🧚'});await open();await capture('emoji');
   await dialog.getByLabel('Emoji',{exact:true}).fill('A');await dialog.getByText('Choose one emoji.',{exact:true}).waitFor();assert(await dialog.getByRole('button',{name:'Save',exact:true}).isDisabled());await capture('error-emoji');await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
   await save({kind:'icon',icon:'Rocket'});await open();assert.equal(await dialog.locator('input[name=appearance-colour]').count(),12);await capture('icon');
   await save({kind:'emoji',emoji:'🌈'});await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.getByRole('button',{name:'Reload',exact:true}).waitFor();await capture('conflict');await dialog.getByRole('button',{name:'Reload',exact:true}).click();await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
   const original=await read();
   await page.route('**/api/v1/plugins/wprojects/rpc/appearanceRead',route=>route.fulfill({json:{ok:true,result:{records:{[`project:${project}`]:{...original,visual:{kind:'image',data:'data:image/png;base64,AAAA'}}},errors:[]}}}));
   await open();await dialog.getByText(/Image unavailable/).waitFor();await capture('fallback');await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await page.unroute('**/api/v1/plugins/wprojects/rpc/appearanceRead');
   await page.route('**/api/v1/plugins/wprojects/rpc/appearanceRead',route=>route.fulfill({json:{ok:true,result:{records:{},errors:[`project:${project}`]}}}));await open();await dialog.getByText('Could not load appearance.',{exact:true}).waitFor();await capture('error-read');await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await page.unroute('**/api/v1/plugins/wprojects/rpc/appearanceRead');
   await open();await dialog.locator('.wp-preview>span:last-child').evaluate(el=>{el.textContent='A very long synthetic project title that must remain accessible and truncate within the appearance editor';el.title=el.textContent;});await capture('long-title');
  }
  await context.close();
 }
 writeFileSync(join(out,'results.json'),JSON.stringify({results,checked:['real normalized upload','CSP data image decode at 96x24','same-server client read','revision conflict','12 colours','viewport bounds'],synthetic:['broken image','read failure','long editor title']},null,2));
 console.log(`PASS ${results.length} captures`);
}catch(error){for(const context of browser.contexts())for(const page of context.pages()){await page.screenshot({path:join(out,'failure.png')}).catch(()=>{});writeFileSync(join(out,'failure.txt'),await page.locator('body').innerText());}throw error;}finally{await browser.close();}
