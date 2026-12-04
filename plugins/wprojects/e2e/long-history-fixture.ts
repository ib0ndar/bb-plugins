// Synthetic native event history, only in newly parked threads in a verified lab.
// No provider sessions are fabricated or resumed by this probe.
import { upgradeLab } from './upgrade-lab.ts';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const {data,cli,json,project}=upgradeLab();
assert(!existsSync(`${data}/long-history.json`),'Fixture already exists');
const db=new DatabaseSync(`${data}/bb.db`);
db.exec('PRAGMA busy_timeout=5000');
const fixtures=[];
for(const name of ['Long A','Long B']) {
  const repo=`${data}/history-${name.at(-1)}`;
  if(!existsSync(repo)) {
    mkdirSync(repo);
    execFileSync('git',['init','-q',repo]);
    execFileSync('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-q','--allow-empty','-m','init']);
  }
  const existing=json(['project','list','--json']).find((p:any)=>p.name===name&&p.sources[0]?.path===repo);
  const id=project(existing?.id??json(['project','create','--name',name,'--root',repo,'--json']).id);
  cli(['wprojects','enable',id]);
  const assigned=json(['wprojects','state',id,'--json']).config?.coordinatorThreadId;
  const thread=assigned??json(['thread','spawn','--project',id,'--environment',repo,'--provider','claude-code','--model','claude-haiku-5-5','--title',name,'--prompt','Parked synthetic history fixture.','--send-at','7d','--json']).id;
  for(const row of json(['thread','queue','list',thread,'--json']))cli(['thread','queue','delete',thread,row.id]);
  if(!assigned)cli(['wprojects','coordinator',id,'--thread',thread,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
  assert(['idle','pending'].includes(json(['thread','show',thread,'--json']).thread.status));
  assert.equal(json(['thread','queue','list',thread,'--json']).length,0);
  // The host event writer is idle. Insert only into these new synthetic threads;
  // the real e2e coordinator and all provider configuration remain untouched.
  const insert=db.prepare('INSERT INTO events (id,thread_id,scope_kind,turn_id,sequence,type,item_id,item_kind,data,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  let sequence=Number((db.prepare('SELECT coalesce(max(sequence),0) AS n FROM events WHERE thread_id=?').get(thread) as {n:number}).n);
  const start=sequence;
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE thread_id=? AND type='turn/started'").get(thread)?.n,0,'Thread already has turns');
  const at=Date.now()-150*60000;
  const providerThreadId=randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    for(let i=0;i<150;i++) {
      const turn=`history-${randomUUID()}`, item=`history-${randomUUID()}`;
      const emit=(type:string,value:unknown,itemId:string|null=null,itemKind:string|null=null)=>insert.run(randomUUID(),thread,type==='client/turn/requested'?'thread':'turn',type==='client/turn/requested'?null:turn,++sequence,type,itemId,itemKind,JSON.stringify(value),at+i*60000+sequence-start);
      emit('client/turn/requested',{direction:'outbound',source:'tell',initiator:'user',request:{method:'thread/start',params:{}},requestId:`creq_${randomUUID().replaceAll("-","").slice(0,10).replace(/[01]/g,"2")}`,senderThreadId:null,input:[{type:'text',text:`Synthetic history ${name}: request ${i+1}.`,mentions:[]}],target:{kind:'thread-start'},execution:{model:'claude-haiku-5-5',permissionMode:'full',reasoningLevel:'low',serviceTier:'default',source:'client/turn/requested'}});
      emit('turn/started',{providerThreadId});
      emit('item/completed',{providerThreadId,item:{type:'agentMessage',id:item,text:`Synthetic history ${name}: response ${i+1}.\n\n${'Historical coordinator context. '.repeat(80)}`}},item,'agentMessage');
      emit('turn/completed',{providerThreadId,status:'completed'});
    }
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  fixtures.push({project:id,thread,name,turns:150,insertedEvents:sequence-start,marker:`Synthetic history ${name}`,events:db.prepare('SELECT count(*) AS n FROM events WHERE thread_id=?').get(thread)});
}
db.close();
writeFileSync(`${data}/long-history.json`,JSON.stringify(fixtures,null,2)+'\n');
console.log(JSON.stringify(fixtures));
