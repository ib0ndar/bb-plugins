// stopped-turn-note evidence: Task Board rows with delivery notes on the installed lab UI.
// Real project, coordinator and five real parked children (synthetic thread rows did not reach the bb 0.49 board, lab run 2026-11-18); only
// their route facts are synthetic plugin read responses, so each note state is deterministic.
// Usage: node stopped-note-capture.mjs <existing-output-dir>   (lab env as for screenshot-pack.mjs)
import { chromium } from 'playwright';
import { requireLab } from './screenshot-pack-contract.ts';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

requireLab(process.env);
const out = process.argv[2];
if (!out || !process.env.WPROJECTS_LAB_DATA || !process.env.WPROJECTS_LAB_BB) throw new Error('Output, lab data and CLI required');
const env = { ...process.env };
for (const key of ['BB_CLI', 'BB_THREAD_ID', 'BB_PROJECT_ID', 'BB_ENVIRONMENT_ID']) delete env[key];
const cli = (...args) => execFileSync(process.env.WPROJECTS_LAB_BB, args, { env, encoding: 'utf8' });
const repo = mkdtempSync(join(process.env.WPROJECTS_LAB_DATA, 'stopped-note-'));
execFileSync('git', ['init', '-q', repo]);
const project = JSON.parse(cli('project', 'create', '--name', 'Stopped note fixture', '--root', repo, '--json')).id;
cli('wprojects', 'enable', project);
const parked = ['--provider', 'codex', '--model', 'gpt-6.1-luna', '--send-at', '7d', '--json'];
const spawn = (title, parent) => {
  const id = JSON.parse(cli('thread', 'spawn', '--project', project, ...(parent ? ['--parent-thread', parent, '--environment', repo] : []), '--prompt', 'Fixture', '--title', title, ...parked)).id;
  for (const message of JSON.parse(cli('thread', 'queue', 'list', id, '--json'))) cli('thread', 'queue', 'delete', id, message.id);
  return id;
};
const coordinator = spawn('Stopped note chat');
cli('wprojects', 'coordinator', project, '--thread', coordinator, '--provider', 'codex', '--model', 'gpt-6.1-luna', '--effort', 'low', '--permission-mode', 'full');
const ROWS = [
  ['Result delivery stopped by Stop', { serviceStopped: true }, 'not delivered: stopped'],
  ['Digest delivery failed', { deliveryFailed: true, queued: true }, 'delivery failed'],
  ['Failed twice, then stopped', { failedTwice: true, serviceStopped: true }, 'not delivered: stopped'],
  ['Last wake stopped', { serviceStopped: true }, 'not delivered: stopped'],
  ['Delivered normally', {}, null],
];
const rows = ROWS.map(([title, route, note]) => ({ id: spawn(title, coordinator), title, route, note }));
console.log(`Fixture project ${project}, coordinator ${coordinator}, children ${rows.map(r => r.id).join(' ')}`);

const DAY = 24 * 60 * 60_000;
const browser = await chromium.launch({ headless: true });
const results = [];
try {
  const seed = await browser.newPage();
  const api = process.env.BB_SERVER_URL + '/api/v1';
  const stateEnvelope = await (await seed.request.post(api + '/plugins/wprojects/rpc/state', { data: { threadId: coordinator } })).json();
  await seed.close();
  const now = Date.now();
  const outcomes = Object.fromEntries(rows.map(r => [r.id, { source: 'none', state: null, since: 1, ownerDirect: false, taskManaged: true, route: { hold: false, loop: false, retrying: false, retried: false, failedTwice: false, deliveryFailed: false, ...r.route } }]));
  for (const [width, height, theme] of [[1680, 1000, 'dark'], [1680, 1000, 'light'], [390, 844, 'dark']]) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce' });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const requests = []; page.on('request', q => { if (q.url().includes('/api/v1/')) requests.push(q.method() + ' ' + q.url().replace(process.env.BB_SERVER_URL, '')); });
    const state = { ...stateEnvelope.result, outcomes, implicitProfile: false, paused: false, configurationNotices: [], configurationErrors: [], lastResults: {}, directionCutover: now - 2 * DAY, attentionCount: 0 };
    await page.route('**/api/v1/plugins/wprojects/rpc/state', r => r.fulfill({ json: { ok: true, result: state } }));
    await page.route('**/api/v1/plugins/wprojects/rpc/taskGates', r => r.fulfill({ json: { ok: true, result: { gates: Object.fromEntries(rows.map(t => [t.id, { resolved: false, projectId: project }])), errors: [] } } }));
    try {
      await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
      const skip = page.getByRole('button', { name: 'Skip setup' });
      const actions = page.locator('header:has([data-thread-header-workflow-actions])').getByRole('button', { name: 'Thread actions', exact: true });
      await skip.or(actions).first().waitFor(); if (await skip.isVisible()) await skip.click();
      // bb 0.49: an unpinned plugin header action sits in the Thread actions menu.
      if (!await page.getByTestId('overview').isVisible()) {
        const button = page.getByRole('button', { name: /^Tasks(?:(?:,| ·) .+)?$/ }).first();
        if (await button.isVisible()) await button.click(); else { await actions.click(); await page.getByRole('menuitem', { name: /^Tasks/ }).first().click(); }
      }
      await page.getByTestId('overview').waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-testid=overview-loading],[data-testid=row-unverified]'), null, { timeout: 15000 }).catch(() => {});
      await page.getByTestId('row-note').first().waitFor();
      await page.waitForTimeout(400);
      await page.evaluate(() => document.fonts.ready); await page.mouse.move(0, 0);
      const scope = page.getByTestId('overview');
      const overflow = await scope.evaluate(el => ({ client: el.clientWidth, scroll: el.scrollWidth }));
      if (overflow.scroll > overflow.client + 1) throw Error('Horizontal overflow ' + JSON.stringify(overflow));
      const notes = await page.getByTestId('thread-card').evaluateAll(cards => cards.map(c => ({ title: c.querySelector('[data-testid=row-title]')?.textContent, note: c.querySelector('[data-testid=row-note]')?.textContent ?? null })));
      for (const { title, note } of rows) { const row = notes.find(n => n.title === title); if (!row || row.note !== note) throw Error(`Row ${title}: ${JSON.stringify(row)}`); }
      const name = `stopped-note-${theme}-${width}x${height}.png`;
      await page.screenshot({ path: join(out, name), animations: 'disabled' });
      results.push({ theme, width, height, name, overflow, notes });
    } catch (error) {
      results.push({ theme, width, height, error: String(error) });
      await page.screenshot({ path: join(out, `failure-stopped-note-${theme}-${width}.png`) }).catch(() => {});
      writeFileSync(join(out, `failure-requests-${theme}-${width}.json`), JSON.stringify(requests, null, 2));
    } finally { await context.close(); writeFileSync(join(out, 'stopped-note-results.json'), JSON.stringify(results, null, 2)); }
  }
  console.log(`${results.filter(r => !r.error).length} captures; ${results.filter(r => r.error).length} failures`);
  if (results.some(r => r.error)) process.exitCode = 1;
} finally { await browser.close(); }
