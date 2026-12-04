import {afterEach,expect,it,vi} from 'vitest';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {authorityFence,type Fence} from './authority-fence';
import {operationLabel} from './operation-scheduler';
import {OUTCOME_PREFIXES as P,outcomeKey,type OutcomeRecord} from './outcomes';
import {KV_KEYS as K} from '../types';
import {legacyAdoptedKey} from './legacy-outcomes';
const gate=()=>{let release!:()=>void;return {promise:new Promise<void>(r=>release=r),release:()=>release()};};
const spin=async()=>{for(let n=0;n<80;n++)await Promise.resolve();};
afterEach(async()=>{for(const stop of cleanup.splice(0))await stop();vi.restoreAllMocks();vi.useRealTimers();});

// R4: every journal read is preparation. It holds no key at all, so even the
// thread's own writer runs while it waits (on a751b3e2 the read held thread:h).
it.each(['brain','transition','getThread','isDescendant','getMetadata','usesNativeChildNotice','candidateFailure','outcomeHost'] as const)('R4 journal %s read holds no key: the same thread and its project write meanwhile',async port=>{
 // Each step waits on its own signal, not on a fixed microtask count that host I/O under load can outlast;
 // a read that held a key would leave the writers parked behind it and the test would never pass.
 const f=await admissionFixture(true),g=gate(),reached=gate(),wrote=gate(),projected=gate();let entered=false,writer=false,project=false;
 const full=port==='candidateFailure';
 if(full){vi.mocked(f.a.listChildren).mockResolvedValue([f.rows.get('h')!]);f.rows.get('h')!.status='error';f.rows.get('h')!.updatedAt=20;f.kv.set(outcomeKey(P.migration,'failures','proj_queue'),{at:1});f.a.candidateFailure=async()=>null;}
 const pause=async()=>{if(!entered&&!operationLabel()){entered=true;reached.release();await g.promise;}};
 const transition=port==='transition',name=transition?'kvGet':port;
 if(port==='brain'){const read=vi.mocked(f.brain.read).getMockImplementation()!;vi.spyOn(f.brain,'read').mockImplementation(async(...args)=>{await pause();return read(...args);});}
 else {const ports=f.a as unknown as Record<string,(...args:any[])=>Promise<any>>,read=ports[name]!;ports[name]=async(...args)=>{if(!transition||String(args[0]).startsWith('coordinator-transition'))await pause();return read(...args);};}
 const recovery=full?f.p.router.maintain('proj_queue'):f.p.router.maintain('proj_queue',false,['h']);await reached.promise;
 const thread=f.p.threadWrite('h',async()=>{writer=true;wrote.release();},'foreground-probe'),foreground=f.p.mutate('proj_queue',async()=>{project=true;projected.release();},'foreground-probe');await Promise.all([wrote.promise,projected.promise]);
 const passed=entered&&writer&&project;g.release();await Promise.all([recovery,thread,foreground]);
 expect(passed).toBe(true);
});

it.each(['transition','thread'] as const)('a %s revocation during nested reads prevents activity/intent writes',async kind=>{
 const f=await admissionFixture(true),g=gate();let entered=false;
 vi.mocked(f.a.outcomeHost).mockImplementation(async()=>{entered=true;await g.promise;return {seq:1,latestWork:{id:'ended',kind:'work',seq:1,running:false}};});
 const recovery=f.p.router.maintain('proj_queue',false,['h']);await spin();expect(entered).toBe(true);
 await authorityFence(f.a).revoke(kind,kind==='transition'?'proj_queue':'d',async()=>{});
 g.release();await recovery;
 expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();
 expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(false);
});

it('seed refuses its policy effect when revocation occurs during the cutover read',async()=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.kvGet.bind(f.a);let entered=false;
 f.a.kvGet=async key=>{const value=await read(key);if(key===outcomeKey(P.migration,'cutover','h')){entered=true;await g.promise;}return value as never;};
 const recovery=f.p.router.maintain('proj_queue',true,['h']);await spin();expect(entered).toBe(true);
 await authorityFence(f.a).revoke('transition','proj_queue',async()=>{});g.release();await recovery;
 expect(f.a.ensureOutcomePolicy).not.toHaveBeenCalled();
});

