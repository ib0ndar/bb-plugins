// Installed-lab snapshot UI proof. Only state delay/error are intercepted; thread/mark facts stay native.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const lab=upgradeLab(), out=process.argv[2], fixture=JSON.parse(readFileSync(process.argv[3],'utf8'));
lab.project(fixture.project);assert.equal(fixture.endpoint,process.env.BB_SERVER_URL+'/api/v1');mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true});const results=[];
try{for(const [width,height] of [[1680,1000],[390,844]])for(const theme of ['light','dark']){
 const page=await browser.newPage({viewport:{width,height},colorScheme:theme});
 const open=async()=>{const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('button',{name:/^Tasks/}).first()).first().waitFor();if(await skip.isVisible())await skip.click();await page.waitForTimeout(500);if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();await page.getByTestId('overview').waitFor();};
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${fixture.project}/threads/${fixture.coordinator}`);await open();
 await page.waitForFunction(id=>!!localStorage.getItem(`wprojects:tasks:v1:${id}`),fixture.coordinator);
 await page.waitForFunction(()=>!document.querySelector('[data-testid=row-unverified]'));
 // A native long title exercises truncation on both viewports, without a synthetic row response.
 const target=fixture.ids[1];const rpc=async(method,data)=>{const r=await page.request.post(fixture.endpoint+'/plugins/wprojects/rpc/'+method,{data});const body=await r.json();assert(body.ok,JSON.stringify(body));return body.result;};
 await page.request.patch(fixture.endpoint+'/threads/'+fixture.ids[368],{data:{title:'Status fixture 001 Open — a deliberately long direction title that must remain readable without horizontal overflow in the Threads panel'}});
 // Keep target open when taking the snapshot, then close it on the host while aggregate state is delayed.
 await rpc('setResolved',{threadId:target,resolved:false});await page.waitForTimeout(4500);
 let fail=false;await page.route('**/api/v1/plugins/wprojects/rpc/state',route=>fail?route.abort():new Promise(()=>{}));
 await rpc('setResolved',{threadId:target,resolved:true});
 await page.reload();await open();await page.getByText('Last known tasks; refreshing…',{exact:true}).waitFor();
 const panel=page.getByTestId('overview');await page.waitForFunction(()=>!document.querySelector('[data-testid=row-unverified]'));
 assert.equal(await panel.getByTestId('resolve-all-ready').count(),0,'Snapshot must not expose batch mutation');
 await page.screenshot({path:`${out}/debug-${theme}-${width}.png`,animations:'disabled'});writeFileSync(`${out}/debug-${theme}-${width}.txt`,await page.locator('body').innerText());
 await panel.getByTestId('group-resolved').locator('[data-group-heading]').click();
 // Native fresh marks must place the previously open row in Resolved despite delayed aggregate state.
 // The row may be outside the bounded visible page; the count is the closure assertion.
 await page.waitForFunction(()=>parseInt(document.querySelector('[data-testid=group-resolved] [data-testid=group-count]')?.textContent??'0')===125);
 const resolved=await panel.getByTestId('group-resolved').getByTestId('group-count').innerText();assert.equal(parseInt(resolved),125);
 const box=await panel.boundingBox();assert(box&&box.x<width&&box.x+box.width>0,'Panel must be on screen');
 const overflow=await panel.evaluate(el=>({client:el.clientWidth,scroll:el.scrollWidth}));assert(overflow.scroll<=overflow.client+1);
 await page.screenshot({path:`${out}/snapshot-${theme}-${width}.png`});
 fail=true;await page.reload();await open();await panel.getByRole('button',{name:'Retry',exact:true}).first().waitFor();
 await page.screenshot({path:`${out}/error-${theme}-${width}.png`});
 await page.unroute('**/api/v1/plugins/wprojects/rpc/state');
 // Deterministic empty read case on the real installed surface; explicitly synthetic list only.
 await page.route('**/api/v1/sidebar-bootstrap',async route=>{const response=await route.fetch();const body=await response.json();for(const project of body.projects??[])if(project.id===fixture.project)project.threads=project.threads.filter(t=>t.id===fixture.coordinator);await route.fulfill({json:body});});
 await page.route('**/api/v1/threads?*',async route=>{const response=await route.fetch();const body=await response.json();await route.fulfill({json:Array.isArray(body)?body.filter(t=>t.projectId!==fixture.project||t.id===fixture.coordinator):body});});
 await page.reload();await open();await panel.getByTestId('overview-empty').waitFor();await page.screenshot({path:`${out}/empty-${theme}-${width}.png`});
 results.push({width,height,theme,resolved,overflow,snapshot:'PASS',refreshError:'PASS',empty:'synthetic list read PASS'});await page.close();
}}finally{await browser.close();writeFileSync(out+'/results.json',JSON.stringify(results,null,2));}
console.log('PASS native snapshot reload, closure reconciliation, long title and refresh error at both sizes/themes');
