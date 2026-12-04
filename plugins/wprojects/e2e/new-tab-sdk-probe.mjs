// Probe the existing target:'tab' route (Ctrl-click), without changing production behavior.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const lab=upgradeLab(),out=process.argv[2],fixturePath=process.argv[3];
if(!out||!fixturePath)throw Error('Output and existing isolated fixture JSON required');
const {project,coordinator,root}=JSON.parse(readFileSync(fixturePath));lab.project(project);mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true});
try {
 const results=[];
 for(const viewport of [{width:1680,height:1000},{width:390,height:844}]) {
  const page=await browser.newPage({viewport,colorScheme:'dark'});
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
  const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('textbox').first()).first().waitFor();if(await skip.isVisible())await skip.click();
  if(viewport.width===390)await page.getByRole('button',{name:/^Toggle sidebar/}).last().click();
  const row=page.locator('.wp-chat-link .wp-root').filter({hasText:'Sidebar chat'});await row.waitFor();
  const originalUrl=page.url(),pagesBefore=page.context().pages().length;
  await row.click({modifiers:['Control']});
  await page.getByRole('textbox').last().waitFor();
  if(viewport.width===390)await page.waitForURL(`**/threads/${root}`);
  else await page.waitForFunction(()=>document.querySelectorAll('[role="textbox"]').length>=2);
  await page.evaluate(()=>document.fonts.ready);
  const result={viewport,originalUrl,currentUrl:page.url(),browserTabsBefore:pagesBefore,browserTabsAfter:page.context().pages().length,splitHandleCount:await page.getByRole('separator').count()};
  if(viewport.width===390)assert.notEqual(result.currentUrl,originalUrl,'SDK split falls back to navigation on compact viewport');
  assert.equal(result.browserTabsAfter,pagesBefore,'target tab creates no browser tab');
  await page.screenshot({path:join(out,`sdk-tab-${viewport.width}.png`),animations:'disabled'});results.push(result);await page.close();
 }
 writeFileSync(join(out,'receipt.json'),JSON.stringify(results,null,2));
 console.log('CHECKED: target tab opens a split on desktop, creates no browser tab, and replaces original route on compact viewport.');
} finally {await browser.close();}
