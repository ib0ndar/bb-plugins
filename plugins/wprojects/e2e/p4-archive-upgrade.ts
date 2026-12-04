// Controller-only disposable fixture checks. This file installs/reloads nothing.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {upgradeLab} from './upgrade-lab.ts';
import {checkRetirementHistory} from './retirement-history.ts';
import {sameP4Custody,retainedP4Thread,reopenedP4Thread,heldP4Manifest,type P4CustodySnapshot} from './p4-archive-observations.ts';
import {P4_FIXTURE_ID} from './p4-fixture.ts';
type Lab=ReturnType<typeof upgradeLab>;
export function p4Custody(data:string):P4CustodySnapshot{
 const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});db.exec('PRAGMA busy_timeout=5000');
 try{return {
  kv:db.prepare("SELECT key,value,updated_at FROM plugin_kv WHERE plugin_id='wprojects' ORDER BY key").all(),
  metadata:db.prepare("SELECT thread_id,metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' ORDER BY thread_id").all(),
  queues:db.prepare('SELECT * FROM queued_thread_messages ORDER BY id').all(),
 };}finally{db.close();}
}
const metadata=(data:string,id:string)=>{
 const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
 try{const row=db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' AND thread_id=?").get(id) as {metadata_json:string}|undefined;assert(row,'Missing P4 metadata');return JSON.parse(row.metadata_json);}
 finally{db.close();}
};
export async function checkP4ArchiveUpgrade(lab:Lab,fixture:any,phase:string,out:string,reopenSince?:number){
 const p4=fixture.p4Archive;assert(p4,'Run fixture with WPROJECTS_P4_ARCHIVE=1');lab.project(p4.projectId);
 assert.equal(p4.projectId,fixture.normal);assert.equal(p4.coordinatorId,fixture.coordinator);
 for(const [id,expected] of [[p4.ownerId,p4.ownerMetadata],[p4.pluginId,p4.pluginMetadata]]){
  const row=lab.json(['thread','show',id,'--json']).thread,m=metadata(lab.data,id);
  assert.equal(row.environmentId,p4.environmentIds.find((r:any)=>r.threadId===id)?.environmentId,'P4 fixture environment changed');
  if(id===p4.pluginId&&reopenSince!==undefined)reopenedP4Thread(row,m,expected,reopenSince);
  else retainedP4Thread(row,m,expected);
 }
 // Existing audit/queue history stays exact even across old-reader rollback.
 checkRetirementHistory(lab,p4.history);
 const before=p4Custody(lab.data),pages:any[]=[];
 if(!['before','rollback'].includes(phase)){
  let cursor:string|undefined;
  const found=new Set<string>();
  for(let page=0;page<20;page++){
   const read=lab.json(['wprojects','invoke','wprojects_sweep',JSON.stringify({section:'archiveCandidates',...(cursor?{cursor}:{})})],p4.projectId,p4.coordinatorId);
   const manifest=heldP4Manifest(read);pages.push(manifest);
   for(const row of manifest.rows)found.add(row.id);
   cursor=manifest.nextCursor;if(!cursor)break;
  }
  assert(!cursor,'P4 fixture membership exceeded the bounded 20-page check');
  for(const id of [p4.ownerId,p4.pluginId])assert(found.has(id),`P4 discovery omitted fixture ${id}`);
 }
 const after=p4Custody(lab.data);sameP4Custody(before,after);checkRetirementHistory(lab,p4.history);
 const lifecycle:NodeJS.ProcessEnv={...process.env,BB_THREAD_ID:process.env.WPROJECTS_LAB_THREAD};delete lifecycle.BB_CLI;delete lifecycle.WPROJECTS_LAB_BB;
 const selected=execFileSync(resolve(import.meta.dirname,'../../../scripts/lab.sh'),['env'],{env:lifecycle,encoding:'utf8'});
 const selectedFields=Object.fromEntries(selected.trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
 const runtime={entry:selectedFields.WPROJECTS_LAB_RUNTIME_ENTRY,version:selectedFields.WPROJECTS_LAB_RUNTIME_VERSION,sha256:selectedFields.WPROJECTS_LAB_RUNTIME_SHA256};
 assert(/^[a-f0-9]{64}$/.test(runtime.sha256??''),'P4 runtime readback missing');
 const beforeReceipt=JSON.parse(readFileSync(`${out}/before-receipt.json`,'utf8'));
 const identities={fixture:P4_FIXTURE_ID,previous:beforeReceipt.previous,pluginCandidate:beforeReceipt.candidate,harnessSha:readFileSync(`${out}/harness-commit.txt`,'utf8').trim(),runtime,coreSourceAdmission:'incomplete'};
 writeFileSync(`${out}/p4-${phase}.json`,JSON.stringify({phase,identities,projectId:p4.projectId,environmentIds:p4.environmentIds,ownerId:p4.ownerId,pluginId:p4.pluginId,pages,custody:after,execution:false},null,2));
}
// Manual controller entry for additional rollback/re-upgrade checks. It uses the
// same endpoint-checking CLI and explicit saved fixture as the normal gate.
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const [phase,out]=process.argv.slice(2);assert(['rollback','re-upgrade','reopen'].includes(phase??'')&&out,'Expected rollback|re-upgrade|reopen output-dir');
 const lab=upgradeLab(),fixture=JSON.parse(readFileSync(`${lab.data}/aged.json`,'utf8'));
 let since:number|undefined;
 if(phase==='reopen'){
  assert(fixture.p4Archive,'P4 fixture required before any owner input');lab.project(fixture.p4Archive.projectId);
  checkRetirementHistory(lab,fixture.p4Archive.history);
  since=Date.now();lab.cli(['thread','tell',fixture.p4Archive.pluginId,'Synthetic P4 owner reopen check. Reply P4_REOPEN_OK. No tools, edits, spawning or messaging.']);
  const end=Date.now()+120000;
  while(metadata(lab.data,fixture.p4Archive.pluginId).resolved!==false){assert(Date.now()<end,'P4 owner reopen did not settle');await new Promise(r=>setTimeout(r,1000));}
  lab.cli(['thread','wait',fixture.p4Archive.pluginId,'--timeout','120']);
 }
 await checkP4ArchiveUpgrade(lab,fixture,phase!,out!,since);
 console.log(`PASS P4 ${phase}: retained resolution, history, queue and read-only discovery (when supported)`);
}
