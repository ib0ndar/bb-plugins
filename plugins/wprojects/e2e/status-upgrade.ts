import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {upgradeLab} from './upgrade-lab.ts';
// Agent-declared routing data written by the previous release; routing-cleanup must delete it once and read none of it.
const LEGACY=['outcome:','episode:','ownerDirect:','owner-dialog:','outcome-nudge:','outcome-input:','outcome-tell:','outcome-answer:','outcome-upgrade:'];
const MARKER='routing-cleanup:gc-done';
export function statusUpgrade(phase:string,out:string){
const {data,json}=upgradeLab();const fixture=JSON.parse(readFileSync(`${data}/aged.json`,'utf8'));
const {migration,normal,coordinator}=fixture;if(!migration?.length)return;
if(phase==='before'){
const db=new DatabaseSync(`${data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
const at=Date.now()-3*86400000;
const put=db.prepare('INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES (?,?,?,?)');
for(const t of migration){
 db.prepare("UPDATE threads SET status='idle',updated_at=? WHERE id=?").run(at,t.id);
 db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)').run(t.id,'wprojects',JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,resolved:false,role:'synthetic aged acceptance'}));
 if(t.kind==='done')put.run('wprojects','outcome:'+t.id,JSON.stringify({state:'done',summary:'Aged finished task',at:at-1,boundIdleAt:at}),at);
 if(t.kind==='blocked')put.run('wprojects','outcome:'+t.id,JSON.stringify({state:'blocked',reason:'Aged dependency',owner:'coordinator',action:'prepare fixture',at:at-1,boundIdleAt:at}),at);
 if(t.kind==='continuing')put.run('wprojects','outcome:'+t.id,JSON.stringify({state:'continuing',next:'Aged scheduled follow-up',expectMinutes:1,at:at-1,boundIdleAt:at}),at);
 if(t.kind==='nudged')put.run('wprojects','episode:'+t.id,JSON.stringify({idleAt:at,turn:0,nudgedAt:at+30000,last:null}),at);
 put.run('wprojects','outcome-nudge:'+t.id+':0',JSON.stringify({at}),at);
 put.run('wprojects','ownerDirect:'+t.id,JSON.stringify(true),at);
}
put.run('wprojects','outcome-upgrade:'+normal,JSON.stringify({total:migration.length}),at);
db.close();
writeFileSync(`${out}/status-aged-seed.json`,JSON.stringify({at,migration},null,2));return;}
const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
const kv=(key:string)=>{const r:any=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key);return r?JSON.parse(r.value):null;};
const state=json(['wprojects','state',normal,'--json']);
const left=LEGACY.flatMap(prefix=>db.prepare("SELECT key FROM plugin_kv WHERE plugin_id='wprojects' AND substr(key,1,?)=?").all(prefix.length,prefix).map((r:any)=>r.key));
const rows=migration.map((t:any)=>({...t,outcome:state.state.outcomes?.[t.id]}));
const marker=kv(MARKER);db.close();
const result={phase,marker,left:left.length,rows};writeFileSync(`${out}/status-${phase}.json`,JSON.stringify(result,null,2));
assert.equal(left.length,0,'Legacy routing keys must be gone after the one-time cleanup');
assert(marker?.at,'Cleanup marker missing');
for(const r of rows){assert.equal(r.outcome?.taskStatus,'ready',r.id);assert.equal(r.outcome?.nextActor,'coordinator',r.id);assert.equal(r.outcome?.taskReason,undefined,'No declaration may colour a derived row: '+r.id);}
if(phase==='after'){const prior=JSON.parse(readFileSync(`${out}/status-after-install.json`,'utf8'));assert.deepEqual(marker,prior.marker,'Restart must not run the cleanup a second time');}
}
