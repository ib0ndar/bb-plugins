import {afterEach,describe,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {comparePluginKv,type PluginKvRow,type ProviderRestartWitness} from '../e2e/upgrade-observations';
import {collectCursorObservation} from '../e2e/upgrade-service-cursor';
// Measured: the harness's provider restart interrupted a child's running service turn; recovery moved the cursor 1 -> 11.
const fixture=JSON.parse(readFileSync(new URL('./fixtures/upgrade-cursor-restart-advance.json',import.meta.url),'utf8'));
const id=fixture.before.key.split('/').at(-1) as string;
const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();vi.useRealTimers();});
type Ev={threadId:string;seq:number;type:string;createdAt:number;requestId?:string};
function setup(edit:(f:{before:PluginKvRow;after:PluginKvRow;events:Ev[];restart:ProviderRestartWitness})=>void=()=>{}){
 const f=structuredClone({before:fixture.before,after:fixture.after,events:fixture.events,restart:fixture.restart});edit(f);
 vi.useFakeTimers();vi.setSystemTime(fixture.window.end);
 const db=new DatabaseSync(':memory:');databases.push(db);
 db.exec('CREATE TABLE threads(id TEXT,project_id TEXT);CREATE TABLE thread_plugin_metadata(thread_id TEXT,plugin_id TEXT,metadata_json TEXT);CREATE TABLE events(thread_id TEXT,sequence INTEGER,type TEXT,data TEXT,created_at INTEGER);');
 db.prepare('INSERT INTO threads VALUES(?,?)').run(id,'proj_fixture');
 db.prepare('INSERT INTO thread_plugin_metadata VALUES(?,?,?)').run(id,'wprojects','{"projectChild":true}');
 for(const e of f.events)db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(e.threadId,e.seq,e.type,JSON.stringify(e.requestId?{requestId:e.requestId}:{}),e.createdAt);
 const proof=collectCursorObservation(db,[f.after],fixture.window.start,()=>{});
 return {compare:(restart:ProviderRestartWitness|null=f.restart,p=proof)=>comparePluginKv([f.before],[f.after],undefined,p,restart??undefined),proof};
}
const refused='Changed immutable KV row: service-turn/v1/cursor/';
describe('cursor advance across the harness\'s own provider restart',()=>{
 it('admits the measured advance to the restart\'s interruption, and says so',()=>{
  expect(setup().compare()).toEqual([`Cursor advanced across the provider restart: ${fixture.before.key} ${fixture.before.value} -> ${fixture.after.value}`]);
 });
 it('needs the restart witness for this thread and a collector read',()=>{
  const f=setup();
  expect(()=>f.compare(null)).toThrow(refused);
  expect(()=>f.compare({...fixture.restart,threadId:'thr_other'})).toThrow(refused);
  expect(()=>f.compare(fixture.restart,structuredClone(f.proof))).toThrow(refused);
 });
 it('refuses an interruption at another time than the restart\'s',()=>{expect(()=>setup().compare({...fixture.restart,interruptedAt:fixture.restart.interruptedAt-1})).toThrow(refused);});
 it.each<[string,(f:any)=>void]>([
  ['moves past a later request',f=>{f.after.value=JSON.stringify({seq:19,requestId:'creq_5uaitfxa3b'});}],
  ['stops short of the interruption',f=>{f.after.value=JSON.stringify({seq:9,requestId:'creq_5uaitfxa3b'});}],
  ['changes the request',f=>{f.after.value=JSON.stringify({seq:11,requestId:'creq_v79mxy47p7'});}],
  ['was written before the restart',f=>{f.after.updated_at=fixture.restart.interruptedAt-1;}],
  ['consumes an event from before the restart',f=>{f.events.find((e:Ev)=>e.seq===9).createdAt=fixture.restart.startedAt-1;}],
  // The cursor's own position must be inside its request: the last request at or before it is the cursor's.
  ['starts from a request the log does not show at the cursor',f=>{f.events.find((e:Ev)=>e.seq===1).requestId='creq_other';}],
 ])('refuses an advance that %s',(_name,edit)=>{expect(()=>setup(edit).compare()).toThrow(refused);});
});
