import {afterEach,expect,it,vi} from 'vitest';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {operationLabel} from './operation-scheduler';
import {OUTCOME_PREFIXES as P,outcomeKey} from './outcomes';
import {KV_KEYS as K,TOOL_NAMES} from '../types';
import {config,stats} from './tool-concurrency/config';
import {installVirtualClock,createLatencyTape,deferred} from './tool-concurrency/virtual-runtime';
import {registeredToolDriver} from './tool-concurrency/registered-tools';
import {legacyAdoptedKey} from './legacy-outcomes';

afterEach(async()=>{for(const stop of cleanup.splice(0))await stop();vi.restoreAllMocks();vi.useRealTimers();});
const receipt=(name:string,value:unknown)=>{if(process.env.BB_THREAD_STORAGE)writeFileSync(join(process.env.BB_THREAD_STORAGE,name),JSON.stringify(value,null,2)+'\n');};
async function scenarioFixture(){
 const f=await admissionFixture(true);
 f.a.markResolved=async(id,resolved)=>{f.metadata.set(id,{...f.metadata.get(id),resolved});};
 return f;
}
const succeeded=(value:unknown)=>typeof value==='object'&&value!==null&&'ok' in value&&value.ok===true;

it('S2c thirty-child project holds and other-child admission under the fixed H0 tape',async()=>{
 const f=await scenarioFixture(),clock=installVirtualClock(),tape=createLatencyTape();
 // Avoid unrelated digest/activation work; these ports do not own journal-record intervals.
 vi.spyOn(f.p.router,'flush').mockResolvedValue();vi.spyOn(f.p.router.stale,'maintain').mockResolvedValue();
 f.rows.clear();f.rows.set('c',f.row('c',null));for(let i=0;i<30;i++)f.rows.set('child'+i,f.row('child'+i,'c'));f.rows.set('other',f.row('other','c'));
 vi.mocked(f.a.listChildren).mockImplementation(async()=>[...f.rows.values()].filter(t=>t.id!=='c'));
 const samples:Record<string,number[]>={},hostInsideProject:string[]=[];
 const delay=async(port:string,anchors:readonly[number,number,number])=>{const ms=tape.sample(1,port,anchors);(samples[port]??=[]).push(ms);await clock.sleep(ms);};
 const get=f.a.getThread.bind(f.a);
 f.a.getThread=async id=>{
  if(operationLabel()==='journal-record'){
   if(f.p.scheduler.owners(['project:proj_queue']).some(o=>o.label==='journal-record'))hostInsideProject.push('getThread');
   await delay('journalRead',config.latency.journalRead);
  }return get(id);
 };
 const ownProject=()=>operationLabel()==='journal-record'&&f.p.scheduler.owners(['project:proj_queue']).some(o=>o.label==='journal-record');
 const brainRead=vi.mocked(f.brain.read).getMockImplementation()!;
 vi.spyOn(f.brain,'read').mockImplementation(async(...args)=>{if(ownProject())hostInsideProject.push('brain.read');return brainRead(...args);});
 for(const name of ['isDescendant','getMetadata','listChildren','outcomeHost','usesNativeChildNotice','kvList'] as const){
  const ports=f.a as unknown as Record<string,(...args:any[])=>Promise<any>>,original=ports[name]!;
  ports[name]=async(...args)=>{if(ownProject())hostInsideProject.push(name);await delay('read.'+name,config.latency.read);return original(...args);};
 }
 const read=f.a.kvGet.bind(f.a),write=f.a.kvSet.bind(f.a);
 f.a.kvGet=async key=>{if(ownProject()&&![legacyAdoptedKey('proj_queue'),outcomeKey(P.migration,'failures','proj_queue')].includes(key))hostInsideProject.push('kvGet:'+key);await delay('kv',config.latency.kv);return read(key) as never;};
 f.a.kvSet=async(key,value)=>{await delay('kv',config.latency.kv);return write(key,value);};
 const work=f.p.router.maintain('proj_queue',false,['child0','child1','child2','child3','child4','child5','child6','child7','child8','child9','child10','child11','child12','child13','child14','child15','child16','child17','child18','child19','child20','child21','child22','child23','child24','child25','child26','child27','child28','child29']);
 await clock.advance(1);
 const driver=registeredToolDriver(f.p);
 const bursts:Promise<unknown>[]=[];
 for(let at=2000;at<=60000;at+=2000)setTimeout(()=>{bursts.push(driver.invoke(TOOL_NAMES.resolve,{threadId:'other',resolved:true,receipt:{none:'test close'}},f.ctx('c')).catch(error=>({error:String(error)})));},at);
 const other=driver.invoke(TOOL_NAMES.resolve,{threadId:'other',resolved:true,receipt:{none:'test close'}},f.ctx('c')).catch(error=>({error:String(error)}));
 const project=f.p.mutate('proj_queue',async()=>{},'project-only-probe');
 const [,otherResult]=await clock.settle(Promise.all([work,other,project]),2_000_000,100);
 await clock.advance(60000);const burstResults=await clock.settle(Promise.all(bursts),20000,100);
 // Fresh-project marker epochs: same real fixture reset between complete, drained scans.
 // Existing cutovers are intentionally absent so project hold assertions have >=20 samples.
 f.a.listChildren=async()=>[];
 for(let i=0;i<20;i++){
  f.kv.delete(legacyAdoptedKey('proj_queue'));f.kv.delete(outcomeKey(P.migration,'failures','proj_queue'));
  await clock.settle(f.p.router.maintain('proj_queue'),30_000,50);
 }
 const metrics=f.p.scheduler.diagnostics();
 const refusals=f.events.filter(e=>e.phase==='cancel'&&e.priority==='foreground'&&e.ownerDetails?.some(o=>o.label==='journal-record'));
 const result={supportSha:'36c61777',seed:config.seed,project:metrics['project/journal-record']?.hold,thread:metrics['thread/journal-record']?.hold,otherChildAndProjectRefusals:refusals.length,successfulForegroundCalls:[otherResult,...burstResults].filter(succeeded).length,foregroundCalls:1+burstResults.length,hostInsideProject,hostLatencies:Object.fromEntries(Object.entries(samples).map(([k,v])=>[k,{...stats(v),samples:v}]))};
 receipt('s2c-harness-project.json',result);
 expect(result.hostInsideProject).toEqual([]);
 expect(result.project!.count).toBeGreaterThanOrEqual(20);expect(result.project!.p95).toBeLessThan(300);expect(result.project!.max).toBeLessThan(1000);
 expect(result.otherChildAndProjectRefusals).toBe(0);
 expect(result.successfulForegroundCalls).toBe(result.foregroundCalls);
 await clock.settle(f.stop(),1000);clock.restore();
});

