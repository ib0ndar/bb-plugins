// Platform-routing states (chips, Hand back) on the installed lab UI; same fixture approach as direction-panel-capture.mjs.
// Threads panel of the direction-panel change on the installed lab UI. Real project, coordinator and one real child;
// every other row is a synthetic read response (threads, sidebar, state, taskGates), so each screens.md state is deterministic.
// Usage: node routing-capture.mjs <existing-output-dir>   (lab env as for screenshot-pack.mjs)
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
const repo = mkdtempSync(join(process.env.WPROJECTS_LAB_DATA, 'direction-fixture-'));
execFileSync('git', ['init', '-q', repo]);
const project = JSON.parse(cli('project', 'create', '--name', 'Direction fixture', '--root', repo, '--json')).id;
cli('wprojects', 'enable', project);
const parked = ['--provider', 'codex', '--model', 'gpt-6.1-luna', '--send-at', '7d', '--json'];
const spawn = (title, parent) => {
  const id = JSON.parse(cli('thread', 'spawn', '--project', project, ...(parent ? ['--parent-thread', parent, '--environment', repo] : []), '--prompt', 'Fixture', '--title', title, ...parked)).id;
  for (const message of JSON.parse(cli('thread', 'queue', 'list', id, '--json'))) cli('thread', 'queue', 'delete', id, message.id);
  return id;
};
const coordinator = spawn('Direction fixture chat');
cli('wprojects', 'coordinator', project, '--thread', coordinator, '--provider', 'codex', '--model', 'gpt-6.1-luna', '--effort', 'low', '--permission-mode', 'full');
const realChild = spawn('Real direction', coordinator);
console.log(`Fixture project ${project}, coordinator ${coordinator}, child ${realChild}`);

