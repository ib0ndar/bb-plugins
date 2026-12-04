import {DatabaseSync} from 'node:sqlite';
import {dumpPluginKv} from './upgrade-kv.ts';
import { upgradeLab } from './upgrade-lab.ts';
import { upgradePendingQuestion } from './upgrade-pending-question.ts';
import {seedRetirementHistory} from './retirement-history.ts';
import {provisionP4Environments} from './p4-fixture.ts';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const {data,cli,json,project}=upgradeLab();
if(existsSync(`${data}/aged.json`)) throw Error('Aged fixture already exists');
const normal=project(process.env.WPROJECTS_E2E_PROJECT!);
const changed=project(process.env.WPROJECTS_STATES_PROJECT!);
const state=(id:string)=>json(['wprojects','state',id,'--json']);
const coordinator=state(normal).config.coordinatorThreadId;
cli(['thread','stop',coordinator]);
cli(['wprojects','enable',changed]);
cli(['wprojects','coordinator',changed,'--new','--provider','codex','--model','gpt-5.6-luna','--effort','low','--permission-mode','full']);
const retiredCoordinator=state(changed).config.coordinatorThreadId;
cli(['thread','stop',retiredCoordinator]);
const parkedModel='gpt-5.6-luna';
function parked(id:string,title:string,parent?:string) {
 const args=['thread','spawn','--project',id,'--provider','codex','--model',parkedModel,'--environment',json(['project','show',id,'--json']).sources[0].path,'--title',title,'--prompt','Synthetic upgrade fixture; wait.','--send-at','7d','--json'];
 if(parent)args.push('--parent-thread',parent);
 const thread=json(args).id;
 for(const row of json(['thread','queue','list',thread,'--json']))cli(['thread','queue','delete',thread,row.id]);
 return thread;
}
const normalRoot=parked(normal,'Upgrade normal root');
const changedRoot=parked(changed,'Upgrade changed root');
const replacement=parked(changed,'Upgrade changed coordinator');
const path=`${data}/projects/${changed}/project.json`;
const config=JSON.parse(readFileSync(path,'utf8'));config.coordinatorThreadId=replacement;writeFileSync(path,JSON.stringify(config,null,2)+'\n');
const repo=`${data}/repo-disabled`;mkdirSync(repo);execFileSync('git',['init','-q',repo]);
const disabled=project(json(['project','create','--name','Upgrade disabled','--root',repo,'--json']).id);
const disabledThread=parked(disabled,'Upgrade disabled root');
const unresolved=parked(normal,'Upgrade unresolved',coordinator);
const nested=parked(normal,'Upgrade nested',unresolved);
const result=json(['wprojects','invoke','wprojects_spawn',JSON.stringify({providerId:'codex',model:'gpt-5.6-luna',effort:'low',permissionMode:'full',role:'echo',title:'Upgrade completed',prompt:'Call wprojects_outcome once with kind=result and summary=UPGRADE_REPORT_OK. After it succeeds, reply exactly UPGRADE_REPORT_OK. No other tools, edits, spawning or messaging.'})],normal,coordinator);
assert(result.ok,JSON.stringify(result));const completed=result.threadId;
// Finish the required outcome in the work turn itself: otherwise a hidden
// self-reminder can start after the first idle and replace the latest output.
let producedOutput=false;
for(let i=0;i<120;i++) {
 const current=json(['wprojects','invoke','wprojects_report',JSON.stringify({threadId:completed})],normal,coordinator);
 if(current.ok&&current.status==='idle'&&current.latestWork?.state==='outcome'&&current.text?.includes('UPGRADE_REPORT_OK')) {producedOutput=true;break;}
 await new Promise(r=>setTimeout(r,1000));
}
assert(producedOutput,'Idle child with recorded outcome and final report prerequisite unavailable');
// A marker can appear in provider output before the final outcome acknowledgement.
// Snapshot only after native completion; preserve exact comparison on upgrade.
cli(['thread','wait',completed,'--status','idle','--timeout','120s']);
assert.equal(json(['thread','show',completed,'--json']).thread.status,'idle','Completed child must be idle before Resolve');
// The fixture uses the owner's native path: the plugin RPC the app calls.
const resolveInput=`${data}/owner-resolve.json`;
writeFileSync(resolveInput,JSON.stringify({threadId:completed,resolved:true}));
cli(['plugin','rpc','call','wprojects','setResolved','--input-file',resolveInput,'--json'],normal);
const report=json(['wprojects','invoke','wprojects_report',JSON.stringify({threadId:completed})],normal,coordinator);
assert(report?.ok&&report.text?.includes('UPGRADE_REPORT_OK'),`Settled child report prerequisite unavailable: ${JSON.stringify(report)}`);
assert.equal(report.metadata.resolved,true,'Snapshot must include the settled resolution');
// Current runtime no longer generates legacy report markers. Explicitly retain
// one historical native reference to exercise the supported history action.
const completedEvents=json(['thread','log',completed,'--all','--json']);
const completedTurn=completedEvents.findLast((e:any)=>e.type==='turn/completed'&&e.data.status==='completed')?.seq;
assert(Number.isSafeInteger(completedTurn),'A native completed turn sequence is required');
const historicalReference=`[Project child report: ${completed}; turn ${completedTurn}]`;
cli(['thread','tell',coordinator,historicalReference]);
cli(['thread','wait',coordinator,'--status','idle','--timeout','120s']);

