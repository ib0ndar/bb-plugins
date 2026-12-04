import { describe, it, expect, vi } from 'vitest';
import { DirectionQueueService } from './direction-queue';
import { projectQueues, itemStatus } from './direction-queue-view';
import { KV_KEYS, type DirectionQueue, type ServerAdapter } from '../types';
import type { WorkOutcomePort, LatestWorkOutcome } from './work-outcome-port';
type WorkOutcomeFact=LatestWorkOutcome;
function fixture() {
 const kv=new Map<string,unknown>(); const outcomes=new Map<string,WorkOutcomeFact>();
 const nodes=new Map<string,{resolved?:boolean;archived?:boolean}>(); let n=0;
 const adapter={kvGet:vi.fn(async(k:string)=>structuredClone(kv.get(k))),kvSet:vi.fn(async(k:string,v:unknown)=>{kv.set(k,structuredClone(v));}),kvList:vi.fn(async(p:string)=>[...kv.keys()].filter(k=>k.startsWith(p))),publishStateChanged:vi.fn(),probeQueueClaims:vi.fn(async()=>({matches:{},complete:true}))} as unknown as ServerAdapter;
 const port:WorkOutcomePort={readOutcome:async()=>undefined,hasAnyOutcome:async(_p,id)=>outcomes.has(id),latestTerminal:async(_p,id)=>{const o=outcomes.get(id)?.outcome;return o&&(o.kind==='result'||o.kind==='failure')?{...o,kind:o.kind}:undefined;},latestWorkOutcome:vi.fn(async (_p,id)=>outcomes.get(id)??{running:false,state:'none' as const})};
 const spawn=vi.fn(async()=>{const id=`thread${++n}`;nodes.set(id,{});return {kind:'started' as const,child:{id},response:{ok:true as const}};});
 let tail=Promise.resolve();
 const deps={adapter,outcomes:port,now:()=>100,ready:vi.fn(async()=>{}),nodes:async()=>nodes,spawn,serial:<T>(_projectId:string,job:()=>Promise<T>)=>{const next=tail.then(job);tail=next.then(()=>{},()=>{});return next;},logError:vi.fn()};
 const service=new DirectionQueueService(deps);
 const add=async(count=7,q?:string)=>{const queueId=q??(await service.create('p','Queue')).id;await service.add('p',queueId,Array.from({length:count},(_,i)=>({title:`Task ${i}`,role:'builder',profile:'builder',prompt:'Work'})));return queueId;};
 return {kv,adapter,port,service,add,spawn,nodes,outcomes,deps,flush:()=>service.drain()};
}
describe('durable direction queue',()=>{
 it('writes briefs before one atomic order update; refuses the whole oversized add',async()=>{
  const f=fixture();const id=await f.add(2);const q=(await f.service.queues('p'))[0]!;
  await f.service.add('p',id,[{title:'Before',role:'builder',profile:'builder',prompt:'B'}],q.items[1]!.id);
  expect((await f.service.queues('p'))[0]!.items.map(i=>i.title)).toEqual(['Task 0','Before','Task 1']);
  const calls=vi.mocked(f.adapter.kvSet).mock.calls;expect(calls.at(-2)![0]).toMatch(/^dq-brief:/);expect(calls.at(-1)![0]).toMatch(/^dq:/);
  const before=structuredClone([...f.kv]);await expect(f.service.add('p',id,Array(11).fill({title:'x',role:'b',profile:'b',prompt:'x'}))).rejects.toThrow('10');expect([...f.kv]).toEqual(before);
 });
 it('a crash after a brief leaves no visible item',async()=>{
  const f=fixture();const q=await f.service.create('p','Q');vi.mocked(f.adapter.kvSet).mockImplementation(async(k,v)=>{if(k.startsWith('dq:'))throw Error('crash');f.kv.set(k,v);});
  await expect(f.add(1,q.id)).rejects.toThrow('crash');expect((await f.service.queues('p'))[0]!.items).toHaveLength(0);
 });
 it('starts five of seven; a result while the exact work turn is running keeps the slot',async()=>{
  const f=fixture();await f.add();expect((await f.service.fillUnlocked('p')).started).toHaveLength(5);
  f.outcomes.set('thread1',{latestWorkTurn:'turn1',running:true,state:'outcome',outcome:{outcomeId:'o1',kind:'result',createdAt:100}});
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);
  f.outcomes.set('thread1',{...f.outcomes.get('thread1')!,running:false});expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);expect(f.spawn).toHaveBeenCalledTimes(6);
 });
 it.each(['question','scope-change'] as const)('%s never releases',async kind=>{
  const f=fixture();await f.add();await f.service.fillUnlocked('p');f.outcomes.set('thread1',{latestWorkTurn:'t',running:false,state:'outcome',outcome:{kind,outcomeId:'o',createdAt:100}});expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);
 });
 it('does not create records on activation or when paused',async()=>{
  const f=fixture();await f.service.fillUnlocked('p');expect(f.kv.size).toBe(0);
  await f.add();f.deps.ready.mockRejectedValue(Error('paused'));const before=structuredClone([...f.kv]);expect((await f.service.fillUnlocked('p')).stopped?.scope).toBe('project');expect([...f.kv]).toEqual(before);
 });
 it('round robins queues and lowering a limit never stops threads',async()=>{
  const f=fixture();await f.add(3);await f.add(3);await f.service.concurrency('p',2);const result=await f.service.fillUnlocked('p');expect(result.started).toHaveLength(2);
  const qs=await f.service.queues('p');expect(qs.map(q=>q.items.filter(i=>i.start).length)).toEqual([1,1]);await f.service.concurrency('p',1);expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);
 });
 it.each(['project','item','created-failed'] as const)('records %s refusal with the correct continuation',async scope=>{
  const f=fixture();await f.add(2);f.spawn.mockResolvedValueOnce(scope==='created-failed'?{kind:'created-failed',threadId:'broken',message:'no'} as never:{kind:'refused',scope,code:'unavailable',message:'no'} as never);
  const pass=await f.service.fillUnlocked('p');expect(pass.started).toHaveLength(scope==='project'?0:1);const first=(await f.service.queues('p'))[0]!.items[0]!;expect(first.start).toBeUndefined();expect(first.refusal?.scope).toBe(scope);
 });
 it('keeps unknown claims, probes once per pass, never rewrites an unchanged unconfirmed note',async()=>{
  const f=fixture();await f.add(1);f.spawn.mockResolvedValueOnce({kind:'unknown-outcome',message:'unknown'} as never);await f.service.fillUnlocked('p');
  const claim=(await f.service.queues('p'))[0]!.items[0]!.start!;await f.service.fillUnlocked('p');const writes=vi.mocked(f.adapter.kvSet).mock.calls.length;await f.service.fillUnlocked('p');expect(vi.mocked(f.adapter.kvSet).mock.calls).toHaveLength(writes);expect(f.spawn).toHaveBeenCalledTimes(1);
  vi.mocked(f.adapter.probeQueueClaims!).mockResolvedValue({matches:{[claim.claimId]:'late'},complete:true});f.nodes.set('late',{});await f.service.fillUnlocked('p');expect((await f.service.queues('p'))[0]!.items[0]!.start?.executorThreadId).toBe('late');expect(f.spawn).toHaveBeenCalledTimes(1);
 });
 it('release makes a new claim only with an explicit call; cancel or release of a bound item refuses',async()=>{
  const f=fixture();const id=await f.add(1);f.spawn.mockResolvedValueOnce({kind:'unknown-outcome',message:'unknown'} as never);await f.service.fillUnlocked('p');const item=(await f.service.queues('p'))[0]!.items[0]!;
  await f.service.release('p',id,item.id);await f.service.fillUnlocked('p');expect(f.spawn).toHaveBeenCalledTimes(2);await expect(f.service.cancel('p',id,item.id)).rejects.toThrow();await expect(f.service.release('p',id,item.id)).rejects.toThrow();
 });
 it('kick from inside serial returns immediately; coalesces to at most one trailing pass; dispose cancels scheduled passes',async()=>{
  const f=fixture();const pass=vi.spyOn(f.service,'fillUnlocked');await f.deps.serial('p',async()=>{f.service.kick('p');f.service.kick('p');f.service.kick('p');});await f.flush();expect(pass).toHaveBeenCalledTimes(2);
  f.service.dispose();f.service.kick('p');const n=pass.mock.calls.length;await f.flush();expect(pass).toHaveBeenCalledTimes(n);
 });
});
describe('queue projection',()=>{
 it('derives every status and terminal wins over resolved; missing/closed executor without record frees',()=>{
  const base={id:'i',title:'I',profile:'b',role:'b',addedAt:1};const start={claimId:'c',claimedAt:1,executorThreadId:'t'};
  expect(itemStatus(base,undefined,undefined)).toBe('queued');expect(itemStatus({...base,cancelledAt:2},undefined,undefined)).toBe('cancelled');
  expect(itemStatus({...base,refusal:{scope:'item',code:'failed',message:'x',at:1}},undefined,undefined)).toBe('blocked');expect(itemStatus({...base,start:{claimId:'c',claimedAt:1}},undefined,undefined)).toBe('starting');
  expect(itemStatus({...base,start},undefined,undefined)).toBe('closed');expect(itemStatus({...base,start},{},undefined)).toBe('running');expect(itemStatus({...base,start},{resolved:true},undefined)).toBe('closed');
  expect(itemStatus({...base,start},{resolved:true},{work:{running:false,state:'outcome'},terminal:{outcomeId:'o',kind:'failure',createdAt:2}})).toBe('failed');
 });
 it('limits only display to newest 20; occupancy covers hidden queues; bounds a 2000-item projection',()=>{
  const queues=Array.from({length:21},(_,q)=>({schema:1,id:`q${q}`,projectId:'p',name:'Q',createdAt:q,version:1,items:Array.from({length:100},(_,i)=>({id:`i${q}-${i}`,title:'I',role:'b',profile:'b',addedAt:1,start:{claimId:'c',claimedAt:1,executorThreadId:`t${q}-${i}`}}))})) as DirectionQueue[];
  const nodes=new Map(queues.flatMap(q=>q.items.map(i=>[i.start!.executorThreadId!,{}] as const)));const view=projectQueues(queues,5,false,nodes,new Map());expect(view.queues).toHaveLength(20);expect(view.total).toBe(21);expect(view.truncated).toBe(true);expect(view.concurrency.occupied).toBe(2100);
 });
});

