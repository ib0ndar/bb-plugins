import {afterEach,expect,it,vi} from 'vitest';
import {AsyncLocalStorage} from 'node:async_hooks';
import {writeFile} from 'node:fs/promises';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {createServerAdapter} from '../bb-adapter-server';
import {TOOL_NAMES} from '../types';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {authorityFence} from './authority-fence';
import {OUTCOME_PREFIXES as OP,outcomeKey} from './outcomes';
import {registerTools} from './tools';
import {beginToolCommit,toolSignal,withToolDeadline} from './tool-deadline';

const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>{release=r;});return {promise,release};};
const turns=async()=>{for(let n=0;n<250;n++)await Promise.resolve();};
afterEach(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});

async function setup(){
 const f=await admissionFixture(true),entered=latch(),receipt=latch();
 const sdk=vi.fn();
 f.a.forwardToChild=async()=>{beginToolCommit(TOOL_NAMES.send);entered.release();await receipt.promise;sdk();return {delivery:'sent'};};
 const {bb}=createFakePluginHost({pluginId:'wprojects'}),registered=vi.spyOn(bb.agents,'registerTool');
 const adapter=createServerAdapter(bb);
 registerTools(adapter,{} as Parameters<typeof registerTools>[1],f.p);
 const def=registered.mock.calls.find(([def])=>def.name===TOOL_NAMES.send)![0];
 const send=async(extra:Record<string,unknown>={},signal?:AbortSignal)=>def.execute({threadId:'d',text:'work',...extra},{...f.ctx('c'),signal} as never);
 const direct=(extra:Record<string,unknown>={},signal?:AbortSignal)=>f.p.invoke(TOOL_NAMES.send,{threadId:'d',text:'work',...extra},{...f.ctx('c'),signal});
 const hold=async()=>{const gate=latch(),started=latch();const work=f.p.mutate('proj_queue',async()=>{started.release();await gate.promise;},'unrelated-holder');await started.promise;return {...gate,work};};
 const question=async()=>{
  const r=await f.p.invoke(TOOL_NAMES.outcome,{kind:'question',summary:'Need a choice',question:'Which?'},f.ctx('d'));
  expect(r).toMatchObject({ok:true});return (r as unknown as {outcomeId:string}).outcomeId;
 };
 return {...f,entered,receipt,sdk,send,direct,hold,question};
}
const decode=(raw:unknown)=>typeof raw==='string'?JSON.parse(raw):raw;

it('registered result settles at the effect receipt while final waits 45s; dispose still owns the final',async()=>{
 const f=await setup();vi.useFakeTimers({now:1_000_000,toFake:['Date','performance','setTimeout','clearTimeout']});
 let returnedAt:number|undefined,bookkeepingAt:number|undefined,effectAt:number|undefined,drained=false;
 const start=Date.now(),group=f.p.scheduler.group.bind(f.p.scheduler);
 f.a.patchMetadata=async()=>{bookkeepingAt=Date.now();};
 vi.spyOn(f.p.scheduler,'group').mockImplementation(input=>group({...input,effect:async value=>{const result=await input.effect(value);effectAt=Date.now();return result;}}));
 const sending=f.send().then(r=>{returnedAt=Date.now();return decode(r);});
 await f.entered.promise;await vi.advanceTimersByTimeAsync(6000);
 const held=await f.hold(),receiptAt=Date.now();f.receipt.release();await turns();
 const returnedWhileHeld=returnedAt!==undefined;
 const finalQueued=f.events.some(e=>e.label==='wprojects_send:final'&&e.phase==='wait');
 const disposing=f.p.dispose().then(()=>{drained=true;});await turns();const drainWhileHeld=drained;
 await vi.advanceTimersByTimeAsync(45_000);held.release();const result=await sending;await Promise.all([held.work,disposing]);
 const finalWait=f.events.find(e=>e.label==='wprojects_send:final'&&e.phase==='admit')!.ms;
 const finalAdmit=f.events.find(e=>e.label==='wprojects_send:final'&&e.phase==='admit')!,finalSettle=f.events.find(e=>e.label==='wprojects_send:final'&&e.phase==='settle')!;
 const sample={hostLatencyMs:6000,unrelatedHoldMs:45000,responseLatencyMs:returnedAt!-start,receiptToBookkeepingMs:bookkeepingAt!-receiptAt,effectToResponseMs:returnedAt!-effectAt!,receiptToResponseMs:returnedAt!-receiptAt,finalWaitMs:finalWait,finalHoldMs:finalSettle.at-finalAdmit.at,drainLatencyMs:Date.now()-receiptAt,returnedWhileHeld,finalQueued,drainWhileHeld};
 if(process.env.S2B2_RECEIPT)await writeFile(process.env.S2B2_RECEIPT,JSON.stringify(sample,null,2)+'\n');
 expect(result).toMatchObject({ok:true,delivery:'sent'});expect(finalQueued).toBe(true);expect(drainWhileHeld).toBe(false);
 expect(sample,'S2b2 response must not await project final admission').toMatchObject({receiptToResponseMs:0,returnedWhileHeld:true,finalWaitMs:45000});
});

