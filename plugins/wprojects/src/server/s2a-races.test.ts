import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {existsSync} from 'node:fs';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {OnceDeliveryService,onceKey,WITHDRAWN,type OnceState} from './once-delivery';
import {KV_KEYS,INVALID_SENDER,TOOL_NAMES,type ServerAdapter} from '../types';
import {withToolDeadline} from './tool-deadline';
import type {SchedulingEvent} from './operation-scheduler';
const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>{release=r;});return {promise,release};};
const turns=async()=>{for(let n=0;n<100;n++)await Promise.resolve();};
beforeEach(()=>{vi.useFakeTimers({toFake:['Date','performance','setTimeout','clearTimeout']});vi.setSystemTime(10_000_000);});
afterEach(async()=>{for(const job of cleanup.splice(0))await job();vi.useRealTimers();});
type Fence={capture(project:string,threads:readonly string[]):()=>boolean;snapshot(project:string):(threads:readonly string[])=>()=>boolean;revoke<T>(kind:'transition'|'thread',id:string,write:()=>Promise<T>):Promise<T>};
async function fence(adapter:ServerAdapter):Promise<Fence>{
 expect(existsSync(new URL('./authority-fence.ts',import.meta.url)),'D2 authority-fence module').toBe(true);
 const path='./authority-fence';const module=await import(path) as {authorityFence(a:object):Fence};return module.authorityFence(adapter);
}
it.each(['transition','thread'] as const)('D2: %s revocation bumps before suspension and on successful settlement',async kind=>{
 const f=await admissionFixture(true),authority=await fence(f.a),gate=latch(),before=authority.capture('proj_queue',['d']);
 const writing=authority.revoke(kind,kind==='thread'?'d':'proj_queue',()=>gate.promise);
 expect(before()).toBe(false);const during=authority.capture('proj_queue',['d']);gate.release();await writing;
 expect(during()).toBe(false);expect(authority.capture('proj_queue',['d'])()).toBe(true);
});
it('D2: failed revocation still invalidates captures taken during its write',async()=>{
 const f=await admissionFixture(true),authority=await fence(f.a),gate=latch();
 const writing=authority.revoke('thread','d',async()=>{await gate.promise;throw Error('write failed');});
 const during=authority.capture('proj_queue',['d']);gate.release();await expect(writing).rejects.toThrow('write failed');expect(during()).toBe(false);
});
it('D2: resolving a tree revokes every written descendant, without revoking unrelated threads',async()=>{
 const f=await admissionFixture(true),authority=await fence(f.a),helper=authority.capture('proj_queue',['h']),other=authority.capture('proj_queue',['d2']);
 f.a.markResolved=async()=>{};
 await f.p.resolution.set('d',true,'proj_queue','c');expect(helper()).toBe(false);expect(other()).toBe(true);
});
it('D2: reopen and pause do not revoke delivery authority',async()=>{
 const f=await admissionFixture(true),authority=await fence(f.a),current=authority.capture('proj_queue',['d']);
 f.a.markResolved=async()=>{};f.metadata.set('d',{resolved:true});await f.p.resolution.set('d',false,'proj_queue','c');
 const config=await f.brain.read('proj_queue');config.paused=true;await f.brain.save(config);expect(current()).toBe(true);
});
it('D2: mark preserves adapter argument shape and delegates reopenPending patch without markResolved',async()=>{
 const f=await admissionFixture(true);
 expect(f.p.resolution).toHaveProperty('mark');
 const mark=Reflect.get(f.p.resolution,'mark').bind(f.p.resolution) as (id:string,value:boolean|{resolved:true;reopenPending:true},by?:string,extra?:object)=>Promise<void>;
 f.a.markResolved=vi.fn(async()=>{});const patch=vi.mocked(f.a.patchMetadata);
 await mark('d',true,undefined);expect(f.a.markResolved).toHaveBeenLastCalledWith('d',true,undefined);
 await mark('d',true,'owner',{closeReason:'owner'});expect(f.a.markResolved).toHaveBeenCalledWith('d',true,'owner',{closeReason:'owner'});
 await mark('d',{resolved:true,reopenPending:true});expect(patch).toHaveBeenCalledWith('d',{resolved:true,reopenPending:true});expect(f.a.markResolved).toHaveBeenCalledTimes(2);
});
it('PHASE_B: a fenced native refusal withdraws without tries or backoff',async()=>{
 const kv=new Map<string,unknown>();const service=new OnceDeliveryService({kvGet:async<T>(key:string)=>kv.get(key) as T|undefined,kvSet:async(key,value)=>{kv.set(key,value);},sequence:async()=>0,probe:async()=>({state:'absent'}),send:async()=>{throw Object.assign(Error('revoked'),{notSent:true,code:'fenced'});}},()=>Date.now());
 expect(await service.deliver({key:'k',projectId:'p',targetThreadId:'t',payload:'fixture',channel:'service'})).toBe('failed');
 expect(kv.get(onceKey('p','k'))).toMatchObject({diagnostic:WITHDRAWN,tries:0});
 expect((kv.get(onceKey('p','k')) as OnceState).nextAt).toBeLessThanOrEqual(Date.now());
});
async function staleFixture(){
 const f=await admissionFixture(true);const since=Date.now()-20*60_000;
 f.a.idleSignals=async()=>({pending:false,busy:true,queuedWork:'none',background:{commands:1,agents:0,since}});
 const tick=()=>f.p.router.stale.tick('proj_queue',['d']);const episode=()=>f.kv.get(KV_KEYS.routeStalePrefix+'d');return {...f,tick,episode,since};
}
it('D4 invariant: the first digest of a new episode advances sent',async()=>{
 const f=await staleFixture();await f.tick();expect(f.episode()).toMatchObject({sent:1});
});
it('PHASE_B: real Router digest fence refusal twice preserves counters and permits retry',async()=>{
 const f=await staleFixture();f.a.sendUserMessage=vi.fn(async()=>{throw Object.assign(Error('revoked'),{notSent:true,code:'fenced'});});
 await f.tick();await f.tick();expect(f.a.sendUserMessage).toHaveBeenCalledTimes(2);expect(f.episode()).toMatchObject({sent:0,lastAt:0});expect((f.episode() as {fails?:number}).fails??0).toBe(0);
 f.a.sendUserMessage=vi.fn(async()=>({delivery:'sent' as const}));await f.tick();expect(f.a.sendUserMessage).toHaveBeenCalledOnce();expect(f.episode()).toMatchObject({sent:1});
});
it('PHASE_B: concurrent stale sources reserve one digest and count it once',async()=>{
 const f=await staleFixture(),entered=latch(),gate=latch();let sends=0;
 f.a.sendUserMessage=vi.fn(async()=>{if(++sends===1){entered.release();await gate.promise;}return {delivery:'sent' as const};});
 const first=f.tick();await entered.promise;const second=f.tick();await second;gate.release();await first;
 expect(f.a.sendUserMessage).toHaveBeenCalledOnce();expect(f.episode()).toMatchObject({sent:1});
});
it.each(['during-send','after-accept-before-finalize'] as const)('D4 regression: task-count refresh %s preserves accepted digest accounting',async phase=>{
 const f=await staleFixture(),sending=latch(),accept=latch(),refreshReading=latch(),refresh=latch(),finalQueued=latch();
 let tasks=2,holdRefresh=false;
 f.a.idleSignals=async id=>{
  if(id==='d'&&holdRefresh){refreshReading.release();await refresh.promise;}
  return {pending:false,busy:true,queuedWork:'none',background:{commands:tasks,agents:0,since:f.since}};
 };
 const scheduler=(f.p as unknown as {scheduler:{observe:(event:SchedulingEvent)=>void}}).scheduler,observe=scheduler.observe;
 vi.spyOn(scheduler,'observe').mockImplementation(event=>{
  observe(event);if(event.label==='stale-page:final'&&event.phase==='wait')finalQueued.release();
 });
 f.a.sendUserMessage=vi.fn(async()=>{sending.release();await accept.promise;return {delivery:'sent' as const};});
 const claimedAt=Date.now(),first=f.tick();await sending.promise;
 tasks=1;
 let second:Promise<void>|undefined;
 try{
  if(phase==='during-send')await f.tick();
  else{
   // B holds project ownership before A is accepted. Keep B's signal read
   // blocked until A has returned success and queued its owned finalizer.
   holdRefresh=true;second=f.tick();await refreshReading.promise;
   accept.release();await finalQueued.promise;
  }
 }finally{refresh.release();accept.release();await Promise.all([first,second]);}
 expect(vi.mocked(f.a.sendUserMessage).mock.calls[0]?.[1]).toContain('2 background tasks');
 expect(f.episode()).toMatchObject({tasks:1,sent:1,lastAt:claimedAt});
 await f.tick();expect(f.a.sendUserMessage).toHaveBeenCalledOnce();
});
it('PHASE_B: reset and recreate with unchanged since cannot receive the old digest commit',async()=>{
 const f=await staleFixture(),entered=latch(),gate=latch();let sends=0;
 f.a.sendUserMessage=vi.fn(async()=>{if(++sends===1){entered.release();await gate.promise;}else throw Object.assign(Error('invalid sender'),{code:INVALID_SENDER});return {delivery:'sent' as const};});
 const first=f.tick();await entered.promise;await f.p.router.stale.reset('d');await f.tick();expect(f.episode()).toMatchObject({sent:0,since:f.since});
 gate.release();await first;expect(f.episode()).toMatchObject({sent:0,lastAt:0,since:f.since});
});
it.each(['report','resolve','sweep'] as const)('PHASE_B: slow outcome effect does not block %s',async name=>{
 const f=await admissionFixture(true),entered=latch(),gate=latch();
 await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'guard'},f.ctx('h'));vi.setSystemTime(Date.now()+60_000);
 f.a.markResolved=async(id,resolved)=>{f.metadata.set(id,{...f.metadata.get(id),resolved});};
 const original=f.a.onceDelivery!.send;f.a.onceDelivery!.send=async(state,before)=>{entered.release();await gate.promise;return original(state,before);};
 const flushing=f.p.router.flush('c');await entered.promise;
 let result:unknown;const tool=withToolDeadline(TOOL_NAMES[name],f.ctx('c'),ctx=>f.p.invoke(TOOL_NAMES[name],name==='resolve'?{threadId:'d2',resolved:true,receipt:{none:'test close'}}:name==='report'?{threadId:'h'}:{},ctx)).then(value=>{result=value;},error=>{result=String(error);});
 await turns();await vi.advanceTimersByTimeAsync(2100);gate.release();await Promise.all([tool,flushing]);
 expect(JSON.stringify(result)).not.toContain('queue wait exceeded');expect(result).toBeTypeOf('object');expect(result).not.toHaveProperty('refusal');
});

