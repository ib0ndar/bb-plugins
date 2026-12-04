// Additive synthetic histories for the exact-pair upgrade gate. No production access.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import type {upgradeLab} from './upgrade-lab.ts';
import {descriptorPart} from './lab-descriptor.ts';
type Lab=ReturnType<typeof upgradeLab>;
export async function seedRetirementHistory(lab:Lab,projectId:string,coordinatorId:string,threadId:string,verifierId:string,closedAt=Date.now()){
 lab.project(projectId);
 const operationId='synthetic-upgrade-verification',digest='a'.repeat(40);
 const verification={outcomeId:'synthetic-historical-result',latestWorkTurn:'synthetic-historical-turn',revision:'b'.repeat(64),subject:{kind:'git',digest},review:{status:'PASS',threadId:verifierId,subject:digest,href:'/synthetic/review.md'},gates:{class:'logic',receipts:['unit','typecheck','build'].map(name=>({name,status:'PASS',subject:digest,command:'Synthetic compatibility fixture',href:'/synthetic/checks.log'}))},release:{required:false,reason:'Synthetic compatibility fixture, not real completion evidence'}};
 const audit={version:1,kind:'verified',operationId,projectId,threadId,callerId:coordinatorId,createdAt:closedAt,closedAt,verification,verifier:{id:verifierId},members:[{id:threadId,state:'closed',closedAt}],status:'complete'};
 const metadata={projectChild:true,coordinatorThreadId:coordinatorId,resolved:true,resolvedAt:closedAt,resolvedBy:'tool',closeReason:'quiet',closedAt,verifiedCloseId:operationId};
 const key=`resolution-audit:${projectId}:${operationId}`,value=JSON.stringify(audit),metadataJson=JSON.stringify(metadata);
 const db=new DatabaseSync(`${lab.data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
 try{
  db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)').run(threadId,'wprojects',metadataJson);
  db.prepare('INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES (?,?,?,?)').run('wprojects',key,value,closedAt);
 }finally{db.close();}
 // Native scheduled rows preserve their real queue id and structured parts.
 // Both wait seven days, so normal upgrade/reload cannot accidentally execute them.
 const schedule=async(target:string,input:unknown[],plugin=false)=>{
  const response=await fetch(`${process.env.BB_SERVER_URL}/api/v1/threads/${target}/send`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({input,mode:'auto',sendAt:Date.now()+7*86400000})});
  assert(response.ok,`Schedule fixture: ${response.status} ${await response.clone().text()}`);
  const result=await response.json() as any;assert.equal(result.delivery,'queued');
  if(plugin){
   // Historical synthetic bytes only: HTTP cannot claim a plugin origin, which is what makes a descriptor trusted
   // (delivery-descriptor.ts). Seed the origin in the guarded disposable DB, like the audit fixture above.
   const historyDb=new DatabaseSync(`${lab.data}/bb.db`);historyDb.exec('PRAGMA busy_timeout=5000');
   try{assert.equal(historyDb.prepare("UPDATE queued_thread_messages SET origin_plugin_id='wprojects' WHERE id=? AND thread_id=? AND state='scheduled' AND origin_plugin_id IS NULL").run(result.queuedMessage?.id,target).changes,1);}
   finally{historyDb.close();}
  }
  const row=lab.json(['thread','queue','list',target,'--json']).find((q:any)=>q.id===result.queuedMessage?.id);
  assert(row,'Scheduled native row missing');return {target,row};
 };
 const historicalReturn={schema:1,kind:'acceptance-return',outcomeId:'historical-outcome',remark:'RETIREMENT_RETURN_ONCE',instruction:'Synthetic queued legacy return. Reply RETIREMENT_RETURN_ONCE. No tools, edits, spawning or messaging.'};
 const legacyReturn=await schedule(verifierId,[{type:'text',text:historicalReturn.remark},{type:'text',visibility:'agent-only',text:JSON.stringify(historicalReturn)}]);
 const oldWake={schema:'wprojects.sweep/1',projectId,trigger:'daily',counts:{awaitingOwner:1,autoClosed:0,failed:0,endedWithoutReport:0,openQuestions:0,queuesBlocked:0,quietSoon:0,closedByPlugin:1}};
 const wake=await schedule(coordinatorId,[{type:'text',visibility:'agent-only',text:JSON.stringify(oldWake)},descriptorPart({reason:'coordinator-background',deliveryId:'retirement-old-wake'})],true);
 return {threadId,key,value,metadataJson,legacyReturn,wake};
}
export function checkRetirementHistory(lab:Lab,history:any){
 const db=new DatabaseSync(`${lab.data}/bb.db`,{readOnly:true});
 try{
  assert.equal((db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(history.key) as any)?.value,history.value,'Audit bytes changed');
  assert.equal((db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' AND thread_id=?").get(history.threadId) as any)?.metadata_json,history.metadataJson,'Active binding bytes changed');
 }finally{db.close();}
 for(const {target,row} of [history.legacyReturn,history.wake]){
  const now=lab.json(['thread','queue','list',target,'--json']).find((q:any)=>q.id===row.id);
  assert.deepEqual(now,row,'Queued native history changed or was consumed');
 }
}
export function readRetirementFixture(lab:Lab){
 const fixture=JSON.parse(readFileSync(`${lab.data}/aged.json`,'utf8'));
 lab.project(fixture.normal);assert(fixture.retirementHistory,'Run upgrade with WPROJECTS_ACCEPTANCE_RETIREMENT=1');return fixture;
}