it.each([0,21,1.5])('refuses invalid concurrency %s',async value=>{const f=fixture();await expect(f.service.concurrency('p',value)).rejects.toThrow();expect(f.kv.size).toBe(0);});
it('keeps all queue families byte-identical through legacy GC',async()=>{
 const {collectLegacyRouting,LEGACY_KV_PREFIXES}=await import('./routing-gc');const f=fixture();await f.add(1);await f.service.concurrency('p',3);const before=structuredClone([...f.kv]);
 for(const [k] of before)expect(LEGACY_KV_PREFIXES.some(p=>k.startsWith(p))).toBe(false);
 await collectLegacyRouting({...f.adapter,kvDelete:async k=>{f.kv.delete(k);},removeShadowLogs:async()=>false,log:()=>{}});
 for(const [k,v] of before)expect(f.kv.get(k)).toEqual(v);
});
it('refuses queue 51, item 101 and every content bound before writing',async()=>{
 const f=fixture();for(let i=0;i<50;i++)await f.service.create('p',`Queue ${i}`);await expect(f.service.create('p','Overflow')).rejects.toThrow('50');
 const id=(await f.service.queues('p'))[0]!.id;for(let i=0;i<10;i++)await f.add(10,id);const before=structuredClone([...f.kv]);await expect(f.add(1,id)).rejects.toThrow('100');expect([...f.kv]).toEqual(before);
 for(const patch of [{title:'x'.repeat(201)},{role:'x'.repeat(201)},{prompt:'x'.repeat(32001)}])await expect(f.service.add('p',id,[{title:'T',role:'b',profile:'b',prompt:'P',...patch}])).rejects.toThrow();
 await expect(f.service.create('other','x'.repeat(121))).rejects.toThrow();await expect(f.service.create('other','Q','x'.repeat(501))).rejects.toThrow();
});
it('incomplete claim probe never respawns even after repeated events',async()=>{
 const f=fixture();await f.add(1);f.spawn.mockResolvedValueOnce({kind:'unknown-outcome',message:'reload'} as never);await f.service.fillUnlocked('p');vi.mocked(f.adapter.probeQueueClaims!).mockResolvedValue({matches:{},complete:false});
 for(let n=0;n<4;n++)await f.service.fillUnlocked('p');expect(f.spawn).toHaveBeenCalledTimes(1);expect((await f.service.queues('p'))[0]!.items[0]!.start).toMatchObject({unconfirmed:{why:'unreadable'}});
});
it('no event means no fill; a lost outcome event is recovered by the next trigger',async()=>{
 const f=fixture();await f.add();await f.service.fillUnlocked('p');await Promise.resolve();expect(f.spawn).toHaveBeenCalledTimes(5);
 f.outcomes.set('thread1',{running:false,state:'outcome',outcome:{kind:'result',outcomeId:'o',createdAt:1}});expect(f.spawn).toHaveBeenCalledTimes(5);f.service.kick('p');await f.flush();expect(f.spawn).toHaveBeenCalledTimes(6);
});
it('terminal lookup is independent of the newest question and is never cached',async()=>{
 const f=fixture();await f.add();await f.service.fillUnlocked('p');
 f.outcomes.set('thread1',{running:false,state:'outcome',outcome:{kind:'question',outcomeId:'q',createdAt:2}});
 f.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'result',outcomeId:'r',createdAt:1}:undefined;
 expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);
 const view=await f.service.view('p',false,f.nodes);expect(view.queues[0]!.items[0]!.status).toBe('finished');
 f.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'failure',outcomeId:'f',createdAt:3}:undefined;
 expect((await f.service.view('p',false,f.nodes)).queues[0]!.items[0]!.status).toBe('failed');
});
it('P1 progress keeps its slot: neither the newest progress record nor a progress terminal reads finished',async()=>{
 const progress={kind:'result' as const,outcomeId:'p',createdAt:4};
 const read=(f:ReturnType<typeof fixture>)=>{f.port.readOutcome=async(_p,id)=>id==='p'?{...progress,threadId:'thread1',summary:'tests running',next:'helper'} as never:id==='r'?{kind:'result',outcomeId:'r',createdAt:1,threadId:'thread1',summary:'done'}:undefined;};
 // The newest work record is progress; the pointer still names an earlier final result.
 const a=fixture();await a.add();await a.service.fillUnlocked('p');read(a);
 a.outcomes.set('thread1',{running:false,latestWorkTurn:'t2',state:'outcome',outcome:progress});
 a.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'result',outcomeId:'r',createdAt:1}:undefined;
 let view=await a.service.view('p',false,a.nodes);expect(view.queues[0]!.items[0]!.status).toBe('running');expect(view.concurrency.occupied).toBe(5);
 // The pointer is the progress record and the latest turn ended without a report.
 const b=fixture();await b.add();await b.service.fillUnlocked('p');read(b);
 b.outcomes.set('thread1',{running:false,latestWorkTurn:'t3',state:'ended-without-report'});
 b.port.latestTerminal=async(_p,id)=>id==='thread1'?{...progress}:undefined;
 view=await b.service.view('p',false,b.nodes);expect(view.queues[0]!.items[0]!.status).toBe('running');
 expect((await b.service.fillUnlocked('p')).started).toHaveLength(0);
 // A final result still frees the slot.
 b.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'result',outcomeId:'r',createdAt:5}:undefined;
 expect((await b.service.view('p',false,b.nodes)).queues[0]!.items[0]!.status).toBe('finished');
});
it('measures 20 queues × 100 bound items without per-thread host reads',async()=>{
 const f=fixture();for(let q=0;q<20;q++){const id=(await f.service.create('p',`Queue ${q}`)).id;const record=(await f.service.queues('p')).find(r=>r.id===id)!;record.items=Array.from({length:100},(_,i)=>({id:`i${q}-${i}`,title:'T',role:'b',profile:'b',addedAt:1,start:{claimId:'c',claimedAt:1,executorThreadId:`t${q}-${i}`}}));for(const i of record.items)f.nodes.set(i.start!.executorThreadId!,{});f.kv.set(KV_KEYS.directionQueuePrefix+'p:'+id,record);}
 f.port.latestTerminal=vi.fn(async()=>undefined);const start=performance.now();const view=await f.service.view('p',false,f.nodes);const duration=performance.now()-start;
 expect(view.concurrency.occupied).toBe(2000);expect(vi.mocked(f.port.latestWorkOutcome)).toHaveBeenCalledTimes(2000);expect(vi.mocked(f.port.latestTerminal)).toHaveBeenCalledTimes(2000);expect(duration).toBeLessThan(5000);
 console.log(`Queue projection: 2000 items, 4000 port reads, 0 per-thread host reads, ${Math.round(duration)}ms`);
});

