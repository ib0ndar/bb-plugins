import {upgradeKv} from './upgrade-kv.ts';
import {BASELINE_LIMITS,BaselineOutOfTime,absorbedLines,admittedLines,labBaselinePorts,settleBaseline,settleDeadline,type BaselineRound} from './upgrade-baseline.ts';
import {statusUpgrade} from './status-upgrade.ts';
import {openUpgradeReport} from './upgrade-report.ts';
import {readUpgradeHealth} from './upgrade-health.ts';
import {sidebarThreadRows} from './upgrade-sidebar.ts';
import {groupRows} from './board-rows.ts';
import { upgradeLab } from './upgrade-lab.ts';
import {checkRetirementHistory} from './retirement-history.ts';
import {checkP4ArchiveUpgrade} from './p4-archive-upgrade.ts';
import { createReceipt, finishReceipt, finishBaselineReceipt, recordColdReloadNote } from './upgrade-receipt.ts';
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import {execFileSync} from 'node:child_process';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import {observation,needsYouObservation,sidebarMembership,sidebarBugReference,needsYouCount} from './upgrade-observations.ts';
const {data,cli,json,project}=upgradeLab();
const [phase,out,previous,candidate]=process.argv.slice(2);
if(!['before','after-install','after'].includes(phase!)||!out||!previous||!candidate)throw Error('Expected before|after-install|after output previous candidate');
mkdirSync(out,{recursive:true});
const fixture=JSON.parse(readFileSync(`${data}/aged.json`,'utf8'));
for(const id of [fixture.normal,fixture.changed,fixture.disabled])project(id);
if(fixture.retirementHistory)checkRetirementHistory({data,cli,json,project},fixture.retirementHistory);
if(fixture.retirementHistory&&phase!=='before'){
 const read=json(['wprojects','invoke','wprojects_sweep',JSON.stringify({section:'closedByPlugin'})],fixture.normal,fixture.coordinator);
 assert.equal(read.sections?.closedByPlugin?.rows.find((r:any)=>r.id===fixture.retirementHistory.threadId)?.kind,'verified','Candidate must validate the retained audit/binding fixture');
}
const receipt=createReceipt(previous,candidate,phase as 'before'|'after-install'|'after');
writeFileSync(`${out}/${phase}-receipt.json`,JSON.stringify(receipt,null,2));
const observe=async(name:string,fn:()=>unknown|Promise<unknown>)=>{try{await fn();observation(receipt,name,'pass');}catch(e){observation(receipt,name,'fail',String(e));}finally{writeFileSync(`${out}/${phase}-receipt.json`,JSON.stringify(receipt,null,2));}};
// Quiesce the live fixture before reload; a resumed coordinator must settle before observation.
async function settleCoordinators(stop=false,log=true) {
 for(const id of [fixture.coordinator,fixture.replacement]) {
  if(stop)cli(['thread','stop',id]);
  const deadline=Date.now()+120000;
  let status:string;
  do {
   status=json(['thread','show',id,'--json']).thread.status;
   if(!['active','starting','running','stopping'].includes(status))break;
   assert(Date.now()<deadline,`Coordinator ${id} did not settle: ${status}`);
   await new Promise(r=>setTimeout(r,1000));
  }while(true);
  // The replacement fixture has never run: native bb keeps it pending even with no queued prompt.
  if(status==='pending') {
   assert.equal(json(['thread','queue','list',id,'--json']).length,0,'Parked coordinator must have no queued messages');
   assert.equal(json(['thread','interactions','list',id,'--json']).length,0,'Parked coordinator must have no interactions');
  }else assert(['idle','error'].includes(status),`Unexpected coordinator status: ${status}`);
  if(log)console.log(`Coordinator ${id}: ${status}${stop?' (stopped before cold reload)':''}`);
 }
}
if(phase!=='before')await settleCoordinators();
// Observe and measure from the previous plugin's fixed point, so live fixture work never reads as a candidate write.
// Settled before the observations and again right before the KV snapshot, since observing can start live work.
// Every absorbed change is kept (baseline-fixed-point.json, baseline-absorbed.txt, the before receipt) and printed.
// Every cursor row a measured rule admitted is kept too (cursor-admitted.txt, cursorAdmitted in each receipt).
const baseline:Record<string,BaselineRound[]>={},absorbed:string[]=[],cursorAdmitted:string[]=[];
// accept.sh's deadline for this run (epoch s, after admission); without it (a manual run) only the round limits bound.
const runDeadline=Number(process.env.WPROJECTS_ACCEPT_DEADLINE)*1000||undefined;
async function settleFixedPoint(label:string){
 let outOfTime:unknown;
 try{baseline[label]=await settleBaseline(labBaselinePorts(data,project,()=>cli(['plugin','reload','wprojects']),()=>settleCoordinators(false,false)),{...BASELINE_LIMITS,deadline:settleDeadline(runDeadline,Date.now(),label)});}
 catch(error){baseline[label]=(error as any)?.rounds??[];if(error instanceof BaselineOutOfTime)outOfTime=error;throw error;}
 finally{
  absorbed.splice(0,absorbed.length,...Object.entries(baseline).flatMap(([name,rounds])=>absorbedLines(name,rounds)));
  const admitted=admittedLines(label,baseline[label]??[]);cursorAdmitted.push(...admitted);
  writeFileSync(`${out}/baseline-fixed-point.json`,JSON.stringify(baseline,null,2));writeFileSync(`${out}/baseline-absorbed.txt`,absorbed.map(line=>line+'\n').join(''));
  appendFileSync(`${out}/cursor-admitted.txt`,admitted.map(line=>line+'\n').join(''));
  // Out of the run's time is not the candidate's defect: exit 75, which accept.sh records as an infra failure.
  if(outOfTime){console.error(outOfTime);process.exit(75);}
 }
 console.log(`PASS previous plugin fixed point (${label}) after ${baseline[label]!.length} reload(s); absorbed ${absorbedLines(label,baseline[label]!).length} change(s)`);
}
if(phase==='before')await settleFixedPoint('start');
// The current header uses the project attention aggregate, which also includes errored children.
const attentionCount=(project:string)=>{const count=json(['wprojects','state',project,'--json']).state?.attentionCount;assert(Number.isInteger(count)&&count>=0,'Project attention count unavailable');return count;};
const snapshot:any={needsYou:{},fixtureIdentities:{rootIds:fixture.rootIds,optionalRootIds:fixture.optionalRootIds,coordinators:[fixture.coordinator,fixture.replacement],descendantIds:fixture.descendantIds}};
for(const [kind,id,expected] of [['normal',fixture.normal,fixture.coordinator],['changed',fixture.changed,fixture.replacement]]) {
 await observe(`state-${kind}`,()=>{const state=json(['wprojects','state',id,'--json']);snapshot[kind]=state;const threads=json(['thread','list','--project',id,'--json']);assert(threads.every((t:any)=>typeof t.hasPendingInteraction==='boolean'),'Pending interaction flags unavailable');snapshot.needsYou[kind]=threads.filter((t:any)=>t.hasPendingInteraction).length;assert.equal(state.coordinatorStatus,'ready');assert.equal(state.config.coordinatorThreadId,expected);});
}
const pending=json(['thread','interactions','list',fixture.waiting,'--json']);
const waitingChild=json(['thread','show',fixture.waiting,'--json']).thread;
if(phase!=='before') {
 const suffix=phase==='after'?'after':'after-install';
 writeFileSync(`${out}/pending-${suffix}.json`,JSON.stringify(pending,null,2));
 writeFileSync(`${out}/waiting-child-${suffix}.json`,JSON.stringify({id:waitingChild.id,status:waitingChild.status},null,2));
}
let coldLoss=false;
if(phase==='after'&&pending.length===0&&waitingChild.status==='error') {
 const installed=JSON.parse(readFileSync(`${out}/after-install-receipt.json`,'utf8'));
 const before=JSON.parse(readFileSync(`${out}/before-state.json`,'utf8'));
 const evidence={pending,childStatus:waitingChild.status,beforeNeedsYou:before.needsYou,afterNeedsYou:snapshot.needsYou};
 for(const name of ['waiting-input','needs-you'])recordColdReloadNote(receipt,name,installed,evidence);
 coldLoss=true;
}
if(!coldLoss) await observe('waiting-input',()=>{
 const question=pending.find((r:any)=>r.status==='pending'&&r.payload?.kind==='user_question');
 assert(question,'Waiting child must retain a real pending question');
 assert.deepEqual(question.payload.questions.map((q:any)=>q.prompt),fixture.interaction.payload.questions.map((q:any)=>q.prompt));
 snapshot.pendingQuestion={beforeId:fixture.interaction.id,observedId:question.id};
 assert(snapshot.needsYou.normal>=1,'Waiting child must count as Needs you');
});
await observe('thread-pin',()=>assert(json(['thread','show',fixture.unresolved,'--json']).thread.pinnedAt));
await observe('reports',()=>{const report=json(['wprojects','invoke','wprojects_report',JSON.stringify({threadId:fixture.completed})],fixture.normal,fixture.coordinator);assert.equal(report.text,fixture.report.text);assert.equal(report.metadata.resolved,true);snapshot.report=report;});
if(phase!=='before'&&fixture.quietClosed) {
 const closed=json(['wprojects','invoke','wprojects_report',JSON.stringify({threadId:fixture.quietClosed})],fixture.normal,fixture.coordinator);
 assert.equal(closed.metadata.closeReason,'quiet','Candidate must parse the preserved close reason');
 assert.equal(closed.metadata.closedAt,fixture.closeMetadata.closedAt,'Candidate must preserve the close timestamp');
 assert.equal(json(['thread','show',fixture.quietClosed,'--json']).thread.archivedAt,null,'Closed fixture must stay unarchived');
}
// bb 0.49 lists plugin header actions under Thread actions until a person pins one (a host preference);
// only the pinned Tasks button carries the plugin's visibility and counts, so pin it before observing.
/** Evidence only: whether the host menu offers a Tasks entry the plugin did not render (host drift, not a check). */
async function reportHostMenuEntry(page:import('playwright').Page,threadHeader:import('playwright').Locator,id:string){
 const actions=threadHeader.getByRole('button',{name:'Thread actions',exact:true});
 if(!await actions.isVisible())return;
 await actions.click();const item=page.getByRole('menuitem',{name:/^Tasks/}).first();
 const listed=await item.waitFor({timeout:3000}).then(()=>true,()=>false);await page.keyboard.press('Escape');
 console.log(`Host Thread actions menu on disabled ${id}: ${listed?'lists':'does not list'} a Tasks entry`);
}
/** Opens the Task Board: the previous plugin's Tasks button, else the "your turn" mark, else the right panel's tab. */
async function openBoard(page:import('playwright').Page,threadHeader:import('playwright').Locator){
 const tasks=page.getByRole('button',{name:/^Tasks(?:(?:,| ·) .+)?$/}).first();
 if(await tasks.isVisible()){await tasks.click();return;}
 const mark=page.locator('.wp-your-turn').first();
 if(await mark.isVisible()){await mark.click();return;}
 const show=page.getByRole('button',{name:/^Show right panel/});if(await show.isVisible())await show.click();
 await page.getByRole('button',{name:'Show task board panel'}).click();
}
async function pinTasks(page:import('playwright').Page,threadHeader:import('playwright').Locator) {
 const actions=threadHeader.getByRole('button',{name:'Thread actions',exact:true});
 await actions.waitFor({state:'visible'});await actions.click();
 const pin=page.getByLabel(/^Pin to header: Tasks/).first();
 if(await pin.waitFor({timeout:3000}).then(()=>true,()=>false))await pin.click();
 await page.keyboard.press('Escape');
}
const browser=await chromium.launch({headless:true});
let screenshots=0;
try {
 for(const [size,width,height] of [['desktop',1680,1000],['phone',390,844]] as const)for(const theme of ['light','dark'] as const) {
  const context=await browser.newContext({viewport:{width,height},colorScheme:theme,reducedMotion:'reduce'});
  const page=await context.newPage();page.setDefaultTimeout(15000);
  try {
   await page.goto(process.env.BB_SERVER_URL!);await page.waitForTimeout(1500);
   const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible()){await skip.click();await skip.waitFor({state:'hidden'});}
   for(const [kind,id,thread] of [['normal',fixture.normal,fixture.coordinator],['changed',fixture.changed,fixture.replacement],['disabled',fixture.disabled,fixture.disabledThread]]) {
    await page.goto(`${process.env.BB_SERVER_URL}/projects/${id}/threads/${thread}`,{waitUntil:'domcontentloaded'});await page.waitForTimeout(1000);
    const threadHeader=page.locator('header:has([data-thread-header-workflow-actions])');
    if(kind==='normal')await pinTasks(page,threadHeader);
    await observe(`threads-${kind}`,async()=>{
     await threadHeader.getByRole('button',{name:'Thread actions',exact:true}).waitFor({state:'visible'});
     // Simplify item 1: the top bar's one project control is "your turn N", shown only when N > 0 and hidden while
     // the Task Board tab shows. Close the panel so the mark can show, then hold its N to the board's own rows.
     // The previous plugin (the "before" phase) still pins a Tasks button: observe it as it was.
     const tasks=page.getByRole('button',{name:/^Tasks(?:(?:,| ·) .+)?$/}).first();
     if(kind!=='disabled')await Promise.race([tasks.waitFor({timeout:5000}),page.locator('.wp-your-turn').first().waitFor({timeout:5000})]).catch(()=>{});
     if(kind!=='disabled'&&await tasks.isVisible()){
       // The disabled check below reads the plugin's own class; prove the class still marks the pinned button, so a
       // rename cannot make that check pass vacuously.
       if(kind==='normal'&&size==='desktop')assert.ok(await page.locator('.wp-threads-header').first().isVisible(),`Pinned Tasks button .wp-threads-header on ${id}, ${theme}`);
       let visible=await tasks.isVisible();
       // bb 0.49 lists every plugin header action in the host's Thread actions menu, for every project; on a disabled
       // project only the plugin's own button can say whether Tasks is offered, so the host menu is not consulted there.
       if(kind==='disabled'){visible=await page.locator('.wp-threads-header').first().isVisible();await reportHostMenuEntry(page,threadHeader,id);}
       else if(!visible){const actions=threadHeader.getByRole('button',{name:'Thread actions',exact:true});if(await actions.isVisible()){await actions.click();const item=page.getByRole('menuitem',{name:/^Tasks/});try{await item.waitFor({timeout:3000});}catch{}visible=await item.isVisible();await page.keyboard.press('Escape');}}
       if(visible&&kind!=='disabled'&&size==='desktop'){const count=attentionCount(id);const label=(await tasks.getAttribute('aria-label'))?.trim()??'';const needs=label.match(/(\d+) needs? you/);assert.ok(label.startsWith('Tasks'),`Threads label on ${id}: ${label}`);assert.equal(needs?Number(needs[1]):0,count,`Threads needs-you count on ${id}: ${label}`);}
       assert.equal(visible,kind!=='disabled',`Threads visibility on ${id}, ${size}, ${theme}`);
      return;
     }
     const hide=page.getByRole('button',{name:/^Hide right panel/});if(await hide.isVisible())await hide.click();
     const mark=page.locator('.wp-your-turn').first();
     if(kind!=='disabled')await mark.waitFor({timeout:5000}).catch(()=>{});
     const label=await mark.isVisible()?(await mark.getAttribute('aria-label'))??'':'';
     const marked=Number(label.match(/^Your turn: (\d+)\./)?.[1]??0);
     if(kind==='disabled'){
       assert.equal(await page.locator('.wp-threads-header').first().isVisible(),false,`Threads visibility on ${id}, ${size}, ${theme}`);
       await reportHostMenuEntry(page,threadHeader,id);
     } else if(size==='desktop'){
       await openBoard(page,threadHeader);
       await page.locator('[data-testid^="group-"],[data-testid="overview-empty"]').first().waitFor();
       const rows=await groupRows(page.locator('[data-testid="group-Your turn"]').first());
       assert.equal(marked,rows,`Your turn mark on ${id}, ${theme}: "${label}" vs ${rows} Your turn row(s)`);
       assert.equal(await mark.isVisible(),false,`Your turn mark hides while the Task Board shows on ${id}, ${theme}`);
     }
    });
    if(kind!=='disabled'&&size==='desktop'&&theme==='light') {
      let shown:number|undefined,locatorError:unknown;
      try {
        await openBoard(page,threadHeader);
        // The 7c0d4f84 board names the group needsYou; the redesigned board names it "Your turn".
        const group=page.locator('[data-testid="group-needsYou"],[data-testid="group-taskNeedsYou"],[data-testid="group-Your turn"]').first();
        await page.locator('[data-testid^="group-"],[data-testid="overview-empty"]').first().waitFor();
        shown=0;
        if(await group.count()){
          const badge=group.getByTestId('group-count');
          const headingCount=group.locator('[data-group-heading] > span').first();
          // The board from 2026-12-06 shows no group count (owner): its Your turn rows are the count.
          if(!await badge.count()&&await group.getAttribute('data-testid')==='group-Your turn')shown=await groupRows(group);
          else {
            const count=await badge.count()?badge:await headingCount.count()?headingCount:group.locator('h3 button > span').first();
            // CSS uppercases rendered innerText; parse the canonical DOM label.
            shown=needsYouCount((await count.textContent())??'');
          }
        }
      } catch(e) {locatorError=e;}
      // The panel counts every Needs you direction (pending question, failed after retry, loop cap), so compare with the server aggregate; `snapshot.needsYou` stays the pending-interaction count for the cross-phase comparison.
      needsYouObservation(receipt,shown,locatorError===undefined?attentionCount(id):0,locatorError,snapshot.needsYou[kind]);
    }
    if(kind==='normal')await observe('reports',async()=>{
      let report;
      try {
        report=await openUpgradeReport(page,`${out}/${phase}-report-${size}-${theme}.jsonl`);
        assert.equal((await report.locator('pre').innerText()).trim(),fixture.report.text.trim());
      } finally {
        // Capture a failed feature state too; baseline failures must not erase evidence.
        await page.screenshot({path:`${out}/${phase}-report-${size}-${theme}.png`,animations:'disabled'});screenshots++;
        if(report)await report.getByRole('button',{name:'Close',exact:true}).click();
      }
    });
    if(kind==='normal') {
     if(size==='desktop'&&theme==='light') {
    await observe('sidebar-projects',async()=>{for(const name of ['E2E','States'])assert(await page.locator('.wp-project-row .wp-row-main').filter({hasText:name}).isVisible(),name);assert.equal(await page.locator('.wp-project-row .wp-row-main').filter({hasText:'Upgrade disabled'}).count(),0,'Non-enabled P3 must be absent');});
    await observe('project-pin',async()=>assert(await page.locator('.wp-pinned .wp-project-row').filter({has:page.getByRole('button',{name:'E2E',exact:false})}).isVisible()));
    await observe('sidebar-chats',async()=>{const label=page.getByRole('button',{name:/^Chats/}).or(page.getByRole('heading',{name:/^Chats/})).first();
      const chats=page.locator('section.wp-roots').filter({has:label});
      await label.waitFor();
      const actual=await sidebarThreadRows(page,/^Chats/,`${out}/${phase}-sidebar-chats.jsonl`);
      snapshot.sidebarRows=actual;
      const roots=fixture.rootIds as Record<string,string[]>;
      const optional=fixture.optionalRootIds as Record<string,string[]>;
      const foreign=Object.keys(roots).filter(key=>key!==kind).flatMap(key=>[...roots[key]!,...optional[key]!]);
      const known=sidebarMembership(actual.map(r=>r.id),roots[kind]!,foreign,fixture.descendantIds,optional[kind]!,[fixture.coordinator,fixture.replacement]);
      snapshot.sidebarRows=actual;
      snapshot.knownBugs=[...(snapshot.knownBugs??[]),...known];
      // Plain chats nest in the Chats group since 7c9584b; the separate group exists only in older builds.
      const hasOther=await page.getByRole('button',{name:/^Other threads/}).or(page.getByRole('heading',{name:/^Other threads/})).count()>0;
      const other=hasOther?await sidebarThreadRows(page,/^Other threads/,`${out}/${phase}-sidebar-other.jsonl`):[];
      assert(other.every(r=>fixture.descendantIds.includes(r.id)),'Unknown OTHER THREADS thread ids');
      snapshot.otherRows=other;
      if(other.length)snapshot.knownBugs.push({status:'known-bug',reference:sidebarBugReference,detail:`OTHER THREADS exposes ${other.length} descendants by id`});});
   }
    }
    await page.screenshot({path:`${out}/${phase}-${kind}-${size}-${theme}.png`,animations:'disabled'});screenshots++;
   }

  } finally {await context.close();}
 }
} finally {await browser.close();}
await observe('screenshots',()=>assert.equal(screenshots,16));
await observe('needs-you',()=>{
 assert.equal(Object.keys(snapshot.needsYou).length,2,'Needs you groups must be observed');
 if(phase!=='before'&&!coldLoss)assert.deepEqual(snapshot.needsYou,JSON.parse(readFileSync(`${out}/before-state.json`,'utf8')).needsYou);

});
try {
 const start=Date.parse(readFileSync(`${out}/${phase==='before'?'upgrade':phase}-start.txt`,'utf8').trim());
 const health=readUpgradeHealth(data,start);
 writeFileSync(`${out}/${phase}-logs.json`,JSON.stringify(health,null,2));
 observation(receipt,'handler-errors',health.status,health.detail);
} catch(e) {observation(receipt,'handler-errors','missing',String(e));}
writeFileSync(`${out}/${phase}-state.json`,JSON.stringify(snapshot,null,2));
const writeReceipt=()=>writeFileSync(`${out}/${phase}-receipt.json`,JSON.stringify({...receipt,knownBugs:snapshot.knownBugs??[],...(phase==='before'?{baselineAbsorbed:absorbed}:{}),cursorAdmitted},null,2));
writeReceipt();
console.log(JSON.stringify(receipt,null,2));
if(phase==='before'?!finishBaselineReceipt(receipt):!finishReceipt(receipt))process.exitCode=1;

