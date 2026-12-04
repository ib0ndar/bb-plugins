import { chromium } from 'playwright';
import { captureMatrix, requireLab } from './screenshot-pack-contract.ts';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

requireLab(process.env);
const identity = execFileSync('scripts/lab.sh', ['env'], {encoding:'utf8',env:{...process.env,BB_CLI:'',WPROJECTS_LAB_BB:''}});
for (const key of ['BB_SERVER_URL','BB_HOST_DAEMON_PORT','WPROJECTS_LAB_DATA']) if (!identity.split('\n').includes(`${key}=${process.env[key]}`)) throw Error(`Lab mismatch: ${key}`);
const out = process.argv[2];
if (!out || !process.env.WPROJECTS_LAB_DATA || !process.env.WPROJECTS_LAB_BB) throw new Error('Output, lab data and CLI required');
const env = { ...process.env };
for (const key of ['BB_CLI', 'BB_THREAD_ID', 'BB_PROJECT_ID', 'BB_ENVIRONMENT_ID']) delete env[key];
const cli = (...args) => execFileSync(process.env.WPROJECTS_LAB_BB, args, { env, encoding: 'utf8' });
const repo = mkdtempSync(join(process.env.WPROJECTS_LAB_DATA, 'screenshot-fixture-'));
execFileSync('git', ['init', '-q', repo]);
const project = JSON.parse(cli('project', 'create', '--name', 'Screenshot fixture', '--root', repo, '--json')).id;
cli('wprojects', 'enable', project);
const thread = JSON.parse(cli('thread', 'spawn', '--project', project, '--provider', 'codex', '--model', 'gpt-6.1-luna', '--prompt', 'Screenshot fixture', '--title', 'Screenshot thread', '--send-at', '7d', '--json')).id;
for (const message of JSON.parse(cli('thread', 'queue', 'list', thread, '--json'))) cli('thread', 'queue', 'delete', thread, message.id);
cli('wprojects', 'coordinator', project, '--thread', thread, '--provider', 'codex', '--model', 'gpt-6.1-luna', '--effort', 'low', '--permission-mode', 'full');
const child = JSON.parse(cli('thread', 'spawn', '--project', project, '--parent-thread', thread, '--environment', repo, '--provider', 'codex', '--model', 'gpt-6.1-luna', '--prompt', 'Fixture', '--title', 'Screenshot child', '--send-at', '7d', '--json')).id;
for (const message of JSON.parse(cli('thread', 'queue', 'list', child, '--json'))) cli('thread', 'queue', 'delete', child, message.id);
console.log(`Fixture project ${project}, coordinator ${thread}, child ${child}`);

const after = process.argv[3] === 'after';
const browser = await chromium.launch({headless:true});
const results = [];
try {
 const context = await browser.newContext({viewport:{width:1680,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
 const page = await context.newPage(); page.setDefaultTimeout(20000);
 await page.addInitScript(()=>{window.__pulseFocus=[];document.addEventListener('focusin',event=>window.__pulseFocus.push({at:performance.now(),tag:event.target.tagName,className:event.target.className}));});
 const shot = async name => {await page.evaluate(()=>document.fonts.ready); await page.screenshot({path:join(out,`${name}.png`),animations:'disabled'}); results.push(name);};
 const heading = page.getByTestId('overview').getByRole('heading',{name:'Tasks',exact:true});
 const pulse = () => page.locator('button.wp-threads-header').filter({visible:true}).first();
 const verifyFocus = async () => {if(after){await heading.waitFor();await page.waitForFunction(()=>document.activeElement?.matches('.wp-task-toolbar h2')).catch(async error=>{writeFileSync(join(out,'focus-failure.json'),JSON.stringify(await page.evaluate(()=>({active:document.activeElement?.outerHTML,events:window.__pulseFocus})),null,2));throw error;});}};
 let cap;
 await page.route('**/api/v1/plugins/wprojects/rpc/state',async route=>{const response=await route.fetch();const body=await response.json();if(body.result)body.result.running={used:cap===undefined?0:3,...(cap===undefined?{}:{cap})};await route.fulfill({response,json:body});});
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${thread}`);
 const skip=page.getByRole('button',{name:'Skip setup'}); await skip.or(pulse()).first().waitFor(); if(await skip.isVisible())await skip.click();
 await pulse().waitFor(); await shot('01-closed');
 await pulse().click(); await page.getByTestId('overview').waitFor(); await verifyFocus(); await shot('02-open');
 await pulse().click(); if(after){await verifyFocus();} await shot('03-repeat');
 // Reopen the baseline after its toggle closed the panel.
 if(!await page.getByTestId('overview').isVisible())await pulse().click();
 await shot('04-legend-closed');
 if(after){await page.getByRole('button',{name:'What the marks mean'}).click(); if(await page.getByText(/running: threads/).count())throw Error('Unexpected cap line'); await shot('05-legend-open-no-cap');}
 else await shot('05-before-legend');
 // Deterministic cap presentation only; native navigation and panel remain real.
 cap=8;
 await page.reload(); await pulse().waitFor(); if(!await page.getByTestId('overview').isVisible())await pulse().click();
 if(after){const legend=page.getByRole('button',{name:'What the marks mean'});if(await legend.getAttribute('aria-expanded')==='false')await legend.click();await page.getByText(/3 of 8 running: threads/).waitFor();}
 await shot('06-legend-with-cap-synthetic');
 await page.unroute('**/api/v1/plugins/wprojects/rpc/state');
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${child}`); await pulse().waitFor(); await pulse().click();
 await page.waitForURL(`**/threads/${thread}`); await page.getByTestId('overview').waitFor(); await verifyFocus(); await shot('07-from-subthread');
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${child}`); await pulse().waitFor();
 const hide=page.getByRole('button',{name:/^Hide right panel/});
 if(await hide.isVisible())await hide.click();
 await page.getByRole('button',{name:/^Show right panel/}).waitFor();
 await page.waitForFunction(()=>!document.querySelector('[data-testid=overview]') || document.querySelector('[data-testid=overview]').getBoundingClientRect().width===0);
 await shot('09-subthread-panel-closed-before');
 await pulse().click(); await page.waitForURL(`**/threads/${thread}`); await page.getByTestId('overview').waitFor(); await verifyFocus(); await shot('10-subthread-panel-closed-after');
 await pulse().focus(); await page.keyboard.press('Enter'); await verifyFocus(); await shot('08-keyboard');
 if(after){await page.keyboard.press('Tab'); results.push('keyboard-tab-after-heading');}
 await context.close();
 console.log(JSON.stringify({after,project,thread,child,results}));
} finally {writeFileSync(join(out,'results.json'),JSON.stringify({after,results},null,2));await browser.close();}