it('native cancellation after the returned receipt cannot replace it while final is pending',async()=>{
 const f=await setup(),controller=new AbortController();let response:unknown;
 const sending=f.send({},controller.signal).then(r=>{response=decode(r);return response;});await f.entered.promise;
 const held=await f.hold();f.receipt.release();await turns();const beforeCancel=response;
 controller.abort(Error('native cancel after receipt'));await turns();held.release();await Promise.all([sending,held.work]);await f.p.scheduler.dispose();
 expect(beforeCancel).toMatchObject({ok:true,delivery:'sent'});expect(response).toEqual(beforeCancel);expect(f.sdk).toHaveBeenCalledOnce();
});

it.each(['mark','decision','reply'] as const)('%s warning is complete in the early accepted result and bookkeeping owns no project key',async phase=>{
 const f=await setup();let extra={};const owners:unknown[]=[];
 if(phase==='decision'){
  const r=await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'Ready'},f.ctx('d'));
  extra={reworksOutcomeId:(r as unknown as {outcomeId:string}).outcomeId};
  vi.spyOn(f.p.router.outcomes,'decide').mockImplementation(async()=>{owners.push(f.p.scheduler.owners(['project:proj_queue']).map(o=>o.label));throw Error('decision write failed');});
 }else if(phase==='reply'){
  extra={replyToOutcomeId:await f.question()};
  vi.spyOn(f.p.router,'finishReply').mockImplementation(async()=>{owners.push(f.p.scheduler.owners(['project:proj_queue']).map(o=>o.label));throw Error('reply write failed');});
 }else f.a.patchMetadata=async()=>{owners.push(f.p.scheduler.owners(['project:proj_queue']).map(o=>o.label));throw Error('mark write failed');};
 let early:unknown;const sending=f.send(extra).then(r=>{early=decode(r);return early;});await f.entered.promise;
 const held=await f.hold();f.receipt.release();await turns();const snapshot=early;held.release();await Promise.all([sending,held.work]);await f.p.scheduler.dispose();
 expect(snapshot).toMatchObject({ok:true,delivery:'sent',warnings:[{phase}]});expect(owners).toEqual([['unrelated-holder']]);expect(f.sdk).toHaveBeenCalledOnce();
 if(phase==='decision')expect(await f.p.router.outcomes.decision((extra as {reworksOutcomeId:string}).reworksOutcomeId)).toBeUndefined();
});

it.each(['warning','slow'] as const)('throwing %s diagnostics cannot turn an accepted send into delivery-unknown',async kind=>{
 const f=await setup();vi.useFakeTimers();
 if(kind==='warning')f.a.patchMetadata=async()=>{throw Object.assign(Error('write failed'),{code:'write-failed'});};
 Reflect.set(f.p,'logError',()=>{throw Error('diagnostic sink failed');});
 const sending=f.send();await f.entered.promise;if(kind==='slow')await vi.advanceTimersByTimeAsync(6000);
 f.receipt.release();const result=decode(await sending);expect(result).toMatchObject({ok:true,delivery:'sent'});
 if(kind==='warning')expect(result.warnings).toEqual([{phase:'mark',code:'write-failed'}]);
});