it('the activity stamp cannot advance after a started reminder settles across revocation',async()=>{
 const f=await admissionFixture(true),g=gate();
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:1,latestWork:{id:'ended',kind:'work',seq:1,running:false}});
 vi.mocked(f.a.sendOutcomeReminder).mockImplementation(async()=>{await g.promise;return {delivery:'sent'};});
 const recovery=f.p.router.maintain('proj_queue',false,['h']);await spin();expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(1);
 await authorityFence(f.a).revoke('transition','proj_queue',async()=>{});g.release();await recovery;
 expect(f.kv.get(f.p.router.outcomes.reminderKey('h','ended'))).toMatchObject({state:'accepted'});
 expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(false);
});

it('guarded insert refuses after record lookup but completes custody once its marker started',async()=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.kvGet.bind(f.a);let current=true;
 const record:OutcomeRecord={version:1,projectId:'proj_queue',threadId:'h',parentId:'d',turnId:'work',outcomeId:outcomeKey(P.record,'proj_queue','h','work','result'),kind:'result',summary:'result',evidence:[],implications:[],createdAt:0};
 f.a.kvGet=async key=>{const value=await read(key);if(key===record.outcomeId)await g.promise;return value as never;};
 const guarded=f.p.router.outcomes.insert.bind(f.p.router.outcomes) as (r:OutcomeRecord,guard?:()=>void)=>Promise<void>;
 const job=guarded(record,()=>{if(!current)throw Error('revoked');});await spin();current=false;g.release();
 await expect(job).rejects.toThrow('revoked');expect(f.kv.has(record.outcomeId)).toBe(false);
});

it('legacy adoption marker is first-wins inside a caller-owned project callback',async()=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.kvGet.bind(f.a);let entered=false;
 f.a.kvGet=async key=>{const value=await read(key);if(key===legacyAdoptedKey('proj_queue')&&!entered){entered=true;await g.promise;}return value as never;};
 const job=f.p.mutate('proj_queue',()=>f.p.router.adoptLegacy('proj_queue','c'),'caller-owned');await spin();
 const first={at:123,adopted:9,ignoredControls:2};f.kv.set(legacyAdoptedKey('proj_queue'),first);g.release();await job;
 expect(f.kv.get(legacyAdoptedKey('proj_queue'))).toEqual(first);
});

// R4: the retry is an effect after its KV intent, behind a fence compared right
// before threads.retry. A revocation after the intent sends nothing; the unissued
// intent stays for the next current activation.
it('R4 a revocation after the scheduled intent refuses the retry before the SDK call; a current activation issues it once',async()=>{
 const f=await admissionFixture(true),write=f.a.kvSet.bind(f.a);f.rows.get('h')!.status='error';f.a.retryTurn=vi.fn(async()=>{});
 let revoked=false;
 f.a.kvSet=async(key,value)=>{await write(key,value);if(key===K.routeRetryPrefix+'h'&&!revoked){revoked=true;authorityFence(f.a).begin('thread','h')();}};
 await f.p.router.failed({threadId:'h',requestId:'r1',attemptNumber:1});
 expect(f.a.retryTurn).not.toHaveBeenCalled();
 expect(f.kv.get(K.routeRetryPrefix+'h')).toMatchObject({requestId:'r1',state:'scheduled',issued:false});
 await f.p.router.maintain('proj_queue',true,['h']);await f.p.router.maintain('proj_queue',true,['h']);
 expect(f.a.retryTurn).toHaveBeenCalledTimes(1);expect(f.kv.get(K.routeRetryPrefix+'h')).toMatchObject({requestId:'r1',state:'scheduled',issued:true});
});

// R4 P2-2: a reminder sent from reconcile gets the fence captured before its reads, chain included, so
// the adapter's pre-SDK host check compares the captured chain (on a751b3e2 it got a chainless guard wrapper).
it('R4 a reconcile reminder carries the captured fence with its chain',async()=>{
 const f=await admissionFixture(true),authority=authorityFence(f.a);
 authority.chain=(projectId,threads)=>threads.map(id=>({id,projectId,parentThreadId:null,archived:false}));
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:1,latestWork:{id:'ended',kind:'work',seq:1,running:false}});
 const fences:Fence[]=[];vi.mocked(f.a.sendOutcomeReminder).mockImplementation(async(_id,_turn,fence)=>{fences.push(fence!);return {delivery:'sent'};});
 await f.p.router.maintain('proj_queue',false,['h']);
 expect(fences).toHaveLength(1);expect(fences[0]!.chain?.map(hop=>hop.id)).toEqual(expect.arrayContaining(['c','h']));
 expect(fences[0]!()).toBe(true);authority.begin('thread','h');expect(fences[0]!()).toBe(false);
 delete authority.chain;
});

