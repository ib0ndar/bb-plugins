// Installed read-only tool calls over explicitly synthetic state in a guarded lab.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {upgradeLab} from './upgrade-lab.ts';
const lab=upgradeLab(),out=process.argv[2];assert(out);mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT);
const state=lab.json(['wprojects','state',project,'--json'],project),coordinator=state.config.coordinatorThreadId;
lab.cli(['thread','stop',coordinator],project);
const source=lab.json(['project','show',project,'--json']).sources[0].path;
const parked=(title,parent=coordinator)=>{
 const id=lab.json(['thread','spawn','--project',project,'--parent-thread',parent,'--environment',source,'--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','full','--title',title,'--prompt','Synthetic parked fixture.','--send-at','7d','--json'],project).id;
 for(const row of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,row.id],project);
 return id;
};
const failed=parked('Failed plan / native idle'),working=parked('Idle root / running helper'),helper=parked('Synthetic executing helper',working),resolved=parked('Resolved failed history'),idle=parked('Completed unresolved plan'),waiting=parked('Pending admission');
const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
for(const id of [failed,working,helper,resolved,idle,waiting]){
 db.prepare("INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,'wprojects',?)").run(id,JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,role:'builder',resolved:id===resolved}));
 db.prepare("UPDATE threads SET status=?,archived_at=? WHERE id=?").run(id===helper?'active':id===waiting?'pending':'idle',id===resolved?Date.now():null,id);
}
for(const [id,status] of [[failed,'failed'],[resolved,'failed'],[idle,'completed']]){
 const raw=lab.json(['thread','show',id,'--json'],project).thread;
 const seq=db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id).seq,eventId='board-fixture-'+randomUUID();
 const data={providerThreadId:'synthetic-fixture',item:{type:'planSteps',id:eventId,planId:'board-'+id,status:'completed',steps:[{id:'s1',step:'Synthetic acceptance step',status}]}};
 db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eventId,id,raw.environmentId,'turn','fixture-'+id,null,seq,'item/completed',eventId,'planSteps',JSON.stringify(data),Date.now());
}
const frozen=()=>db.prepare("SELECT thread_id,metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' AND thread_id IN (?,?,?,?,?,?) ORDER BY thread_id").all(failed,working,helper,resolved,idle,waiting);
const before=frozen();
const invoke=(name,args)=>lab.json(['wprojects','invoke','wprojects_'+name,JSON.stringify(args)],project,coordinator);
const reports=[];
for(const [id,group] of [[failed,'failed'],[working,'working'],[helper,'working'],[resolved,'resolved'],[idle,'idle'],[waiting,'waiting']]){
 const r=invoke('report',{threadId:id});assert.equal(r.ok,true);assert.equal(r.tasksBoard.status,'available',JSON.stringify(r.tasksBoard));
 assert.equal(r.tasksBoard.rows[0].group,group);assert.equal(r.tasksBoard.rows[0].rowThreadId,id===helper?working:id);assert.equal(r.tasksBoard.counts,null);
 const canonical=lab.json(['thread','plan',id,'--json'],project);assert.equal(r.tasksBoard.rows[0].ownAttention,canonical.ownAttention);
 reports.push({id,group,board:r.tasksBoard,native:r.status,coordination:r.outcome?.taskStatus});
}
const sweep=invoke('sweep',{section:'tasksBoard'});assert.equal(sweep.tasksBoard.status,'available');
for(const r of reports)assert.equal(sweep.tasksBoard.rows.find(row=>row.rowThreadId===r.board.rows[0].rowThreadId)?.group,r.group);
assert.equal(sweep.tasksBoard.counts.failed,1);assert.equal(sweep.tasksBoard.counts.working,1);assert.equal(sweep.tasksBoard.counts.waiting,1);assert.equal(sweep.tasksBoard.counts.resolved,1);
assert.deepEqual(frozen(),before,'Read tools must not mutate closure metadata');
writeFileSync(out+'/receipt.json',JSON.stringify({project,coordinator,synthetic:['native statuses','archived row','plan events','resolved marks'],checked:['installed SDK plan read','report own attention matches canonical CLI','helper row identity','five group rules through actual report and sweep','read-only closure metadata'],missing:['native Needs you interaction live scenario','browser frame parity'],reports,sweep},null,2));
db.close();console.log('PASS installed Tasks reads: canonical plans, report/sweep groups, helper rollup, archived failure history, unchanged closure marks');
