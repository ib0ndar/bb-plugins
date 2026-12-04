import {afterEach,expect,it} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {p4Custody} from '../../e2e/p4-archive-upgrade';
import {sameP4Custody} from '../../e2e/p4-archive-observations';
let dir:string|undefined;
afterEach(async()=>{if(dir)await rm(dir,{recursive:true,force:true});dir=undefined;});
it('isolated upgrade snapshots include actual journal timestamps, metadata JSON and every queued row byte',async()=>{
 dir=await mkdtemp(join(tmpdir(),'p4-upgrade-synthetic-'));
 const db=new DatabaseSync(join(dir,'bb.db'));
 try{
  db.exec(`CREATE TABLE plugin_kv(plugin_id TEXT,key TEXT,value TEXT,updated_at INTEGER);
   CREATE TABLE thread_plugin_metadata(plugin_id TEXT,thread_id TEXT,metadata_json TEXT);
   CREATE TABLE queued_thread_messages(id TEXT,thread_id TEXT,state TEXT,input TEXT,service_turn TEXT);`);
  db.prepare('INSERT INTO plugin_kv VALUES (?,?,?,?)').run('wprojects','resolution-audit:fixture:history','{"status":"complete"}',100);
  db.prepare('INSERT INTO thread_plugin_metadata VALUES (?,?,?)').run('wprojects','thr_fixture','{"resolved":true,"closeReason":"quiet"}');
  db.prepare('INSERT INTO queued_thread_messages VALUES (?,?,?,?,?)').run('qmsg_fixture','thr_fixture','scheduled','review custody','hidden legacy wake');
  const before=p4Custody(dir);sameP4Custody(before,p4Custody(dir));
  expect(before.kv).toEqual([{key:'resolution-audit:fixture:history',value:'{"status":"complete"}',updated_at:100}]);
  expect(before.queues).toEqual([{id:'qmsg_fixture',thread_id:'thr_fixture',state:'scheduled',input:'review custody',service_turn:'hidden legacy wake'}]);
  db.prepare('INSERT INTO plugin_kv VALUES (?,?,?,?)').run('wprojects','route-outcome-observed:host/thr_fixture','{"seq":42}',200);
  expect(()=>sameP4Custody(before,p4Custody(dir!))).toThrow(/discovery/);
  db.exec("DELETE FROM plugin_kv WHERE key LIKE 'route-outcome-observed:%'; UPDATE queued_thread_messages SET input='consumed or rewritten';");
  expect(()=>sameP4Custody(before,p4Custody(dir!))).toThrow(/discovery/);
 }finally{db.close();}
});