it.each(['reminder','retry'] as const)('reports same-child writers during %s dispatch without asserting zero refusals',async effect=>{
 const f=await scenarioFixture(),clock=installVirtualClock(),sdk=deferred<void>();let entered=false;
 vi.spyOn(f.p.router,'flush').mockResolvedValue();
 if(effect==='reminder'){
  vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:1,latestWork:{id:'ended',kind:'work',seq:1,running:false}});
  vi.mocked(f.a.sendOutcomeReminder).mockImplementation(async()=>{entered=true;await sdk.promise;return {delivery:'sent'};});
 }else{
  f.rows.get('h')!.status='error';f.rows.get('h')!.updatedAt=20;
  f.a.retryTurn=vi.fn(async()=>{entered=true;await sdk.promise;});
 }
 // R4: the failure fact is the turn.failed payload, not a journal reread.
 const work=f.p.router.maintain('proj_queue',false,['h'],effect==='retry'?[{threadId:'h',requestId:'lost',attemptNumber:1}]:[]);await clock.advance(1);expect(entered).toBe(true);
 // A real new turn is already running before its callback reports an outcome.
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:2,active:{id:'t',kind:'work',seq:2,running:true},latestWork:{id:'t',kind:'work',seq:2,running:true}});
 const driver=registeredToolDriver(f.p);
 const calls=await clock.settle(Promise.all([
  driver.invoke(TOOL_NAMES.resolve,{threadId:'h',resolved:true,receipt:{none:'test close'}},f.ctx('c')).catch(error=>({error:String(error)})),
  driver.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'real child result'},f.ctx('h')).catch(error=>({error:String(error)})),
 ]),10_000,100);
 sdk.resolve();await clock.settle(work,20_000,100);
 // The result precedes the ordinary close, so its trusted active-turn proof remains valid.
 const callsAfterSettlement=[
  await clock.settle(driver.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'settled child result'},f.ctx('h')).catch(error=>({error:String(error)})),10_000,100),
  await clock.settle(driver.invoke(TOOL_NAMES.resolve,{threadId:'h',resolved:true,receipt:{none:'test close'}},f.ctx('c')).catch(error=>({error:String(error)})),10_000,100),
 ];
 const result={effect,status:'reported, not asserted',calls,callsAfterSettlement,refusals:f.events.filter(e=>e.phase==='cancel'&&e.priority==='foreground').map(e=>({tool:e.label,owners:e.ownerDetails})),threadHold:f.p.scheduler.diagnostics()['thread/journal-record']?.hold,projectHold:f.p.scheduler.diagnostics()['project/journal-record']?.hold??null,followUp:'S2g / thr_pusqivqzqh'};
 receipt('s2c-harness-same-child-'+effect+'.json',result);
 expect(result.calls).toHaveLength(2); // Sample coverage only; refusals/holds deliberately have no target.
 await clock.settle(f.stop(),1000);clock.restore();
});

