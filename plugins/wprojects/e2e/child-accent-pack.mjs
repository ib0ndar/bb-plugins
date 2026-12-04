import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFileSync,mkdirSync,mkdtempSync,existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {requireLab} from './screenshot-pack-contract.ts';
requireLab(process.env);
const out=resolve(process.argv[2]);mkdirSync(out,{recursive:true});
const env={...process.env};for(const k of ['BB_CLI','BB_THREAD_ID','BB_PROJECT_ID','BB_ENVIRONMENT_ID'])delete env[k];
const cli=(...args)=>execFileSync(process.env.WPROJECTS_LAB_CLI,args,{env,encoding:'utf8'});
const json=(...args)=>JSON.parse(cli(...args));
let project,coordinator,child;
if(existsSync(`${out}/fixture.json`))({project,coordinator,child}=JSON.parse(readFileSync(`${out}/fixture.json`)));
else {
const repo=mkdtempSync(`${process.env.WPROJECTS_LAB_DATA}/accent-fixture-`);
execFileSync('git',['init','-q',repo]);
project=json('project','create','--name','Accent fixture','--root',repo,'--json').id;
cli('wprojects','enable',project);
coordinator=json('thread','spawn','--project',project,'--environment',repo,'--provider','codex','--model','gpt-5.6-luna','--prompt','Parked visual fixture','--title','Accent coordinator','--send-at','7d','--json').id;
for(const row of json('thread','queue','list',coordinator,'--json'))cli('thread','queue','delete',coordinator,row.id);
cli('wprojects','coordinator',project,'--thread',coordinator,'--provider','codex','--model','gpt-5.6-luna','--effort','low','--permission-mode','full');
const presentation={version:1,icon:'Folder',color:'rose'};
writeFileSync(`${process.env.WPROJECTS_LAB_DATA}/projects/${project}/presentation.json`,JSON.stringify(presentation));
child=json('thread','spawn','--project',project,'--parent-thread',coordinator,'--environment',repo,'--provider','codex','--model','gpt-5.6-luna','--prompt','Visual fixture: reply exactly ACCENT_FIXTURE_OK. No tools, edits, spawning or messaging.','--title','Accent child fixture','--json').id;
cli('thread','wait',child,'--status','idle','--timeout','60s');
writeFileSync(`${out}/fixture.json`,JSON.stringify({project,coordinator,child},null,2));
}
const browser=await chromium.launch({headless:true});const evidence=[];
try {
 for(const [size,width,height] of [['desktop',1680,1000],['phone',390,844]])for(const theme of ['light','dark']){
  const context=await browser.newContext({viewport:{width,height},colorScheme:theme,reducedMotion:'reduce'});
  const page=await context.newPage();page.setDefaultTimeout(30000);
  try{
   await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
   await page.waitForTimeout(1200);
   const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
   await page.screenshot({path:`${out}/debug-${size}-${theme}.png`});
   writeFileSync(`${out}/text-${size}-${theme}.txt`,await page.locator('body').innerText());
   const button=page.getByRole('button',{name:/^Tasks(?: \(\d+\))?$/}).first();
   await button.waitFor({state:'visible'});await button.click();
   await page.getByText('Accent child fixture',{exact:true}).first().click();
   await page.getByRole('button',{name:'Back to tasks'}).waitFor();
   await page.waitForTimeout(1000);
   writeFileSync(`${out}/dom-${size}-${theme}.html`,await page.content());
   const local=page.locator('[data-wp-accent]').last();
   const editor=local.locator('textarea,[contenteditable="true"]').first();await editor.focus();
   const styles=await local.evaluate(root=>({accent:getComputedStyle(root).getPropertyValue('--wp-accent'),composer:[...root.querySelectorAll('form,[data-composer-box]')].map(e=>({tag:e.tagName,classes:e.className,border:getComputedStyle(e).borderColor,shadow:getComputedStyle(e).boxShadow,width:getComputedStyle(e).borderWidth})),bubbles:[...root.querySelectorAll('[data-message-column] > .ml-auto .border-border-seam')].map(e=>({background:getComputedStyle(e).backgroundImage,border:getComputedStyle(e).borderColor})),ancestorAccent:!!root.parentElement.closest('[data-wp-accent]'),theme:document.documentElement.className}));
   assert(styles.bubbles.length>0,'Fixture must show an own-message bubble');
   assert(styles.bubbles.every(b=>b.background.includes('/ 0.05)') && b.border.includes('/ 0.18)')));
   const form=styles.composer.find(c=>c.tag==='FORM');
   assert.equal(form.width,'1px');assert.equal(form.shadow,'none');
   const rgb=styles.accent.replace('#','').match(/../g).map(v=>parseInt(v,16)).join(', ');
   assert.equal(form.border,`rgb(${rgb})`);
   assert.equal(styles.ancestorAccent,false,'Main pane accent must not contain child scope');
   evidence.push({size,theme,styles});console.log(JSON.stringify({size,theme,styles}));
   await page.screenshot({path:`${out}/child-${size}-${theme}.png`,animations:'disabled'});
  }catch(error){await page.screenshot({path:`${out}/error-${size}-${theme}.png`});writeFileSync(`${out}/error.txt`,await page.locator('body').innerText());throw error;}finally{await context.close();}
 }
}finally{await browser.close();writeFileSync(`${out}/styles.json`,JSON.stringify(evidence,null,2));}