// R4: failure facts come from the event payload. A terminal-event pass never
// re-reads the turn journal (candidateFailure); only the startup pass may.
it('R4 failure facts come from the event payload; an event pass never re-reads the journal',async()=>{
 const f=await admissionFixture(true);f.rows.get('h')!.status='error';f.rows.get('h')!.updatedAt=20;
 f.kv.set(outcomeKey(P.migration,'failures','proj_queue'),{at:1});
 const candidate=vi.fn(async()=>({requestId:'reread',createdAt:10}));f.a.candidateFailure=candidate;f.a.retryTurn=vi.fn(async()=>{});
 await f.p.router.maintain('proj_queue',false,['h']);
 expect(candidate).not.toHaveBeenCalled();expect(f.kv.has(K.routeRetryPrefix+'h')).toBe(false);
 await f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'from-event',attemptNumber:1}]);
 expect(candidate).not.toHaveBeenCalled();
 expect(f.a.retryTurn).toHaveBeenCalledExactlyOnceWith('h','from-event',expect.any(Number));
 // A second failure in the payload settles failedTwice without a reread.
 await f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'again',attemptNumber:2,reason:'boom'}]);
 expect(candidate).not.toHaveBeenCalled();expect(f.kv.get(K.routeRetryPrefix+'h')).toMatchObject({requestId:'again',state:'failedTwice',reason:'boom'});
});

it('an insertion whose marker began before revocation always settles its body and pointer',async()=>{
 const f=await admissionFixture(true),g=gate(),write=f.a.kvSet.bind(f.a);let current=true;
 const record:OutcomeRecord={version:1,projectId:'proj_queue',threadId:'h',parentId:'d',turnId:'work',outcomeId:outcomeKey(P.record,'proj_queue','h','work','result'),kind:'result',summary:'result',evidence:[],implications:[],createdAt:0};
 f.a.kvSet=async(key,value)=>{await write(key,value);if(key===f.p.router.outcomes.pendingKey(record.projectId,record.outcomeId))await g.promise;};
 const job=f.p.router.outcomes.insert(record,()=>{if(!current)throw Error('revoked');});await spin();current=false;g.release();await job;
 expect(f.kv.get(record.outcomeId)).toEqual(record);expect(await f.p.router.outcomes.latestTerminal('proj_queue','h')).toBeDefined();
});

// R2: a capture taken while a revocation is in progress never authorizes (odd
// generation), so recovery stops before its first host read.
it('a capture made during revocation never authorizes',async()=>{
 const f=await admissionFixture(true),revoker=gate(),read=gate();let entered=false;
 const revocation=authorityFence(f.a).revoke('transition','proj_queue',()=>revoker.promise);
 vi.mocked(f.a.outcomeHost).mockImplementation(async()=>{entered=true;await read.promise;return {seq:0};});
 const recovery=f.p.router.maintain('proj_queue',false,['h']);await spin();const reached=entered;
 revoker.release();await revocation;read.release();await recovery;
 expect(reached).toBe(false);expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(false);
});

it('disposal drains a started reminder and starts no next child unit',async()=>{
 const f=await admissionFixture(true),g=gate();
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:1,latestWork:{id:'ended',kind:'work',seq:1,running:false}});
 vi.mocked(f.a.sendOutcomeReminder).mockImplementation(async()=>{await g.promise;return {delivery:'sent'};});
 // Production passes run in maintenance, so unload drains the started effect and its settlement.
 const recovery=f.p.maintenance.run('journal:proj_queue',()=>f.p.router.maintain('proj_queue',false,['h','d2']));await spin();
 const stop=f.stop();g.release();await Promise.all([recovery,stop]);
 expect(f.a.sendOutcomeReminder).toHaveBeenCalledExactlyOnceWith('h','ended',expect.any(Function));
 expect(f.kv.get(f.p.router.outcomes.reminderKey('h','ended'))).toMatchObject({state:'accepted'});
});

