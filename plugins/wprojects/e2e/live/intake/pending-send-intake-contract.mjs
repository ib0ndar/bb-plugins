// Independent public-contract assertions; no product imports or state helpers.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
export const CORE_SHA='69ff0d1432a66c4b7ca6e660ccff0350acc8df3f';
export function accepted(body,submission){
 assert.equal(body.ok,true);assert.equal(body.delivery,'accepted');assert.equal(body.admissionVersion,1);
 assert.equal(body.admission.clientSubmissionId,submission);assert.equal(body.admission.state,'pending');
 assert(body.admission.id);assert(Number.isInteger(body.admission.revision)&&body.admission.revision>0);
 return body.admission;
}
function canonicalJson(value){
 if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
 if(value!==null&&typeof value==='object')return '{'+Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
 return JSON.stringify(value);
}
function compactedDurable(row,thread,submission,marker,{db,request}={}){
 assert.equal(row.original_envelope,null);assert.equal(row.state,'transferred','NULL envelope requires proven transfer');
 assert(db&&request,'Compacted intake needs independent DB and captured request');
 assert.equal(request.clientSubmissionId,submission);assert(JSON.stringify(request.input).includes(marker));
 const {admissionVersion,...payload}=request;assert.equal(admissionVersion,1);
 const envelope=canonicalJson({...payload,clientSubmissionId:submission.toLowerCase()});
 assert.equal(createHash('sha256').update(envelope).digest('hex'),row.original_fingerprint,'Original request fingerprint changed');
 assert(row.native_handoff&&row.native_receipt,'Compacted intake needs committed native handoff and receipt');
 const handoff=JSON.parse(row.native_handoff),receipt=JSON.parse(row.native_receipt);
 assert.equal(receipt.ok,true);assert(receipt.submissionIds?.includes(submission));assert(handoff.id);
 if(handoff.kind==='queue'){
  assert.equal(handoff.id,row.id);assert.equal(receipt.delivery,'queued');assert.equal(receipt.queuedMessage?.id,handoff.id);
  const queued=db.prepare('SELECT thread_id,content FROM queued_thread_messages WHERE id=? AND thread_id=?').get(handoff.id,thread);
  assert(queued,'Independent native queue missing');assert.deepEqual(JSON.parse(queued.content),request.input,'Native queue lost original input');return;
 }
 assert(['request','startup'].includes(handoff.kind),'Unsupported compacted handoff');assert.equal(receipt.delivery,'sent');
 const events=db.prepare("SELECT sequence,data FROM events WHERE thread_id=? AND type='client/turn/requested' AND json_extract(data,'$.requestId')=?").all(thread,handoff.id);
 assert.equal(events.length,1,'Expected exactly one independently stored native request');
 const event=events[0],data=JSON.parse(event.data);assert(Number.isInteger(event.sequence)&&event.sequence>0);
 assert(data.clientSubmissions?.some(member=>member.id===submission),'Native request missing submission');
 assert.equal(data.target?.kind==='thread-start',handoff.kind==='startup','Native target disagrees with handoff');
 if(handoff.kind==='request')assert.equal(handoff.sequence,event.sequence);
 if(receipt.requested){assert.equal(receipt.requested.requestId,handoff.id);assert.equal(receipt.requested.sequence,event.sequence);}
 assert.deepEqual(data.input,request.input,'Native request lost original input');
}
export function durable(row,admission,thread,submission,marker,evidence){
 assert(row,'Accepted without durable intake');assert.equal(row.id,admission.id);
 assert.equal(row.thread_id,thread);assert.equal(row.client_submission_id,submission);
 assert(row.revision>=admission.revision);
 if(row.original_envelope!==null){
  assert(row.original_envelope?.includes(marker));assert.equal(createHash('sha256').update(row.original_envelope).digest('hex'),row.original_fingerprint);
 }else compactedDurable(row,thread,submission,marker,evidence);
 assert(row.admission_receipt,'Durable accepted receipt missing');
 const stored=JSON.parse(row.admission_receipt);accepted(stored,submission);assert.equal(stored.admission.id,admission.id);assert.equal(stored.admission.revision,admission.revision);
 return row;
}
export function nativeProof(snapshot,intake,db){
 assert.equal(snapshot.coverage,'complete');assert.equal(snapshot.nativeCoverage,'complete');
 assert.equal(snapshot.intake?.version,1);assert.equal(snapshot.intake.coverage,'complete');
 const terminal=snapshot.intake.terminal.find(row=>row.id===intake.id);
 assert.equal(terminal?.state,'transferred');assert.equal(terminal.clientSubmissionId,intake.clientSubmissionId);
 assert(terminal.revision>=intake.revision);const handoff=terminal.handoff;assert(handoff);
 if(handoff.kind==='queue'){
  const row=snapshot.rows.find(row=>row.id===handoff.id);
  if(row){
   assert(row.clientSubmissionIds?.includes(intake.clientSubmissionId));
   const actual=db.prepare('SELECT * FROM queued_thread_messages WHERE id=?').get(handoff.id);
   assert(actual,'Native queue not independently committed');return {terminal,row,actual,kind:'queue'};
  }
  const placement=snapshot.placements.find(p=>p.queueId===handoff.id&&p.submissionIds.includes(intake.clientSubmissionId)&&p.state==='requested');
  assert(placement,'Terminal metadata alone is not queue custody');assert(placement.requestSequence>0&&placement.requestSequence<=snapshot.eventMaxSeq);
  const event=db.prepare('SELECT id,type,data,sequence FROM events WHERE thread_id=? AND sequence=?').get(intake.thread,placement.requestSequence);
  assert(event);const data=JSON.parse(event.data);assert.equal(event.type,'client/turn/requested');
  assert.equal(data.requestId,placement.requestId);assert(data.clientSubmissions?.some(m=>m.id===intake.clientSubmissionId));
  return {terminal,placement,event,kind:'request'};
 }
 const proof=snapshot.intake.nativeEvidence?.find(p=>p.intakeId===terminal.id&&p.revision===terminal.revision&&p.kind===handoff.kind&&p.id===handoff.id);
 assert(proof,'No same-packet native evidence');assert(proof.sequence>0&&proof.sequence<=snapshot.eventMaxSeq);
 if(handoff.kind==='request')assert.equal(proof.sequence,handoff.sequence);
 const event=db.prepare('SELECT id,type,data,sequence FROM events WHERE thread_id=? AND sequence=?').get(intake.thread,proof.sequence);
 assert(event,'Native event missing from independent DB reader');const data=JSON.parse(event.data);
 if(proof.kind==='clear'){assert.equal(event.type,'system/operation');assert.equal(data.operationId,proof.id);assert.equal(data.status,'completed');}
 else{assert.equal(event.type,'client/turn/requested');assert.equal(data.requestId,proof.id);assert(data.clientSubmissions?.some(member=>member.id===intake.clientSubmissionId),'Native source identity missing');}
 return {terminal,proof,event,kind:handoff.kind};
}
export function failedReconcile(before,after){
 assert.equal(before.state,'failed');assert.equal(before.sealed,true);
 assert.equal(after.id,before.id);assert.equal(after.state,'failed');assert.equal(after.revision,before.revision+1);
 assert.equal(after.recoveryRequired,true);assert.equal(after.handoff,null);
 assert.deepEqual(after.input,before.input,'No-proof reconcile lost owner content');
}
export function corruptTransferredError(error,row){
 assert.equal(error.code,'intake_blocked');assert.equal(row.state,'transferred');
 assert.equal(error.details?.blockerId,row.id,'Corrupt transfer must be distinguished by canonical state + exact blocker');
 return 'Result unavailable; custody evidence retained';
}
export function executionOrder(events,first,second){
 const find=id=>{const rows=events.filter(e=>e.type==='client/turn/requested'&&JSON.parse(e.data).clientSubmissions?.some(m=>m.id===id));assert(rows.length<=1,'Duplicate native request for one UI UUID');return rows[0];};
 const a1=find(first),a2=find(second);
 if(!a1||!a2)return {status:'MISSING',reason:'Native queue/startup custody does not prove both requested execution sequences',a1:a1??null,a2:a2??null};
 assert(a1.sequence<a2.sequence,'A1 native request must precede A2');return {status:'checked',a1,a2};
}
export function hiddenCoverage(continuity){
 const intervals=continuity.coverage.intervals.filter(i=>i.visibility==='hidden');
 const mutationSamples=intervals.reduce((n,i)=>n+i.mutationSamples,0);
 return {hiddenMs:continuity.coverage.hiddenMs,intervals:intervals.length,mutationSamples,observed:continuity.coverage.hiddenMs>0&&mutationSamples>0,status:continuity.coverage.hiddenMs>0&&mutationSamples>0?'DOM_CALLBACKS_CHECKED':'MISSING',paintedFramesProved:false};
}
export function heldBudget(startAt,clock=Date.now){
 const remaining=()=>{const left=7000-(clock()-startAt);if(left<=0){const e=new Error('Controlled fixture7s held budget exhausted; no product disappearance verdict');e.code='CONTROLLED_FIXTURE_BUDGET_EXHAUSTED';throw e;}return Math.max(1,Math.floor(left));};
 return {remaining,async step(page,action){const left=remaining();page.setDefaultTimeout(left);page.setDefaultNavigationTimeout(left);try{const value=await action();remaining();return value;}catch(error){remaining();throw error;}}};
}
