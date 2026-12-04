import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import assert from 'node:assert/strict';
const lab=upgradeLab();const project=lab.project(process.env.WPROJECTS_STATES_PROJECT);const base=process.env.BB_SERVER_URL;const entity={kind:'project',id:project};
const rpc=async(method,data)=>{const r=await fetch(`${base}/api/v1/plugins/wprojects/rpc/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});const v=await r.json();assert(v.ok);return v.result;};
const read=async()=> (await rpc('appearanceRead',{entities:[entity]})).records[`project:${project}`];const before=await read();
await rpc('appearanceSave',{entity,baseVersion:before.revision,value:{visual:{kind:'default'},color:before.color}});
const browser=await chromium.launch({headless:true});
try{
 const pages=[];
 for(const width of [1680,390]){const ctx=await browser.newContext({viewport:{width,height:width===390?844:1000},colorScheme:'dark'});const p=await ctx.newPage();await p.goto(base);const skip=p.getByRole('button',{name:'Skip setup'});await p.waitForTimeout(800);if(await skip.isVisible())await skip.click();if(width===390){const main=p.locator('main[data-sidebar-shelf]');await main.waitFor();if(await main.getAttribute('data-sidebar-shelf')!=='open')await p.getByRole('button',{name:/Toggle Sidebar/i}).first().click();}await p.locator('.wp-row-main').filter({hasText:'States'}).waitFor();pages.push(p);}
 const current=await read();await rpc('appearanceSave',{entity,baseVersion:current.revision,value:{visual:{kind:'emoji',emoji:'🦊'},color:current.color}});
 for(const p of pages)await p.locator('.wp-row-main').filter({hasText:'States'}).locator('.wp-project-status').filter({hasText:'🦊'}).waitFor();
 console.log('PASS two already-open desktop/phone clients refresh after server save');
}finally{await browser.close();const current=await read();await rpc('appearanceSave',{entity,baseVersion:current.revision,value:{visual:before.visual,color:before.color}});}
