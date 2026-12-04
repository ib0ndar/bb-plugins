import {afterEach,describe,expect,it,vi} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {comparePluginKv,type PluginKvRow} from '../e2e/upgrade-observations';
import {collectCursorObservation} from '../e2e/upgrade-service-cursor';
import {AFTER_BEFORE_RESERVE_MS,BASELINE_LIMITS,BaselineOutOfTime,absorbedLines,admittedLines,reloadDelta,settleBaseline,settleDeadline,type BaselinePorts} from '../e2e/upgrade-baseline';

// A small lab: one managed coordinator with native events in SQLite (the cursor witness reads them) and
// plugin rows in memory. `reload` runs the previous plugin's activation; `hooks` add the live work it drains.
const T='thr_coord',CURSOR=`service-turn/v1/cursor/${T}`,PENDING='route-outcome-pending:proj_lab/o1',SAMPLES='rotation-samples:proj_lab';
const labs:DatabaseSync[]=[];
afterEach(()=>{for(const db of labs.splice(0))db.close();vi.useRealTimers();});
function lab(){
 vi.useFakeTimers();vi.setSystemTime(1_795_000_000_000);
 const db=new DatabaseSync(':memory:');labs.push(db);
 db.exec('CREATE TABLE threads(id TEXT,project_id TEXT);CREATE TABLE thread_plugin_metadata(thread_id TEXT,plugin_id TEXT,metadata_json TEXT);CREATE TABLE events(thread_id TEXT,sequence INTEGER,type TEXT,data TEXT,created_at INTEGER);');
 db.prepare('INSERT INTO threads VALUES(?,?)').run(T,'proj_lab');
 db.prepare('INSERT INTO thread_plugin_metadata VALUES(?,?,?)').run(T,'wprojects','{"coordinator":true}');
 const kv=new Map<string,{value:string;updated_at:number}>();
 const set=(key:string,value:unknown)=>kv.set(key,{value:JSON.stringify(value),updated_at:Date.now()});
 let seq=0,request='';
 const event=(type:string,requestId?:string)=>db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(T,++seq,type,JSON.stringify(requestId?{requestId}:{}),Date.now());
 const projects=()=>Object.fromEntries((db.prepare('SELECT id t,project_id p FROM threads').all() as Array<{t:string;p:string}>).map(r=>[r.t,r.p]));
 const events=()=>Object.fromEntries((db.prepare('SELECT thread_id t,max(sequence) s FROM events GROUP BY thread_id').all() as Array<{t:string;s:number}>).map(r=>[r.t,r.s]));
 // A service turn whose terminal the live path journals; only recovery moves the cursor.
 const turn=(id:string)=>{event('client/turn/requested',id);request=id;event('turn/completed');set(`service-turn/v1/event/${T}/${seq}`,{requestId:id,state:'completed'});};
 const recover=()=>set(CURSOR,{seq,...(request?{requestId:request}:{})});
 const timers:Array<[number,()=>void]>=[];
 const hooks:Array<()=>void>=[];
 const rows=():PluginKvRow[]=>[...kv].sort(([a],[b])=>a<b?-1:1).map(([key,r])=>({key,...r}));
 const ports:BaselinePorts={
  read:start=>{const r=rows();return {rows:r,meta:[{thread_id:T,metadata_json:'{"coordinator":true}'}],cursors:collectCursorObservation(db,r,start,()=>{}),events:events(),projects:projects()};},
  stamp:()=>JSON.stringify([rows(),seq]),
  reload:()=>{recover();for(const hook of [...hooks])hook();},
  settle:async()=>{},
  now:()=>Date.now(),
  sleep:async ms=>{vi.setSystemTime(Date.now()+ms);for(const t of timers.splice(0))if(t[0]<=Date.now())t[1]();else timers.push(t);},
 };
 const once=(job:()=>void)=>{const hook=()=>{hooks.splice(hooks.indexOf(hook),1);job();};hooks.push(hook);};
 // The candidate install: its own activation, after the snapshot; returns the after-install read.
 const install=async(extra=()=>{})=>{await ports.sleep(1000);const at=Date.now();ports.reload();extra();await ports.sleep(1000);return ports.read(at);};
 // Fixture end: the previous plugin activated, then live work continued.
 set('board-seen:thr_coord',{board:1});turn('creq_fixture');recover();vi.setSystemTime(Date.now()+60_000);
 return {kv,set,turn,event,timers,hooks,once,ports,install};
}
type Lab=ReturnType<typeof lab>;
// The three live classes that failed unchanged-code controls (a2ded0f5->a2ded0f5) and the P0 gate.
const cases:Array<[string,(l:Lab)=>void,string]>=[
 ['a cursor catching up to an already-journalled terminal',l=>{l.turn('creq_live');},CURSOR],
 ['route-outcome-pending closed by an accepted once-delivery',l=>{
  l.set(PENDING,{outcomeId:'o1'});
  l.once(()=>{l.kv.delete(PENDING);l.set('route-outcome-delivery:o1',{state:'accepted'});l.turn('creq_delivery');});
 },PENDING],
 ['rotation-samples appended when a live coordinator turn ends',l=>{
  l.set(SAMPLES,[[1,100]]);
  l.timers.push([Date.now()+20_000,()=>{l.turn('creq_turn');l.set(SAMPLES,[[1,100],[Date.now(),200]]);}]);
 },SAMPLES],
];
describe('upgrade KV baseline: the previous plugin\'s fixed point',()=>{
 it.each(cases)('%s: flagged against a live snapshot, attributed to nobody from the fixed point',async(_name,live,key)=>{
  const old=lab();live(old);
  const snapshot=old.ports.read(Date.now()),after=await old.install(()=>{void old.ports.sleep(30_000);});
  expect(()=>comparePluginKv(snapshot.rows,after.rows,undefined,after.cursors)).toThrow(key);
  const l=lab();live(l);
  const rounds=await settleBaseline(l.ports);
  expect(rounds.at(-1)!.absorbed).toBeUndefined();expect(rounds.slice(0,-1).every(r=>r.absorbed?.length&&!r.unexplained)).toBe(true);
  expect(absorbedLines('start',rounds).some(line=>line.includes(key))).toBe(true);
  const base=l.ports.read(Date.now()),installed=await l.install();
  comparePluginKv(base.rows,installed.rows,undefined,installed.cursors);
 });
 it('a delivery drained by the first reload needs another reload for the cursor it moved',async()=>{
  const l=lab();cases[1]![1](l);
  const rounds=await settleBaseline(l.ports);
  expect(rounds.map(r=>r.absorbed?.[0]?.split(':')[0])).toEqual(['Removed KV row','Changed immutable KV row',undefined]);
 });
 it.each([
  ['rewrites an immutable row',(l:Lab)=>l.set('board-seen:thr_coord',{board:2}),'Changed immutable KV row: board-seen:thr_coord'],
  ['removes a row',(l:Lab)=>l.kv.delete('board-seen:thr_coord'),'Removed KV row: board-seen:thr_coord'],
  ['advances a cursor past events it invented',(l:Lab)=>l.set(CURSOR,{seq:99,requestId:'creq_fixture'}),`Changed immutable KV row: ${CURSOR}`],
 ])('still fails a candidate that %s after the fixed point',async(_name,write,message)=>{
  const l=lab();cases[0]![1](l);
  await settleBaseline(l.ports);
  const base=l.ports.read(Date.now()),installed=await l.install(()=>write(l));
  expect(()=>comparePluginKv(base.rows,installed.rows,undefined,installed.cursors)).toThrow(message);
 });
 it('names the change when the previous plugin never reaches a fixed point',async()=>{
  const l=lab();let n=0;l.hooks.push(()=>{l.turn(`creq_${++n}`);l.set(SAMPLES,[[1,n]]);});l.set(SAMPLES,[[1,0]]);
  const error=await settleBaseline(l.ports).catch(e=>e);
  expect(error.message).toBe(`Previous plugin reached no fixed point in 4 reloads: Changed immutable KV row: ${SAMPLES}`);
  expect(error.rounds).toHaveLength(BASELINE_LIMITS.rounds);
 });
 // Review thr_222ht5ndux: a reload that removes or rewrites with no event to account for it is the previous
 // plugin's own defect; it fails the before stage instead of becoming the baseline.
 it.each([
  ['removes board-seen with no event',(l:Lab)=>l.once(()=>l.kv.delete('board-seen:thr_coord')),'Removed KV row: board-seen:thr_coord'],
  ['rewrites a row with no event',(l:Lab)=>l.once(()=>l.set('board-seen:thr_coord',{board:2})),'Changed immutable KV row: board-seen:thr_coord'],
  ['removes a row of another thread while this one has events',(l:Lab)=>{l.set('board-seen:thr_other',{board:1});l.once(()=>{l.kv.delete('board-seen:thr_other');l.turn('creq_live');});},'Removed KV row: board-seen:thr_other'],
  ['advances its cursor past the event log',(l:Lab)=>l.once(()=>l.set(CURSOR,{seq:99,requestId:'creq_fixture'})),`Changed immutable KV row: ${CURSOR}`],
  ['rewrites thread metadata with no event',(l:Lab)=>{const meta=l.ports.read;l.once(()=>{l.ports.read=start=>({...meta(start),meta:[{thread_id:T,metadata_json:'{"coordinator":false}'}]});});},`Changed thread metadata: ${T}`],
 ])('fails the before stage when the previous plugin\'s own reload %s',async(_name,defect,finding)=>{
  const l=lab();defect(l);
  const error=await settleBaseline(l.ports).catch(e=>e);
  expect(error.message).toBe(`Previous plugin's own reload changed what no new event explains: ${finding}`);
  expect(error.rounds.at(-1).unexplained).toEqual([finding]);
 });
 it('lists every finding of a round, not only the first',()=>{
  const row=(key:string,value:string)=>({key,value,updated_at:1});
  const before={rows:[row('a:thr_a','1'),row('b:thr_b','1')],meta:[],events:{thr_a:1,thr_b:1},projects:{}};
  expect(reloadDelta(before,{rows:[row('b:thr_b','2')],meta:[],events:{thr_a:2,thr_b:1},projects:{}})).toEqual({absorbed:['Removed KV row: a:thr_a'],admitted:[],unexplained:['Changed immutable KV row: b:thr_b']});
 });
 it('explains a key without a thread only by events in its own project, and a global key never',()=>{
  const row=(key:string,value:string)=>({key,value,updated_at:1}),projects={thr_a:'proj_a',thr_b:'proj_b'};
  const before={rows:[row('board:proj_a','1'),row('board:proj_b','1'),row('enabled-projects','1')],meta:[],events:{thr_a:1,thr_b:1},projects};
  // Only proj_b's thread moved: proj_b's row is its live work; proj_a's row and the global row are not explained by it.
  expect(reloadDelta(before,{rows:[row('board:proj_a','2'),row('board:proj_b','2'),row('enabled-projects','2')],meta:[],events:{thr_a:1,thr_b:2},projects})).toEqual({
   absorbed:['Changed immutable KV row: board:proj_b'],admitted:[],unexplained:['Changed immutable KV row: board:proj_a','Changed immutable KV row: enabled-projects']});
 });
 it('refuses a baseline that never goes quiet',async()=>{
  const l=lab();let n=0;const tick=()=>{l.set(SAMPLES,[[1,++n]]);l.timers.push([Date.now()+5_000,tick]);};tick();
  await expect(settleBaseline(l.ports)).rejects.toThrow('Baseline never went quiet');
 });
 it('waits out the post-reload timers before reading the reload',async()=>{
  const l=lab();l.once(()=>l.timers.push([Date.now()+30_000,()=>l.set('close-sweep:proj_lab',{day:1})]));
  const rounds=await settleBaseline(l.ports);
  expect(rounds[0]!.absorbed).toEqual(['Added KV row: close-sweep:proj_lab']);expect(rounds[0]!.quietAt-rounds[0]!.reloadAt).toBeGreaterThanOrEqual(BASELINE_LIMITS.afterReloadMs);
 });
 it('splits the run deadline: the start settle takes half of what is left before the reserve, the snapshot the rest',()=>{
  const now=1_000_000,run=now+60*60_000,end=run-AFTER_BEFORE_RESERVE_MS;
  expect(settleDeadline(undefined,now,'start')).toBeUndefined();
  expect(settleDeadline(run,now,'start')).toBe(now+(end-now)/2);
  expect(settleDeadline(run,now,'snapshot')).toBe(end);
 });
 it('ends a settle that would outrun its deadline as out of time, with the rounds so far',async()=>{
  // A live fixture keeps absorbing: without a deadline it would take all its rounds; with one it stops before a round
  // that cannot fit its post-reload wait and quiet period.
  const l=lab();let n=0;l.hooks.push(()=>l.turn(`creq_live${++n}`));
  const deadline=Date.now()+BASELINE_LIMITS.afterReloadMs*3;
  const error=await settleBaseline(l.ports,{...BASELINE_LIMITS,deadline}).catch(e=>e);
  expect(error).toBeInstanceOf(BaselineOutOfTime);expect(error.message).toMatch(/before reload \d/);
  expect(error.rounds.length).toBeGreaterThan(0);expect(error.rounds.length).toBeLessThan(BASELINE_LIMITS.rounds);
  expect(Date.now()).toBeLessThanOrEqual(deadline);
  // A deadline already passed while waiting for quiet ends the wait too.
  const busy=lab();const tick=()=>{busy.set(SAMPLES,[[1,++n]]);busy.timers.push([Date.now()+5_000,tick]);};tick();
  await expect(settleBaseline(busy.ports,{...BASELINE_LIMITS,deadline:Date.now()+30_000})).rejects.toBeInstanceOf(BaselineOutOfTime);
 });
 it('lists a cursor row the comparison admitted, not only absorbed ones',()=>{
  const rounds=[{round:1,reloadAt:0,quietAt:0,admitted:['Cursor rewritten on an empty page: k a -> a']}];
  expect(admittedLines('snapshot',rounds)).toEqual(['before snapshot round 1: Cursor rewritten on an empty page: k a -> a']);
  expect(absorbedLines('snapshot',rounds)).toEqual([]);
 });
 it('reports added thread metadata as live work',()=>{
  const rows:PluginKvRow[]=[];
  expect(reloadDelta({rows,meta:[],events:{},projects:{}},{rows,meta:[{thread_id:'thr_x',metadata_json:'{}'}],events:{},projects:{}})).toEqual({absorbed:['Added thread metadata: thr_x'],admitted:[],unexplained:[]});
  expect(reloadDelta({rows,meta:[],events:{},projects:{}},{rows,meta:[],events:{},projects:{}})).toEqual({absorbed:[],admitted:[],unexplained:[]});
 });
});

