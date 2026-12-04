import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const lab=upgradeLab();const out=process.argv[2];mkdirSync(out,{recursive:true});const project=lab.project(process.env.WPROJECTS_STATES_PROJECT);const base=process.env.BB_SERVER_URL;
const state=lab.json(['wprojects','state',project,'--json']);assert(!state.config?.coordinatorThreadId);
const title=`Avatar fixture ${Date.now()} with a long native title for identity alignment`;
const thread=lab.json(['thread','spawn','--project',project,'--environment',join(lab.data,'repo-s'),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Parked synthetic appearance fixture.','--send-at','7d','--json']).id;
for(const entry of lab.json(['thread','queue','list',thread,'--json']))lab.cli(['thread','queue','delete',thread,entry.id]);
const plain=lab.json(['thread','spawn','--project',project,'--environment',join(lab.data,'repo-s'),'--provider','claude-code','--model','claude-haiku-5-5','--title','Plain identity alignment fixture','--prompt','Parked synthetic appearance fixture.','--send-at','7d','--json']).id;
for(const entry of lab.json(['thread','queue','list',plain,'--json']))lab.cli(['thread','queue','delete',plain,entry.id]);
const browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage({viewport:{width:390,height:844},colorScheme:'dark'});page.setDefaultTimeout(15000);
 await page.goto(`${base}/projects/${project}/threads/${thread}`);const skip=page.getByRole('button',{name:/^Skip( setup)?$/});await page.waitForTimeout(1000);if(await skip.isVisible())await skip.click();
 const shelf=page.locator('main[data-sidebar-shelf]');if(await shelf.getAttribute('data-sidebar-shelf')==='open')await page.getByRole('button',{name:/Toggle Sidebar/i}).first().click();
 assert.notEqual(await shelf.getAttribute('data-sidebar-shelf'),'open');
 await page.getByRole('button',{name:'Thread actions',exact:true}).click();await page.getByRole('menuitem',{name:'Appearance',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'Appearance'});await editor.waitFor();assert.equal(await editor.getByText('Colour',{exact:true}).count(),0);
 await editor.getByRole('button',{name:'Emoji',exact:true}).click();await editor.getByLabel('Emoji',{exact:true}).fill('A');assert(await editor.getByRole('button',{name:'Save',exact:true}).isDisabled());
 await page.screenshot({path:join(out,'closed-sidebar-phone-invalid-default.png')});
 await editor.getByRole('button',{name:'Image',exact:true}).click();
 const noisy=await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=96;const x=c.getContext('2d');const rgba=x.createImageData(96,96);crypto.getRandomValues(rgba.data);x.putImageData(rgba,0,0);return c.toDataURL('image/png').split(',')[1];});
 assert(Buffer.from(noisy,'base64').length>32768);
 await editor.locator('input[type=file]').setInputFiles({name:'high-entropy-photo.png',mimeType:'image/png',buffer:Buffer.from(noisy,'base64')});
 await page.waitForFunction(()=>{const img=document.querySelector('[role=dialog] img');return img?.complete&&img.naturalWidth>0&&img.naturalWidth<96;});
 const dimensions=await editor.locator('img').evaluate(img=>({width:img.naturalWidth,height:img.naturalHeight,bytes:atob(img.src.split(',')[1]).length}));assert(dimensions.bytes<=32768);assert(dimensions.width<=80);
 await page.screenshot({path:join(out,'closed-sidebar-phone-photo-retry.png')});
 await editor.getByRole('button',{name:'Emoji',exact:true}).click();await editor.getByLabel('Emoji',{exact:true}).fill('A');assert(await editor.getByRole('button',{name:'Save',exact:true}).isDisabled());
 await page.screenshot({path:join(out,'closed-sidebar-phone-invalid-image.png')});
 await editor.getByLabel('Emoji',{exact:true}).fill('🧚');await editor.getByRole('button',{name:'Save',exact:true}).click();await editor.waitFor({state:'hidden'});
 const response=await page.request.post(`${base}/api/v1/plugins/wprojects/rpc/appearanceRead`,{data:{entities:[{kind:'thread',id:thread}]}});assert.equal((await response.json()).result.records[`thread:${thread}`].visual.emoji,'🧚');
 await page.setViewportSize({width:1680,height:1000});
 await page.locator('.wp-chat-link .wp-root').filter({hasText:title}).locator('.wp-thread-identity').waitFor();await page.screenshot({path:join(out,'native-thread-desktop.png')});
 await page.setViewportSize({width:390,height:844});const main=page.locator('main[data-sidebar-shelf]');if(await main.getAttribute('data-sidebar-shelf')!=='open')await page.getByRole('button',{name:/Toggle Sidebar/i}).first().click();await page.locator('main[data-sidebar-shelf=open]').waitFor();await page.screenshot({path:join(out,'native-thread-phone.png')});
 // Both customised and plain titles occupy the same column at either viewport.
 const positions=[];
 for(const [width,height] of [[1680,1000],[390,844]]){
  await page.setViewportSize({width,height});if(width===390&&await shelf.getAttribute('data-sidebar-shelf')!=='open')await page.getByRole('button',{name:/Toggle Sidebar/i}).first().click();
  const avatar=await page.locator('.wp-chat-title').filter({hasText:title}).boundingBox();const empty=await page.locator('.wp-chat-title').filter({hasText:'Plain identity alignment fixture'}).boundingBox();assert(avatar&&empty);assert.equal(avatar.x,empty.x);positions.push({width,x:avatar.x});await page.screenshot({path:join(out,`alignment-${width}.png`)});
 }
 const conditional=await page.request.post(`${base}/api/v1/plugins/wprojects/rpc/appearanceRead`,{data:{entities:[{kind:'thread',id:thread}],revisions:{[`thread:${thread}`]:(await response.json()).result.records[`thread:${thread}`].revision}}});assert.deepEqual((await conditional.json()).result.records,{});
 const after=lab.json(['wprojects','state',project,'--json']);assert(!after.config?.coordinatorThreadId);
 const metadata=lab.json(['thread','show',thread,'--json']);assert(!JSON.stringify(metadata).includes('appearance:v2'));assert(!JSON.stringify(metadata).includes('data:image'));
 writeFileSync(join(out,'native-result.json'),JSON.stringify({thread,plain,project,dimensions,positions,checked:['native Appearance menu with closed 390px sidebar','invalid emoji from default/image disables Save','high entropy PNG auto retry','aligned customised/plain rows','unchanged revision omits image bytes','thread emoji save','sidebar identity','no colour section','no coordinator created','no image in native thread metadata']},null,2));
 console.log('PASS native thread appearance');
}catch(error){for(const page of browser.contexts().flatMap(c=>c.pages())){await page.screenshot({path:join(out,'native-failure.png')});writeFileSync(join(out,'native-failure.txt'),await page.locator('body').innerText());}throw error;}finally{await browser.close();}
