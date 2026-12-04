// Two bounded installed scenarios. No replacement registration, hook, SDK or parser.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,readdirSync,statSync,realpathSync,existsSync} from 'node:fs';
import {resolve,relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';

const PRODUCT_SHA='4a5569bd4371946a94f79e24fe54c576bb0cd5c9';
const PRODUCT_SOURCE_SHA='cb818d070e0c4907e2ad958fe6bb0bad1dcd819f2f04d574cd6973a7e565b412';
const out=process.argv[2];assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
const started=Date.now(),deadline=started+29*60_000;
const receipt={schema:1,product:PRODUCT_SHA,startedAt:new Date(started).toISOString(),runtime:{},fixture:{},scenarios:[],checks:[],requests:[],responses:[],projectResponses:[],nativeTimeline:[],faults:[],errors:[],coverage:{checked:[],missing:['live run not complete']}};
const save=()=>writeFileSync(resolve(out,'pager-receipt.json'),JSON.stringify(receipt,null,2));
save();
process.on('uncaughtExceptionMonitor',error=>{receipt.errors.push(String(error.stack??error));save();});
const checkTime=()=>assert(Date.now()<deadline,'Combined installed runner deadline exceeded');
const note=(name,data)=>{checkTime();receipt.checks.push({name,at:Date.now(),data});save();console.log('checked '+name);};
const sha=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const hashTree=root=>{
 const files=[];const visit=p=>{for(const name of readdirSync(p).sort()){const full=resolve(p,name);if(statSync(full).isDirectory())visit(full);else files.push([relative(root,full),sha(full)]);}};
 visit(root);return {files:files.length,sha256:createHash('sha256').update(JSON.stringify(files)).digest('hex')};
};
const hardStop=setTimeout(()=>{receipt.errors.push('Combined runner deadline reached');save();process.exit(124);},29*60_000);
hardStop.unref();
const lab=upgradeLab();
const cli=(args,project)=>{checkTime();return lab.cli(args,project);};
const json=(args,project)=>JSON.parse(cli(args,project));
const lifecycle={...process.env,BB_THREAD_ID:process.env.WPROJECTS_LAB_THREAD};delete lifecycle.BB_CLI;delete lifecycle.WPROJECTS_LAB_BB;
const runtime=Object.fromEntries(execFileSync(resolve(import.meta.dirname,'../../../scripts/lab.sh'),['env'],{env:lifecycle,encoding:'utf8',timeout:30_000}).trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
const runtimeHash=sha(runtime.WPROJECTS_LAB_RUNTIME_ENTRY);
assert.match(process.env.WPROJECTS_TASKS_RUNTIME_SHA??'',/^[a-f0-9]{64}$/);
assert.equal(runtimeHash,process.env.WPROJECTS_TASKS_RUNTIME_SHA,'Attested lab runtime must match before any fixture mutation');
const tree=resolve(import.meta.dirname,'../../..');
receipt.harness=readFileSync(resolve(tree,'.wprojects-accept-sha'),'utf8').trim();
receipt.runtime={entry:runtime.WPROJECTS_LAB_RUNTIME_ENTRY,version:runtime.WPROJECTS_LAB_RUNTIME_VERSION,sha256:runtimeHash};
receipt.source={path:tree,src:hashTree(resolve(tree,'plugins/projects/src')),bundle:existsSync(resolve(tree,'plugins/projects/dist'))?hashTree(resolve(tree,'plugins/projects/dist')):null};
assert.equal(receipt.source.src.sha256,PRODUCT_SOURCE_SHA,'Installed source tree must retain the pinned integrated product src bytes');
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT),otherProject=lab.project(process.env.WPROJECTS_STATES_PROJECT);
const initialState=json(['wprojects','state',project,'--json'],project),coordinator=initialState.config?.coordinatorThreadId;
assert(coordinator,'Standard fixture must supply a coordinator');
const configPath=p=>resolve(lab.data,'projects',p,'project.json');
const config=JSON.parse(readFileSync(configPath(project),'utf8'));
config.paused=true;writeFileSync(configPath(project),JSON.stringify(config));
cli(['thread','stop',coordinator],project);
const clearQueue=(id,p)=>{for(const item of json(['thread','queue','list',id,'--json'],p))cli(['thread','queue','delete',id,item.id],p);};
clearQueue(coordinator,project);
// Record the separately admitted standard fixture bootstrap before synthetic setup.
const bootstrapDb=new DatabaseSync(resolve(lab.data,'bb.db'),{readOnly:true});
try{
 const events=bootstrapDb.prepare('SELECT id,type,sequence FROM events WHERE thread_id=? ORDER BY sequence,id').all(coordinator);
 const countsByType={};for(const event of events)countsByType[event.type]=(countsByType[event.type]??0)+1;
 receipt.bootstrap={schema:1,source:'standard lab-fixture.sh haiku coordinator only',boundary:'coordinator stopped and queue cleared; before synthetic fixture setup',eventCount:events.length,countsByType,events};
 writeFileSync(resolve(out,'bootstrap-receipt.json'),JSON.stringify(receipt.bootstrap,null,2));save();
}finally{bootstrapDb.close();}
const titles=new Map(),fixtureIds=[];
function parked(title,parent=coordinator,p=project,hidden=false){
 const source=json(['project','show',p,'--json']).sources[0].path;
 const id=json(['thread','spawn','--project',p,...(hidden?['--visibility','hidden']:[]),...(parent?['--parent-thread',parent]:[]),'--environment',source,'--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','full','--title',title,'--prompt','Synthetic installed pager fixture; never execute.','--send-at','7d','--json'],p).id;
 assert(id);clearQueue(id,p);titles.set(id,title);fixtureIds.push(id);return id;
}
const child=parked('Pager native child'),cold=parked('Pager native cold child',coordinator,project,true),replacement=parked('Pager replacement coordinator',null);
const archived=Array.from({length:20},(_,i)=>parked(`Pager archive ${String(i+1).padStart(2,'0')}`));
cli(['wprojects','enable',otherProject],otherProject);
const otherCoordinator=parked('Pager other coordinator',null,otherProject);
const otherConfig=JSON.parse(readFileSync(configPath(otherProject),'utf8'));
otherConfig.coordinatorThreadId=otherCoordinator;otherConfig.paused=true;writeFileSync(configPath(otherProject),JSON.stringify(otherConfig));
const coordinatorTitle=json(['thread','show',coordinator,'--json'],project).thread.title;
assert(coordinatorTitle);titles.set(coordinator,coordinatorTitle);
const db=new DatabaseSync(resolve(lab.data,'bb.db'));db.exec('PRAGMA busy_timeout=5000');
for(const id of [child,cold,...archived]){
 db.prepare("UPDATE threads SET status='idle',archived_at=? WHERE id=?").run(archived.includes(id)?started-archived.indexOf(id)*1000:null,id);
 db.prepare("INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,'wprojects',?)").run(id,JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,role:'builder'}));
}
const baselineSequence=db.prepare('SELECT coalesce(max(sequence),0) AS seq FROM events WHERE thread_id=?').get(coordinator).seq;
receipt.fixture={project,coordinator,child,cold,replacement,archived,otherProject,otherCoordinator,synthetic:'paused project, native scheduled threads with queue removed; no runner provider dispatch',standardFixtureBootstrap:'precedes runner; coordinator admission must cover it separately'};
cli(['plugin','reload','wprojects'],project);
const installed=json(['plugin','list','--json'],project).plugins.find(plugin=>plugin.id==='wprojects');
assert.equal(installed?.status,'running');assert.equal(realpathSync(installed.rootDir),realpathSync(resolve(tree,'plugins/projects')));
assert.match(installed.app?.bundle?.hash??'',/^[a-f0-9]{16}$/);
receipt.installed={rootDir:installed.rootDir,appBundleHash:installed.app.bundle.hash,archiveSha:receipt.harness,browserAssets:[]};save();