it('unload during membership preparation stops before the next host read or activity commit',async()=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.isDescendant.bind(f.a);let entered=false;
 f.a.isDescendant=async(...args)=>{const value=await read(...args);if(args[0]==='h'){entered=true;await g.promise;}return value;};
 const metadata=vi.spyOn(f.a,'getMetadata');
 const recovery=f.p.maintenance.run('activation:proj_queue',()=>f.p.router.maintain('proj_queue',true,['h']));
 await spin();expect(entered).toBe(true);const stop=f.stop();g.release();await Promise.all([recovery,stop]);
 expect(metadata.mock.calls.filter(([id])=>id==='h')).toHaveLength(0);
 expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(false);
});

it('disposal records each drain phase and diagnostic failures cannot prevent cleanup',async()=>{
 const f=await admissionFixture(true),events:string[]=[];
 f.a.deliveryLog=line=>{events.push(line);if(line.includes('"phase":"start"'))throw Error('logger unavailable');};
 await f.stop();
 const phases=events.filter(line=>line.startsWith('wprojects-dispose ')).map(line=>JSON.parse(line.slice('wprojects-dispose '.length)));
 expect(phases.map(({name,phase})=>[name,phase])).toEqual([
  ['maintenance','start'],['maintenance','end'],['scheduler','start'],['scheduler','end'],['once','start'],['once','end'],
 ]);
 expect(phases.every(p=>Number.isFinite(p.at)&&p.ms>=0)).toBe(true);
});

it('emits the existing hold diagnostics with thread-only ownership after a slow commit',async()=>{
 const f=await admissionFixture(true),g=gate();vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(1000);
 const get=f.a.kvGet.bind(f.a);let entered=false;
 f.a.kvGet=async key=>{if(operationLabel()==='journal-record'&&!entered){entered=true;await g.promise;}return get(key) as never;};
 const work=f.p.router.maintain('proj_queue',false,['h']);await spin();vi.setSystemTime(1600);g.release();await work;
 expect(vi.mocked(f.a.deliveryLog!).mock.calls.map(([line])=>line).some(line=>line.startsWith('wprojects-hold ')&&line.includes('thread:h')&&!line.includes('project:proj_queue'))).toBe(true);
});

it('rotation preparation/facts and maintain adoption drain on a fresh project retaining terminal facts',async()=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.kvGet.bind(f.a);let arrivals=0;
 f.a.contextUsage=vi.fn(async()=>162_000);f.a.restartCoordinator=vi.fn(async()=>{});
 f.a.projectName=vi.fn(async()=> 'Project');f.a.renameThread=vi.fn(async()=>{});
 f.kv.set(K.helperOutboxPrefix+'c',{projectId:'proj_queue',entries:[{directionId:'d',helperId:'h',key:'terminal',at:1,terminal:true,failed:true}]});
 f.a.kvGet=async key=>{const value=await read(key);if(key===legacyAdoptedKey('proj_queue')&&++arrivals<=2)await g.promise;return value as never;};
 const facts=vi.spyOn(f.p.router,'readState');
 const rotation=f.p.rotation.afterTurn(f.rows.get('c')!,null),maintain=f.p.router.maintain('proj_queue');
 // Bounded by time, not by a turn count: under a loaded full run both reach the read later.
 for(const end=Date.now()+5000;arrivals<2&&Date.now()<end;)await new Promise<void>(resolve=>setImmediate(resolve));
 const overlapped=arrivals>=2;g.release();await Promise.all([rotation,maintain]);
 expect(overlapped).toBe(true);expect(facts).toHaveBeenCalled();
 const records=[...f.kv].filter(([key])=>key.startsWith(P.record)).map(([,value])=>value as OutcomeRecord);
 expect(records).toHaveLength(1);expect(f.kv.get(P.delivery+records[0]!.outcomeId)).toMatchObject({state:'delivery-failed',reason:'legacy-transport-exhausted'});
 expect(f.kv.get(legacyAdoptedKey('proj_queue'))).toMatchObject({adopted:1});
});

