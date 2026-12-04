// Synthetic read fixtures for before/after agents-tree states; not native interaction acceptance.
// Threads panel of the direction-panel change on the installed lab UI. Real project, coordinator and one real child;
// every other row is a synthetic read response (threads, sidebar, state, taskGates), so each screens.md state is deterministic.
// Usage: node direction-panel-capture.mjs <existing-output-dir>   (lab env as for screenshot-pack.mjs)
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
    ...(o.bg ? { activity: { ...template.activity, activeBackgroundCommandCount: o.bg, activeBackgroundAgentCount: 0 } } : {}),
  });
  const managed = (extra = {}) => ({ source: 'none', state: null, since: 1, ownerDirect: false, taskManaged: true, ...extra });
  const scenario = stem => {
    const rows = [], outcomes = {}, results = {}, marks = {};
    const add = (title, o = {}, outcome = {}, result) => {
      const t = thread(title, o); rows.push(t); outcomes[t.id] = managed(outcome); if (result) results[t.id] = result; if (o.resolved) marks[t.id] = true; return t;
    };
    const real = (o = {}) => { rows.push({ ...template, ...o, updatedAt: o.updatedAt ?? now - 3 * MIN, createdAt: now - 10 * DAY }); outcomes[realChild] = managed(); };
    let cutover = 0;
    switch (stem) {
      case 'empty': break;
      case 'earlier-only': cutover = now - DAY; add('Legacy review of the router', { created: now - 9 * DAY, ageMin: 3000 }); add('Legacy probe run', { created: now - 8 * DAY, ageMin: 5000 }); break;
      case 'many': for (let n = 1; n <= 38; n++) add(`Direction ${n}: ${['Router cleanup', 'Panel polish', 'Lab fixture', 'Docs pass', 'Spec review'][n % 5]}`, { status: n % 7 === 0 ? 'active' : 'idle', pending: n % 11 === 0, ageMin: n % 13 === 0 ? 6 * 24 * 60 : n * 9 }, {}, n % 3 ? undefined : 'Finished the pass and left notes.'); break;
      case 'long': add('Choose the acceptance baseline for the direction-panel upgrade across archived and unresolved descendants and every aged child state', { pending: true, status: 'active' }, {}, undefined); add('Prepare synthetic aged data for the direction-panel verification with several unusually long segments in one title', { ageMin: 30 }, {}, 'Ready with a very long last result that should run into an ellipsis instead of wrapping onto a second line in the panel.'); break;
      case 'quiet': add('Fresh direction', { ageMin: 20 }, {}, 'Merged the fix.'); add('Waiting since last week', { ageMin: 5 * 24 * 60 }, {}, 'Left a draft for review.'); add('Parked a month ago', { ageMin: 30 * 24 * 60 }); break;
      case 'quiet-many': for (let n = 0; n < 24; n++) add(`Parked direction ${n + 1}`, { ageMin: (4 + n) * 24 * 60 }); break;
      case 'failed': add('Build the lab image', { status: 'error', ageMin: 12 }); add('Healthy direction', { status: 'active', ageMin: 2 }); break;
      case 'helper-question': { const d = add('Prepare the upgrade gate', { status: 'active', ageMin: 8 }); const h = thread('Review the migration', { parent: d.id, pending: true, status: 'active' }); rows.push(h); outcomes[h.id] = managed({ role: 'reviewer', question: 'Should the aged fixture keep archived children?' }); add('Write the screenshot pack', { status: 'active', ageMin: 1 }); break; }
      case 'expanded': case 'keyboard': case 'radio': case 'checkbox': case 'invalid': case 'saving': case 'answer-error': case 'already-answered': case 'approval': {
        const d=add('Release checks', {status:'active'});const h=add('Check screenshots',{parent:d.id,status:'active'});add('Compare baseline',{parent:h.id,status:'active',pending:!['expanded','keyboard'].includes(stem)});break;
      }
      case 'strip': {
        real({ status: 'idle' }); const roles = ['reviewer', 'tester', 'probe', 'builder', 'reviewer', 'tester', 'probe', 'builder', 'reviewer', 'tester'];
        roles.forEach((role, n) => { const h = thread(`${role} ${n + 1}: ${['migration', 'panel', 'router', 'strip', 'dialog'][n % 5]}`, { parent: realChild, status: n === 1 ? 'active' : n === 4 ? 'error' : 'idle', ageMin: 10 + n }); rows.push(h); outcomes[h.id] = managed({ role }); });
        break;
      }
      case 'stale': { // stale-background-signal: idle threads whose tracked background work stayed quiet (variant A)
        const stale = (title, o, minutes, notified) => add(title, { ...o, bg: 1 }, { route: { hold: false, loop: false, retrying: false, retried: false, failedTwice: false, deliveryFailed: false, staleBackground: { since: now - minutes * MIN - 5000, tasks: 1, notified } } });
        add('Decide the release baseline', { pending: true, status: 'active', ageMin: 4 });
        stale('Lab fixture rebuild', { ageMin: 22 }, 22, true);
        stale('Docs sweep before the release', { ageMin: 18 }, 18, false);
        stale('Prepare synthetic aged data for the direction-panel verification with several unusually long segments in one title', { ageMin: 27 }, 27, true);
        add('Router cleanup', { bg: 1, ageMin: 6 });
        stale('Upgrade gate run', { ageMin: 45 }, 45, true);
        add('Panel polish', { ageMin: 25 }, {}, 'Shipped the four-state panel.');
        break;
      }
      default: { // mixed
        cutover = now - 2 * DAY;
        add('Decide the release baseline', { pending: true, status: 'active', ageMin: 4 }, {}, undefined);
        const w = add('Lab fixture rebuild', { status: 'active', ageMin: 2 }); const h1 = thread('Run unit tests', { parent: w.id, status: 'active' }); rows.push(h1); outcomes[h1.id] = managed({ role: 'tester' });
        const deep=thread('Compare screenshot baseline',{parent:h1.id,status:'active'});rows.push(deep);outcomes[deep.id]=managed();
        const h2 = thread('Review the diff', { parent: w.id, status:'error' }); rows.push(h2); outcomes[h2.id] = managed({ role: 'reviewer' });
        add('Panel polish', { ageMin: 25 }, {}, 'Shipped the four-state panel.'); add('Docs sweep', { ageMin: 90 }, {}, 'Updated the map.');
        add('Router follow-up', { ageMin: 4 * 24 * 60 }, {}, 'Waiting on review.');
        add('Old spec cleanup', { resolved: true, ageMin: 2 * 24 * 60 }, {}, 'Merged.');
        add('Legacy review of the router', { created: now - 9 * DAY, ageMin: 3000, pending: true });
        add('Legacy probe run', { created: now - 8 * DAY, ageMin: 5000 });
      }
    }
    return { rows, outcomes, results, marks, cutover };
  };
  const stems = process.env.VIEW_BASELINE ? ['mixed','expanded','radio','answer-error','long','empty','keyboard','loading'] : ['tags','tabs-all','tabs-working','tabs-failed','tabs-live-change','table','table-error','table-long','table-keyboard','keyboard','settings','fallback','empty','loading'];
  const viewports = [[1680, 1000]];
  for (const [width, height] of viewports) for (const theme of ['dark']) for (const stem of stems) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce' });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    if(stem==='fallback')await page.addInitScript(()=>{const sort=Array.prototype.sort;Array.prototype.sort=function(compare){if(typeof compare==='function'&&compare.toString().includes('.row.at'))throw new Error('Synthetic view draw failure');return sort.call(this,compare);};});
    const base = ['tags','tabs-all','tabs-working','tabs-failed','tabs-live-change','table','table-error','table-keyboard','keyboard','settings','fallback'].includes(stem)?'mixed':stem==='table-long'?'long':['quiet-open', 'new', 'new-validation', 'new-refused', 'loading', 'error', 'refresh-error'].includes(stem) ? (stem === 'quiet-open' ? 'quiet' : stem.startsWith('new') ? 'mixed' : 'mixed') : stem;
    const s = scenario(stem==='keyboard'&&process.env.VIEW_BASELINE?'keyboard':base);
    const layout=stem.startsWith('table')?'table':'tree',grouping=stem.startsWith('tabs')||stem==='keyboard'?'tabs':['tags','fallback'].includes(stem)?'tags':'grouped';
    if(!process.env.VIEW_BASELINE){const written=await page.request.put(api+'/plugins/wprojects/settings',{data:{values:{viewLayout:layout,viewGrouping:grouping}}});if(!written.ok())throw Error('Settings write failed '+written.status());}
    const rowIds = new Set(s.rows.map(r => r.id));
    const keep = arr => [...arr.filter(t => !rowIds.has(t.id) && t.id !== realChild), ...s.rows];
    const bootstrapNow = structuredClone(bootstrap); const proj = bootstrapNow.projects.find(p => p.id === project); proj.threads = keep(proj.threads);
    const state = { ...stateEnvelope.result, outcomes: s.outcomes, implicitProfile: false, paused: false, configurationNotices: [], configurationErrors: [], lastResults: s.results, directionCutover: s.cutover, attentionCount: 0 };
    let failRefresh = false;
    await page.route('**/api/v1/sidebar-bootstrap', r => stem === 'loading' ? new Promise(() => {}) : stem === 'error' ? r.fulfill({ status: 500, json: { error: 'Synthetic fixture read failure' } }) : r.fulfill({ json: bootstrapNow }));
    // The app pages this endpoint (limit/offset) until a short page; an ignoring route would loop forever.
    const pageOf = (url, all) => { const q = new URL(url).searchParams, limit = Number(q.get('limit')), offset = Number(q.get('offset') ?? 0); return limit ? all.slice(offset, offset + limit) : all; };
    const threadsRoute = r => stem === 'loading' ? new Promise(() => {}) : stem === 'error' || (stem === 'refresh-error' && failRefresh) ? r.fulfill({ status: 500, json: { error: 'Synthetic fixture read failure' } }) : r.fulfill({ json: pageOf(r.request().url(), keep(baseThreads)) });
    await page.route('**/api/v1/threads?*', threadsRoute); await page.route('**/api/v1/threads', threadsRoute);
    await page.route('**/api/v1/plugins/wprojects/rpc/state', r => failRefresh ? r.abort() : r.fulfill({ json: { ok: true, result: state } }));
    await page.route('**/api/v1/plugins/wprojects/rpc/taskGates', r => r.fulfill({ json: { ok: true, result: { gates: Object.fromEntries(s.rows.map(t => [t.id, { resolved: !!s.marks[t.id], projectId: project }])), errors: [] } } }));
    await page.route('**/api/v1/plugins/wprojects/rpc/threadDetails',r=>r.fulfill({json:{ok:true,result:{details:Object.fromEntries(s.rows.map(t=>[t.id,{model:'fixture-model'}]))}}}));
    await page.route('**/api/v1/plugins/wprojects/rpc/agentActivity',r=>r.fulfill({json:{ok:true,result:{activity:Object.fromEntries(s.rows.filter(t=>t.status==='active').map(t=>[t.id,{turnStartedAt:now-252000,activity:'Running checks'}]))}}}));
    await page.route('**/interactions**',async r=>{
      const isWrite=r.request().method()!=='GET';
      if(isWrite&&stem==='saving')return;
      if(isWrite&&['answer-error','table-error'].includes(stem))return r.fulfill({status:500,json:{error:'Fixture: offline'}});
      if(isWrite)return r.fulfill({json:{}});
      return r.fulfill({json:stem==='approval'?[]:[{id:'int_fixture',payload:{kind:'user_question',questions:[{id:'q',prompt:'Which baseline should the upgrade check use?',multiSelect:stem==='checkbox',allowFreeText:true,options:[{label:'Main',value:'main'},{label:'Previous release',value:'previous'}]}]}}]});
    });
    if (stem === 'new-refused') await page.route('**/api/v1/plugins/wprojects/rpc/createDirection', r => r.fulfill({ status: 409, json: { ok: false, error: { code: 'conflict', message: 'Spawn cap reached: 20 of 20 directions started today.' } } }));
    try {
      await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
      const skip = page.getByRole('button', { name: 'Skip setup' });
      await skip.or(page.getByRole('button', { name: /^Tasks/ }).first()).first().waitFor(); if (await skip.isVisible()) await skip.click();
      if (!await page.getByTestId('overview').isVisible()) await page.getByRole('button', { name: /^Tasks/ }).first().click();
      await page.getByTestId('overview').waitFor();
      if (stem === 'refresh-error') { await page.getByTestId('row').first().waitFor(); failRefresh = true; await page.getByRole('button', { name: /Resolved|Ready|Working|Needs you/ }).first().click().catch(() => {}); await page.reload(); if (!await page.getByTestId('overview').isVisible()) await page.getByRole('button', { name: /^Tasks/ }).first().click().catch(() => {}); await page.getByTestId('overview').waitFor().catch(() => {}); }
      if (stem === 'quiet-open' || stem === 'quiet-many') await page.getByRole('button', { name: 'Show or hide Quiet' }).click();
      if (stem === 'strip') { await page.getByTestId('row').filter({ hasText: 'Real direction' }).first().click(); await page.getByTestId('helper-strip').waitFor(); }
      if (stem.startsWith('new')) {
        await page.getByTestId('new-direction-button').click(); await page.getByTestId('new-direction').waitFor();
        if (stem === 'new-validation') await page.getByTestId('new-start').click();
        if (stem === 'new-refused') { await page.getByLabel('Result').fill('Faster search'); await page.getByLabel('Task').fill('Make the search faster'); await page.getByTestId('new-start').click(); await page.getByTestId('new-refusal').waitFor(); }
      }
      if (!['loading', 'error'].includes(stem)) await page.waitForFunction(() => !document.querySelector('[data-testid=overview-loading],[data-testid=row-unverified]'), null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(['loading', 'error'].includes(stem) ? 1000 : 400);
      if (stem === 'empty') await page.getByTestId('overview-empty').waitFor();
      if (stem === 'loading') await page.getByTestId('overview-loading').waitFor();
      if (stem === 'error') await page.getByTestId('overview-error').waitFor();
      const treeEnabled=await page.locator('.wp-agents-tree').count()>0;
      if(treeEnabled&&['expanded','keyboard'].includes(stem)){
        for(let i=0;i<2;i++){const expand=page.getByRole('button',{name:/^Expand /}).first();if(await expand.count())await expand.click();}
      }
      if((treeEnabled||stem==='table-error')&&['table-error','radio','checkbox','invalid','saving','answer-error','already-answered','approval'].includes(stem)){
        await page.getByRole('button',{name:'Answer',exact:true}).first().click();
        if(stem==='approval')await page.getByRole('button',{name:'Open thread',exact:true}).waitFor();
        else {
          await page.locator('.wp-answer-form legend').first().waitFor();
          if(!['invalid'].includes(stem))await page.locator('.wp-answer-form').getByLabel('Main',{exact:true}).check();
          if(['saving','answer-error','table-error','already-answered'].includes(stem))await page.locator('.wp-answer-form').getByRole('button',{name:'Submit answer'}).click();
          if(['answer-error','table-error'].includes(stem))await page.getByRole('alert').last().waitFor();
        }
      }
      if(stem.startsWith('tabs-')&&stem!=='tabs-all'){
        const name=stem==='tabs-failed'?'Failed':'Working';await page.getByRole('tab',{name:new RegExp('^'+name)}).click();
        if(stem==='tabs-live-change'){await page.request.put(api+'/plugins/wprojects/settings',{data:{values:{viewGrouping:'tags'}}});await page.getByRole('tablist').waitFor({state:'hidden'});}
      }
      if(stem==='settings'){await page.goto(process.env.BB_SERVER_URL+'/plugins/wprojects?configure=wprojects');await page.getByText('View / Tasks layout',{exact:true}).waitFor();}
      if(stem==='fallback')await page.getByText('This view could not be drawn. Showing the tree.',{exact:true}).waitFor();
      if(stem==='keyboard'&&!process.env.VIEW_BASELINE){await page.getByRole('tab',{name:/^All/}).focus();await page.keyboard.press('ArrowRight');await page.keyboard.press('Space');}
      if(stem==='keyboard'&&process.env.VIEW_BASELINE){await page.getByTestId('row').first().focus();}
      if(stem==='table-keyboard'){await page.getByRole('button',{name:'Answer',exact:true}).first().focus();await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');}
      if(stem==='table'){
        await page.request.put(api+'/plugins/wprojects/settings',{data:{values:{viewLayout:'tree'}}});await page.locator('.wp-agents-table').waitFor({state:'hidden'});
        await page.request.put(api+'/plugins/wprojects/settings',{data:{values:{viewLayout:'table'}}});await page.locator('.wp-agents-table').waitFor();
      }
      await page.evaluate(() => document.fonts.ready); await page.mouse.move(0, 0);
      const scope = stem === 'settings' ? page.locator('body') : stem === 'strip' ? page.getByTestId('child-tab') : page.getByTestId('overview');
      const overflow = await scope.evaluate(el => ({ client: el.clientWidth, scroll: el.scrollWidth }));
      if (overflow.scroll > overflow.client + 1 && stem !== 'strip') throw Error('Horizontal overflow ' + JSON.stringify(overflow));
      const name = `${stem}-${theme}-${width}x${height}.png`;
      await page.screenshot({ path: join(out, name), animations: 'disabled' });
      const text = await (stem==='settings'?page.locator('body'):page.getByTestId('overview')).innerText();
      if(stem==='table'){
        const reset=await page.request.put(api+'/plugins/wprojects/settings',{data:{values:{viewLayout:null,viewGrouping:null}}});const defaults=await reset.json();
        if(defaults.values?.viewLayout!=='tree'||defaults.values?.viewGrouping!=='grouped')throw Error('Default reset readback failed');
        await page.locator('.wp-agents-table').waitFor({state:'hidden'});await page.getByTestId('group-needsYou').waitFor();
        writeFileSync(join(out,'live-settings.json'),JSON.stringify({layoutSwitchWithoutReload:true,resetWithoutReload:true,defaults:defaults.values},null,2));
      }
      results.push({ stem, theme, width, height, name, overflow });
    } catch (error) {
      results.push({ stem, theme, width, height, error: String(error) });
      await page.screenshot({ path: join(out, `failure-${stem}-${theme}-${width}.png`) }).catch(() => {});
    } finally { await context.close(); writeFileSync(join(out, 'view-results.json'), JSON.stringify(results, null, 2)); }
  }
  console.log(`${results.filter(r => !r.error).length} captures; ${results.filter(r => r.error).length} failures`);
  if (results.some(r => r.error)) process.exitCode = 1;
} finally { await browser.close(); }
