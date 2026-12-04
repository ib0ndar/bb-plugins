// Real composer + public API + independent isolated DB observations only.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {observeTimelineReads} from '../timeline-reads.mjs';
import {revealQueueRow} from '../browser.mjs';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {mount,compose,until,delay,selectors,refreshReads} from './pending-send-driver.mjs';
import {observeContinuity,finishContinuity,assertContinuous} from './pending-send-proof.mjs';
import {custodyTrace,assertRetiredOnce,journalPreflight,retainJournalEvidence} from './pending-send-custody.mjs';
import {accepted,durable,nativeProof,failedReconcile,executionOrder,hiddenCoverage,heldBudget} from './pending-send-intake-contract.mjs';
const surfaces=new WeakMap();
function continuous(fixture,owner,trace){const result=assertContinuous(trace),hidden=hiddenCoverage(result);if(!hidden.observed)fixture.evidence.missing.push(owner+': actual hidden interval/mutation coverage not observed');return {...result,hidden};}
const input=text=>[{type:'text',text,mentions:[]}];
const endpoint=thread=>`/api/v1/threads/${thread}/send-admission`;
const matches=(request,thread,marker)=>request.method()==='POST'&&new URL(request.url()).pathname===endpoint(thread)&&JSON.stringify(request.postDataJSON().input).includes(marker);
export const intakeRow=(fixture,thread,id)=>fixture.db.prepare('SELECT * FROM thread_send_intakes WHERE thread_id=? AND id=?').get(thread,id);
async function capability(page){
 const response=await page.request.get(process.env.BB_SERVER_URL+'/api/v1/capabilities/pending-send-intake');
 assert(response.ok());const value=await response.json();assert.equal(value.pendingSendIntake?.version,1);return value;
}
export async function sendUI(page,fixture,root,thread,marker,{mention=false,observer='__pendingProof',budget}={}){
 const editor=await compose(root,marker,mention,budget);assert(await editor.isEditable(),'Composer blocked by another send');
 await observeContinuity(page,{rootSelector:rootSelector(root),itemSelector:selectors.items,marker,key:observer});
 const responsePromise=page.waitForResponse(r=>matches(r.request(),thread,marker),{timeout:Math.min(5000,budget?.remaining()??5000)});responsePromise.catch(()=>{});
 const started=performance.now();await editor.press('Enter',{timeout:budget?.remaining()??5000});const response=await responsePromise;budget?.remaining();
 assert(response.ok(),`Admission HTTP ${response.status()}`);const body=await response.json(),request=response.request().postDataJSON();
 assert.equal(request.admissionVersion,1);assert.match(request.clientSubmissionId,/^[a-f0-9-]{36}$/i);
 const admission=accepted(body,request.clientSubmissionId),latencyMs=performance.now()-started;assert(latencyMs<=5000,'Durable ack exceeded 5s');
 assert.equal(fixture.db.prepare('SELECT count(*) AS n FROM thread_send_intakes WHERE thread_id=? AND client_submission_id=?').get(thread,request.clientSubmissionId).n,1,'Exactly one durable intake per UI UUID');
 const stored=durable(intakeRow(fixture,thread,admission.id),admission,thread,request.clientSubmissionId,marker,{db:fixture.db,request});
 return {...admission,thread,marker,request,body,latencyMs,stored,observer};
}
// A locator cannot be serialized into the page; derive the actual selected surface.
function rootSelector(root){return surfaces.get(root)==='embedded'?selectors.embedded:selectors.native;}
async function surfaceRoot(page,fixture,thread,surface){const root=await mount(page,fixture,thread,surface);surfaces.set(root,surface);return root;}
async function snapshot(page,fixture,receipt){return fixture.api(page,receipt.thread,'queue-snapshot','POST',{knownAdmittedQueueIds:[],intake:{version:1,afterOrder:0,knownIntakeIds:[receipt.id]}});}
export async function canonical(page,fixture,root,receipt){
 let last;
 const proof=await until(async()=>{
  last=await snapshot(page,fixture,receipt);
  const row=last.intake?.terminal.find(row=>row.id===receipt.id);
  if(row?.state!=='transferred'||last.coverage!=='complete'||last.nativeCoverage!=='complete'||last.intake.coverage!=='complete')return false;
  // Partial/terminal-only packets cannot pass; require actual proof in this packet.
  if(row.handoff?.kind==='queue'&&!last.rows.some(q=>q.id===row.handoff.id)&&!last.placements.some(p=>p.queueId===row.handoff.id&&p.state==='requested'))return false;
  if(row.handoff?.kind!=='queue'&&!last.intake.nativeEvidence?.some(p=>p.intakeId===row.id&&p.revision===row.revision&&p.id===row.handoff?.id))return false;
  return nativeProof(last,receipt,fixture.db);
 },'same-packet canonical handoff '+receipt.id,30000);
 if(proof.kind==='queue')await revealQueueRow(page,root,proof.row.id,{timeout:5000});
 else{
  const timeline=await fixture.api(page,receipt.thread,'timeline');
  const find=rows=>{for(const row of rows){if(row.clientSubmissionIds?.includes(receipt.clientSubmissionId))return row;const nested=find(row.rows??row.children??[]);if(nested)return nested;}};
  const row=find(timeline.rows??[]);assert(row,'Canonical timeline source identity missing');await root.locator('[data-timeline-row-id="'+row.id+'"]').waitFor();
 }
 return {snapshot:last,proof};
}
async function saved(root,page,receipt,budget){
 const controls=root.locator(selectors.items).filter({hasText:receipt.marker}).locator('[data-pending-send-id]').last();await controls.waitFor({timeout:budget?.remaining()??5000});
 assert((await controls.innerText()).includes('Saved'),'accepted must present Saved before native handoff');
 const entryId=await controls.getAttribute('data-pending-send-id');assert(entryId,'Overlay entry id absent');
 const entry=await until(()=>page.evaluate(({entryId,submission,intakeId})=>Object.entries(sessionStorage).filter(([key])=>key.startsWith('bb-pending-send/')).flatMap(([,raw])=>JSON.parse(raw).entries??[]).find(e=>e.id===entryId&&e.submissionIds.includes(submission)&&e.intake?.id===intakeId),{entryId,submission:receipt.clientSubmissionId,intakeId:receipt.id}),'Exact overlay-entry / submission / intake journal join',budget?.remaining()??15000);
 return {controls,entryId,entry};
}
async function postAction(page,fixture,receipt,kind,expectedCode){
 const row=intakeRow(fixture,receipt.thread,receipt.id),before={...row};
 const response=await page.request.post(`${process.env.BB_SERVER_URL}/api/v1/threads/${receipt.thread}/send-intakes/action`,{data:{id:receipt.id,revision:row.revision,action:{kind}},...(fixture.lab.heldBudget?{timeout:fixture.lab.heldBudget.remaining()}:{} )});
 assert.equal(response.status(),409);const body=await response.json();assert.equal(body.code,expectedCode);
 const after=intakeRow(fixture,receipt.thread,receipt.id);
 assert.equal(after.current_envelope,before.current_envelope,'409 lost content');assert.equal(after.revision,before.revision,'409 mutated custody');
 return {kind,before,body,after};
}
async function unrelatedRefresh(page,fixture,root,thread,pushes,budget){
 const trace=observeTimelineReads(page,thread),startedAt=Date.now();const step=fn=>budget.step(page,fn),wait=(fn,label)=>until(fn,label,Math.min(4000,budget.remaining()));
 let forceFull=true;const pattern=`**/api/v1/threads/${thread}/timeline*`;
 const force=async route=>{if(forceFull){forceFull=false;const url=new URL(route.request().url());url.searchParams.delete('afterTag');await route.continue({url:url.href});}else await route.continue();};await page.route(pattern,force);
 try{
  const independent=await step(()=>refreshReads(page,fixture,thread));
  const queued=await fixture.api(page,thread,'queued-messages','POST',{input:input('pending-proof-unrelated-'+randomUUID())});
  await revealQueueRow(page,root,queued.id,{timeout:Math.min(4000,budget.remaining())});
  const focus=await page.context().newPage();await focus.goto(process.env.BB_SERVER_URL,{timeout:budget.remaining()});await focus.bringToFront();await page.bringToFront();await focus.close();
  await wait(()=>trace.reads.some(r=>r.kind==='full'),'Actual UI full refresh while preparation held');
  await fixture.api(page,thread,'queued-messages/'+queued.id,'PATCH',{expectedUpdatedAt:queued.updatedAt,input:input('pending-proof-unrelated-edited-'+randomUUID())});
  const patchCompletedAt=trace.mark();
  const focus2=await page.context().newPage();await focus2.goto(process.env.BB_SERVER_URL,{timeout:budget.remaining()});await focus2.bringToFront();await page.bringToFront();await focus2.close();
  const second=await wait(()=>trace.after(patchCompletedAt),'Second actual UI refresh started after PATCH completion while preparation held');
  await wait(()=>pushes.some(p=>p.at>=startedAt&&p.payload.includes(thread)),'Actual thread push received by UI socket');
  assert.equal(trace.errors.length,0);return {independent,uiReads:trace.reads,secondRefresh:{patchCompletedAt,...second},actualUiQueueId:queued.id,pushes:pushes.filter(p=>p.at>=startedAt)};
 }finally{trace.stop();await page.unroute(pattern,force);}
}
export async function admissionScenario(context,fixture,surface,otherSurface=surface){
 let a,b,barrier,journal,otherJournal;const pushes=[],checks={surface,otherSurface};
 try{
  checks.setup='page-A';a=await context.newPage();checks.setup='page-B';b=await context.newPage();
  checks.setup='parked-A';const thread=checks.thread=fixture.parked('Intake A '+surface);
  checks.setup='parked-B';const otherThread=checks.otherThread=fixture.parked('Intake B '+surface);
  a.on('websocket',ws=>ws.on('framereceived',frame=>pushes.push({at:Date.now(),payload:String(frame.payload)})));
  checks.setup='mount';
  const root=await surfaceRoot(a,fixture,thread,surface),otherRoot=await surfaceRoot(b,fixture,otherThread,otherSurface);
  journal=await custodyTrace(a,'pending-proof-A1-');otherJournal=await custodyTrace(b,'pending-proof-B-');
  checks.journalPreflight={A:await journalPreflight(a,fixture.lab.data),B:await journalPreflight(b,fixture.lab.data)};
  checks.capability=await capability(a);await a.bringToFront();barrier=fixture.arm();
  const first=await sendUI(a,fixture,root,thread,'pending-proof-A1-'+randomUUID(),{mention:true});checks.first=first;
  await until(barrier.entered,'A1 actual sealed mention barrier');const heldAt=barrier.receipt().at,budget=heldBudget(heldAt);fixture.lab.heldBudget=budget;const step=fn=>budget.step(a,fn);
  const held=intakeRow(fixture,thread,first.id);assert.equal(held.state,'preparing');assert(held.sealed_at);assert.equal(held.native_handoff,null);
  const presentation=await saved(root,a,first,budget);checks.overlayEntry={id:presentation.entryId,journal:presentation.entry};
  checks.postSeal=await step(()=>postAction(a,fixture,first,'cancel','intake_conflict'));
  const second=await sendUI(a,fixture,root,thread,'pending-proof-A2-'+randomUUID(),{observer:'__pendingProofSecond',budget});checks.second=second;
  const secondSaved=await saved(root,a,second,budget);
  for(const name of ['Send now','Reorder'])assert(await secondSaved.controls.getByRole('button',{name,exact:true}).isDisabled());
  checks.notReady=[];for(const kind of ['send-now','reorder'])checks.notReady.push(await step(()=>postAction(a,fixture,second,kind,'intake_not_ready')));
  await budget.step(b,()=>b.bringToFront());checks.other=await sendUI(b,fixture,otherRoot,otherThread,'pending-proof-B-'+randomUUID(),{budget});
  await step(()=>a.bringToFront());checks.refresh=await unrelatedRefresh(a,fixture,root,thread,pushes,budget);
  assert.equal(intakeRow(fixture,thread,first.id).native_handoff,null,'A1 native handoff before resolver release');
  assert.equal(intakeRow(fixture,thread,second.id).native_handoff,null,'Same-thread A2 overtook A1');
  assert(first.stored.intake_order<second.stored.intake_order,'A1<A2 intake order');
  budget.remaining();
  checks.beforeReleaseAt=Date.now();barrier.release();delete fixture.lab.heldBudget;a.setDefaultTimeout(5000);a.setDefaultNavigationTimeout(5000);b.setDefaultTimeout(5000);b.setDefaultNavigationTimeout(5000);
  checks.firstCanonical=await canonical(a,fixture,root,first);checks.secondCanonical=await canonical(a,fixture,root,second);
  // Universal order is within thread A only. B has no cross-thread order claim.
  checks.nativeExecution=executionOrder(fixture.db.prepare("SELECT id,sequence,type,data FROM events WHERE thread_id=? AND type='client/turn/requested' ORDER BY sequence").all(thread),first.clientSubmissionId,second.clientSubmissionId);
  if(checks.nativeExecution.status==='MISSING')fixture.evidence.missing.push('A1/A2 native execution order missing: '+checks.nativeExecution.reason);
  fixture.evidence.missing.push('B execution before A1 release not checked; durable admission alone does not prove execution.');
  await b.bringToFront();checks.otherCanonical=await canonical(b,fixture,otherRoot,checks.other);await delay(100);await b.screenshot({path:join(fixture.out,'02-embedded-independent.png')});
  checks.otherTrace=await finishContinuity(b);checks.otherContinuity=continuous(fixture,'B',checks.otherTrace);await a.bringToFront();
  await until(()=>journal.count()===0,'A1 journal retirement after canonical native handoff');
  await delay(100);checks.firstTrace=await finishContinuity(a);checks.secondTrace=await finishContinuity(a,'__pendingProofSecond');
  checks.continuity={first:continuous(fixture,'A1',checks.firstTrace),second:continuous(fixture,'A2',checks.secondTrace)};
  checks.custody=await journal.finish();assertRetiredOnce(checks.custody,first.clientSubmissionId);await a.screenshot({path:join(fixture.out,'03-native-canonical.png')});
  fixture.note(surface+' early durable A1/A2/B and Saved handoff; execution order separately classified',checks);
 }catch(error){checks.failureEvidence={code:error.code,message:error.message,journal:error.journalEvidence,custody:error.custodyEvidence};if(fixture.lab.heldBudget){try{fixture.lab.heldBudget.remaining();}catch(exhausted){error=exhausted;}}if(error.code==='CONTROLLED_FIXTURE_BUDGET_EXHAUSTED')checks.fixtureFailure={code:error.code,productVerdict:'NOT_ESTABLISHED'};throw error;}finally{
  delete fixture.lab.heldBudget;let releaseError;try{barrier?.release();}catch(error){releaseError=error;checks.releaseError=String(error);}
  try{checks.journalEvidence={A:await retainJournalEvidence(a,journal),B:await retainJournalEvidence(b,otherJournal)};writeFileSync(join(fixture.out,surface+'-admission.json'),JSON.stringify(checks,null,2));}
  finally{try{await a?.close();}finally{await b?.close();}}
  if(releaseError)throw releaseError;
 }
}