it.each([false,true])('reply bookkeeping survives router disposal before receipt=%s and protocol disposal drains final',async earlyDispose=>{
 const f=await setup(),id=await f.question();let response:unknown;
 const sending=f.send({replyToOutcomeId:id}).then(r=>{response=decode(r);return response;});await f.entered.promise;const held=await f.hold();
 if(earlyDispose)f.p.router.dispose();f.receipt.release();await turns();
 const recordedBeforeFinal=f.kv.get(outcomeKey(OP.reply,id));const openBeforeFinal=[...f.kv.keys()].filter(k=>k.startsWith(OP.question));
 const earlyResponse=response,disposing=f.p.dispose();await turns();held.release();await Promise.all([sending,held.work,disposing]);
 expect(recordedBeforeFinal).toMatchObject({state:'answered'});expect(openBeforeFinal).toEqual([]);expect(earlyResponse).toMatchObject({ok:true});
 expect(f.kv.get(outcomeKey(OP.reply,id))).toMatchObject({state:'answered'});
});

it('an immediate resend at the cap is ordered behind the already queued unsent refund and reply clear',async()=>{
 const f=await setup(),id=await f.question(),config=await f.brain.read('proj_queue');config.caps.sendsPerWindow=1;await f.brain.save(config);
 let calls=0;f.a.forwardToChild=async()=>{if(++calls===1){f.entered.release();await f.receipt.promise;throw Object.assign(Error('not sent'),{notSent:true});}beginToolCommit(TOOL_NAMES.send);return {delivery:'sent'};};
 let response:unknown;const first=f.direct({replyToOutcomeId:id}).then(r=>{response=r;return r;});await f.entered.promise;
 const held=await f.hold();f.receipt.release();await turns();const early=response;
 // This enqueue models a caller acting immediately on its returned unsent result.
 const next=f.direct({replyToOutcomeId:id});await turns();
 const order=f.events.filter(e=>e.phase==='wait'&&e.label.startsWith(TOOL_NAMES.send)).map(e=>e.label);
 held.release();const [unsent,sent]=await Promise.all([first,next]);await held.work;await f.p.scheduler.dispose();
 expect(early).toMatchObject({delivery:'not-sent'});expect(unsent).toMatchObject({delivery:'not-sent'});expect(sent).toMatchObject({ok:true});
 expect(order.slice(0,3)).toEqual([TOOL_NAMES.send,TOOL_NAMES.send+':final',TOOL_NAMES.send]);expect((await f.p.counters('proj_queue')).sendTimes).toHaveLength(1);
});

it('end-of-claim fence rejects before EFFECT entry even when the adapter has no fence check',async()=>{
 const f=await setup(),reserve=f.p.reserveSend.bind(f.p);f.a.forwardToChild=vi.fn(async()=>({delivery:'sent' as const}));
 const group=f.p.scheduler.group.bind(f.p.scheduler);let entries=0;
 vi.spyOn(f.p.scheduler,'group').mockImplementation(input=>group({...input,effect:async value=>{entries++;return input.effect(value);}}));
 vi.spyOn(f.p,'reserveSend').mockImplementation(async c=>{const slot=await reserve(c);await authorityFence(f.a).revoke('thread','d',async()=>{});return slot;});
 expect(await f.direct()).toMatchObject({delivery:'not-sent'});expect(entries).toBe(0);expect(f.a.forwardToChild).not.toHaveBeenCalled();expect((await f.p.counters('proj_queue')).sendTimes??[]).toEqual([]);
});

