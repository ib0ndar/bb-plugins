import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {writeFileSync} from 'node:fs';
const {cli,json,data,project}=upgradeLab();
const e=process.env.WPROJECTS_E2E_PROJECT,s=process.env.WPROJECTS_STATES_PROJECT;
project(e);project(s);
const names=[e,s].map(id=>json(['project','show',id,'--json']).name);
let state=json(['wprojects','state',s,'--json']);
if(!state.enabled)cli(['wprojects','enable',s]);
if(!state.config?.coordinatorThreadId)cli(['wprojects','coordinator',s,'--new','--provider','codex','--model','gpt-5.6-luna','--effort','low','--permission-mode','full']);
const ids=[e,s].map(p=>json(['wprojects','state',p,'--json']).config.coordinatorThreadId);
for(const [i,p] of [e,s].entries())writeFileSync(`${data}/projects/${p}/presentation.json`,JSON.stringify({version:1,icon:'Folder',color:i?'teal':'rose'}));
const browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1680,height:1000}});page.setDefaultTimeout(30000);
const hostRequests=[];page.on('requestfinished',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))hostRequests.push({path:new URL(r.url()).pathname,timing:r.timing()});});const messages=[];page.on('requestfinished',async req=>{if(req.url().includes('rpc'))messages.push({at:Date.now(),url:req.url(),body:req.postData()?.slice(0,300),timing:req.timing()});});page.on('websocket',ws=>{ws.on('framesent',f=>{const v=String(f.payload);if(/wprojects|projectState|taskGates/.test(v))messages.push({at:Date.now(),direction:'send',v:v.slice(0,800)});});});
await page.goto(`${process.env.BB_SERVER_URL}/projects/${e}/threads/${ids[0]}`);await page.waitForTimeout(2000);const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
await page.getByRole('button',{name:`Actions for ${names[0]}`,exact:true}).waitFor();await page.waitForTimeout(3000);
if(process.env.WPROJECTS_HISTORY==='1')await page.locator('[data-thread-window]').getByText(`Synthetic history ${names[0]}`,{exact:false}).first().waitFor();
const results=[];
for(let i=0;i<10;i++){
 const target=(i+1)%2,name=names[target];
 await page.evaluate(({token,name,history})=>{window.__switch={at:performance.now(),url:null,chat:null,accent:null,timeline:null};const active=window.__switch;const tick=()=>{const s=active;if(window.__switch!==s)return;const elapsed=performance.now()-s.at;if(!s.url&&location.href!==s.origin)s.url=elapsed;const title=document.querySelector('[data-testid="app-page-header-content-row"] .bb-thread-title')?.textContent;if(s.url&&title===name&&document.querySelector('[data-thread-window]'))s.chat??=elapsed;if(s.chat&&(!history||document.querySelector('[data-thread-window]')?.textContent.includes(`Synthetic history ${name}`)))s.timeline??=elapsed;if(s.chat){const el=document.querySelector('[data-wp-accent-header]');const correct=el?.style.getPropertyValue('--wp-accent')===`var(--ansi-${token})` || el?.closest('[data-wp-accent]')?.style.getPropertyValue('--wp-accent')===`var(--ansi-${token})`;if(s.firstPaintAccent===undefined)s.firstPaintAccent=!!correct;if(correct)s.accent??=elapsed;}requestAnimationFrame(tick)};window.__switch.origin=location.href;document.addEventListener('pointerdown',()=>{window.__switch.at=performance.now();window.__switch.epochAt=performance.timeOrigin+window.__switch.at},{once:true});requestAnimationFrame(tick)},{token:target?'6':'13',name,history:process.env.WPROJECTS_HISTORY==='1'});
 const start=Date.now();await page.locator('.wp-project-row').getByRole('button',{name,exact:true}).click();await page.waitForURL(`**/threads/${ids[target]}`);await page.waitForFunction(()=>window.__switch.accent!==null&&window.__switch.timeline!==null);await page.waitForTimeout(200);
 results.push({target:name,...await page.evaluate(()=>window.__switch),wall:Date.now()-start});
}
writeFileSync(process.argv[2],JSON.stringify({source:process.env.WPROJECTS_PROBE_SOURCE,history:process.env.WPROJECTS_HISTORY==='1',projects:[e,s],threads:ids,results,messages,hostRequests},null,2));console.log(JSON.stringify(results));await page.screenshot({path:process.argv[2]+'.png'});await browser.close();