it('publishes each queue mutation and a completed pass for state readers',async()=>{
 const f=fixture(),publish=vi.mocked(f.adapter.publishStateChanged);const check=async(action:()=>Promise<unknown>)=>{publish.mockClear();await action();expect(publish).toHaveBeenCalledWith('p');};
 let id='';await check(async()=>{id=(await f.service.create('p','Q')).id;});await check(()=>f.add(2,id));
 const first=(await f.service.queues('p'))[0]!.items[0]!;await check(()=>f.service.cancel('p',id,first.id));await check(()=>f.service.concurrency('p',1));const q=(await f.service.queues('p'))[0]!;q.items[1]!.start={claimId:'unbound',claimedAt:1};f.kv.set(`dq:p:${id}`,q);await check(()=>f.service.release('p',id,q.items[1]!.id));await check(()=>f.service.fillUnlocked('p'));
});

it('disposal drops a pass already scheduled behind another serial operation',async()=>{
 const f=fixture();await f.add(1);let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});const busy=f.deps.serial('p',async()=>gate);
 const before=structuredClone([...f.kv]);f.service.kick('p');f.service.dispose();release();await busy;await f.flush();expect(f.spawn).not.toHaveBeenCalled();expect([...f.kv]).toEqual(before);
});
it('reloaded service retains an ambiguous claim and binds a late-created thread without respawn',async()=>{
 const f=fixture();await f.add(1);f.spawn.mockResolvedValueOnce({kind:'unknown-outcome',message:'interrupted'} as never);await f.service.fillUnlocked('p');f.service.dispose();
 const reloaded=new DirectionQueueService(f.deps);await reloaded.fillUnlocked('p');const claim=(await reloaded.queues('p'))[0]!.items[0]!.start!;expect(claim.unconfirmed).toBeDefined();
 vi.mocked(f.adapter.probeQueueClaims!).mockResolvedValue({matches:{[claim.claimId]:'late'},complete:true});f.nodes.set('late',{});await reloaded.fillUnlocked('p');expect((await reloaded.queues('p'))[0]!.items[0]!.start?.executorThreadId).toBe('late');expect(f.spawn).toHaveBeenCalledTimes(1);
});
it('hours without an event do not start a queued item',async()=>{
 const f=fixture();await f.add(1);vi.useFakeTimers();try{await vi.advanceTimersByTimeAsync(4*60*60*1000);expect(f.spawn).not.toHaveBeenCalled();f.service.kick('p');await f.flush();expect(f.spawn).toHaveBeenCalledTimes(1);}finally{vi.useRealTimers();}
});

