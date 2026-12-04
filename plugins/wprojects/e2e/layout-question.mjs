// Native persistent ::question card: report core geometry, never mutate core.
import {chromium} from 'playwright';
import {mkdirSync,writeFileSync} from 'node:fs';
import {upgradeLab} from './upgrade-lab.ts';
import {installLayoutProbe} from './layout-probe.mjs';
const lab=upgradeLab(),project=lab.project(process.env.WPROJECTS_E2E_PROJECT),thread=process.env.WPROJECTS_LAYOUT_QUESTION_THREAD,out=process.argv[2];
if(!thread||!out)throw Error('An existing real question thread and evidence directory are required');
mkdirSync(out,{recursive:true});const browser=await chromium.launch();
try{for(const width of [1680,1024]){
 const page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
 await installLayoutProbe(page,[{name:'question-card',selector:'[data-timeline-row-id*="item:question:"]',scope:'core'},{name:'question-form',selector:'[data-question-form]',scope:'core'}]);
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${thread}`);
 await page.locator('[data-timeline-row-id*="item:question:"]').first().waitFor();
 await page.screenshot({path:`${out}/${width}-question-first.png`});
 await page.locator('[data-question-form]').first().waitFor();
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 await page.screenshot({path:`${out}/${width}-question-loaded.png`});
 writeFileSync(`${out}/${width}-question.json`,JSON.stringify(await page.evaluate(()=>window.__wpLayout.finish()),null,2));await page.close();
}}finally{await browser.close();}