it('a separate 15s journal read spike allows another thread and project writer through',async()=>{
 const f=await admissionFixture(true),clock=installVirtualClock();let entered=false,finished=false;
 const get=f.a.getThread.bind(f.a);
 f.a.getThread=async id=>{if(!entered){entered=true;await clock.sleep(15_000);}return get(id);};
 const work=f.p.router.maintain('proj_queue',false,['h']);await clock.advance(1);
 const probe=f.p.mutate('proj_queue',async()=>{finished=true;},'spike-probe');await clock.advance(1999);
 const passed=finished;await clock.settle(Promise.all([work,probe]),30_000,100);
 expect(passed).toBe(true);await clock.settle(f.stop(),1000);clock.restore();
});

it('captures the complete valid non-revoking journal/effect trace for baseline comparison',async()=>{
 const f=await admissionFixture(true),clock=installVirtualClock();
 vi.spyOn(f.p.router,'flush').mockResolvedValue();
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:1,latestWork:{id:'ended',kind:'work',seq:1,running:false}});
 f.a.retryTurn=vi.fn(async()=>{});f.a.candidateFailure=vi.fn(async()=>({requestId:'lost',createdAt:10}));
 await clock.settle(f.p.router.maintain('proj_queue',false,['h']),10_000);
 const reminderKey=f.p.router.outcomes.reminderKey('h','ended');f.kv.set(reminderKey,{...f.kv.get(reminderKey) as object,lastText:'captured work text'});
 f.a.idleSignals=vi.fn(async()=>({pending:false,busy:false,queuedWork:'none' as const,backgroundRunning:false}));
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:2,latestWork:{id:'ended',kind:'work',seq:1,running:false},latest:{id:'self-reminder',kind:'reminder',logicalTurn:'ended',seq:2,running:false}});
 f.rows.get('h')!.updatedAt=2;await clock.settle(f.p.router.maintain('proj_queue',false,['h']),10_000);
 expect([...f.kv.keys()].some(key=>key.includes('final-message'))).toBe(true);
 f.kv.set(outcomeKey(P.migration,'failures','proj_queue'),{at:1});f.rows.get('h')!.status='error';f.rows.get('h')!.updatedAt=20;
 await clock.settle(f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'lost',attemptNumber:1}]),10_000);
 // Second native failure, eligibility skips, native notice suppression and activation use the same facts/clock on both revisions.
 const nextFailureAt=(f.kv.get(K.routeRetryPrefix+'h') as {dueAt:number}).dueAt+1;
 f.rows.get('h')!.updatedAt=nextFailureAt+1;
 await clock.settle(f.p.router.maintain('proj_queue',false,['h'],[{threadId:'h',requestId:'lost-again',attemptNumber:2}]),10_000);
 f.metadata.set('h',{resolved:true});await clock.settle(f.p.router.maintain('proj_queue',false,['h']),10_000);f.metadata.delete('h');
 f.rows.get('h')!.archivedAt=1;await clock.settle(f.p.router.maintain('proj_queue',false,['h']),10_000);f.rows.get('h')!.archivedAt=null;
 f.rows.get('h')!.status='idle';f.rows.get('h')!.updatedAt=8000;
 vi.mocked(f.a.usesNativeChildNotice!).mockResolvedValue(true);await clock.settle(f.p.router.maintain('proj_queue',false,['h']),10_000);
 vi.mocked(f.a.usesNativeChildNotice!).mockResolvedValue(false);await clock.settle(f.p.router.maintain('proj_queue',true,['h']),10_000);
 f.kv.set(K.helperOutboxPrefix+'c',{projectId:'proj_queue',entries:[{directionId:'d',helperId:'h',key:'terminal',at:1,terminal:true,failed:true}]});
 await clock.settle(f.p.router.maintain('proj_queue'),10_000);
 receipt('s2c-valid-trace.json',{kv:[...f.kv],writes:vi.mocked(f.a.kvSet).mock.calls,reminders:vi.mocked(f.a.sendOutcomeReminder).mock.calls,retries:vi.mocked(f.a.retryTurn).mock.calls,policy:vi.mocked(f.a.ensureOutcomePolicy).mock.calls});
 expect(f.a.sendOutcomeReminder).toHaveBeenCalledTimes(1);expect(f.a.retryTurn).toHaveBeenCalledTimes(1);expect(f.kv.get(K.routeRetryPrefix+'h')).toMatchObject({state:'failedTwice'});
 await clock.settle(f.stop(),1000);clock.restore();
});