// A model may correctly choose native qst instead of the requested provider
// AskUserQuestion (proven on released140+84). This gate still requires a real
// blocking pint: request it through the supported deterministic provider bridge.
const waiting=await upgradePendingQuestion({data,project:normal,coordinator,cli,json});
let interaction:any;
for(let i=0;i<120;i++) {
 interaction=json(['thread','interactions','list',waiting,'--json']).find((r:any)=>r.status==='pending'&&r.payload?.kind==='user_question');
 if(interaction)break;
 await new Promise(r=>setTimeout(r,1000));
}
assert(interaction,'A real pending user_question is required');
assert(!state(normal).state?.memoryRedirectUnavailable?.includes(waiting),'Waiting fixture memory redirect must settle before freezing KV');
cli(['thread','stop',coordinator]);cli(['thread','pin',unresolved]);
const browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage({viewport:{width:1680,height:1000}});
 await page.goto(process.env.BB_SERVER_URL!);await page.waitForTimeout(1500);
 const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible()){await skip.click();await skip.waitFor({state:'hidden'});}
 await page.getByRole('button',{name:'Actions for E2E',exact:true}).focus();
 await page.keyboard.press('Enter');
 await page.getByRole('button',{name:'Pin',exact:true}).click();
 await page.locator('.wp-pinned .wp-project-row').filter({has:page.getByRole('button',{name:'E2E',exact:false})}).waitFor();
} finally {await browser.close();}
// Task-status migration fixtures use aged host rows and legacy persisted values,
// never fabricated idle callbacks or a changed production clock.
const migration:any[]=[];
if(process.env.WPROJECTS_STATUS_ACCEPTANCE==='1')for(let i=0;i<36;i++)migration.push({id:parked(normal,`Aged status ${i}`,coordinator),kind:'silent'});
if(process.env.WPROJECTS_STATUS_ACCEPTANCE==='1')for(const kind of ['done','blocked','continuing','nudged'])migration.push({id:parked(normal,`Aged status ${kind}`,coordinator),kind});

// Candidate-written close metadata is additive: old code must leave these bytes intact.
// Keep resolvedAt recent so the previous release's unexempted 72-hour sweep cannot archive the fixture.
const quietClosed=parked(normal,'Upgrade quiet closed',coordinator);
const verifiedClosed=process.env.WPROJECTS_ACCEPTANCE_RETIREMENT==='1'?parked(normal,'Upgrade retained verification',coordinator):undefined;
// Only P4 members run: parked rows have no native environment until dispatch.
// Finish all warmup/readback before close metadata, audit or native queues freeze.
const p4Prepared=process.env.WPROJECTS_P4_ARCHIVE==='1'?(()=>{
 const ownerId=parked(normal,'P4 owner resolved retained',coordinator);
 const historyId=verifiedClosed??parked(normal,'P4 unresolved custody history',coordinator);
 return {ownerId,historyId,environmentIds:provisionP4Environments({cli,json},normal,[ownerId,quietClosed,historyId],parkedModel)};
})():undefined;
const closeMetadata={projectChild:true,coordinatorThreadId:coordinator,resolved:true,resolvedAt:Date.now(),resolvedBy:'tool',closeReason:'quiet',closedAt:Date.now()};
const closeDb=new DatabaseSync(`${data}/bb.db`);closeDb.exec('PRAGMA busy_timeout=5000');
closeDb.prepare("INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)").run(quietClosed,'wprojects',JSON.stringify(closeMetadata));closeDb.close();
const retirementHistory=verifiedClosed?await seedRetirementHistory({data,cli,json,project},normal,coordinator,verifiedClosed,waiting):undefined;
// Opt-in P4 transition fixture. Recent clocks keep the released old reader safe
// before candidate install; the separate lifecycle case forces the 72h boundary.
let p4Archive:any;
if(p4Prepared){
 const {ownerId,historyId,environmentIds}=p4Prepared;
 const ownerMetadata={projectChild:true,coordinatorThreadId:coordinator,resolved:true,resolvedAt:Date.now(),resolvedBy:'app'};
 const db=new DatabaseSync(`${data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
 try{db.prepare("INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)").run(ownerId,'wprojects',JSON.stringify(ownerMetadata));}finally{db.close();}
 const history=retirementHistory??await seedRetirementHistory({data,cli,json,project},normal,coordinator,historyId,waiting);
 p4Archive={projectId:normal,coordinatorId:coordinator,ownerId,ownerMetadata,pluginId:quietClosed,pluginMetadata:closeMetadata,history,
  environmentIds};
 assert(p4Archive.environmentIds.every((r:any)=>typeof r.environmentId==='string'),'Explicit P4 fixture environments required');
}
// Finish baseline activation after fixture filesystem writes (notably inbox
// creation), so derived ledgers such as the board's directory cache are settled.
cli(['plugin','reload','wprojects']);
writeFileSync(`${data}/aged.json`,JSON.stringify({p4Archive,retirementHistory,quietClosed,closeMetadata,historicalReference,completedTurn,migration,normal,changed,disabled,coordinator,replacement,disabledThread,unresolved,nested,completed,report,waiting,interaction,rootIds:{normal:[normalRoot],changed:[changedRoot],disabled:[disabledThread]},optionalRootIds:{normal:[],changed:[retiredCoordinator],disabled:[]},descendantIds:[quietClosed,...(verifiedClosed?[verifiedClosed]:[]),...(p4Archive?[p4Archive.ownerId,p4Archive.history.threadId]:[]),unresolved,nested,completed,waiting,...migration.map(t=>t.id)],stateNormal:state(normal),stateChanged:state(changed)},null,2));
console.log('PASS aged fixture: three projects, coordinator drift, nested children, resolution, report and pins');

writeFileSync(`${data}/aged-plugin-kv.json`,JSON.stringify(dumpPluginKv(data),null,2));
