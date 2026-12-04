// Opt-in installed-lab probe. Synthetic resolved descendants never start provider work.
import { upgradeLab } from './upgrade-lab.ts';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const {data,cli,json,project}=upgradeLab();
const id=project(process.env.WPROJECTS_E2E_PROJECT!);
const path=`${data}/projects/${id}/project.json`;
const config=JSON.parse(readFileSync(path,'utf8')), coordinator=config.coordinatorThreadId;
const commitProbe=process.env.WPROJECTS_PRESSURE_COMMIT==='1';
assert(coordinator);assert.equal(json(['thread','show',coordinator,'--json']).thread.status,'idle');
config.caps.maxChildren=commitProbe?10:1;writeFileSync(path,JSON.stringify(config));
const db=new DatabaseSync(`${data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
const now=Date.now();
const root=db.prepare('SELECT provider_id,environment_id FROM threads WHERE id=?').get(coordinator) as {provider_id:string;environment_id:string};
const old=db.prepare("SELECT id FROM threads WHERE project_id=? AND title LIKE 'Tool capacity pressure %'").all(id) as {id:string}[];
assert(old.length===0||old.length===150,'Reuse only this complete synthetic fixture');
db.exec('BEGIN IMMEDIATE');
try{
  for(let i=old.length;i<150;i++){
    const child='thr_'+randomUUID().replaceAll('-','').slice(0,10);
    db.prepare(`INSERT INTO threads(id,project_id,environment_id,provider_id,title,status,parent_thread_id,parent_notifications,latest_attention_at,created_at,updated_at)
      VALUES(?,?,?,?,?,'idle',?,'off',?,?,?)`).run(child,id,root.environment_id,root.provider_id,`Tool capacity pressure ${i}`,coordinator,now,now,now);
    db.prepare("INSERT INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,'wprojects',?)").run(child,JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,resolved:true}));
    db.prepare("INSERT INTO plugin_kv(plugin_id,key,value,updated_at) VALUES ('wprojects',?,?,?)").run(`route-outcome-migration:cutover/${child}`,JSON.stringify({seq:0,runningTurn:null}),now);
  }
  // A resolved synthetic active row exercises capacity refusal without a real spawn.
  // Reapply after reload: native startup can settle synthetic active rows to idle.
  db.prepare("UPDATE threads SET status=? WHERE project_id=? AND title='Tool capacity pressure 0'").run(commitProbe?'idle':'active',id);
  db.exec('COMMIT');
}catch(error){db.exec('ROLLBACK');throw error;}
const after=Number((db.prepare('SELECT coalesce(max(sequence),0) AS n FROM events WHERE thread_id=?').get(coordinator) as {n:number}).n);
db.close();
const startedAt=Date.now();
const prompt=commitProbe
  ? 'Synthetic commit benchmark. Call native wprojects_spawn exactly once with profile="quick", role="echo", title="Commit probe", prompt="Reply OK and stop. No tools, edits or commands.". Do not retry any failure. Then reply PRESSURE_DONE. No other tools, shell commands, edits or messages.'
  : 'Synthetic capacity benchmark. Call native wprojects_spawn exactly twice sequentially with profile="general", role="echo", title="Capacity probe", prompt="Reply OK and stop". The fixture intentionally refuses both for capacity. Do not retry any refusal or error. Then call native wprojects_profiles once. Finally reply PRESSURE_DONE. No other tools, shell commands, edits or messages.';
cli(['thread','tell',coordinator,prompt]);
cli(['thread','wait',coordinator,'--status','idle','--timeout','180s']);
const events:any[]=[];let cursor=after;
for(;;){const page=json(['thread','log',coordinator,'--after-seq',String(cursor),'--limit','100','--json']);if(!page.length)break;events.push(...page);cursor=page.at(-1).seq;if(page.length<100)break;}
const calls=events.filter(e=>e.type==='item/completed'&&e.data.item?.type==='toolCall'&&/wprojects_(spawn|profiles)/.test(e.data.item.tool)).map(e=>{
  const start=events.find(s=>s.type==='item/started'&&s.data.item?.id===e.data.item.id);assert(start);
  return {tool:e.data.item.tool,ms:e.createdAt-start.createdAt,result:e.data.item.result};
});
assert.equal(calls.filter(c=>/spawn/.test(c.tool)).length,commitProbe?1:2,'Expected native probes');
for(const call of calls.filter(c=>/spawn/.test(c.tool)))assert(commitProbe?/"ok":true/.test(String(call.result)):/cap-reached|timed out/.test(JSON.stringify(call.result)),commitProbe?'Expected one successful commit':'Never allow a real capacity benchmark spawn');
const logs:any[]=[];
for(const name of readdirSync(`${data}/logs`).filter(n=>/^server.*\.log$/.test(n)))for(const line of readFileSync(`${data}/logs/${name}`,'utf8').split('\n')){
  try{const row=JSON.parse(line);if(row.time>=startedAt&&row.msg?.startsWith('[plugin:wprojects] wprojects-tool-stage '))logs.push(JSON.parse(row.msg.slice('[plugin:wprojects] wprojects-tool-stage '.length)));}catch{}
}
const result={label:process.env.WPROJECTS_PRESSURE_LABEL??'unlabelled',runtime:process.env.WPROJECTS_LAB_RUNTIME_VERSION,startedAt,descendants:150,calls,stages:logs.sort((a,b)=>a.at-b.at)};
writeFileSync(process.env.WPROJECTS_PRESSURE_OUTPUT??`${data}/tool-pressure.json`,JSON.stringify(result,null,2));
console.log(JSON.stringify({label:result.label,calls:calls.map(c=>({tool:c.tool,ms:c.ms})),stages:logs.length}));