it.each(['transition','target','sender','descendant','verified-close'] as const)('PHASE_B: %s revocation between capture and native call prevents delivery',async change=>{
 const f=await admissionFixture(true),authority=await fence(f.a);let callback:(()=>boolean)|undefined,started=0;
 f.a.markResolved=async()=>{};
 f.a.onceDelivery!.send=async(_state,before,check?:()=>boolean)=>{
  await before();callback=check;
  if(change==='transition')await authority.revoke('transition','proj_queue',async()=>{});
  else if(change==='verified-close'){
   const {closeFixture}=await import('./verified-close-fence-fixture'),close=closeFixture(f.p.resolution,'proj_queue');
   f.a.markResolved=close.a.markResolved;
   expect(await close.service.close(close.ctx,'d',await close.request())).toMatchObject({ok:true});
  }else await f.p.resolution.set(change==='sender'?'h':'d',true,'proj_queue','c');
  if(check&&!check())throw Object.assign(Error('revoked'),{notSent:true,code:'fenced'});
  started++;return {};
 };
 await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'revocation race'},f.ctx('h'));vi.setSystemTime(Date.now()+60_000);await f.p.router.flush('c');
 expect(callback).toBeTypeOf('function');expect(started).toBe(0);
});
it.each(['router-disposed','protocol-disposed','transition'] as const)('D3 invariant: accepted effect records its receipt after %s',async state=>{
 const f=await admissionFixture(true),entered=latch(),gate=latch();
 const report=await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'settlement'},f.ctx('h')) as unknown as {outcomeId:string};
 const original=f.a.onceDelivery!.send;
 f.a.onceDelivery!.send=async(input,before)=>{await before();entered.release();await gate.promise;return original(input,async()=>{});};
 vi.setSystemTime(Date.now()+60_000);const flush=f.p.router.flush('c');await entered.promise;
 let disposing:Promise<void>|undefined;
 if(state==='router-disposed')f.p.router.dispose();else if(state==='protocol-disposed')disposing=f.p.dispose();else await f.a.kvSet('coordinator-transition:proj_queue',{attempt:'test'});
 gate.release();await Promise.all([flush,disposing]);expect(await f.p.router.outcomes.receipt(report.outcomeId)).toMatchObject({state:'accepted'});
});

