// Real installed lab, including browser chrome captured from a private Xvfb display.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const lab=upgradeLab(),base=process.env.BB_SERVER_URL,out=process.argv[2];assert(out);mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_STATES_PROJECT);lab.cli(['wprojects','enable',project]);
assert(process.env.WPROJECTS_FAVICON_PRIVATE_DISPLAY==='1','Run on a private Xvfb display with WPROJECTS_FAVICON_PRIVATE_DISPLAY=1');
const browser=await chromium.launch({headless:false,args:['--no-sandbox','--window-size=1680,1120']});
try{
const results=[];
for(const [width,height,theme] of [[1680,1000,'dark'],[390,844,'dark'],[1680,1000,'light'],[390,844,'light']]){
 const context=await browser.newContext({viewport:{width,height},colorScheme:theme});const page=await context.newPage();page.on('console',m=>{if(m.type()==='error')console.log('CONSOLE',m.text());});page.on('pageerror',e=>console.log('PAGEERROR',e.message));
 const rpc=async(method,data)=>{const r=await page.request.post(`${base}/api/v1/plugins/wprojects/rpc/${method}`,{data});const e=await r.json();assert(e.ok,JSON.stringify(e));return e.result;};
 const entity={kind:'project',id:project};
 const save=async visual=>{const r=await rpc('appearanceRead',{entities:[entity]});await rpc('appearanceSave',{entity,baseVersion:r.records[`project:${project}`].revision,value:{visual,color:'teal'}});};
 const readIcon=()=>page.locator('link[data-wprojects-favicon]').getAttribute('href');
 await page.goto(base);await page.waitForTimeout(1000);const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
 for(const visual of [{kind:'emoji',emoji:'🚀'},{kind:'icon',icon:'Rocket'},{kind:'image',data:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='}]){
  await save(visual);await page.goto(`${base}/plugins/wprojects/projects/p/${project}`);
  await page.locator('link[data-wprojects-favicon]').waitFor({state:'attached',timeout:20000});
  const url=await readIcon();assert(url?.startsWith(visual.kind==='icon'?'data:image/svg+xml,':'data:image/png;base64,'));
  const decoded=await page.evaluate(async url=>{const image=new Image();image.src=url;await image.decode();return [image.naturalWidth,image.naturalHeight];},url);assert(decoded[0]>0);
  await page.screenshot({path:join(out,`${theme}-${width}-${visual.kind}.png`)});
  if(width===1680&&theme==='dark'&&visual.kind==='emoji'){await page.waitForTimeout(1200);execFileSync('import',['-window','root',join(out,'browser-tab-favicon.png')]);}
  results.push({width,theme,kind:visual.kind,decoded});
 }
 await save({kind:'default'});await page.reload();await page.waitForTimeout(1200);assert((await readIcon()).startsWith('data:image/svg+xml,'));
 await save({kind:'emoji',emoji:'🚀'});await page.reload();await page.locator('link[data-wprojects-favicon]').waitFor({state:'attached'});
 await page.goto(`${base}/settings`);await page.waitForTimeout(1200);assert.equal(await page.locator('link[data-wprojects-favicon]').count(),0);
 await context.close();
}
// A parked native chat exercises useBbContext without launching a provider turn.
const thread=lab.json(['thread','spawn','--project',project,'--environment',join(lab.data,'repo-s'),'--provider','claude-code','--model','claude-haiku-5-5','--title','Favicon fixture with a long synthetic native chat title','--prompt','Parked favicon fixture.','--send-at','7d','--json']).id;
for(const entry of lab.json(['thread','queue','list',thread,'--json']))lab.cli(['thread','queue','delete',thread,entry.id]);
const c=await browser.newContext({viewport:{width:1680,height:1000},colorScheme:'dark'}),p=await c.newPage();
const rpc=async(method,data)=>{const r=await p.request.post(`${base}/api/v1/plugins/wprojects/rpc/${method}`,{data});const e=await r.json();assert(e.ok);return e.result;};
const entity={kind:'thread',id:thread};let r=await rpc('appearanceRead',{entities:[entity]});
await rpc('appearanceSave',{entity,baseVersion:r.records[`thread:${thread}`].revision,value:{visual:{kind:'emoji',emoji:'🌈'}}});
await p.goto(`${base}/projects/${project}/threads/${thread}`);await p.locator('link[data-wprojects-favicon]').waitFor({state:'attached'});await p.screenshot({path:join(out,'native-chat-emoji.png')});
r=await rpc('appearanceRead',{entities:[entity]});await rpc('appearanceSave',{entity,baseVersion:r.records[`thread:${thread}`].revision,value:{visual:{kind:'default'}}});
// Reset inherits the project's existing rocket, including real browser tab chrome.
await p.waitForFunction(()=>document.querySelector('link[data-wprojects-favicon]')?.getAttribute('href')?.startsWith('data:image/png;base64,'));
for(const [width,height,theme] of [[1680,1000,'dark'],[390,844,'dark'],[1680,1000,'light'],[390,844,'light']]){
 await p.setViewportSize({width,height});await p.emulateMedia({colorScheme:theme});
 const inherited=await p.locator('link[data-wprojects-favicon]').getAttribute('href');
 await p.evaluate(async url=>{const image=new Image();image.src=url;await image.decode();},inherited);
 await p.screenshot({path:join(out,`thread-project-${theme}-${width}.png`)});
 if(width===1680&&theme==='dark'){await p.waitForTimeout(1200);execFileSync('import',['-window','root',join(out,'thread-tab-project-icon.png')]);}
}
await c.close();
writeFileSync(join(out,'results.json'),JSON.stringify({results,restored:['default','settings']},null,2));console.log(`PASS ${results.length} favicon captures; project default/settings restoration; native chat emoji/project fallback event` );
}catch(error){for(const c of browser.contexts())for(const p of c.pages()){await p.screenshot({path:join(out,'failure.png')});writeFileSync(join(out,'failure.txt'),await p.locator('body').innerText());console.log('URL',p.url());}throw error;}finally{await browser.close();}