describe('baseline-only accepted pending repair',()=>{
 const id='route-outcome:proj_lab/thr_child/turn/hash',key=`route-outcome-pending:proj_lab/${encodeURIComponent(id)}`;
 const body={outcomeId:id,projectId:'proj_lab',threadId:'thr_child',parentId:'thr_coord',createdAt:1,kind:'result'};
 const row=(key:string,value:unknown)=>({key,value:JSON.stringify(value)});
 function reads(){
  const rows=[row(id,body),row(key,{outcomeId:id,threadId:body.threadId,parentId:body.parentId,createdAt:1}),row(`route-outcome-delivery:${id}`,{state:'accepted',at:2}),row(`route-outcome-decision:${encodeURIComponent(id)}`,{outcomeId:id,decision:'closed',at:3})];
  return {before:{rows,meta:[],events:{},projects:{}},after:{rows:rows.filter(r=>r.key!==key),meta:[],events:{},projects:{}}};
 }
 it('absorbs an exact stale marker with accepted receipt and closed decision, without native events',()=>{
  const {before,after}=reads();expect(reloadDelta(before,after)).toEqual({absorbed:[`Removed KV row: ${key}`],admitted:[],unexplained:[]});
  expect(()=>comparePluginKv(before.rows,after.rows)).toThrow(key);
 });
 it.each(['receipt','decision','body','custody'])('refuses missing or changed %s evidence',kind=>{
  const {before,after}=reads();
  if(kind==='receipt')after.rows=after.rows.filter(r=>!r.key.startsWith('route-outcome-delivery:'));
  if(kind==='decision')after.rows=after.rows.filter(r=>!r.key.startsWith('route-outcome-decision:'));
  if(kind==='body')after.rows[0]=row(id,{...body,summary:'changed'});
  if(kind==='custody')before.rows[1]=row(key,{outcomeId:id,threadId:'thr_other',parentId:body.parentId,createdAt:1});
  expect(reloadDelta(before,after).unexplained).toContain(`Removed KV row: ${key}`);
 });
});
