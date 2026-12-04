import {afterEach,describe,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {comparePluginKv,type PluginKvRow} from '../e2e/upgrade-observations';
import {collectCursorObservation} from '../e2e/upgrade-service-cursor';
import {BASELINE_LIMITS,admittedLines,settleBaseline} from '../e2e/upgrade-baseline';
const fixture=JSON.parse(readFileSync(new URL('./fixtures/upgrade-cursor-empty-page.json',import.meta.url),'utf8'));
const id=fixture.after[0].key.split('/').at(-1);
const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();vi.useRealTimers();});
function setup(){
 vi.useFakeTimers();vi.setSystemTime(fixture.window.end);
 const db=new DatabaseSync(':memory:');databases.push(db);
 db.exec(`CREATE TABLE threads(id TEXT,project_id TEXT);CREATE TABLE thread_plugin_metadata(thread_id TEXT,plugin_id TEXT,metadata_json TEXT);CREATE TABLE events(thread_id TEXT,sequence INTEGER,type TEXT,data TEXT,created_at INTEGER);`);
 db.prepare('INSERT INTO threads VALUES(?,?)').run(id,'proj_fixture');
 db.prepare('INSERT INTO thread_plugin_metadata VALUES(?,?,?)').run(id,'wprojects','{"projectChild":true}');
 const before:PluginKvRow[]=structuredClone(fixture.before),after:PluginKvRow[]=structuredClone(fixture.after);
 const read=()=>collectCursorObservation(db,after,fixture.window.start,project=>expect(project).toBe('proj_fixture'));
 const compare=(proof=read())=>comparePluginKv(before,after,undefined,proof);
 return {db,before,after,read,compare};
}
describe('phase-bound native cursor empty page',()=>{
 it('admits the measured unchanged 9c->9c no-event rewrite from a complete SQLite read, and says so',()=>{
  const f=setup();expect(f.compare()).toEqual([expect.stringMatching(/^Cursor rewritten on an empty page: service-turn\/v1\/cursor\//)]);
 });
 it('lists the admitted rewrite in the baseline round that saw it',async()=>{
  const f=setup();let reads=0;
  const rounds=await settleBaseline({
   // The first read is the fixed point's start; the reload's read carries the collector's witness at the measured time.
   read:()=>reads++?(vi.setSystemTime(fixture.window.end),{rows:f.after,meta:[],cursors:f.read(),events:{},projects:{}}):{rows:f.before,meta:[],events:{},projects:{}},
   stamp:()=>'',reload:()=>{},settle:async()=>{},now:()=>Date.now(),sleep:async ms=>{vi.setSystemTime(Date.now()+ms);},
  },BASELINE_LIMITS);
  expect(admittedLines('start',rounds)).toEqual([expect.stringMatching(/^before start round 1: Cursor rewritten on an empty page: /)]);
 });
 it('requires a collector read, never a caller-supplied permission or serialized receipt',()=>{
  const f=setup();expect(()=>comparePluginKv(f.before,f.after)).toThrow('immutable');
  expect(()=>f.compare(structuredClone(f.read()))).toThrow('immutable');
 });
 it.each(['key','thread','partial','stale','window','row'])('rejects altered %s proof',kind=>{
  const f=setup(),p=f.read();
  if(kind==='key')p.cursors[0]!.key+='other';
  if(kind==='thread')p.cursors[0]!.threadId='thr_other';
  if(kind==='partial')p.cursors[0]!.selectedCount=1;
  if(kind==='stale')p.window.end=fixture.window.start-1;
  if(kind==='window')p.window.start=0;
  if(kind==='row')p.cursors[0]!.row.updated_at!++;
  expect(()=>f.compare(p)).toThrow('immutable');
 });
 it.each(['unknown','request','seq','fraction','negative','empty request','whitespace','invalid JSON'])('rejects value/schema drift: %s',kind=>{
  const f=setup();let value:any={seq:0};
  if(kind==='unknown')value.extra=1;
  if(kind==='request')value.requestId='creq_other';
  if(kind==='seq')value.seq=1;
  if(kind==='fraction')value.seq=.5;
  if(kind==='negative')value.seq=-1;
  if(kind==='empty request')value.requestId='';
  if(['unknown','fraction','negative','empty request'].includes(kind))f.before[0]!.value=JSON.stringify(value);
  f.after[0]!.value=kind==='whitespace'?'{"seq": 0}':kind==='invalid JSON'?'{':JSON.stringify(value);
  expect(()=>f.compare()).toThrow('immutable');
 });
 it.each(['regression','before window','after observation','missing timestamp','bad window'])('rejects timestamp drift: %s',kind=>{
  const f=setup();
  if(kind==='regression')f.after[0]!.updated_at=f.before[0]!.updated_at!-1;
  if(kind==='before window')f.after[0]!.updated_at=fixture.window.start-1;
  if(kind==='after observation')f.after[0]!.updated_at=fixture.window.end+1;
  if(kind==='missing timestamp')delete f.after[0]!.updated_at;
  if(kind==='bad window')fixture.window.start=NaN;
  try{expect(()=>f.compare()).toThrow('immutable');}finally{fixture.window.start=1794308028088;}
 });
 it('keeps unrelated prefixes immutable and exactly unchanged rows valid',()=>{
  const f=setup();f.before[0]!.key=f.after[0]!.key='attention-guard:v1/x';expect(()=>f.compare()).toThrow('immutable');
  comparePluginKv(f.before,structuredClone(f.before));
 });
 it.each(['missing thread','wrong thread','unmanaged','wrong project'])('rejects unauthenticated association: %s',kind=>{
  const f=setup();
  if(kind==='missing thread')f.db.exec('DELETE FROM threads');
  if(kind==='wrong thread')f.db.prepare('UPDATE threads SET id=?').run('thr_other');
  if(kind==='unmanaged')f.db.exec("UPDATE thread_plugin_metadata SET metadata_json='{}'");
  if(kind==='wrong project')f.db.exec("UPDATE threads SET project_id='proj_foreign'");
  expect(()=>f.compare()).toThrow();
 });
 it('refuses any cursor-advancing selected event, including outside the phase window',()=>{
  const f=setup();f.db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(id,1,'system/thread/interrupted','{}',fixture.window.start-100);
  expect(()=>f.compare()).toThrow('immutable');
 });
 it('reads all selected events, without a page limit, and ignores non-selected types',()=>{
  const f=setup();for(let i=1;i<=201;i++)f.db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(id,i,'turn/completed','{}',fixture.window.start-100);
  const p=f.read();expect(p.cursors[0]!.events).toHaveLength(201);expect(()=>f.compare(p)).toThrow('immutable');
  f.db.exec("DELETE FROM events;INSERT INTO events VALUES('"+id+"',1,'item/completed','{}',1)");f.compare();
 });
 it('ties an unchanged nonzero anchor and request to the full native selected chain',()=>{
  const f=setup();for(const rows of [f.before,f.after])rows[0]!.value='{"seq":2,"requestId":"creq_anchor"}';
  f.db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(id,1,'client/turn/requested','{"requestId":"creq_anchor"}',1);
  f.db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(id,2,'turn/completed','{}',2);
  f.compare();
  f.db.exec(`UPDATE events SET data='{"requestId":"creq_wrong"}' WHERE sequence=1`);expect(()=>f.compare()).toThrow('immutable');
 });
 it('keeps the original seq65/request -> seq86/different-request progression failing',()=>{
  const f=setup();f.before[0]!.value='{"seq":65,"requestId":"creq_ji4pibs8tv"}';f.after[0]!.value='{"seq":86,"requestId":"creq_ctezrcutyp"}';
  expect(()=>f.compare()).toThrow('immutable');
 });
});