it('keeps a trigger received during the second fill pass',async()=>{
 const f=fixture();await f.add(1);const pass=vi.spyOn(f.service,'fillUnlocked');let entered=0;
 f.deps.ready.mockImplementation(async()=>{if(++entered<=2)f.service.kick('p');});
 f.service.kick('p');await f.flush();
 expect(pass).toHaveBeenCalledTimes(3);expect(f.spawn).toHaveBeenCalledTimes(1);
});

it.each(['claim write','brief read'])('releases a known unspawned claim when disposed during %s',async phase=>{
 const f=fixture();await f.add(1);
 if(phase==='claim write')vi.mocked(f.adapter.kvSet).mockImplementationOnce(async(k,v)=>{f.kv.set(k,structuredClone(v));f.service.dispose();});
 else{const read=f.adapter.kvGet;f.adapter.kvGet=async<T>(key:string)=>{const value=await read<T>(key);if(key.startsWith(KV_KEYS.directionBriefPrefix))f.service.dispose();return value;};}
 await f.service.fillUnlocked('p');
 expect(f.spawn).not.toHaveBeenCalled();expect((await f.service.queues('p'))[0]!.items[0]!.start).toBeUndefined();
 const reloaded=new DirectionQueueService(f.deps);await reloaded.fillUnlocked('p');expect(f.spawn).toHaveBeenCalledTimes(1);reloaded.dispose();
});

