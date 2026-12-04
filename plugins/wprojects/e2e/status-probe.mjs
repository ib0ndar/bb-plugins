// Timing at the real Threads surface, synthetic parked children in a verified isolated lab.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {writeFileSync} from 'node:fs';
const {cli,json,project,data}=upgradeLab();const id=project(process.env.WPROJECTS_E2E_PROJECT);
const coordinator=json(['wprojects','state',id,'--json']).config.coordinatorThreadId;
if(process.env.WPROJECTS_CLEAR_STATUS_QUEUE==='1') {
 for(const row of json(['thread','list','--project',id,'--json']).filter(t=>t.title?.startsWith('Status fixture ')))
  for(const q of json(['thread','queue','list',row.id,'--json']))cli(['thread','queue','delete',row.id,q.id]);
}
if(process.env.WPROJECTS_SEED_STATUSES==='1') {
 for(let i=0;i<50;i++)json(['thread','spawn','--project',id,'--environment',`${data}/repo-e`,'--parent-thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--title',`Status fixture ${String(i).padStart(2,'0')} ${'long title '.repeat(5)}`,'--prompt','Parked fixture.','--send-at','7d','--json']);
}
const browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1680,height:1000}});
await page.goto(`${process.env.BB_SERVER_URL}/projects/${id}/threads/${coordinator}`);
await page.waitForTimeout(1500);const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
const results=[];const batches=[];page.on('request',request=>{if(new URL(request.url()).pathname.endsWith('/rpc/taskGates'))batches.push({count:request.postDataJSON()?.threadIds?.length});});
for(let i=0;i<4;i++) {
 if(i) {await page.goto('about:blank');}
 await page.addInitScript(()=>{window.__statusProbe={start:performance.now(),first:null,ready:null,checking:0};const s=window.__statusProbe;const observer=new MutationObserver(()=>{const el=document.querySelector('[data-testid="overview"]');if(!el)return;const at=performance.now();s.first??=at;const unknown=el.querySelectorAll('[data-testid="row-unverified"]').length;s.checking=Math.max(s.checking,unknown);if(el.querySelector('[data-testid="row"]')&&unknown===0)s.ready??=at;});observer.observe(document,{subtree:true,childList:true});document.addEventListener('pointerdown',()=>s.start=performance.now(),{once:true});});
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${id}/threads/${coordinator}`);if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();
 await page.waitForFunction(()=>window.__statusProbe.ready!==null,{timeout:30000});
 results.push(await page.evaluate(()=>{const s=window.__statusProbe;return {firstMs:s.first,statusesMs:s.ready-s.first,maxChecking:s.checking};}));
}
for(const [width,height] of [[1680,1000],[390,844]])for(const theme of ['light','dark']){
 const context=await browser.newContext({viewport:{width,height},colorScheme:theme});const capture=await context.newPage();
 await capture.goto(`${process.env.BB_SERVER_URL}/projects/${id}/threads/${coordinator}`);await capture.waitForTimeout(1500);
 const skip=capture.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
 await capture.getByRole('button',{name:/^Tasks/}).first().click();await capture.getByTestId('row').first().waitFor();await capture.waitForTimeout(1000);
 await capture.screenshot({path:`${process.argv[2]}-${width}-${theme}.png`});
 await capture.route('**/api/v1/plugins/wprojects/rpc/taskGates',route=>route.abort());await capture.getByTestId('banner-marks').waitFor({timeout:15000});
 if(await capture.getByTestId('row-unverified').count())throw Error('Known rows lost on failed refresh');
 await capture.screenshot({path:`${process.argv[2]}-${width}-${theme}-error.png`});await context.close();
}
if(process.env.WPROJECTS_EMPTY_STATUSES==='1') {
 const empty=project(process.env.WPROJECTS_STATES_PROJECT);cli(['wprojects','enable',empty]);
 let coord=json(['wprojects','state',empty,'--json']).config.coordinatorThreadId;
 if(!coord){coord=json(['thread','spawn','--project',empty,'--environment',`${data}/repo-s`,'--provider','claude-code','--model','claude-haiku-5-5','--title','Empty status fixture','--prompt','Parked empty fixture.','--send-at','7d','--json']).id;
 for(const q of json(['thread','queue','list',coord,'--json']))cli(['thread','queue','delete',coord,q.id]);
 cli(['wprojects','coordinator',empty,'--thread',coord,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);}
 for(const [width,height] of [[1680,1000],[390,844]])for(const theme of ['light','dark']){
  const c=await browser.newContext({viewport:{width,height},colorScheme:theme});const p=await c.newPage();await p.goto(`${process.env.BB_SERVER_URL}/projects/${empty}/threads/${coord}`);await p.waitForTimeout(1500);
  const skip=p.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();await p.getByRole('button',{name:/^Tasks/}).first().click();await p.getByTestId('overview').waitFor();await p.waitForTimeout(1000);await p.screenshot({path:`${process.argv[2]}-${width}-${theme}-empty.png`});await c.close();
 }
}
writeFileSync(process.argv[2],JSON.stringify({source:process.env.WPROJECTS_PROBE_SOURCE,project:id,fixtureRows:50,results,batches},null,2));console.log(JSON.stringify(results));await browser.close();
