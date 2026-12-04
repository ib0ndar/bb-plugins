// Real middle-button activation on an endpoint-verified isolated lab; no agent runs.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const lab=upgradeLab(), out=process.argv[2];if(!out)throw Error('Output directory required');mkdirSync(out,{recursive:true});
let project,coordinator,root,child;
if(existsSync(join(out,'fixture.json')))({project,coordinator,root,child}=JSON.parse(readFileSync(join(out,'fixture.json'))));
else {
const repo=join(lab.data,'middle-click-fixture');mkdirSync(repo);execFileSync('git',['init','-q',repo]);
project=lab.json(['project','create','--name','Middle click fixture','--root',repo,'--json']).id;
lab.project(project);lab.cli(['wprojects','enable',project]);
const parked=(title,parent)=>{
 const id=lab.json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Synthetic navigation fixture; do not execute.','--send-at','7d','--json']).id;
 for(const q of lab.json(['thread','queue','list',id,'--json']))lab.cli(['thread','queue','delete',id,q.id]);return id;
};
coordinator=parked('Project chat');
lab.cli(['wprojects','coordinator',project,'--thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
root=parked('Sidebar chat');child=parked('Middle click child',coordinator);
writeFileSync(join(out,'fixture.json'),JSON.stringify({project,coordinator,root,child},null,2));
}
lab.project(project);
const browser=await chromium.launch({headless:true});
try {
 const results=[];
 for(const kind of ['chat','project','thread']) {
  const context=await browser.newContext({viewport:{width:1680,height:1000},colorScheme:'dark'});
  const page=await context.newPage();
  const source=kind==='project'?root:coordinator;
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${source}`);
  const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.locator('.wp-project-row')).first().waitFor();if(await skip.isVisible())await skip.click();
  let row,destination;
  if(kind==='chat'){row=page.locator('.wp-chat-link .wp-root').filter({hasText:'Sidebar chat'});destination=root;}
  else if(kind==='project'){row=page.locator('.wp-project-row .wp-row-main').filter({hasText:'Middle click fixture'});destination=coordinator;}
  else {await page.getByRole('button',{name:/^Tasks/}).first().click();row=page.locator(`[data-thread-id="${child}"]`).first();destination=child;}
  await row.waitFor();await page.getByRole('textbox').first().waitFor();
  const before={url:page.url(),composers:await page.getByRole('textbox').count()};
  await page.getByRole('textbox').first().fill('Original tab draft stays here');
  // A native draft is useful evidence that opening the browser tab bypasses in-place navigation.
  for(const gesture of ['middle','control','meta']) {
   const opened=context.waitForEvent('page',{timeout:15000});
   await row.click(gesture==='middle'?{button:'middle'}:{modifiers:[gesture==='control'?'Control':'Meta']});
   const tab=await opened;await tab.waitForURL(`**/threads/${destination}`);await tab.getByRole('textbox').first().waitFor();
   assert.equal(page.url(),before.url);assert.equal(await page.getByRole('textbox').count(),before.composers);
   assert.equal(await page.getByRole('textbox').first().innerText(),'Original tab draft stays here');
   assert.equal(context.pages().length,2,'exactly one new browser tab');
   results.push({kind,gesture,source,destination,originalUrl:page.url(),newUrl:tab.url(),originalDraft:'unchanged',browserTabs:2});
   if(kind==='thread'&&gesture==='middle') {
    await tab.waitForFunction(()=>!document.querySelector('.animate-pulse'));
    await tab.screenshot({path:join(out,'middle-click-dark-1680x1000.png'),animations:'disabled'});
   }
   await tab.close();
  }
  const menu=page.locator('.wp-project-row').filter({hasText:'Middle click fixture'}).getByRole('button',{name:'Actions for Middle click fixture'});
  await page.locator('.wp-project-link').filter({hasText:'Middle click fixture'}).hover();
  await menu.click({button:'middle'});assert.equal(await menu.getAttribute('aria-expanded'),'false');assert.equal(context.pages().length,1);assert.equal(page.url(),before.url);
  await context.close();
 }
 writeFileSync(join(out,'receipt.json'),JSON.stringify(results,null,2));
 console.log('PASS: 9 browser-tab opens (project/chat/thread x middle/Ctrl/Cmd), correct destinations, original URL and draft unchanged; inner ellipsis ignored.');
} finally {await browser.close();}