describe('returned task (3d)',()=>{
 const result={kind:'result' as const,outcomeId:'r1',createdAt:1};
 it('a rework holds its slot, may exceed the limit, starts nothing, and a new result frees it',async()=>{
  const f=fixture();await f.service.concurrency('p',1);await f.add(3);
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);
  f.outcomes.set('thread1',{running:false,state:'outcome',outcome:result});
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);// the freed slot goes to thread2 before the owner returns thread1
  // The owner returns thread1: its rework turn is open, its newest terminal record is still r1.
  f.outcomes.set('thread1',{running:true,latestWorkTurn:'t2',state:'none'});f.port.latestTerminal=async(_p,id)=>id==='thread1'?{...result}:undefined;
  const view=await f.service.view('p',false,f.nodes);
  expect(view.queues[0]!.items[0]!.status).toBe('running');expect(view.concurrency).toMatchObject({limit:1,occupied:2,free:0});
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);expect(f.spawn).toHaveBeenCalledTimes(2);
  // The rework ends without a record of its own: the old result must not free the slot.
  f.adapter.isAcceptanceRework=async(id,turn,outcome)=>id==='thread1'&&turn==='t2'&&outcome==='r1';
  f.outcomes.set('thread1',{running:false,latestWorkTurn:'t2',state:'ended-without-report'});
  expect((await f.service.view('p',false,f.nodes)).queues[0]!.items[0]!.status).toBe('running');
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);
  // The rework ends on a question or scope-change record: the latest record is not the terminal one, so the slot stays held.
  for(const kind of ['question','scope-change'] as const){
   f.outcomes.set('thread1',{running:false,latestWorkTurn:'t2',state:'outcome',outcome:{kind,outcomeId:'q-'+kind,createdAt:2}});
   expect((await f.service.view('p',false,f.nodes)).queues[0]!.items[0]!.status).toBe('running');
   expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);
  }
  // The new result frees it; occupancy is still the second task, so nothing starts until it ends too.
  f.outcomes.set('thread1',{running:false,latestWorkTurn:'t2',state:'outcome',outcome:{kind:'result',outcomeId:'r2',createdAt:3}});f.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'result',outcomeId:'r2',createdAt:3}:undefined;
  expect((await f.service.view('p',false,f.nodes)).queues[0]!.items[0]!.status).toBe('finished');
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(0);
  f.outcomes.set('thread2',{running:false,state:'outcome',outcome:{kind:'result',outcomeId:'r3',createdAt:4}});const t1=f.port.latestTerminal;f.port.latestTerminal=async(p,id)=>id==='thread2'?{kind:'result',outcomeId:'r3',createdAt:4}:t1(p,id);
  expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);
 });
});