// Read current fibers only. Private observation has no authority to alter them.
function inspectBoard({operation='read',tag='current',nativeOnly=false}={}){
 const board=document.querySelector('[data-testid="overview"]');
 const anchor=board??document.querySelector('[role="toolbar"][aria-label="Right panel views"]');if(!anchor)return null;
 const key=Object.keys(anchor).find(key=>key.startsWith('__reactFiber'));if(!key)throw Error('Installed React fiber observation unavailable');
 let root=anchor[key];while(root.return)root=root.return;
 const routeThreadId=location.pathname.split('/').at(-1),instances=[],visibility=[];
 const visit=node=>{const props=node.memoizedProps;
  if(props?.slot?.pluginId==='wprojects'&&props.slot.id==='overview'){
   if(props.registry&&'identity' in props&&props.threadId===routeThreadId)instances.push(props);
   if(props.contextKey===`thread/${routeThreadId}`&&typeof props.visible==='boolean')visibility.push(props);
  }
  for(let child=node.child;child;child=child.sibling)visit(child);
 };visit(root.stateNode.current);
 if(instances.length>1)throw Error('Ambiguous native Tasks owner in installed observation');
 const instance=instances[0],raw=instance?.registry.getState(),matches=visibility.filter(props=>props.slot===instance?.slot);
 const native={routeThreadId,host:raw&&{threadId:raw.threadId,ready:raw.ready,loading:raw.loading,open:raw.open,activeTabId:raw.activeTabId},useVisible:matches.length===1?matches[0].visible:null};
 const timeline=window.__pagerGateNativeTimeline??=[];
 const record=value=>{const signature=JSON.stringify(value);if(timeline.at(-1)?.signature!==signature)timeline.push({at:Date.now(),signature,...value});};
 if(nativeOnly||!board){record(native);return nativeOnly?native:null;}
 const find=node=>{if(node.stateNode===board)return node;for(let child=node.child;child;child=child.sibling){const found=find(child);if(found)return found;}return null;};
 const current=find(root.stateNode.current);if(!current)throw Error('Current Board fiber unavailable');
 let policy,owner,attempt,host;
 for(let node=current;node;node=node.return){
  const props=node.memoizedProps;
  if(props?.value&&typeof props.value.allow==='function'&&props.value.archive?.get)policy=props.value;
  if(props&&typeof props.onRetry==='function'&&'coordinatorId' in props)attempt=node.key;
  if(props?.slot?.experimental_useContinuityKey&&'identity' in props&&props.registry){
   owner={identity:props.identity,key:node.key,slotId:props.slot.id,pluginId:props.slot.pluginId,generation:props.slot.generation};
   const state=props.registry.getState();host=state&&{threadId:state.threadId,ready:state.ready,loading:state.loading,open:state.open,activeTabId:state.activeTabId};
  }
 }
 if(!policy||!owner||attempt===undefined)throw Error('Actual native callback owner + PaneTab Overview + pager provider not found');
 const state=policy.archive.get(),cards=[...board.querySelectorAll('[data-testid="thread-card"]')];
 const rows=state.rows.map(row=>board.querySelector(`[data-testid="thread-card"][data-thread-id="${CSS.escape(row.id)}"]`));
 const snapshots=window.__pagerGateSnapshots??=new Map();
 if(operation==='save')snapshots.set(tag,{board,owner,attempt,pager:policy.archive,rows:state.rows,nodes:rows});
 const prior=snapshots.get(tag);
 record({...native,producer:{active:policy.active,allow:policy.allow(),projectId:policy.projectId,threadId:policy.threadId,target:state.target,count:state.rows.length,busy:state.busy,error:state.error}});
 return {owner,attempt,host,native,active:policy.active,allow:policy.allow(),projectId:policy.projectId,threadId:policy.threadId,
  archive:{count:state.rows.length,ids:state.rows.map(row=>row.id),target:state.target,more:state.more,busy:state.busy,error:state.error,category:state.category},
  renderedArchive:rows.filter(Boolean).length,totalCards:cards.length,
  retained:prior?{sameBoard:prior.board===board,oldConnected:prior.board.isConnected,samePager:prior.pager===policy.archive,sameRows:prior.rows===state.rows,sameNodes:prior.nodes.every((row,i)=>row&&row.isConnected&&row===rows[i]),oldAttempt:prior.attempt}:null};
}
let browser,context,page,scenarioName='fixture',fault=null,lookupUnavailable=false,heldBootstrap=null;
const releases=new Set();
const makeHold=()=>{let release;const promise=new Promise(r=>release=r);const finish=()=>{release();releases.delete(finish);};releases.add(finish);return {promise,release:finish};};
const archiveRequests=()=>receipt.requests.filter(r=>r.method==='boardArchive'&&r.input?.coordinatorId===coordinator);
let observationTag='current';
const timelineOffsets=new WeakMap(),rpcRequests=new WeakMap();
async function flushObservations(p=page){
 if(!p||p.isClosed())return;
 const entries=await p.evaluate(()=>window.__pagerGateNativeTimeline??[]),offset=timelineOffsets.get(p)??0;
 receipt.nativeTimeline.push(...entries.slice(offset).map(({signature,...entry})=>({scenario:scenarioName,...entry})));timelineOffsets.set(p,entries.length);save();
}
const snapshot=async(operation='read',tag=observationTag)=>{if(operation==='save')observationTag=tag;const value=await page.evaluate(inspectBoard,{operation,tag});await flushObservations();return value;};
async function waitNative(predicate){
 const observe=new Function(`const value=(${inspectBoard.toString()})({nativeOnly:true});return value&&(${predicate.toString()})(value);`);
 try{await page.waitForFunction(observe,undefined,{timeout:20_000});}finally{await flushObservations();}
 return page.evaluate(inspectBoard,{nativeOnly:true});
}
const waitState=async predicate=>{
 // Serialize a self-contained observation; no browser eval or replacement hook/SDK.
 const observe=new Function('tag',`const value=(${inspectBoard.toString()})({tag});return value&&(${predicate.toString()})(value);`);
 try{await page.waitForFunction(observe,observationTag,{timeout:20_000});}finally{await flushObservations();}
 return snapshot();
};
const board=()=>page.getByTestId('overview');
async function showBoard({observeClick=false}={}){
 const before=page.url(),skip=page.getByRole('button',{name:'Skip setup',exact:true});
 const toolbar=page.getByRole('toolbar',{name:'Right panel views'}),open=page.getByRole('button',{name:/^Show right panel/}).first();
 await skip.or(open).or(toolbar.getByRole('button',{name:'Show task board panel',exact:true})).first().waitFor();
 if(await skip.isVisible())await skip.click();
 if(!await toolbar.isVisible())await open.click();
 const settled=await waitNative(v=>v.host?.threadId===v.routeThreadId&&v.host.ready&&!v.host.loading&&v.useVisible===true);
 const tasks=toolbar.getByRole('button',{name:'Show task board panel',exact:true});await tasks.waitFor();
 let click=null;
 if(settled.host.activeTabId!=='plugin-fixed:wprojects:overview'){
  // Passive capture observes the real trusted click before TabPill's onClick selection.
  if(observeClick)await tasks.evaluate(button=>{
   const observation=window.__pagerGateTasksClick={marker:'pager-recovered-tasks-click',events:[]};
   const listener=event=>{observation.events.push({trusted:event.isTrusted,button:event.button});console.timeStamp(observation.marker);};
   button.__pagerGateClickListener=listener;button.addEventListener('click',listener,{capture:true,passive:true});
  });
  try{await tasks.click();}finally{
   if(observeClick)click=await tasks.evaluate(button=>{
    button.removeEventListener('click',button.__pagerGateClickListener,true);delete button.__pagerGateClickListener;
    return window.__pagerGateTasksClick;
   });
   if(observeClick){receipt.recoveryOrder={...receipt.recoveryOrder,click};save();}
  }
  if(observeClick)assert(click?.events.length===1&&click.events[0].trusted&&click.events[0].button===0,'Exactly one trusted native Tasks click must be observed');
 }else assert(!observeClick,'Observed recovery must not re-click an already-selected Tasks tab');
 await waitState(v=>v.host?.threadId===v.native.routeThreadId&&v.host.open&&v.host.ready&&!v.host.loading&&v.host.activeTabId==='plugin-fixed:wprojects:overview'&&v.native.useVisible===true&&v.active&&v.allow);
 await board().waitFor();assert.equal(page.url(),before,'Native Tasks toolbar must not change route');
 const heading=board().locator('[data-group-heading="resolved"]');
 if(await heading.isVisible()&&await heading.getAttribute('aria-expanded')==='false')await heading.click();
 return click;
}
async function expandResolved(){const heading=board().locator('[data-group-heading="resolved"]');await heading.waitFor();if(await heading.getAttribute('aria-expanded')==='false')await heading.click();}
async function clickChat(id){
 const title=titles.get(id);assert(title,'Fixture native title required');
 const row=board().locator(`[data-testid="row"][data-thread-id="${id}"]`);
 if(await row.isVisible())await row.click();
 else await page.getByText(title,{exact:true}).filter({visible:true}).first().click();
 await page.waitForURL(`**/threads/${id}`);
}
async function backTo(id){await page.goBack();await page.waitForURL(`**/threads/${id}`);}
async function more(){await expandResolved();await board().getByRole('button',{name:'Load 5 more',exact:true}).click();}
async function retry(){await board().getByRole('button',{name:'Retry',exact:true}).click();}
async function capture(name){await page.screenshot({path:resolve(out,name+'.png'),animations:'disabled'});}
function inject(mode,extra={}){assert.equal(fault,null,'Previous fault still armed');let enter;const entered=new Promise(r=>enter=r),value={mode,...extra,seen:0,entered,enter};fault=value;return value;}
async function handleRpc(route){
 const request=route.request(),method=new URL(request.url()).pathname.split('/').at(-1),input=request.postDataJSON();
 if(method==='boardArchive'&&input?.coordinatorId===coordinator&&fault){
  const item=fault;fault=null;item.seen++;item.enter();receipt.faults.push({scenario:scenarioName,mode:item.mode,input,at:Date.now()});save();
  if(item.mode==='hold'){await item.hold.promise;await route.continue();return;}
  const status=item.mode==='schema'?200:Number(item.mode);
  const json=status===200?{ok:true,result:{rows:'invalid installed schema fixture'}}:{ok:false,error:{code:'handler_error',message:'Synthetic pager gate failure'}};
  await route.fulfill({status,contentType:'application/json',body:JSON.stringify(json)});return;
 }
 if(lookupUnavailable&&(method==='project'&&input?.projectId===project||method==='roster')){
  const response=await route.fetch(),body=await response.json();assert.equal(body.ok,true,'Lookup fixture requires original successful envelope');
  const change=value=>value?.id===project?{...value,coordinatorStatus:'unavailable',coordinatorId:null}:value;
  if(method==='project')body.result=change(body.result);
  else {assert(Array.isArray(body.result?.projects));body.result.projects=body.result.projects.map(change);}
  receipt.faults.push({scenario:scenarioName,mode:'project-unavailable',method,at:Date.now()});save();
  await route.fulfill({response,json:body});return;
 }
 await route.continue();
}
async function createContext(){
 const ctx=await browser.newContext({viewport:{width:1680,height:1000},colorScheme:'dark',reducedMotion:'reduce'});
 const sockets=[];
 await ctx.routeWebSocket(url=>url.pathname==='/ws',socket=>{socket.connectToServer();sockets.push(socket);});
 await ctx.route('**/api/v1/plugins/wprojects/rpc/*',handleRpc);
 const p=await ctx.newPage();p.setDefaultTimeout(20_000);
 p.on('pageerror',error=>{receipt.errors.push(String(error));save();});
 p.on('request',request=>{const url=new URL(request.url());if(url.pathname.startsWith('/api/v1/plugins/wprojects/rpc/')){
  const record={scenario:scenarioName,at:Date.now(),method:url.pathname.split('/').at(-1),input:request.postDataJSON()};rpcRequests.set(request,record);receipt.requests.push(record);save();
 }});
 const assets=[];
 p.on('response',response=>{
  if(response.url().endsWith('/wprojects/rpc/boardArchive')){receipt.responses.push({at:Date.now(),status:response.status(),input:response.request().postDataJSON()});save();}
  const path=new URL(response.url()).pathname;
  if(path.endsWith('/wprojects/rpc/project')||path.endsWith('/wprojects/rpc/roster')){
   const pending=response.json().then(body=>{
    const values=path.endsWith('/project')?[body.result]:body.result?.projects??[];
    const projects=values.filter(value=>value?.id===project).map(value=>({id:value.id,enabled:value.enabled,transition:value.transition,coordinatorId:value.coordinatorId,coordinatorStatus:value.coordinatorStatus}));
    receipt.projectResponses.push({at:Date.now(),requestAt:rpcRequests.get(response.request())?.at,status:response.status(),ok:body.ok===true,method:path.split('/').at(-1),projects});
    save();
   });assets.push(pending);pending.catch(error=>{receipt.errors.push(String(error));save();});
  }
  if(path.endsWith(`/plugin-app-assets/${installed.app.bundle.hash}/app.js`)){
   const pending=response.body().then(body=>{assert(response.ok());receipt.installed.browserAssets.push({path,sha256:createHash('sha256').update(body).digest('hex')});save();});
   assets.push(pending);pending.catch(error=>{receipt.errors.push(String(error));save();});
  }
 });
 return {context:ctx,page:p,sockets,assets};
}
async function scenario(name,body){
 assert(receipt.scenarios.length<2,'At most two installed scenarios');checkTime();scenarioName=name;
 const record={name,startedAt:Date.now(),state:'running'};receipt.scenarios.push(record);save();
 let timer;
 try{await Promise.race([body(),new Promise((_r,reject)=>{timer=setTimeout(()=>reject(Error(name+' exceeded 12min')),12*60_000);})]);record.state='checked';}
 catch(error){record.state='failed';throw error;}
 finally{clearTimeout(timer);record.elapsedMs=Date.now()-record.startedAt;save();}
}
async function recover(target){
 const start=archiveRequests().length;await retry();const value=await waitState(v=>!v.archive.busy&&!v.archive.error);
 assert.equal(value.archive.target,target);assert.equal(value.archive.count,target);assert.equal(archiveRequests().length,start+1,'Explicit Retry must be one admitted HTTP chain');
 await expandResolved();return value;
}
async function errorRead(status,category,target){
 const prior=await snapshot('save','fault'),before=archiveRequests().length,item=inject(String(status));
 // A visibility return invalidates through the real owner without calling it ourselves.
 await page.getByRole('button',{name:/^Hide right panel/}).click();await showBoard();
 const value=await waitState(v=>v.archive.error&&!v.archive.busy);await page.waitForTimeout(250);
 assert.equal(item.seen,1);assert.equal(archiveRequests().length,before+1,'HTTP/schema failure must not auto retry');
 assert.equal(value.archive.category,category);assert.equal(value.archive.target,target);assert.equal(value.archive.more,prior.archive.more);
 assert.equal(value.archive.count,category==='other'?target:0);assert(await board().getByText('Could not load resolved tasks.',{exact:false}).isVisible());
 if(category==='other'){
  assert(value.retained.sameRows&&value.retained.sameNodes&&value.retained.samePager,'Failed read must retain warm data and nodes');
 }
 note('real SDK '+status+' category and policy',value);return value;
}
async function nativeLifecycle(){
 ({context,page}=await createContext());
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);await showBoard();
 await waitState(v=>v.archive.count===5&&!v.archive.busy);await expandResolved();await waitState(v=>v.renderedArchive===5);
 const baseline=await snapshot('save','retry'),before=archiveRequests().length;
 const failure=inject('503');await more();await waitState(v=>v.archive.error&&!v.archive.busy);
 assert.equal(failure.seen,1);assert.equal(archiveRequests().length,before+1);
 const hold=makeHold(),pending=inject('hold',{hold});await retry();
 await pending.entered;
 const busy=await waitState(v=>v.archive.busy);
 assert.equal(pending.seen,1);assert.equal(archiveRequests().length,before+2,'PaneTab remount may not admit another ensure');
 assert(busy.retained.samePager);assert.notEqual(busy.attempt,baseline.attempt,'Actual PaneTab Retry must replace Overview attempt');
 const tuples=archiveRequests().slice(before).map(r=>[r.input.offset,r.input.limit]);assert.deepEqual(tuples,[[4,6],[4,6]]);
 hold.release();await waitState(v=>v.archive.count===10&&v.archive.target===10&&!v.archive.busy&&!v.archive.error);await expandResolved();await waitState(v=>v.renderedArchive===10);
 assert.equal(archiveRequests().length,before+2);note('real PaneTab failedMore Retry10 single chain',await snapshot());
 await capture('01-retry-ten');
 // Ordinary navigation uses actual native gestures; the cold-bootstrap exception is explicit below.
 await clickChat(child);await showBoard();await waitState(v=>v.active&&!v.archive.busy&&v.archive.count===10);
 await backTo(coordinator);await showBoard();await waitState(v=>v.active&&!v.archive.busy&&v.archive.count===10);
 const selected=await snapshot('save','unavailable');
 assert(selected.host.threadId===coordinator&&selected.host.open&&selected.host.ready&&selected.host.activeTabId==='plugin-fixed:wprojects:overview'&&selected.native.useVisible===true&&selected.active&&selected.allow);
 note('Tasks selected and admitted before unavailable injection',selected);lookupUnavailable=true;
 const parked=await waitState(v=>v.native.useVisible===false&&v.host.activeTabId==='plugin-fixed:core:info'&&!v.active&&!v.allow);
 assert(parked.retained.sameBoard&&parked.retained.sameRows&&parked.retained.sameNodes);assert.equal(parked.owner.identity,coordinator);
 assert.equal(parked.owner.key,JSON.stringify([project,coordinator]));
 const parkedAt=archiveRequests().length;await page.waitForTimeout(1000);assert.equal(archiveRequests().length,parkedAt);
 const stalePath=page.url();await board().locator(`[data-testid="row"][data-thread-id="${child}"]`).evaluate(button=>button.click());
 await page.waitForTimeout(150);assert.equal(page.url(),stalePath,'Parked stale action must refuse');assert.equal(archiveRequests().length,parkedAt);
 note('unavailable plus native Info deselection retains ten with zero demand',await snapshot('read','unavailable'));
 const recoveringAt=Date.now();
 const readyResponse=page.waitForResponse(async response=>{
  const path=new URL(response.url()).pathname,request=rpcRequests.get(response.request());
  if(!request||request.at<recoveringAt||!response.ok()||!['project','roster'].includes(request.method)||!path.startsWith('/api/v1/plugins/wprojects/rpc/'))return false;
  const body=await response.json(),values=request.method==='project'?[body.result]:body.result?.projects??[];
  return body.ok===true&&values.some(value=>value?.id===project&&value.enabled&&!value.transition&&value.coordinatorStatus==='ready'&&value.coordinatorId===coordinator);
 },{timeout:20_000});
 lookupUnavailable=false;await readyResponse;
 const frameSession=await context.newCDPSession(page);let tracing=false,reconciled,trace;
 try{
  const {frameTree}=await frameSession.send('Page.getFrameTree');
  assert.equal(frameTree.frame.url,page.url(),'Recovery trace must observe the current main document');
  receipt.recoveryOrder={frame:frameTree.frame,tracePath:resolve(out,'recovery-trace.json')};save();
  await browser.startTracing(page,{path:receipt.recoveryOrder.tracePath,categories:['devtools.timeline','blink.console','blink.user_timing']});tracing=true;
  const info=await waitState(v=>v.host?.threadId===v.native.routeThreadId&&v.host.ready&&v.host.open&&v.native.useVisible===true&&v.host.activeTabId==='plugin-fixed:core:info'&&!v.active&&!v.allow);
  assert.equal(archiveRequests().length,parkedAt,'Info-selected recovery must not start archive demand');
  assert.equal(receipt.requests.filter(r=>r.method==='boardArchive').length,parkedAt,'Trace attribution requires this single archive scope');
  note('ready project and actual useVisible recover while Info provider remains closed',info);
  await showBoard({observeClick:true});
  reconciled=await waitState(v=>v.active&&v.allow&&!v.archive.busy&&!v.archive.error&&v.archive.count===10&&v.archive.target===10);
  assert(reconciled.retained.sameBoard&&reconciled.retained.samePager);assert.deepEqual(reconciled.owner,selected.owner);
  assert.equal(archiveRequests().length,parkedAt+1);assert.deepEqual(archiveRequests().at(-1).input,{coordinatorId:coordinator,offset:0,limit:10});
  assert.equal(receipt.requests.filter(r=>r.method==='boardArchive').length,parkedAt+1);
 }finally{
  try{
   if(tracing){
    const raw=await browser.stopTracing();trace=JSON.parse(raw.toString());
    const markers=trace.traceEvents.filter(e=>e.name==='TimeStamp'&&e.args?.data?.message==='pager-recovered-tasks-click');
    const sends=trace.traceEvents.filter(e=>e.name==='ResourceSendRequest'&&e.args?.data?.url===new URL('/api/v1/plugins/wprojects/rpc/boardArchive',page.url()).href);
    receipt.recoveryOrder={...receipt.recoveryOrder,traceBytes:raw.length,markers,sends};save();
   }
  }finally{await frameSession.detach();receipt.recoveryOrder={...receipt.recoveryOrder,frameSessionDetached:true};save();}
 }
 const {frame,markers,sends}=receipt.recoveryOrder;
 assert.equal(markers.length,1,'Exactly one actual native Tasks click trace marker required');assert.equal(sends.length,1,'Exactly one archive browser request initiation required');
 assert(Number.isInteger(markers[0].pid)&&markers[0].pid===sends[0].pid&&markers[0].args.data.frame===frame.id&&sends[0].args.data.frame===frame.id,'Marker and request must share renderer PID and expected main frame');
 assert(sends[0].args.data.requestMethod==='POST'&&typeof sends[0].args.data.requestId==='string'&&sends[0].args.data.requestId.length>0&&Number.isFinite(markers[0].ts)&&Number.isFinite(sends[0].ts)&&sends[0].ts>markers[0].ts,'Browser request initiation must be strictly after actual click in the same trace clock; missing/ambiguous/tied evidence fails closed');
 note('native Tasks retains target10; one browser request initiates after observed click',{...reconciled,order:receipt.recoveryOrder,limit:'browser request initiation, not server HTTP transmission or causality'});
 // Cold-bootstrap subcheck ONLY: admitted programmatic route coverage, not a real-click reproduction.
 // Hidden target avoids native sidebar/list placeholders; copy only its panel preference.
 const coldPanelKeys=await page.evaluate(({from,to})=>{let count=0;for(const key of Object.keys(localStorage))if(key.includes('fixedPanelTabsState-'+from)){localStorage.setItem(key.replace(from,to),localStorage.getItem(key));count++;}return count;},{from:coordinator,to:cold});
 assert(coldPanelKeys>0,'Native Tasks panel preference was not available to copy');
 await snapshot('save','cold');heldBootstrap=makeHold();let bootSeen=0,enterBootstrap;
 const bootstrapEntered=new Promise(resolve=>{enterBootstrap=resolve;});
 const pattern=url=>url.pathname===`/api/v1/threads/${cold}`;
 const bootstrap=async route=>{bootSeen++;enterBootstrap();await heldBootstrap.promise;await route.continue();};
 await page.route(pattern,bootstrap);
 await page.evaluate(url=>{history.pushState({},'',url);dispatchEvent(new PopStateEvent('popstate'));},`/projects/${project}/threads/${cold}`);
 await page.waitForURL(`**/threads/${cold}`);
 await bootstrapEntered;
 const loadingHost=(await waitState(v=>v.host?.loading===true&&v.host.ready===false)).host;
 assert.equal(loadingHost.threadId,cold,'Actual retained host must be loading the hidden cold target');
 assert(loadingHost.open,'Native Tasks panel preference must survive the cold transition');
 await page.waitForFunction(()=>{const b=window.__pagerGateSnapshots.get('cold').board,h=b.closest('[data-retained-fixed-tab-body]');return h?.inert&&getComputedStyle(h).position==='fixed';});
 assert(bootSeen>0,'Native cold bootstrap did not hit original request');
 const bridge=await snapshot('read','cold');assert(bridge.retained.sameBoard&&bridge.retained.sameNodes&&!bridge.allow);
 note('programmatic cold route bootstrap hold uses original owner',{...bridge,entry:'programmatic pushState + popstate; not real-click coverage',loadingHost,bootSeen,coldPanelKeys});heldBootstrap.release();await page.unroute(pattern,bootstrap);heldBootstrap=null;
 await showBoard();await waitState(v=>v.active&&!v.archive.busy&&v.archive.count===10);
 await snapshot('save','hidden');const hiddenAt=archiveRequests().length;
 await page.getByRole('button',{name:/^Hide right panel/}).click();const hidden=await waitState(v=>!v.active&&!v.allow);
 assert.equal(await page.evaluate(()=>document.visibilityState),'visible');assert(hidden.retained.sameRows&&hidden.retained.sameNodes);
 await page.waitForTimeout(1000);assert.equal(archiveRequests().length,hiddenAt);note('native panel hidden without pager demand',hidden);
 await showBoard();await waitState(v=>v.active&&!v.archive.busy&&v.archive.count===10);assert.equal(archiveRequests().length,hiddenAt+1);
 await more();const fifteen=await waitState(v=>v.archive.count===15&&!v.archive.busy);assert.equal(fifteen.archive.target,15);
 assert.deepEqual([archiveRequests().at(-1).input.offset,archiveRequests().at(-1).input.limit],[9,6]);note('next genuine More15',fifteen);
 await snapshot('save','retirement');await clickChat(otherCoordinator);await showBoard();
 assert(await page.evaluate(()=>!window.__pagerGateSnapshots.get('retirement').board.isConnected));note('confirmed project retirement',await snapshot());
 await backTo(cold);await showBoard();await waitState(v=>v.active&&!v.archive.busy&&v.archive.count===5);
 await snapshot('save','replacement');config.coordinatorThreadId=replacement;writeFileSync(configPath(project),JSON.stringify(config));
 await page.waitForFunction(()=>!window.__pagerGateSnapshots.get('replacement').board.isConnected);
 await showBoard();const replaced=await waitState(v=>v.active&&!v.archive.busy);assert.equal(replaced.owner.identity,replacement);assert.equal(replaced.archive.target,5);
 note('confirmed coordinator retirement',replaced);
 config.coordinatorThreadId=coordinator;writeFileSync(configPath(project),JSON.stringify(config));
 await page.waitForFunction(id=>document.querySelector('[data-testid="overview"]')&&[...document.querySelectorAll('[data-testid="thread-card"]')].some(row=>row.dataset.threadId===id),child);
 await snapshot('save','registration');cli(['plugin','disable','wprojects'],project);
 await page.waitForFunction(()=>!window.__pagerGateSnapshots.get('registration').board.isConnected);
 cli(['plugin','enable','wprojects'],project);await showBoard();const reenabled=await waitState(v=>v.active&&!v.archive.busy&&v.archive.count===5);
 assert(!reenabled.retained.sameBoard);note('native registration retirement cold5',reenabled);await capture('02-retirement');
 await context.close();context=null;
}
async function sdkFailures(){
 const opened=await createContext();({context,page}=opened);
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);await showBoard();await waitState(v=>v.archive.count===5&&!v.archive.busy);
 await more();await waitState(v=>v.archive.count===10&&!v.archive.busy);
 await errorRead('503','other',10);await recover(10);
 for(const [mode,category] of [['schema','schema'],['401','authorization'],['403','authorization'],['409','refusal']]){
  await errorRead(mode,category,10);await recover(10);
 }
 await capture('03-sdk-masks-recovered');
 // A fresh native page has a cold pager. Server data being warm grants no rows.
 await context.close();context=null;inject('503');const coldContext=await createContext();({context,page}=coldContext);
 const before=archiveRequests().length;await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);await showBoard();
 const unavailable=await waitState(v=>v.archive.error&&!v.archive.busy);await page.waitForTimeout(250);
 assert.equal(unavailable.archive.count,0);assert.equal(unavailable.archive.category,'other');assert.equal(archiveRequests().length,before+1);
 note('real SDK cold503 is unavailable without automatic retry',unavailable);await recover(5);await more();await waitState(v=>v.archive.count===10&&!v.archive.busy);
 // Pass-through WebSocket interception closes the actual connection and lets the real host reconnect.
 const at=archiveRequests().length,socketCount=coldContext.sockets.length;assert(socketCount>0,'Actual native /ws connection not observed');
 const connected=page.waitForEvent('websocket',{predicate:ws=>new URL(ws.url()).pathname==='/ws'});
 const refreshed=page.waitForResponse(r=>r.url().endsWith('/wprojects/rpc/boardArchive')&&r.ok()&&r.request().postDataJSON()?.limit===10);
 coldContext.sockets.at(-1).close({code:1012,reason:'synthetic pager reconnect'});
 await connected;await refreshed;
 await waitState(v=>v.active&&!v.archive.busy&&v.archive.target===10);
 assert.equal(archiveRequests().length,at+1,'Actual reconnect must reconcile once');assert.equal(archiveRequests().at(-1).input.limit,10);
 note('actual WebSocket reconnect recovers target10 once',await snapshot());
 await snapshot('save','sdk-hidden');const hideAt=archiveRequests().length;
 await page.getByRole('button',{name:/^Hide right panel/}).click();const parked=await waitState(v=>!v.active&&!v.allow);assert(parked.retained.sameRows&&parked.retained.sameNodes);
 await page.waitForTimeout(1000);assert.equal(archiveRequests().length,hideAt);
 await showBoard();await waitState(v=>v.active&&!v.archive.busy&&v.archive.target===10);assert.equal(archiveRequests().length,hideAt+1);
 note('real visible return recovers saved target once',await snapshot());await capture('04-sdk-visible-recovery');
 await context.close();context=null;
}
try{
 browser=await chromium.launch({headless:true});
 await scenario('native lifecycle and real PaneTab',nativeLifecycle);
 await scenario('real SDK failures and reconnect',sdkFailures);
 const providerEvents=fixtureIds.flatMap(id=>db.prepare('SELECT id,type FROM events WHERE thread_id=? AND (turn_id IS NOT NULL OR provider_thread_id IS NOT NULL)').all(id));
 assert.deepEqual(providerEvents,[],'Scheduled fixture threads must not execute provider turns');
 const newCoordinatorTurns=db.prepare('SELECT id,type FROM events WHERE thread_id=? AND sequence>? AND (turn_id IS NOT NULL OR provider_thread_id IS NOT NULL)').all(coordinator,baselineSequence);
 assert.deepEqual(newCoordinatorTurns,[],'Paused coordinator must not execute a new provider turn during runner');
 assert.deepEqual(receipt.errors,[]);assert.equal(receipt.scenarios.length,2);assert(receipt.scenarios.every(s=>s.state==='checked'));
 assert(receipt.installed.browserAssets.length>0,'Actual installed frontend asset was not observed');
 receipt.coverage={checked:receipt.checks.map(c=>c.name),missing:[],limits:['source/installed receipts belong to this exact lab pair','no full B/sidebar/nav claim','standard fixture bootstrap precedes runner','cold bootstrap bridge uses programmatic pushState route entry, not a native-click reproduction; other gestures remain native']};
 note('two installed scenarios completed',{elapsedMs:Date.now()-started,providerEvents:0,newCoordinatorTurns:0});
}catch(error){
 receipt.errors.push(String(error.stack??error));receipt.coverage.missing=['gate failed; inspect exact check and original cause'];
 if(page&&!page.isClosed())await capture('failure').catch(()=>{});throw error;
}finally{
 fault=null;lookupUnavailable=false;for(const release of [...releases])release();
 await flushObservations().catch(error=>receipt.errors.push(String(error)));
 if(context)await context.close().catch(()=>{});if(browser)await browser.close().catch(()=>{});
 db.close();clearTimeout(hardStop);receipt.finishedAt=new Date().toISOString();receipt.elapsedMs=Date.now()-started;save();
}