it('a duplicate fallback insertion still checks authority after the record lookup',async()=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.kvGet.bind(f.a);let current=true;
 const record:OutcomeRecord={version:1,projectId:'proj_queue',threadId:'h',parentId:'d',turnId:'work',outcomeId:outcomeKey(P.record,'proj_queue','h','work','result'),kind:'result',summary:'result',evidence:[],implications:[],createdAt:0};f.kv.set(record.outcomeId,record);
 f.a.kvGet=async key=>{const value=await read(key);if(key===record.outcomeId)await g.promise;return value as never;};
 const job=f.p.router.outcomes.insert(record,()=>{if(!current)throw Error('revoked');});await spin();current=false;g.release();
 await expect(job).rejects.toThrow('revoked');
});

it('rechecks the guard after waiting for the shared insertion marker chain',async()=>{
 const f=await admissionFixture(true),g=gate(),write=f.a.kvSet.bind(f.a);let current=true,paused=false;
 const record:OutcomeRecord={version:1,projectId:'proj_queue',threadId:'h',parentId:'d',turnId:'work',outcomeId:outcomeKey(P.record,'proj_queue','h','work','result'),kind:'result',summary:'result',evidence:[],implications:[],createdAt:0};
 f.a.kvSet=async(key,value)=>{await write(key,value);if(key===f.p.router.outcomes.pendingKey(record.projectId,record.outcomeId)&&!paused){paused=true;await g.promise;}};
 const first=f.p.router.outcomes.insert(record);await spin();
 const second=f.p.router.outcomes.insert(record,()=>{if(!current)throw Error('revoked');});await spin();current=false;g.release();
 await first;await expect(second).rejects.toThrow('revoked');expect(f.kv.get(record.outcomeId)).toEqual(record);
});


it.each(['replacement','reparent','disable','ancestor-resolve','coordinator-resolve','archive','delete'] as const)('rejects %s preparation and lets a later current pass reconsider it',async change=>{
 const f=await admissionFixture(true),g=gate();let entered=false;
 const host={seq:1,latestWork:{id:'ended',kind:'work' as const,seq:1,running:false}};
 vi.mocked(f.a.outcomeHost).mockImplementation(async()=>{entered=true;await g.promise;return host;});
 const recovery=f.p.router.maintain('proj_queue',false,['h']);await spin();expect(entered).toBe(true);
 const fence=authorityFence(f.a);
 if(change==='archive'||change==='delete')fence.observed('h');
 else await fence.revoke(change==='replacement'||change==='disable'?'transition':'thread',change==='replacement'||change==='disable'?'proj_queue':change==='coordinator-resolve'?'c':change==='ancestor-resolve'?'d':'h',async()=>{});
 g.release();await recovery;
 expect(f.a.sendOutcomeReminder).not.toHaveBeenCalled();expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(false);
 // The revoked generation is not a durable cursor: unchanged current facts can be reconsidered.
 await f.p.router.maintain('proj_queue',false,['h']);
 expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(1);expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(true);
});

it.each(['legacy','failures'] as const)('refuses the %s marker after revocation during its project check-and-set read',async marker=>{
 const f=await admissionFixture(true),g=gate(),read=f.a.kvGet.bind(f.a);let entered=false;
 const key=marker==='legacy'?legacyAdoptedKey('proj_queue'):outcomeKey(P.migration,'failures','proj_queue');
 f.a.kvGet=async name=>{const value=await read(name);if(name===key&&operationLabel()==='journal-record'&&f.p.scheduler.owners(['project:proj_queue']).length){entered=true;await g.promise;}return value as never;};
 const work=f.p.router.maintain('proj_queue');await spin();expect(entered).toBe(true);
 await authorityFence(f.a).revoke('transition','proj_queue',async()=>{});g.release();await work;
 expect(f.kv.has(key)).toBe(false);
 await f.p.router.maintain('proj_queue');expect(f.kv.has(key)).toBe(true);
});