it('an ordinary same-turn question preserves latestTerminal and releases the slot',async()=>{
 const f=fixture();await f.service.concurrency('p',1);await f.add(2);await f.service.fillUnlocked('p');
 f.outcomes.set('thread1',{latestWorkTurn:'same-turn',running:false,state:'outcome',outcome:{kind:'question',outcomeId:'q',createdAt:2}});
 f.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'result',outcomeId:'r',createdAt:1}:undefined;
 f.adapter.isAcceptanceRework=vi.fn(async()=>false);
 expect((await f.service.view('p',false,f.nodes)).queues[0]!.items[0]!.status).toBe('finished');
 expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);
 expect(f.adapter.isAcceptanceRework).toHaveBeenCalledWith('thread1','same-turn','r');
});

it('isolates an unread acceptance request to one occupied slot without dropping the queue',async()=>{
 const f=fixture();await f.service.concurrency('p',1);await f.add(3);await f.service.fillUnlocked('p');
 f.outcomes.set('thread1',{latestWorkTurn:'rework',running:false,state:'ended-without-report'});
 f.port.latestTerminal=async(_p,id)=>id==='thread1'?{kind:'result',outcomeId:'r',createdAt:1}:undefined;
 f.adapter.isAcceptanceRework=vi.fn().mockRejectedValue(Error('Work request unavailable'));
 await f.service.concurrency('p',2);
 const view=await f.service.view('p',false,f.nodes);expect(view.queues).toHaveLength(1);expect(view.concurrency.occupied).toBe(1);
 expect((await f.service.fillUnlocked('p')).started).toHaveLength(1);expect(f.deps.logError).toHaveBeenCalled();
 f.adapter.isAcceptanceRework=async()=>false;
 expect((await f.service.view('p',false,f.nodes)).queues[0]!.items[0]!.status).toBe('finished');
});