const MIN = 60_000, DAY = 24 * 60 * MIN;
const browser = await chromium.launch({ headless: true });
const results = [];
try {
  const seed = await browser.newPage();
  const api = process.env.BB_SERVER_URL + '/api/v1';
  const baseThreads = await (await seed.request.get(api + '/threads')).json();
  const bootstrap = await (await seed.request.get(api + '/sidebar-bootstrap')).json();
  const stateEnvelope = await (await seed.request.post(api + '/plugins/wprojects/rpc/state', { data: { threadId: coordinator } })).json();
  await seed.close();
  const template = baseThreads.find(t => t.id === realChild);
  const now = Date.now();
  // A synthetic thread: a clone of the real child with its own id, parent, status and age.
  let serial = 0;
  const thread = (title, o = {}) => ({
    ...template, id: o.id ?? `thr_syn${String(++serial).padStart(4, '0')}`, title, parentThreadId: o.parent ?? coordinator,
    status: o.status ?? 'idle', hasPendingInteraction: !!o.pending, updatedAt: now - (o.ageMin ?? 5) * MIN, createdAt: o.created ?? now - DAY, archivedAt: undefined, latestAttentionAt: undefined,
    runtime: { ...template.runtime, displayStatus: o.status ?? 'idle' },
  });
  const managed = (extra = {}) => ({ source: 'none', state: null, since: 1, ownerDirect: false, taskManaged: true, ...extra });
  const scenario = stem => {
    const rows = [], outcomes = {}, results = {};
    const add = (title, o = {}, route, result) => {
      const t = thread(title, o); rows.push(t); outcomes[t.id] = managed(route ? { route: { hold: false, loop: false, retrying: false, retried: false, failedTwice: false, deliveryFailed: false, ...route } } : {}); if (result) results[t.id] = result; return t;
    };
    const cutover = now - 2 * DAY;
    if (stem.endsWith('-tab')) {
      rows.push({ ...template, updatedAt: now - 3 * MIN, createdAt: now - DAY, status: 'idle' });
      outcomes[realChild] = managed({ ownerDirect: true, route: { hold: true, loop: false, retrying: false, retried: false, failedTwice: false, deliveryFailed: false } });
      return { rows, outcomes, results, cutover };
    }
    add('Loop capped direction', { ageMin: 6 }, { loop: true }, 'Fixed the first half.');
    add('Failed after retry', { status: 'error', ageMin: 12 }, { failedTwice: true });
    const w = add('Working with a failed helper', { status: 'active', ageMin: 3 });
    const h = thread('Review the diff', { parent: w.id, status: 'error', ageMin: 9 }); rows.push(h); outcomes[h.id] = managed({ role: 'reviewer', route: { hold: false, loop: false, retrying: false, retried: false, failedTwice: true, deliveryFailed: false } });
    add('Retried once, now Ready', { ageMin: 15 }, { retried: true }, 'Shipped after one retry.');
    add('Retry pending', { status: 'error', ageMin: 1 }, { retrying: true });
    add('Self wake pending', { status: 'idle', ageMin: 2 }, { sendAt: now + 12 * MIN });
    add('Digest delivery failed', { ageMin: 4 }, { deliveryFailed: true, queued: true }, 'Done; digest not delivered yet.');
    add('Digest queued', { status: 'idle', ageMin: 1 }, { queued: true }, 'Done; digest queued.');
    return { rows, outcomes, results, cutover };
  };
  const stems = process.env.RC_STEMS?.split(',') ?? ['routing', 'held-tab', 'handed-tab', 'handback-failed-tab'];
  const viewports = [[1680, 1000], [390, 844]];
  for (const [width, height] of viewports) for (const theme of ['dark', 'light']) for (const stem of stems) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce' });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const s = scenario(stem);
    const rowIds = new Set(s.rows.map(r => r.id));
    const keep = arr => [...arr.filter(t => !rowIds.has(t.id) && t.id !== realChild), ...s.rows];
    const bootstrapNow = structuredClone(bootstrap); const proj = bootstrapNow.projects.find(p => p.id === project); proj.threads = keep(proj.threads);
    const state = { ...stateEnvelope.result, outcomes: s.outcomes, implicitProfile: false, paused: false, configurationNotices: [], configurationErrors: [], lastResults: s.results, directionCutover: s.cutover, attentionCount: 0 };
    await page.route('**/api/v1/sidebar-bootstrap', r => r.fulfill({ json: bootstrapNow }));
    const pageOf = (url, all) => { const q = new URL(url).searchParams, limit = Number(q.get('limit')), offset = Number(q.get('offset') ?? 0); return limit ? all.slice(offset, offset + limit) : all; };
    const threadsRoute = r => r.fulfill({ json: pageOf(r.request().url(), keep(baseThreads)) });
    await page.route('**/api/v1/threads?*', threadsRoute); await page.route('**/api/v1/threads', threadsRoute);
    await page.route('**/api/v1/plugins/wprojects/rpc/state', r => r.fulfill({ json: { ok: true, result: state } }));
    await page.route('**/api/v1/plugins/wprojects/rpc/taskGates', r => r.fulfill({ json: { ok: true, result: { gates: Object.fromEntries(s.rows.map(t => [t.id, { resolved: false, projectId: project }])), errors: [] } } }));
    let handBackCalls = 0;
    await page.route('**/api/v1/plugins/wprojects/rpc/handBack', r => { handBackCalls++; return stem.startsWith('handback-failed') ? r.fulfill({ status: 409, json: { ok: false, error: { code: 'conflict', message: 'Synthetic failure' } } }) : r.fulfill({ json: { ok: true, result: { ok: true } } }); });
    try {
      await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
      const skip = page.getByRole('button', { name: 'Skip setup' });
      await skip.or(page.getByRole('button', { name: /^Tasks/ }).first()).first().waitFor(); if (await skip.isVisible()) await skip.click();
      if (!await page.getByTestId('overview').isVisible()) await page.getByRole('button', { name: /^Tasks/ }).first().click();
      await page.getByTestId('overview').waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-testid=overview-loading],[data-testid=row-unverified]'), null, { timeout: 15000 }).catch(() => {});
      if (stem.endsWith('-tab')) {
        await page.getByTestId('row').filter({ hasText: 'Real direction' }).first().click(); await page.getByTestId('child-tab').waitFor();
        const button = page.getByRole('button', { name: 'Hand back', exact: true });
        await button.waitFor();
        if (await page.getByText('Handled by me').count()) throw Error('Handled by me is still shown');
        if (stem !== 'held-tab') await button.click();
        if (stem === 'handed-tab') await page.getByText('Handed back to the coordinator').waitFor();
        if (stem.startsWith('handback-failed')) await page.getByRole('button', { name: 'Retry' }).waitFor();
      }
      await page.waitForTimeout(400);
      await page.evaluate(() => document.fonts.ready); await page.mouse.move(0, 0);
      const scope = page.getByTestId(stem.endsWith('-tab') ? 'child-tab' : 'overview');
      const overflow = await scope.evaluate(el => ({ client: el.clientWidth, scroll: el.scrollWidth }));
      if (overflow.scroll > overflow.client + 1) throw Error('Horizontal overflow ' + JSON.stringify(overflow));
      const name = `routing-${stem}-${theme}-${width}x${height}.png`;
      await page.screenshot({ path: join(out, name), animations: 'disabled' });
      const text = await scope.innerText();
      const required = { routing: ['looping', 'failed twice', 'reviewer failed', 'retried', 'waiting', 'delivery failed'], 'held-tab': ['Hand back'], 'handed-tab': ['Handed back to the coordinator'], 'handback-failed-tab': ["Couldn't hand back.", 'Retry'] }[stem];
      for (const copy of required) if (!text.includes(copy)) throw Error('Required state copy missing: ' + copy);
      if (stem === 'handed-tab' && handBackCalls !== 1) throw Error('handBack call count ' + handBackCalls);
      results.push({ stem, theme, width, height, name, overflow, text: stem === 'routing' ? text : undefined });
    } catch (error) {
      results.push({ stem, theme, width, height, error: String(error) });
      await page.screenshot({ path: join(out, `failure-routing-${stem}-${theme}-${width}.png`) }).catch(() => {});
    } finally { await context.close(); writeFileSync(join(out, 'routing-results.json'), JSON.stringify(results, null, 2)); }
  }
  console.log(`${results.filter(r => !r.error).length} captures; ${results.filter(r => r.error).length} failures`);
  if (results.some(r => r.error)) process.exitCode = 1;
} finally { await browser.close(); }