it.each(['read','write'] as const)('a failed %s does not finish the project scan or poison later admission',async failure=>{
 const f=await admissionFixture(true);vi.mocked(f.a.listChildren).mockResolvedValue([f.rows.get('h')!]);
 const fault=Error('injected '+failure),member=f.a.isDescendant.bind(f.a),write=f.a.kvSet.bind(f.a);let failed=false;
 if(failure==='read')f.a.isDescendant=async(id,ancestor)=>{if(id==='h'&&!failed){failed=true;throw fault;}return member(id,ancestor);};
 else f.a.kvSet=async(key,value)=>{if(key===outcomeKey(P.observed,'activity','h')&&!failed){failed=true;throw fault;}return write(key,value);};
 await expect(f.p.router.maintain('proj_queue')).rejects.toBe(fault);
 expect(f.kv.has(outcomeKey(P.migration,'failures','proj_queue'))).toBe(false);
 await f.p.router.maintain('proj_queue');expect(f.kv.has(outcomeKey(P.migration,'failures','proj_queue'))).toBe(true);
});

it('overlapping maintain passes release a child to its explicit outcome without losing it',async()=>{
 const f=await admissionFixture(true),g=gate(),get=f.a.getThread.bind(f.a);let paused=false;
 f.a.getThread=async id=>{if(id==='h'&&!paused){paused=true;await g.promise;}return get(id);};
 const first=f.p.router.maintain('proj_queue',false,['h','h']);await spin();
 const second=f.p.router.maintain('proj_queue',false,['h']);
 const report=f.p.invoke('wprojects_outcome',{kind:'result',summary:'explicit child result'},f.ctx('h'));
 await spin();g.release();await Promise.all([first,second,report]);
 const records=[...f.kv].filter(([key])=>key.startsWith(P.record)).map(([,value])=>value as OutcomeRecord);
 expect(records.filter(r=>r.summary==='explicit child result')).toHaveLength(1);
 // One decision commit per pass (each pass dedupes its ids); the reminder adds its own short commits.
 expect(f.events.filter(e=>e.phase==='admit'&&e.label==='journal-record'&&e.keys.includes('thread:h')).length).toBeGreaterThanOrEqual(2);
});

it('legacy preparation refuses its receipt and scan marker after a dependency revocation',async()=>{
 const f=await admissionFixture(true),g=gate(),get=f.a.getMetadata.bind(f.a);let paused=false;
 f.kv.set(K.helperOutboxPrefix+'c',{projectId:'proj_queue',entries:[{directionId:'d',helperId:'h',key:'terminal',at:1,terminal:true,failed:true}]});
 f.a.getMetadata=async id=>{const value=await get(id);if(id==='d'&&!paused){paused=true;await g.promise;}return value;};
 const recovery=f.p.router.maintain('proj_queue');await spin();expect(paused).toBe(true);
 await authorityFence(f.a).revoke('thread','d',async()=>{});g.release();await recovery;
 expect([...f.kv.keys()].some(key=>key.startsWith(P.record)||key.startsWith(P.delivery))).toBe(false);
 expect(f.kv.has(legacyAdoptedKey('proj_queue'))).toBe(false);
 await f.p.router.maintain('proj_queue');expect(f.kv.has(legacyAdoptedKey('proj_queue'))).toBe(true);
});

it('legacy receipt start retains insertion custody across revocation without completing the scan',async()=>{
 const f=await admissionFixture(true),g=gate(),write=f.a.kvSet.bind(f.a);let paused=false;
 f.kv.set(K.helperOutboxPrefix+'c',{projectId:'proj_queue',entries:[{directionId:'d',helperId:'h',key:'terminal',at:1,terminal:true,failed:true}]});
 f.a.kvSet=async(key,value)=>{await write(key,value);if(key.startsWith(P.delivery)&&!paused){paused=true;await g.promise;}};
 const work=f.p.router.maintain('proj_queue');await spin();expect(paused).toBe(true);
 await authorityFence(f.a).revoke('transition','proj_queue',async()=>{});g.release();await work;
 const records=[...f.kv].filter(([key])=>key.startsWith(P.record));expect(records).toHaveLength(1);
 expect(f.kv.get(P.delivery+records[0]![0])).toMatchObject({state:'delivery-failed'});
 expect(f.kv.has(legacyAdoptedKey('proj_queue'))).toBe(false);
});

