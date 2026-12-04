import {describe,it,expect} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectProviderRestart} from '../e2e/upgrade-provider-restart';
import {createReceipt,recordCheck,recordColdReloadNote} from '../e2e/upgrade-receipt';
const measured=JSON.parse(readFileSync(new URL('./fixtures/upgrade-provider-restart.json',import.meta.url),'utf8'));
const w=measured.restart;
function fixture(run:(p:{db:DatabaseSync;out:string;put:(name:string,value:unknown)=>void})=>void){
 const out=mkdtempSync(join(tmpdir(),'provider-restart-witness-')),db=new DatabaseSync(':memory:');
 const put=(name:string,value:unknown)=>writeFileSync(join(out,name+'.json'),JSON.stringify(value));
 try{
  const installed=createReceipt('released','candidate','after-install');for(const key of Object.keys(installed.checks))recordCheck(installed,key,'pass');
  const after=createReceipt('released','candidate','after');for(const key of Object.keys(after.checks))recordCheck(after,key,'pass');
  for(const key of ['needs-you','waiting-input'])recordColdReloadNote(after,key,installed,{pending:[],childStatus:'error',beforeNeedsYou:{normal:1,changed:0},afterNeedsYou:{normal:0,changed:0}});
  put('after-install-receipt',installed);put('after-receipt',after);
  put('pending-after-install',[{id:w.interactionId,threadId:w.threadId,turnId:w.turnId,status:'pending'}]);put('pending-after',[]);
  put('waiting-child-after-install',{id:w.threadId,status:'active'});put('waiting-child-after',{id:w.threadId,status:'error'});
  writeFileSync(join(out,'after-start.txt'),new Date(w.startedAt).toISOString());
  db.exec('CREATE TABLE pending_interactions(id TEXT,thread_id TEXT,turn_id TEXT,origin_kind TEXT,status TEXT,status_reason TEXT,resolved_at INTEGER); CREATE TABLE events(thread_id TEXT,type TEXT,created_at INTEGER,data TEXT,sequence INTEGER)');
  db.prepare('INSERT INTO pending_interactions VALUES(?,?,?,?,?,?,?)').run(w.interactionId,w.threadId,w.turnId,'provider','interrupted','Host daemon restarted while awaiting user interaction; retry the thread to continue',w.interruptedAt-1);
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(w.threadId,'system/thread/interrupted',w.interruptedAt,JSON.stringify({reason:'host-daemon-restarted'}),1);
  run({db,out,put});
 }finally{db.close();rmSync(out,{recursive:true,force:true});}
}
describe('provider restart evidence collection',()=>{
 it('requires the original provider identity, native reason and exact cold-reload phase',()=>fixture(({db,out})=>{
  expect(collectProviderRestart(db,out,'after',w.observedAt)).toEqual(w);
  expect(collectProviderRestart(db,'missing','before',w.observedAt)).toBeUndefined();
  expect(collectProviderRestart(db,'missing','after-install',w.observedAt)).toBeUndefined();
 }));
 it.each(['receipt','pending','child','remaining','phase'])('refuses inconsistent %s evidence',kind=>fixture(({db,out,put})=>{
  if(kind==='receipt'){const r=JSON.parse(readFileSync(join(out,'after-install-receipt.json'),'utf8'));r.candidate='other';put('after-install-receipt',r);}
  if(kind==='pending')put('pending-after-install',[{id:'pint_other',threadId:w.threadId,turnId:w.turnId,status:'pending'}]);
  if(kind==='child')put('waiting-child-after',{id:'thr_other',status:'error'});
  if(kind==='remaining')put('pending-after',[{id:w.interactionId}]);
  if(kind==='phase')writeFileSync(join(out,'after-start.txt'),new Date(w.interruptedAt+1).toISOString());
  expect(()=>collectProviderRestart(db,out,'after',w.observedAt)).toThrow();
 }));
 it.each(['missing','duplicate','wrong-reason','wrong-origin','wrong-turn'])('refuses native evidence that is %s',kind=>fixture(({db,out})=>{
  if(kind==='missing')db.exec('DELETE FROM events');
  if(kind==='duplicate')db.exec('INSERT INTO events SELECT * FROM events');
  if(kind==='wrong-reason')db.prepare('UPDATE events SET data=?').run(JSON.stringify({reason:'other'}));
  if(kind==='wrong-origin')db.exec("UPDATE pending_interactions SET origin_kind='plugin'");
  if(kind==='wrong-turn')db.exec("UPDATE pending_interactions SET turn_id='other'");
  expect(()=>collectProviderRestart(db,out,'after',w.observedAt)).toThrow();
 }));
});
