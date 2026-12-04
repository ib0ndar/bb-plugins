import { chromium } from 'playwright';
import { captureMatrix, requireLab } from './screenshot-pack-contract.ts';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

requireLab(process.env);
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
const browser = await chromium.launch({ headless: true });
try {
  for (const item of captureMatrix().filter(item => item.screen === 'thread')) {
      const viewport = {...item, name: item.size};
      const theme = item.theme;
      const context = await browser.newContext({ viewport: {width:viewport.width,height:viewport.height}, colorScheme: theme, reducedMotion:'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      try {
        await page.clock.install({ time: new Date('2026-10-29T12:00:00Z') });
        await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${thread}`, { waitUntil:'domcontentloaded' });
        const skip = page.getByRole('button', {name:'Skip setup'});
        await skip.or(page.getByText('Screenshot thread', {exact:true}).first()).first().waitFor({state:'visible'});
        if (await skip.isVisible()) {
          await skip.click();
        }
        await page.waitForLoadState('networkidle');
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({path:join(out, `thread-${viewport.name}-${theme}.png`), animations:'disabled'});
        const button = page.getByRole('button', {name: /^Tasks(?:,|$)/}).first();
        if (await button.isVisible()) await button.click();
        else {
          await page.locator('[data-sidebar-rename-row]').filter({has:page.getByText('Screenshot fixture',{exact:true})}).getByRole('button',{name:'Thread actions',exact:true}).click();
          await page.getByRole('menuitem', {name: /^Tasks/}).click();
        }
        await page.getByText('Screenshot child', {exact:true}).first().waitFor({state:'visible'});
        await page.screenshot({path:join(out, `threads-${viewport.name}-${theme}.png`), animations:'disabled'});
        const before = page.url();
        await page.getByText('Screenshot child', {exact:true}).first().click();
        await page.getByText('Parent coordinator').first().waitFor({state:'visible'});
        await page.getByText('Parent coordinator').first().locator('..').locator('..').locator('textarea, [contenteditable="true"]').first().waitFor({state:'visible', timeout:30000});
        console.log(`URL before=${before} after=${page.url()}`);
        await page.screenshot({path:join(out, `child-${viewport.name}-${theme}.png`), animations:'disabled'});
      } finally { await context.close(); }
  }
} finally { await browser.close(); }