it('a crash after the terminal receipt is recoverable without completing the legacy scan',async()=>{
 const f=await admissionFixture(true),write=f.a.kvSet.bind(f.a);let failed=false;
 f.kv.set(K.helperOutboxPrefix+'c',{projectId:'proj_queue',entries:[{directionId:'d',helperId:'h',key:'terminal',at:1,terminal:true,failed:true}]});
 f.a.kvSet=async(key,value)=>{if(key.startsWith(P.record)&&!failed){failed=true;throw Error('crash after receipt');}await write(key,value);};
 await expect(f.p.router.maintain('proj_queue')).rejects.toThrow('crash after receipt');
 expect(f.kv.has(legacyAdoptedKey('proj_queue'))).toBe(false);
 const receipt=[...f.kv].find(([key])=>key.startsWith(P.delivery))!;expect(receipt[1]).toMatchObject({state:'delivery-failed'});
 await f.p.router.maintain('proj_queue');
 expect([...f.kv.keys()].filter(key=>key.startsWith(P.record))).toHaveLength(1);expect(f.kv.get(receipt[0])).toEqual(receipt[1]);
});

it.each([false,true])('a revoked child does not stop siblings, rearm or the activation stale pass (activation=%s)',async activation=>{
 const f=await admissionFixture(true),g=gate();let entered=false;
 vi.mocked(f.a.listChildren).mockResolvedValue([f.rows.get('h')!,f.rows.get('d2')!]);
 vi.mocked(f.a.outcomeHost).mockImplementation(async id=>{if(id==='h'){entered=true;await g.promise;}return {seq:1,latestWork:{id:'work-'+id,kind:'work',seq:1,running:true}};});
 f.rows.get('d2')!.status='error';f.kv.set(K.routeRetryPrefix+'d2',{requestId:'lost',state:'scheduled',issued:false,dueAt:1});f.a.retryTurn=vi.fn(async()=>{});
 const rearm=vi.spyOn(f.p.router.outcomeDelivery,'rearm').mockResolvedValue(),flush=vi.spyOn(f.p.router,'flush').mockResolvedValue();
 const stale=vi.spyOn(f.p.router.stale,'maintain').mockResolvedValue();
 const recovery=f.p.router.maintain('proj_queue',activation);await spin();expect(entered).toBe(true);
 await authorityFence(f.a).revoke('thread','h',async()=>{});g.release();await recovery;
 expect(f.kv.has(outcomeKey(P.observed,'activity','h'))).toBe(false);
 expect(f.kv.has(outcomeKey(P.observed,'activity','d2'))).toBe(true);
 expect(f.kv.has(outcomeKey(P.migration,'failures','proj_queue'))).toBe(true);
 expect(rearm).not.toHaveBeenCalled();expect(flush).toHaveBeenCalledWith('c',1);
 if(activation){expect(f.a.retryTurn).toHaveBeenCalledTimes(1);expect(f.kv.get(K.routeRetryPrefix+'d2')).toMatchObject({issued:true});expect(stale).toHaveBeenCalledWith('proj_queue');}
});

it('a revoked legacy entry skips only that entry and leaves its adoption marker open',async()=>{
 const f=await admissionFixture(true),g=gate(),get=f.a.getThread.bind(f.a);let entered=false;
 f.rows.set('h2',f.row('h2','d2'));
 f.kv.set(K.helperOutboxPrefix+'c',{projectId:'proj_queue',entries:[{directionId:'d',helperId:'h',key:'revoked',at:1},{directionId:'d2',helperId:'h2',key:'valid',at:2}]});
 f.a.getThread=async id=>{const t=await get(id);if(id==='h'&&!entered){entered=true;await g.promise;}return t;};
 const rearm=vi.spyOn(f.p.router.outcomeDelivery,'rearm').mockResolvedValue(),flush=vi.spyOn(f.p.router,'flush').mockResolvedValue();
 const recovery=f.p.router.maintain('proj_queue');await spin();expect(entered).toBe(true);
 await authorityFence(f.a).revoke('thread','h',async()=>{});g.release();await recovery;
 expect([...f.kv].filter(([key])=>key.startsWith(P.record)).map(([,value])=>(value as OutcomeRecord).threadId)).toContain('h2');
 expect(f.kv.has(legacyAdoptedKey('proj_queue'))).toBe(false);expect(f.kv.has(outcomeKey(P.migration,'failures','proj_queue'))).toBe(true);
 expect(rearm).not.toHaveBeenCalled();expect(flush).toHaveBeenCalled();
});