it.each(['claim','claim-end','effect-entry'] as const)('caller cancellation is checked at %s without adapter guards masking it',async boundary=>{
 const f=await setup(),controller=new AbortController();f.a.forwardToChild=vi.fn(async()=>({delivery:'sent' as const}));
 const validate=vi.fn(async()=>{}),authorized=vi.spyOn(f.p,'authorized');
 f.a.prepareHostWrite=async()=>({validate,run:job=>job()});
 let effectEntries=0;const group=f.p.scheduler.group.bind(f.p.scheduler);
 vi.spyOn(f.p.scheduler,'group').mockImplementation(input=>group({...input,effect:async value=>{effectEntries++;if(boundary==='effect-entry')controller.abort();return input.effect(value);}}));
 if(boundary==='claim')f.a.commitScope=async run=>{authorized.mockClear();controller.abort();return run();};
 if(boundary==='claim-end'){const reserve=f.p.reserveSend.bind(f.p);vi.spyOn(f.p,'reserveSend').mockImplementation(async c=>{const slot=await reserve(c);controller.abort();return slot;});}
 expect(await f.direct({},controller.signal)).toMatchObject({delivery:'not-sent'});expect(f.a.forwardToChild).not.toHaveBeenCalled();expect(effectEntries).toBe(boundary==='effect-entry'?1:0);
 if(boundary==='claim'){expect(validate).not.toHaveBeenCalled();expect(authorized).not.toHaveBeenCalled();}
 expect((await f.p.counters('proj_queue')).sendTimes??[]).toEqual([]);
});

it.each(['commitScope','outsideListingPass'] as const)('admitted() precedes %s entry and host await; fresh claim and effect host/budget contexts survive',async scope=>{
 const f=await setup(),listing=new AsyncLocalStorage<string>(),host=new AsyncLocalStorage<string>();let admitted=false;
 const seen:string[]=[];
 const fresh=<T,>(run:()=>T):T=>{seen.push('scope:'+admitted);return listing.run('fresh',run);};
 f.a[scope]=fresh;
 f.a.prepareHostWrite=async()=>({validate:async()=>{seen.push('validate:'+admitted);expect(listing.getStore()).toBe('fresh');},run:run=>host.run('host-snapshot',run)});
 f.a.forwardToChild=async()=>{expect(host.getStore()).toBe('host-snapshot');expect(toolSignal()).toBeDefined();beginToolCommit(TOOL_NAMES.send);return {delivery:'sent'};};
 const result=await listing.run('stale',()=>withToolDeadline(TOOL_NAMES.send,f.ctx('c'),ctx=>f.p.invoke(TOOL_NAMES.send,{threadId:'d',text:'work'},ctx),8000,t=>{if(t.phase==='start'){if(t.stage==='queue')admitted=false;if(t.stage==='preflight')admitted=true;}}));
 expect(result).toMatchObject({ok:true});expect(seen).toEqual(['scope:true','scope:true','validate:true']);
});

it('claim rollback clears reply exclusivity even when its refund throws',async()=>{
 const f=await setup(),id=await f.question(),reserve=f.p.reserveSend.bind(f.p);
 vi.spyOn(f.p,'reserveSend').mockImplementationOnce(async c=>{const slot=await reserve(c);await authorityFence(f.a).revoke('thread','d',async()=>{});return slot;});
 vi.spyOn(f.p as unknown as {releaseSend:(project:string,slot:number)=>Promise<void>},'releaseSend').mockRejectedValueOnce(Error('refund failed'));
 f.receipt.release();expect(await f.direct({replyToOutcomeId:id})).toMatchObject({delivery:'not-sent'});
 expect(await f.direct({replyToOutcomeId:id})).toMatchObject({ok:true});
});

it('throwing final refund and diagnostics clear reply exclusivity in finally and drain',async()=>{
 const f=await setup(),id=await f.question();let calls=0;
 f.a.forwardToChild=async()=>{if(++calls===1)throw Object.assign(Error('not sent'),{notSent:true});return {delivery:'sent'};};
 vi.spyOn(f.p as unknown as {releaseSend:(project:string,slot:number)=>Promise<void>},'releaseSend').mockRejectedValueOnce(Error('refund failed'));
 f.a.deliveryLog=vi.fn(()=>{throw Error('diagnostics failed');});
 expect(await f.direct({replyToOutcomeId:id})).toMatchObject({delivery:'not-sent'});await turns();
 expect(await f.direct({replyToOutcomeId:id})).toMatchObject({ok:true});await f.p.scheduler.dispose();
 expect(f.a.deliveryLog).toHaveBeenCalledWith('wprojects-send-finalize {"phase":"finalize","name":"Error"}');expect(calls).toBe(2);
});