it('D2: verified close revokes both target and descendant captures through real ResolutionService',async()=>{
 const {closeFixture}=await import('./verified-close-fence-fixture');const f=closeFixture(),authority=await fence(f.a);
 const root=authority.capture('p',['d']),helper=authority.capture('p',['h']);
 expect(await f.service.close(f.ctx,'d',await f.request())).toMatchObject({ok:true});expect(root()).toBe(false);expect(helper()).toBe(false);
});
it('D2: resolve settling between capture and claim invalidates an in-progress-write capture (N1)',async()=>{
 const f=await admissionFixture(true),authority=await fence(f.a),gate=latch();
 expect(f.p.resolution).toHaveProperty('mark');
 f.a.markResolved=async()=>{await gate.promise;};
 const mark=Reflect.get(f.p.resolution,'mark').bind(f.p.resolution) as (id:string,resolved:boolean)=>Promise<void>;
 const writing=mark('d',true),during=authority.capture('proj_queue',['d']);gate.release();await writing;
 expect(during()).toBe(false);
});

it('PHASE_B: delivery withdraws a fenced batch and reschedules exactly once without backoff',async()=>{
 const {OutcomeDelivery}=await import('./outcome-delivery');const {adapterOnceDelivery}=await import('./once-delivery');
 const f=await admissionFixture(true),schedule=vi.fn();
 await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'withdrawn batch'},f.ctx('h'));
 f.a.onceDelivery!.send=async()=>{throw Object.assign(Error('revoked'),{notSent:true,code:'fenced'});};
 const delivery=new OutcomeDelivery(f.p.router.outcomes,f.a,adapterOnceDelivery(f.a,()=>Date.now()),()=>Date.now(),schedule,async()=>({lines:[],snapshot:{}}));
 vi.setSystemTime(Date.now()+60_000);await delivery.flush('proj_queue','c',async()=>false,async()=>false);
 expect(schedule.mock.calls).toEqual([['proj_queue',0]]);
});

it('PHASE_B: resolution settling after delivery capture but before claim completion prevents send (N1)',async()=>{
 const f=await admissionFixture(true),authority=await fence(f.a),write=latch(),read=latch();let captured=false;
 await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'claim fence'},f.ctx('h'));vi.setSystemTime(Date.now()+60_000);
 f.a.markResolved=async()=>{await write.promise;};
 const marking=f.p.resolution.mark('h',true),capture=authority.capture.bind(authority),get=f.a.getThread;
 const snapshot=authority.snapshot.bind(authority);vi.spyOn(authority,'capture').mockImplementation((project,threads)=>{captured=true;return capture(project,threads);});vi.spyOn(authority,'snapshot').mockImplementation(project=>{captured=true;return snapshot(project);});
 f.a.getThread=async id=>{if(captured)await read.promise;return get(id);};
 const send=vi.fn(async()=>({}));f.a.onceDelivery!.send=send;
 const flushing=f.p.router.flush('c');await turns();
 try{expect(captured,'delivery must capture before its first claim host read').toBe(true);}
 finally{write.release();await marking;read.release();await flushing;}
 expect(send).not.toHaveBeenCalled();
});
