import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {readFileSync,writeFileSync} from 'node:fs';
const {data,json,cli,project}=upgradeLab();
const fixtures=JSON.parse(readFileSync(`${data}/long-history.json`));
const a=fixtures[0],b=fixtures[1];project(a.project);project(b.project);
if(process.env.LOADING_SEED==='1') {
 for(let i=0;i<50;i++) {
  const t=json(['thread','spawn','--project',a.project,'--environment',`${data}/history-A`,'--parent-thread',a.thread,'--provider','claude-code','--model','claude-haiku-5-5','--title',`Loading task ${i+1} ${'long title '.repeat(i===0?20:0)}`,'--prompt','Parked synthetic loading fixture.','--send-at','7d','--json']);
  for(const q of json(['thread','queue','list',t.id,'--json']))cli(['thread','queue','delete',t.id,q.id]);
 }
}
const browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1680,height:1000}});
const requests=[];page.on('request',r=>{const path=new URL(r.url()).pathname;if(path.includes('/plugins/wprojects/rpc/'))requests.push({at:Date.now(),path,input:r.postDataJSON()});});page.on('websocket',ws=>ws.on('framesent',f=>{const s=String(f.payload);if(s.includes('wprojects'))requests.push({at:Date.now(),data:s});}));
await page.goto(`${process.env.BB_SERVER_URL}/projects/${b.project}/threads/${b.thread}`);
await page.waitForTimeout(2000);const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
await page.getByRole('button',{name:'Long A',exact:true}).first().waitFor();
const results=[];
for(let i=0;i<6;i++) {
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${b.project}/threads/${b.thread}`);
 await page.getByRole('button',{name:'Long A',exact:true}).first().waitFor();
 await page.waitForTimeout(500);
 const begin=async kind=>page.evaluate(kind=>{const active={at:null,ms:null,kind};window.__loading=active;document.addEventListener('pointerdown',()=>{active.at=performance.now();const tick=()=>{if(window.__loading!==active)return;const title=document.querySelector('.bb-thread-title')?.textContent;const found=kind==='header' ? title==='Long A' && document.querySelector('.wp-threads-header') : document.querySelector('[data-testid="row"], [data-testid="row-unverified"]');if(found){active.ms=performance.now()-active.at;return;}requestAnimationFrame(tick)};requestAnimationFrame(tick)},{once:true});},kind);
 await begin('header');await page.getByRole('button',{name:'Long A',exact:true}).first().click();
 await page.waitForFunction(()=>window.__loading.ms!==null);const header=await page.evaluate(()=>window.__loading.ms);
 // Close a restored panel before measuring its open.
 if(await page.locator('[data-testid="overview"]').isVisible())await page.locator('.wp-threads-header').click();
 await begin('rows');await page.locator('.wp-threads-header').click();
 await page.waitForFunction(()=>window.__loading.ms!==null).catch(async e=>{await page.screenshot({path:'/tmp/header-failure.png'});writeFileSync('/tmp/header-failure.txt',await page.locator('body').innerText());throw e;});const rows=await page.evaluate(()=>window.__loading.ms);
 // Return from a real child action tab, measured separately.
 await page.locator('[data-testid="row"], [data-testid="row-unverified"] button, button[data-testid="row"]').first().click();
 const back=page.getByRole('button',{name:'Back to tasks',exact:true});await back.waitFor();
 await begin('back');await back.click();await page.waitForFunction(()=>window.__loading.ms!==null);
 results.push({header,rows,back:await page.evaluate(()=>window.__loading.ms)});
}
writeFileSync(process.argv[2],JSON.stringify({results,requests,fixture:a},null,2));
await page.screenshot({path:process.argv[2]+'.png'});console.log(JSON.stringify(results));await browser.close();
