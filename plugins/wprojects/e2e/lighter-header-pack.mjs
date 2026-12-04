// Actual Landing and Projects-header capture; never operates daily/legacy endpoints.
import {upgradeLab} from './upgrade-lab.ts';
import {chromium} from 'playwright';
import {mkdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const {data,json}=upgradeLab(),out=process.argv[2],project=process.env.WPROJECTS_E2E_PROJECT;
mkdirSync(out,{recursive:true});
writeFileSync(`${data}/projects/${project}/presentation.json`,JSON.stringify({version:1,icon:'Folder',color:'green'}));
const coordinator=json(['wprojects','state',project,'--json']).config.coordinatorThreadId;
const b=await chromium.launch(),evidence=[];
try{for(const theme of ['light','dark']){
 const c=await b.newContext({viewport:{width:1680,height:1000},colorScheme:theme});const p=await c.newPage();p.setDefaultTimeout(20000);
 try{
 await p.goto(process.env.BB_SERVER_URL);await p.waitForTimeout(500);
 const skip=p.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
 await p.getByTestId('app-nav-rail').getByRole('button',{name:'Projects',exact:true}).click();
 await p.locator('.wp-project-tile .wp-accent-chip').first().waitFor();await p.evaluate(()=>document.fonts.ready);
 await p.screenshot({path:`${out}/landing-1680-${theme}.png`});
 evidence.push({theme,surface:'Landing',url:p.url(),chip:await p.locator('.wp-project-tile .wp-accent-chip').first().evaluate(e=>({color:getComputedStyle(e).color,width:getComputedStyle(e).width}))});
 await p.locator('.wp-landing-settings').first().click();
 await p.locator('.wp-header-name .wp-accent-chip').waitFor({state:'attached'});await p.locator('.wp-shell.wp-header').waitFor();await p.evaluate(()=>document.fonts.ready);
 await p.screenshot({path:`${out}/projects-header-1680-${theme}.png`});
 evidence.push({theme,surface:'Projects header',url:p.url(),chip:await p.locator('.wp-header-name .wp-accent-chip').evaluate(e=>({color:getComputedStyle(e).color,width:getComputedStyle(e).width,visible:e.getBoundingClientRect().width>0,identityDisplay:getComputedStyle(e.closest('.wp-header-project')).display}))});
 await p.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);await p.locator('[data-wp-accent]').waitFor();
 const ring=await p.locator('[data-wp-accent]').evaluate(e=>{document.documentElement.style.setProperty('--ring','rgb(20, 80, 240)');try{const s=getComputedStyle(e);return {outer:getComputedStyle(document.documentElement).getPropertyValue('--ring'),inner:s.getPropertyValue('--ring'),accent:s.getPropertyValue('--wp-accent')};}finally{document.documentElement.style.removeProperty('--ring');}});
 assert.equal(ring.inner,ring.accent);assert.notEqual(ring.inner,ring.outer);evidence.push({theme,surface:'coloured ring isolation',ring});
 }finally{await c.close();}
}}finally{await b.close();writeFileSync(out+'/surfaces.json',JSON.stringify(evidence,null,2));}