it('project revocation stops siblings and the activation stale pass; no project timer exists to start',async()=>{
 const f=await admissionFixture(true),g=gate();let entered=false;
 vi.mocked(f.a.listChildren).mockResolvedValue([f.rows.get('h')!,f.rows.get('d2')!]);
 vi.mocked(f.a.outcomeHost).mockImplementation(async()=>{entered=true;await g.promise;return {seq:0};});
 const stale=vi.spyOn(f.p.router.stale,'maintain').mockResolvedValue();
 const rearm=vi.spyOn(f.p.router.outcomeDelivery,'rearm').mockResolvedValue();
 const work=f.p.router.maintain('proj_queue',true);await spin();expect(entered).toBe(true);
 await authorityFence(f.a).revoke('transition','proj_queue',async()=>{});g.release();await work;
 expect(stale).not.toHaveBeenCalled();expect(rearm).not.toHaveBeenCalled();
 expect('start' in f.p.router.stale).toBe(false);
 expect(f.kv.has(outcomeKey(P.observed,'activity','d2'))).toBe(false);
});

// R4 review P1-1: the scheduled intent is visible between its commit and the
// threads.retry effect. A duplicate attempt-1 fact of the same request (in one
// batch, through the coalescer, or while the retry runs) and a concurrent
// activation pass neither re-issue the retry nor report a false failure.
const failureRecords=(f:Awaited<ReturnType<typeof admissionFixture>>)=>[...f.kv.keys()].filter(k=>k.includes('native-failure'));
const retried=(f:Awaited<ReturnType<typeof admissionFixture>>,n:number)=>{
 expect(f.a.retryTurn).toHaveBeenCalledTimes(n);
 expect(f.kv.get(K.routeRetryPrefix+'h')).toMatchObject({requestId:'r1',state:'scheduled',issued:true});
 expect(failureRecords(f)).toEqual([]);
};
it('R4 a duplicate attempt-1 turn.failed in one batch retries once and reports no failure',async()=>{
 const f=await admissionFixture(true);f.rows.get('h')!.status='error';f.a.retryTurn=vi.fn(async()=>{});
 const e={threadId:'h',requestId:'r1',attemptNumber:1};
 await f.p.router.maintain('proj_queue',false,['h'],[e,e]);
 retried(f,1);
});
it('R4 a duplicate attempt-1 turn.failed while the retry is in flight retries once and reports no failure',async()=>{
 const f=await admissionFixture(true),g=gate();f.rows.get('h')!.status='error';
 f.a.retryTurn=vi.fn(async()=>{if(vi.mocked(f.a.retryTurn).mock.calls.length===1)await g.promise;});
 const e={threadId:'h',requestId:'r1',attemptNumber:1};
 const first=f.p.router.maintain('proj_queue',false,['h'],[e]);await spin();
 const second=f.p.router.maintain('proj_queue',false,['h'],[e]);await spin();
 g.release();await Promise.all([first,second]);
 retried(f,1);
});
it('R4 an activation pass while the event retry is in flight does not issue it again',async()=>{
 const f=await admissionFixture(true),g=gate();f.rows.get('h')!.status='error';
 f.a.retryTurn=vi.fn(async()=>{if(vi.mocked(f.a.retryTurn).mock.calls.length===1)await g.promise;});
 const first=f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'r1',attemptNumber:1}]);await spin();
 const activation=f.p.router.maintain('proj_queue',true,['h']);await spin();
 g.release();await Promise.all([first,activation]);
 retried(f,1);
});
it('R4 a second attempt of the same request is still a final failure',async()=>{
 const f=await admissionFixture(true);f.rows.get('h')!.status='error';f.a.retryTurn=vi.fn(async()=>{});
 await f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'r1',attemptNumber:1}]);
 await f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'r1',attemptNumber:2}]);
 expect(f.a.retryTurn).toHaveBeenCalledTimes(1);
 expect(f.kv.get(K.routeRetryPrefix+'h')).toMatchObject({requestId:'r1',state:'failedTwice'});
 expect(failureRecords(f).length).toBeGreaterThan(0);
});