it('reply exclusivity spans unkeyed bookkeeping and coordinator custody change until the original reply is durable',async()=>{
 const f=await setup(),id=await f.question(),writing=latch(),continueWrite=latch(),finish=f.p.router.finishReply.bind(f.p.router);
 vi.spyOn(f.p.router,'finishReply').mockImplementation(async(...args)=>{writing.release();await continueWrite.promise;return finish(...args);});
 f.receipt.release();const first=f.direct({replyToOutcomeId:id});await writing.promise;
 const projectOwners=f.p.scheduler.owners(['project:proj_queue']);
 await f.p.mutate('proj_queue',()=>authorityFence(f.a).revoke('transition','proj_queue',async()=>{
  f.rows.set('c2',f.row('c2',null));f.rows.set('d',f.row('d','c2'));const config=await f.brain.read('proj_queue');config.coordinatorThreadId='c2';await f.brain.save(config);
 }),'custody-change');
 const second=await f.p.invoke(TOOL_NAMES.send,{threadId:'d',text:'another answer',replyToOutcomeId:id},f.ctx('c2'));
 continueWrite.release();const accepted=await first;await f.p.scheduler.dispose();
 expect(projectOwners).toEqual([]);expect(second).toMatchObject({refusal:'conflict'});expect(accepted).toMatchObject({ok:true});expect(f.sdk).toHaveBeenCalledOnce();
 expect(f.kv.get(outcomeKey(OP.reply,id))).toMatchObject({state:'answered',parentId:'c'});expect([...f.kv.keys()].filter(k=>k.startsWith(OP.question))).toEqual([]);
});

it('accepted rework bookkeeping preserves an independent first decision and concurrent resolved metadata',async()=>{
 const f=await setup(),r=await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'Ready'},f.ctx('d')),id=(r as unknown as {outcomeId:string}).outcomeId;
 const marking=latch(),continueMark=latch();
 f.a.patchMetadata=async(target,set)=>{marking.release();await continueMark.promise;f.metadata.set(target,{...f.metadata.get(target),...set});};
 f.a.markResolved=async(target,resolved)=>{f.metadata.set(target,{...f.metadata.get(target),resolved});};
 f.receipt.release();const sending=f.direct({reworksOutcomeId:id});await marking.promise;
 const explicit=await f.p.invoke(TOOL_NAMES.decide,{outcomeId:id,decision:'noted',note:'Already handled'},f.ctx('c'));
 await f.p.resolution.mark('d',true);continueMark.release();const result=await sending;await f.p.scheduler.dispose();
 expect(explicit).toMatchObject({ok:true});expect(result).toMatchObject({ok:true});expect('warnings' in result).toBe(false);
 expect(await f.p.router.outcomes.decision(id)).toMatchObject({decision:'noted'});expect(f.metadata.get('d')).toMatchObject({resolved:true,forwarded:true});
});

it('decide versus close can leave a stale marker that undecided() removes at read time',async()=>{
 const f=await setup(),r=await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'Ready'},f.ctx('d')),id=(r as unknown as {outcomeId:string}).outcomeId;
 const outcome=await f.p.router.outcomes.record(id),markerStarted=latch(),continueMarker=latch(),set=f.a.kvSet.bind(f.a);
 f.a.kvSet=async(key,value)=>{if(key.startsWith(OP.undecided)){markerStarted.release();await continueMarker.promise;}return set(key,value);};
 const closing=f.p.router.outcomes.settle(outcome!,{state:'accepted',at:100});await markerStarted.promise;
 await f.p.router.outcomes.decide(id,'reworked','c');continueMarker.release();await closing;
 expect([...f.kv.keys()].filter(k=>k.startsWith(OP.undecided))).toHaveLength(1);
 expect(await f.p.router.outcomes.undecided('proj_queue','c')).toMatchObject({items:[],total:0});
 expect([...f.kv.keys()].filter(k=>k.startsWith(OP.undecided))).toEqual([]);
});
