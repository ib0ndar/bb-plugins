import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';

// Explicit pager lane; the archived continuity scenario stays unchanged by default.
if(process.env.WPROJECTS_TASKS_PAGER_GATE==='1'){
 await import('./pager-installed.mjs');
 process.exit(0);
}

const lab=upgradeLab(),out=process.argv[2];
assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
const lifecycle={...process.env,BB_THREAD_ID:process.env.WPROJECTS_LAB_THREAD};delete lifecycle.BB_CLI;delete lifecycle.WPROJECTS_LAB_BB;
const runtime=Object.fromEntries(execFileSync(resolve(import.meta.dirname,'../../../scripts/lab.sh'),['env'],{env:lifecycle,encoding:'utf8'}).trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
const hash=createHash('sha256').update(readFileSync(runtime.WPROJECTS_LAB_RUNTIME_ENTRY)).digest('hex');
assert.match(process.env.WPROJECTS_TASKS_RUNTIME_SHA??'',/^[a-f0-9]{64}$/);
assert.equal(hash,process.env.WPROJECTS_TASKS_RUNTIME_SHA,'Exact runtime must be proved before fixture mutations');
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT);
const state=lab.json(['wprojects','state',project,'--json'],project),coordinator=state.config.coordinatorThreadId;
assert(coordinator);lab.cli(['thread','stop',coordinator],project);
const configPath=lab.data+'/projects/'+project+'/project.json';
const config=JSON.parse(readFileSync(configPath,'utf8'));config.paused=true;writeFileSync(configPath,JSON.stringify(config));
const source=lab.json(['project','show',project,'--json']).sources[0].path;
const parked=(title,parent=coordinator,p=project,hidden=false)=>{
 const id=lab.json(['thread','spawn','--project',p,...(hidden?['--visibility','hidden']:[]),...(parent?['--parent-thread',parent]:[]),'--environment',p===project?source:lab.json(['project','show',p,'--json']).sources[0].path,'--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','full','--title',title,'--prompt','Synthetic parked continuity fixture.','--send-at','7d','--json'],p).id;
 for(const row of lab.json(['thread','queue','list',id,'--json'],p))lab.cli(['thread','queue','delete',id,row.id],p);
 return id;
};
const roots=Array.from({length:22},(_,i)=>parked(`Continuity task ${String(i+1).padStart(2,'0')}`));
const archivedRoots=Array.from({length:6},(_,i)=>parked(`Archived continuity task ${String(i+1).padStart(2,'0')}`));
const child=roots[0],helper=parked('Continuity helper',child),cold=parked('Continuity cold target',coordinator,project,true),coldAction=parked('Continuity cold action target',coordinator,project,true),replacement=parked('Replacement coordinator');
const otherProject=lab.project(process.env.WPROJECTS_STATES_PROJECT);
lab.cli(['wprojects','enable',otherProject],otherProject);
const otherCoordinator=parked('Other project coordinator',null,otherProject);
const otherConfigPath=lab.data+'/projects/'+otherProject+'/project.json',otherConfig=JSON.parse(readFileSync(otherConfigPath,'utf8'));otherConfig.coordinatorThreadId=otherCoordinator;otherConfig.paused=true;writeFileSync(otherConfigPath,JSON.stringify(otherConfig));
const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
for(const id of [...roots,...archivedRoots,helper,cold,coldAction,replacement]){
 db.prepare("UPDATE threads SET status='idle',archived_at=NULL WHERE id=?").run(id);
 db.prepare("INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,'wprojects',?)").run(id,JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,role:'builder'}));
 const raw=lab.json(['thread','show',id,'--json'],project).thread;
 const eventId='continuity-fixture-'+randomUUID(),seq=db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id).seq;
 const data={providerThreadId:'synthetic-fixture',item:{type:'planSteps',id:eventId,planId:'continuity-'+id,status:'completed',steps:[{id:'s1',step:'Synthetic completed step',status:'completed'}]}};
 db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eventId,id,raw.environmentId,'turn','fixture-'+id,null,seq,'item/completed',eventId,'planSteps',JSON.stringify(data),Date.now());
}
for(const id of archivedRoots)db.prepare('UPDATE threads SET archived_at=? WHERE id=?').run(Date.now(),id);
lab.cli(['plugin','reload','wprojects'],project);
const receipt={runtime:{entry:runtime.WPROJECTS_LAB_RUNTIME_ENTRY,version:runtime.WPROJECTS_LAB_RUNTIME_VERSION,hash},fixture:{project,coordinator,child,helper,cold,coldAction,replacement,roots,archivedRoots,otherProject,otherCoordinator,synthetic:['parked native threads without executing turns','completed plan events','paused coordinator']},checks:[],requests:[],errors:[],coverage:{}};
const save=()=>writeFileSync(out+'/receipt.json',JSON.stringify(receipt,null,2));
const note=(name,data)=>{receipt.checks.push({name,data});save();console.log('checked '+name);};
let browser,page;
try{
 browser=await chromium.launch({headless:true});const context=await browser.newContext({viewport:{width:1680,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
 page=await context.newPage();page.setDefaultTimeout(20000);
 page.on('pageerror',e=>receipt.errors.push(String(e)));
 page.on('request',request=>{const url=request.url();if(url.includes('/rpc/')||url.includes('/threads/plans')||url.includes('/api/v1/threads?'))receipt.requests.push({at:Date.now(),url,body:request.postData()});});
 const board=()=>page.getByTestId('overview');
 const readyHeader=async id=>{const raw=lab.json(['thread','show',id,'--json']).thread;assert(raw.title,'Fixture requires explicit native title');await page.locator('p').filter({hasText:raw.title}).first().waitFor();await page.locator('[data-thread-chat]').waitFor();};
 const show=async()=>{const pathname=new URL(page.url()).pathname,skip=page.getByRole('button',{name:'Skip setup'}),tab=page.getByRole('toolbar',{name:'Right panel views'}).getByRole('button',{name:'Show task board panel',exact:true}),panel=page.getByRole('button',{name:/^Show right panel/}).first();await skip.or(tab).or(panel).first().waitFor();if(await skip.isVisible()){await skip.click();await readyHeader(pathname.split('/').at(-1));}if(!await board().isVisible()){if(!await page.getByRole('toolbar',{name:'Right panel views'}).isVisible()){await panel.waitFor();await panel.click();}await tab.click();}await board().waitFor();assert.equal(new URL(page.url()).pathname,pathname,'Opening the native Board tab must not navigate to the coordinator');};
 const go=async(id,p=project,ready=true)=>{await page.evaluate(url=>{history.pushState({},'',url);dispatchEvent(new PopStateEvent('popstate'));},`/projects/${p}/threads/${id}`);await page.waitForURL(`**/threads/${id}`);if(ready)await readyHeader(id);};
 const settle=async()=>{await board().getByTestId('row').filter({visible:true}).first().waitFor();await page.waitForTimeout(600);};
 const capture=async name=>{await page.screenshot({path:out+'/'+name+'.png',animations:'disabled'});writeFileSync(out+'/'+name+'.html',await page.content());};
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);await show();await settle();
 // Prepare native per-thread panel selection. Navigation itself never overrides it.
 for(const id of [child,helper]){await go(id);await show();await settle();}
 await go(coordinator);await show();await settle();
 const historyButton=board().getByRole('button',{name:'Load history',exact:true});
 await historyButton.or(board().locator('[data-group-heading=resolved]')).first().waitFor();
 if(await historyButton.isVisible())await historyButton.click(); // Legacy fallback; native Board archive loads its first window automatically.
 const resolvedHeading=board().locator('[data-group-heading=resolved]');await resolvedHeading.waitFor();if(await resolvedHeading.getAttribute('aria-expanded')==='false')await resolvedHeading.click();
 // Load every fixture archive through the released five-row continuation.
 for(let pageIndex=0;pageIndex<Math.ceil(archivedRoots.length/5)+2;pageIndex++){
  const present=await board().locator('[data-testid="thread-card"]').evaluateAll(rows=>rows.map(row=>row.dataset.threadId));
  if(archivedRoots.every(id=>present.includes(id)))break;
  const more=board().getByRole('button',{name:'Load 5 more',exact:true});await more.waitFor();await more.click();
  await page.waitForFunction(count=>document.querySelectorAll('[data-testid="overview"] [data-testid="thread-card"]').length>count,present.length);
 }
 const archivedCard=board().locator(`[data-testid="thread-card"][data-thread-id="${archivedRoots[0]}"]`);await archivedCard.waitFor();
 const archivedExpand=archivedCard.locator('.wp-progress-toggle');await archivedExpand.waitFor();if(await archivedExpand.getAttribute('aria-expanded')==='false')await archivedExpand.click();
 // Prove actual loaded fixture rows, independently of primary history copy.
 for(const id of archivedRoots)await board().locator(`[data-testid="thread-card"][data-thread-id="${id}"]`).waitFor();
 await board().evaluate((el,ids)=>{window.__continuityBoard=el;window.__continuityArchivedRows=ids.map(id=>el.querySelector(`[data-testid="thread-card"][data-thread-id="${id}"]`));},archivedRoots);
 await archivedCard.evaluate(el=>{window.__continuityArchived=el;});
 const archiveState=()=>page.evaluate(()=>({same:window.__continuityArchivedRows.every(row=>row.isConnected&&window.__continuityBoard.querySelector(`[data-testid="thread-card"][data-thread-id="${row.dataset.threadId}"]`)===row),count:window.__continuityArchivedRows.length,expanded:window.__continuityArchived.querySelector('.wp-progress-toggle')?.getAttribute('aria-expanded'),archiveError:[...window.__continuityBoard.querySelectorAll('[role=alert]')].some(alert=>alert.textContent.includes('Couldn’t load archived tasks. This list is incomplete.')||alert.textContent.includes('Could not load resolved tasks.')),loadAction:[...window.__continuityBoard.querySelectorAll('button')].some(button=>button.textContent.trim()==='Load history')}));
 const assertArchive=async()=>{const state=await archiveState();assert(state.same&&state.count===archivedRoots.length&&state.expanded==='true'&&!state.loadAction&&!state.archiveError,'Loaded archived rows/expansion or history demand changed: '+JSON.stringify(state));return state;};
 await assertArchive();
 const rootCard=board().locator(`[data-testid="thread-card"][data-thread-id="${child}"]`),expand=rootCard.locator('.wp-progress-toggle');
 if(await expand.count()&&await expand.getAttribute('aria-expanded')==='false')await expand.click();
 await board().evaluate(el=>{window.__continuityBoard=el;const scroller=el.querySelector('[data-radix-scroll-area-viewport]');if(!scroller)throw Error('Actual Board scroller absent');window.__continuityScroller=scroller;scroller.scrollTop=317;window.__continuityScroll=scroller.scrollTop;window.__continuityGroups=[...el.querySelectorAll('[data-group-heading]')].map(x=>[x.dataset.groupHeading,x.getAttribute('aria-expanded')]);});
 assert(await page.evaluate(()=>window.__continuityScroll>200),'Fixture must actually scroll');
 assert.equal(await page.locator('[data-retained-fixed-tab-body]').count(),1,'Opt-in host must be mounted before acceptance');
 await capture('01-before-navigation');
 const continuity=async()=>{
  const observed=await page.evaluate(()=>({same:document.querySelector('[data-testid=overview]')===window.__continuityBoard,connected:window.__continuityBoard.isConnected,scroll:window.__continuityScroller.scrollTop,expected:window.__continuityScroll,groups:[...window.__continuityBoard.querySelectorAll('[data-group-heading]')].map(x=>[x.dataset.groupHeading,x.getAttribute('aria-expanded')]),expectedGroups:window.__continuityGroups}));
  const history=await assertArchive();
  assert(observed.same&&observed.connected,'Original Board DOM was destroyed: '+JSON.stringify(observed));assert(Math.abs(observed.scroll-observed.expected)<=1,JSON.stringify(observed));assert.deepEqual(observed.groups,observed.expectedGroups);return {...observed,archived:history};
 };
 for(const id of [child,helper,coordinator]){await go(id);await board().waitFor();await settle();note('same coordinator navigation '+id,await continuity());}
 await capture('02-after-navigation');
 // A closed target parks the same body, then reopening restores it.
 await page.getByRole('button',{name:/^Hide right panel/}).click();
 await page.waitForFunction(()=>window.__continuityBoard.isConnected&&window.__continuityBoard.getBoundingClientRect().height===0);
 assert.equal(await page.evaluate(()=>document.visibilityState),'visible');
 const hiddenPolicy=await board().evaluate(el=>{let fiber=el[Object.keys(el).find(k=>k.startsWith('__reactFiber'))];let root=fiber;while(root.return)root=root.return;const current=root.stateNode.current;const find=node=>{if(node.stateNode===el)return node;for(let child=node.child;child;child=child.sibling){const hit=find(child);if(hit)return hit;}return null;};fiber=find(current);for(;fiber;fiber=fiber.return){const value=fiber.memoizedProps?.value;if(value&&typeof value.allow==='function'&&typeof value.active==='boolean'&&'projectId' in value)return {active:value.active,allowed:value.allow(),threadId:value.threadId};}throw Error('Current native Board read policy was not found');});
 assert.deepEqual(hiddenPolicy,{active:false,allowed:false,threadId:coordinator},'Parked Board must deny its own producers');
 const hiddenArchive=await assertArchive();
 const hiddenAt=Date.now();await page.waitForTimeout(125000);
 await assertArchive(); // All loaded archived DOM and expansion survive the full hidden interval.
 const boardOnly=receipt.requests.filter(r=>r.at>hiddenAt+1500&&/\/rpc\/(threadDetails|agentActivity)$/.test(r.url));
 assert.equal(boardOnly.length,0,'Hidden Board started periodic reads: '+JSON.stringify(boardOnly));
 const planStarts=receipt.requests.filter(r=>r.at>hiddenAt+1500&&r.url.endsWith('/threads/plans')&&(JSON.parse(r.body??'{}').threadIds??[]).some(id=>[...roots,...archivedRoots].includes(id)));assert.equal(planStarts.length,0,'Hidden Board kept native plan demand');
 const archivedStarts=receipt.requests.filter(r=>r.at>hiddenAt+1500&&r.url.includes('/api/v1/threads?')&&new URL(r.url).searchParams.get('archived')==='true');assert.equal(archivedStarts.length,0,'Hidden Board started archived reads');
 const stateReads=receipt.requests.filter(r=>r.at>hiddenAt+1500&&r.url.endsWith('/rpc/state'));const stateFor=id=>stateReads.filter(r=>JSON.parse(r.body??'{}').threadId===id).length;assert(stateFor(otherCoordinator)>0,'Shared sidebar consumer must remain live');
 note('closed panel visible-document pause',{elapsed:Date.now()-hiddenAt,boardOnly,hiddenPolicy,hiddenArchive,stateReads:{own:stateFor(coordinator),other:stateFor(otherCoordinator)},stateAttribution:'state RPC is shared with live sidebar; exact Board start exclusion is covered by policy and adapter tests',allRequests:receipt.requests.filter(r=>r.at>hiddenAt).map(r=>({url:r.url,body:r.body}))});
 const reopenedAt=Date.now(),refreshed=page.waitForResponse(r=>r.url().endsWith('/wprojects/rpc/state')&&r.ok()&&JSON.parse(r.request().postData()??'{}').threadId===coordinator);await show();await refreshed;await settle();await page.waitForTimeout(1000);await continuity();const reopenReads=receipt.requests.filter(r=>r.at>=reopenedAt&&r.url.endsWith('/wprojects/rpc/state')&&JSON.parse(r.body??'{}').threadId===coordinator);assert.equal(reopenReads.length,1,'Reopen must coalesce refresh without catch-up burst');note('reopen coalesces one state refresh',{starts:reopenReads.length});await capture('03-reopened');
 await page.setViewportSize({width:800,height:900});await board().waitFor();assert(await page.evaluate(()=>window.__continuityBoard.isConnected));await capture('04-narrow-drawer');await page.setViewportSize({width:1680,height:1000});
 // Seed only native panel preferences for an otherwise cold thread. Hold its real bootstrap read.
 await page.evaluate(({from,to})=>{for(const key of Object.keys(localStorage))if(key.includes('fixedPanelTabsState-'+from))localStorage.setItem(key.replace(from,to),localStorage.getItem(key));},{from:coordinator,to:cold});
 let unblock;const blocked=new Promise(r=>{unblock=r;});let requested=false;
 const hold=async route=>{requested=true;await blocked;await route.continue();};
 await page.route(`**/api/v1/threads/${cold}?*`,hold);
 await page.route(`**/api/v1/threads/${cold}`,hold);
 await go(cold,project,false);await page.waitForFunction(()=>window.__continuityBoard.isConnected);
 for(let i=0;i<40&&!requested;i++)await page.waitForTimeout(50);
 assert(requested,'Cold bootstrap suspension did not intercept actual read');
 await page.waitForFunction(()=>{const host=window.__continuityBoard.closest('[data-retained-fixed-tab-body]');return host&&getComputedStyle(host).position==='fixed'&&host.inert;});
 const paint=await page.evaluate(()=>{const el=window.__continuityBoard,host=el.closest('[data-retained-fixed-tab-body]'),r=el.getBoundingClientRect();return {connected:el.isConnected,height:r.height,width:r.width,position:host&&getComputedStyle(host).position,inert:host?.inert,ariaHidden:host?.getAttribute('aria-hidden'),archivedConnected:window.__continuityArchived.isConnected};});
 assert(paint.archivedConnected,'Cold bridge must retain loaded history: '+JSON.stringify(paint));await assertArchive();
 assert(paint.connected&&paint.height>100&&paint.width>100&&paint.position==='fixed'&&paint.inert&&paint.ariaHidden==='true',JSON.stringify(paint));
 await capture('05-cold-loading-bridge');unblock();await page.unroute(`**/api/v1/threads/${cold}?*`,hold);await page.unroute(`**/api/v1/threads/${cold}`,hold);await readyHeader(cold);await board().waitFor();await settle();await continuity();note('cold target keeps painted inert body',paint);
 // Refusing an old row action intentionally adds a visible error row. Test it
 // separately so its legitimate geometry change cannot masquerade as scroll loss.
 await page.evaluate(({from,to})=>{for(const key of Object.keys(localStorage))if(key.includes('fixedPanelTabsState-'+from))localStorage.setItem(key.replace(from,to),localStorage.getItem(key));},{from:coordinator,to:coldAction});
 let releaseAction;const actionBlocked=new Promise(r=>{releaseAction=r;});
 const holdAction=async route=>{await actionBlocked;await route.continue();};
 await page.route(`**/api/v1/threads/${coldAction}?*`,holdAction);await page.route(`**/api/v1/threads/${coldAction}`,holdAction);
 await go(coldAction,project,false);await page.waitForFunction(()=>{const host=window.__continuityBoard.closest('[data-retained-fixed-tab-body]');return host&&getComputedStyle(host).position==='fixed'&&host.inert;});
 const coldPath=new URL(page.url()).pathname;
 const staleAction=await page.evaluate(()=>{const button=window.__continuityBoard.querySelector('[data-testid=row]');if(!button)return false;button.click();return true;});
 assert(staleAction,'Fixture must expose an old Board action');await page.waitForTimeout(150);assert.equal(new URL(page.url()).pathname,coldPath,'A programmatic old Board action must refuse while the cold target loads');
 note('cold target rejects old Board action',{staleAction,path:coldPath});releaseAction();await page.unroute(`**/api/v1/threads/${coldAction}?*`,holdAction);await page.unroute(`**/api/v1/threads/${coldAction}`,holdAction);await readyHeader(coldAction);
 // Exercise a second exact offset with archived content actually in the viewport.
 await settle();assert(await page.evaluate(()=>window.__continuityArchived.isConnected),'Second cold transition must retain the original archived row before viewport scrolling');await archivedCard.scrollIntoViewIfNeeded();await page.waitForTimeout(100);
 const historyViewport=await page.evaluate(()=>{const scroller=window.__continuityScroller,row=window.__continuityArchived;window.__continuityScroll=scroller.scrollTop;const a=row.getBoundingClientRect(),b=scroller.getBoundingClientRect();return {scroll:scroller.scrollTop,rowTop:a.top,viewportTop:b.top,visible:a.bottom>b.top&&a.top<b.bottom};});assert(historyViewport.visible&&historyViewport.scroll>317,'History probe must scroll into an archived row: '+JSON.stringify(historyViewport));
 for(const id of [child,helper,coordinator]){await go(id);await board().waitFor();await settle();note('archived viewport navigation '+id,await continuity());}
 await page.getByRole('button',{name:/^Hide right panel/}).click();await page.waitForFunction(()=>window.__continuityBoard.getBoundingClientRect().height===0);assert(await page.evaluate(()=>window.__continuityArchived.isConnected));await show();await settle();note('archived viewport hide and reopen',{...await continuity(),historyViewport});
 // A same-hash server reload is not a frontend generation. Exercise actual
 // native unload/re-registration while the current coordinator is still valid.
 await board().evaluate(el=>{window.__beforeGeneration=el;});
 lab.cli(['plugin','disable','wprojects'],project);
 await page.waitForFunction(()=>!window.__beforeGeneration.isConnected);
 lab.cli(['plugin','enable','wprojects'],project);await show();await board().waitFor();
 assert(await board().evaluate(el=>el!==window.__beforeGeneration),'Re-registration must create a fresh Board');
 await board().evaluate(el=>{window.__continuityBoard=el;});
 note('plugin unload and re-registration retire previous body',{retainedBodies:await page.locator('[data-retained-fixed-tab-body]').count()});
 // Registration retirement and coordinator replacement must never keep the previous instance.
 await go(otherCoordinator,otherProject);await show();await page.waitForFunction(()=>!window.__continuityBoard.isConnected);assert.equal(await board().getByTestId('row').count(),0,'Another project must not display old rows');note('project replacement retires original body',{otherProject,otherCoordinator});
 await go(coordinator);await show();await settle();await board().evaluate(el=>{window.__continuityBoard=el;});
 config.coordinatorThreadId=replacement;writeFileSync(configPath,JSON.stringify(config));
 await page.waitForFunction(()=>!window.__continuityBoard.isConnected,{},{timeout:20000});
 note('coordinator replacement retires original body',{oldConnected:await page.evaluate(()=>window.__continuityBoard.isConnected)});
 await page.waitForTimeout(1000);await capture('06-retired-coordinator');
 receipt.coverage={checked:['same DOM across coordinator/child/helper','actual scroll and group expansion','loaded archived DOM and expanded steps retained across navigation, hide/reopen and cold bridge','exact scroll while archived content is in the viewport','closed panel pause while document visible','painted cold-thread loading bridge','programmatic old Board action refused during cold load','coordinator replacement retirement','native plugin unload/re-registration retirement (same-hash reload is a no-op)','project retirement without foreign rows','narrow drawer keeps original node'],unitOnly:['exact per-Board state start attribution (RPC shared with live sidebar)','real external split host and two-pane focus/cold-loading isolation (DOM integration, no browser geometry)','old native context callback refusal','Files target','ordinary tab fallback','all producer event/reconnect and shared-reader ownership'],missing:[]};
 assert.deepEqual(receipt.errors,[]);note('no browser errors',receipt.errors);
}catch(error){receipt.errors.push(String(error.stack??error));if(page){await page.screenshot({path:out+'/failure.png'}).catch(()=>{});writeFileSync(out+'/failure.html',await page.content().catch(()=>''));}throw error;}
finally{save();db.close();if(browser)await browser.close();}