if(!process.exitCode)try{statusUpgrade(phase!,out!);}catch(error){console.error('Task-status upgrade gate failed:',error);process.exitCode=1;}

if(!process.exitCode&&phase==='after-install'){await settleCoordinators(true);console.log('PASS coordinators stopped before cold reload');}

if(phase==='before'&&!process.exitCode)try{await settleFixedPoint('snapshot');writeReceipt();}catch(error){console.error(error);writeReceipt();process.exitCode=1;}
try{cursorAdmitted.push(...upgradeKv(data,out!,phase!));writeReceipt();console.log('PASS direction-queue KV comparison');}catch(error){console.error(error);process.exitCode=1;}
if(fixture.p4Archive)try{await checkP4ArchiveUpgrade({data,cli,json,project},fixture,phase!,out!);console.log('PASS P4 retained custody and read-only discovery');}catch(error){console.error('P4 archive transition check failed:',error);process.exitCode=1;}

// Opt-in acceptance-retirement class gate. Baseline/candidate captures precede any
// lifecycle mutation; the two live scenarios run only after strict upgrade checks.
if(!process.exitCode&&fixture.retirementHistory&&phase!=='after-install')try{
 execFileSync(process.execPath,['--experimental-strip-types',`${import.meta.dirname}/retirement-capture.mjs`,phase!,`${out}/retirement-screens`],{stdio:'inherit',timeout:180000});
 if(phase==='after')execFileSync(process.execPath,['--experimental-strip-types',`${import.meta.dirname}/verified-close-live.ts`,`${out}/verified-close`,previous!,candidate!],{stdio:'inherit',timeout:30*60000});
}catch(error){console.error('Acceptance retirement class gate failed:',error);process.exitCode=1;}
