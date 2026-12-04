import {expect,it,vi} from 'vitest';
import {outcomeFixture} from './outcome-test-utils';
import {OUTCOME_PREFIXES as P,outcomeKey,type ReaderDiagnostic} from './outcomes';
import {projectOutcomeView} from './outcome-projection';
import {onceKey} from './once-delivery';
import {archiveReadPort} from './safe-archive-facts';
import {archiveEligibility} from './safe-archive';
import {Router} from './router';

const missing = outcomeKey(P.record,'p','d','new-turn','missing');
const pending = outcomeKey(P.pending,'p',missing);
const marker = {outcomeId:missing,threadId:'d',parentId:'c',createdAt:100};
const question = outcomeKey(P.question,'p','c',missing);

it.each(['pending-missing','pending-malformed','body-missing','body-malformed','body-identity','marker-identity','receipt'])(
 'canonical pending reader diagnoses %s beside an older valid report without writes',async mode=>{
 const f=outcomeFixture(), old=await f.submit();
 await f.o.settle((await f.o.record(old))!,{state:'accepted',at:1});
 f.kv.set(pending,marker);
 if(mode==='pending-missing') f.a.kvGet.mockImplementation(async k=>k===pending?undefined:structuredClone(f.kv.get(k)));
 if(mode==='pending-malformed') f.kv.set(pending,{outcomeId:missing});
 if(!['pending-missing','pending-malformed','body-missing'].includes(mode)){
  f.kv.set(missing,{...(await f.o.record(old))!,outcomeId:missing,createdAt:100});
  if(mode==='body-malformed') f.kv.set(missing,{outcomeId:missing});
  if(mode==='body-identity') f.kv.set(missing,{...(await f.o.record(old))!,createdAt:100});
  if(mode==='marker-identity') f.kv.set(pending,{...marker,threadId:'wrong'});
  if(mode==='receipt') f.kv.set(P.delivery+missing,{state:'accepted'});
 }
 const diagnostics:ReaderDiagnostic[]=[],before=structuredClone([...f.kv]);
 await f.o.withDiagnostics(diagnostics).open('p');
 expect(diagnostics.length).toBeGreaterThan(0);
 expect(diagnostics).toContainEqual(expect.objectContaining({key:mode==='receipt'?P.delivery+missing:expect.any(String)}));
 expect([...f.kv]).toEqual(before);
 await expect(f.o.withDiagnostics([]).open('p',true)).rejects.toThrow('cannot repair');
});

it.each(['marker-missing','marker-malformed','body-missing','body-malformed','wrong-parent','reply','receipt'])(
 'complete consultation read diagnoses %s before presentation paging',async mode=>{
 const f=outcomeFixture();
 for(let i=0;i<21;i++)await f.submit('d',{kind:'question',question:`Question ${i}`,summary:`Question ${i}`});
 const old=(await f.o.consultations('p','c')).items[0]!;
 f.kv.set(question,{outcomeId:missing,threadId:'d',createdAt:100});
 if(mode==='marker-missing')f.a.kvGet.mockImplementation(async k=>k===question?undefined:structuredClone(f.kv.get(k)));
 if(mode==='marker-malformed')f.kv.set(question,{});
 if(!['marker-missing','marker-malformed','body-missing'].includes(mode)){
  f.kv.set(missing,{...old,outcomeId:missing,createdAt:100});
  if(mode==='body-malformed')f.kv.set(missing,{outcomeId:missing});
  if(mode==='wrong-parent')f.kv.set(missing,{...old,outcomeId:missing,createdAt:100,parentId:'other'});
  if(mode==='reply')f.kv.set(outcomeKey(P.reply,missing),{state:'answered'});
  if(mode==='receipt')f.kv.set(P.delivery+missing,{state:'accepted'});
 }
 const diagnostics:ReaderDiagnostic[]=[];
 const result=await f.o.withDiagnostics(diagnostics).consultations('p','c');
 expect(result.items).toHaveLength(20);expect(result.total).toBeGreaterThanOrEqual(21);
 expect(diagnostics.length).toBeGreaterThan(0);
});

it.each(['any','terminal','native-failure'] as const)('pointer %s cannot hide a missing or malformed referenced body',async kind=>{
 const f=outcomeFixture(),old=await f.submit();
 const key=outcomeKey(P.pointer,kind,'p','d',...(kind==='native-failure'?['t']:[]));
 const read=(d:ReaderDiagnostic[])=>kind==='any'?f.o.withDiagnostics(d).hasAnyOutcome('p','d'):kind==='terminal'?f.o.withDiagnostics(d).latestTerminal('p','d'):f.o.withDiagnostics(d).latestWorkOutcome('p','d');
 for(const raw of [{}, {outcomeId:missing,createdAt:100,kind:'result',at:100}]){
  f.kv.set(key,raw);const diagnostics:ReaderDiagnostic[]=[];await read(diagnostics);expect(diagnostics.length).toBeGreaterThan(0);
 }
 if(kind==='native-failure')f.kv.set(old,{...(await f.o.record(old))!,kind:'failure'});
 f.kv.set(key,{outcomeId:old,createdAt:0,kind:kind==='native-failure'?'failure':'result',at:0});
 const valid:ReaderDiagnostic[]=[];await read(valid);expect(valid).toEqual([]);
});

async function frozen(){
 const f=outcomeFixture();await f.submit();f.at(600_000);
 f.once.sequence.mockRejectedValueOnce(Error('before attempt'));await f.flush();
 return f;
}
it.each(['batch-missing','batch-malformed','batch-identity','batch-payload','batch-record','once-malformed','once-identity','once-payload'])(
 'delivery snapshot diagnoses %s without mutating frozen custody',async mode=>{
 const f=await frozen(),batch=f.batches()[0]!,key=outcomeKey(P.intent,'p',batch.id),once=onceKey('p',batch.id);
 if(mode==='batch-missing')f.a.kvGet.mockImplementation(async k=>k===key?undefined:structuredClone(f.kv.get(k)));
 if(mode==='batch-malformed')f.kv.set(key,{});
 if(mode==='batch-identity')f.kv.set(key,{...batch,projectId:'other'});
 if(mode==='batch-payload')f.kv.set(key,{...batch,payload:'{'});
 if(mode==='batch-record')f.kv.delete(batch.records[0]!);
 if(mode==='once-malformed')f.kv.set(once,{});
 if(mode==='once-identity')f.kv.set(once,{...f.onces()[0]!,key:'other'});
 if(mode==='once-payload')f.kv.set(once,{...f.onces()[0]!,payload:'different'});
 const before=structuredClone([...f.kv]),view=await f.d.snapshot('p');
 expect(view.incomplete.length).toBeGreaterThan(0);expect([...f.kv]).toEqual(before);
});
it('valid frozen batch, absent first-attempt once and accepted ordinary delivery remain readable',async()=>{
 const f=await frozen(),batch=f.batches()[0]!;
 expect((await f.d.snapshot('p')).incomplete).toEqual([]);
 f.kv.delete(onceKey('p',batch.id));
 expect((await f.d.snapshot('p')).incomplete).toEqual([]);
 await f.flush();expect(f.sent).toHaveLength(1);expect((await f.d.snapshot('p')).incomplete).toEqual([]);
});

it.each(['missing','cycle','truncated','unreadable'] as const)('parent path reports %s with its outcome reference',async mode=>{
 const f=outcomeFixture();await f.submit();const open=await f.o.open('p');
 const getThread=vi.fn(async(id:string)=>{
  if(mode==='unreadable')throw Error('parent unavailable: transport');
  if(mode==='missing')return null;
  return {id,projectId:'p',parentThreadId:mode==='cycle'?'d':id+'x'};
 });
 const diagnostics:ReaderDiagnostic[]=[];
 const read=projectOutcomeView(open,new Set(),getThread as never,diagnostics);
 if(mode==='unreadable')await expect(read).rejects.toThrow('parent unavailable: transport');else await read;
 expect(diagnostics).toContainEqual({reader:'parent',code:mode,key:expect.any(String),reference:open[0]!.record.outcomeId});
});
it('a complete 12-node parent path is valid; the next nonterminal hop is incomplete',async()=>{
 const f=outcomeFixture();await f.submit();const open=await f.o.open('p');
 for(const length of [12,13]){
 const read=await projectOutcomeView(open,new Set(),(async(id:string)=>{
  const n=id==='d'?0:Number(id);return {id,projectId:'p',parentThreadId:n===length-1?null:String(n+1)};
 }) as never);
 expect(read.incomplete.length).toBe(length===12?0:1);
 }
});

it('fresh archive facts retain an old valid result when a new dangling debt appears, with source still unverified',async()=>{
 const f=outcomeFixture(),old=await f.submit();await f.o.settle((await f.o.record(old))!,{state:'accepted',at:1});
 f.host.latestWork!.running=false;
 const a={...f.a,getThread:async(id:string)=>({...f.threads[id],status:'idle',updatedAt:1,latestAttentionAt:1,turn:null}),
  getMetadata:async()=>({projectChild:true,coordinatorThreadId:'c',resolved:true,resolvedAt:1}),rootThread:async()=>({id:'d',projectId:'p'}),
  pendingRequests:async()=>[],idleSignals:async()=>({pending:false,busy:false,queuedWork:'none',backgroundRunning:false}),
  archiveObservation:async(read:()=>Promise<unknown>)=>read(),workOutcomes:f.o};
 const router=new Router(a as never,{} as never,()=>100,()=>{},async (_projectId,j)=>j());
 const port=archiveReadPort(a as never,router,{queues:async()=>[]} as never),row={id:'d',parentThreadId:'c',archivedAt:null};
 const first=await port.facts('p','c',row);expect(first.incomplete).toEqual(['workspace']);
 f.kv.set(pending,marker);
 const before=structuredClone([...f.kv]),facts=await port.facts('p','c',row);
 expect(facts.incomplete).toContain(`outcome:missing:${missing}`);expect(facts.incomplete).toContain('workspace');
 expect(archiveEligibility(facts,10**12,3).disposition).toBe('retained');expect([...f.kv]).toEqual(before);
 router.dispose();
});
it('valid pending/answered consultation replies retain their canonical association and read errors keep context',async()=>{
 const f=outcomeFixture(),outcomeId=await f.submit('d',{kind:'question',question:'Which option?'});
 const key=outcomeKey(P.reply,outcomeId);
 f.kv.set(key,{state:'pending',token:'token',outcomeId,parentId:'c',askingChildId:'d'});
 const diagnostics:ReaderDiagnostic[]=[];
 const verify=vi.fn(async()=>{throw Error('Original parent needs no route read');}),reader=f.o.withDiagnostics(diagnostics,verify);
 expect((await reader.consultations('p','c')).total).toBe(1);
 f.kv.set(key,{...(f.kv.get(key) as object),state:'answered',answeredAt:10});
 expect((await reader.consultations('p','c')).total).toBe(0);
 expect(diagnostics).toEqual([]);expect(verify).not.toHaveBeenCalled();
 f.a.kvGet.mockRejectedValueOnce(Error('outcome KV read unavailable: p/d'));
 await expect(f.o.withDiagnostics([]).open('p')).rejects.toThrow('outcome KV read unavailable: p/d');
});

it('a well-formed pointer to the wrong native turn remains incomplete beside a valid current result',async()=>{
 const f=outcomeFixture(),old=await f.submit();
 f.kv.set(missing,{...(await f.o.record(old))!,kind:'failure',outcomeId:missing,turnId:'other'});
 const key=outcomeKey(P.pointer,'native-failure','p','d','t');
 f.kv.set(key,{outcomeId:missing,createdAt:0,kind:'failure'});
 const diagnostics:ReaderDiagnostic[]=[];
 expect((await f.o.withDiagnostics(diagnostics).latestWorkOutcome('p','d')).outcome?.outcomeId).toBe(old);
 expect(diagnostics).toContainEqual({reader:'outcome',code:'mismatch',key,reference:missing});
});

async function replacementConsultation(){
 const f=outcomeFixture(),outcomeId=await f.submit('d',{kind:'question',question:'Which option?'});
 f.threads.c2={...f.threads.c!,id:'c2'};f.meta.c2={coordinator:true};
 f.threads.d!.parentThreadId='c2';f.meta.d={projectChild:true,coordinatorThreadId:'c2'};
 f.host.latestWork!.running=false;
 const a={...f.a,getThread:async(id:string)=>f.threads[id]?{...f.threads[id]!,status:'idle',updatedAt:1,latestAttentionAt:1}:null,
  rootThread:async(id:string)=>f.threads[id]??null,pendingRequests:async()=>[],
  idleSignals:async()=>({pending:false,busy:false,queuedWork:'none' as const,backgroundRunning:false}),
  archiveObservation:async<T>(read:()=>Promise<T>)=>read(),workOutcomes:f.o};
 const router=new Router(a as never,{} as never,()=>100,()=>{},async (_projectId,job)=>job());
 const reply=await router.prepareReply('c2','d',outcomeId),key=outcomeKey(P.reply,outcomeId);
 const read=()=>archiveReadPort(a as never,router,{queues:async()=>[]} as never).facts('p','c2',{id:'c',parentThreadId:null,archivedAt:null});
 return {...f,a,router,reply,key,outcomeId,read};
}

it('replacement coordinator prepareReply remains valid in canonical archive consultation diagnostics without writes',async()=>{
 const f=await replacementConsultation();
 try{
  expect(await f.router.validReply('c2','d',f.reply)).toBe(true);
  expect(f.kv.get(f.key)).toMatchObject({parentId:'c2',outcomeId:f.outcomeId,askingChildId:'d',state:'pending'});
  const before=JSON.stringify([...f.kv]);f.a.kvSet.mockClear();f.a.kvDelete.mockClear();
  const facts=await f.read();
  expect(facts.incomplete).toEqual(['workspace']);
  expect(facts.holds).toContain('unanswered-question');
  expect((await f.router.outcomes.consultations('p','c')).items).toMatchObject([{outcomeId:f.outcomeId,answerState:'pending'}]);
  expect(archiveEligibility(facts,10**12,3).disposition).toBe('retained');
  expect(JSON.stringify([...f.kv])).toBe(before);expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.kvDelete).not.toHaveBeenCalled();
 }finally{f.router.dispose();}
});

it('a diagnostic verifier is local, required for reroutes, and propagates its original read error',async()=>{
 const f=await replacementConsultation();
 try{
  const before=JSON.stringify([...f.kv]),diagnostics:ReaderDiagnostic[]=[];
  const verify=vi.fn(async(record:{outcomeId:string},parentId:string)=>{
   expect(record.outcomeId).toBe(f.outcomeId);expect(parentId).toBe('c2');return true;
  });
  const reader=f.router.outcomes.withDiagnostics(diagnostics,verify);
  expect((await reader.consultations('p','c')).total).toBe(1);
  expect(diagnostics).toEqual([]);expect(verify).toHaveBeenCalledTimes(1);
  for(const plain of [f.router.outcomes,f.router.outcomes.withDiagnostics([]),reader]){
   const missing:ReaderDiagnostic[]=[];
   await plain.withDiagnostics(missing).consultations('p','c');
   expect(missing).toEqual([{reader:'outcome',code:'malformed',key:f.key}]);
  }
  const rejected:ReaderDiagnostic[]=[];
  await f.router.outcomes.withDiagnostics(rejected,async()=>false).consultations('p','c');
  expect(rejected).toEqual([{reader:'outcome',code:'malformed',key:f.key}]);
  const error=Error('canonical route read unavailable: p/d -> c2');
  await expect(f.router.outcomes.withDiagnostics([],async()=>{throw error;}).consultations('p','c')).rejects.toBe(error);
  expect(JSON.stringify([...f.kv])).toBe(before);
 }finally{f.router.dispose();}
});

it.each(['wrong-outcome','wrong-child','missing-token','empty-parent','invalid-state'] as const)(
 'malformed reply %s is rejected before any verifier can authorize it',async mode=>{
 const f=await replacementConsultation();
 try{
  const reply={...f.kv.get(f.key) as Record<string,unknown>};
  if(mode==='wrong-outcome')reply.outcomeId='unrelated';
  if(mode==='wrong-child')reply.askingChildId='h';
  if(mode==='missing-token')delete reply.token;
  if(mode==='empty-parent')reply.parentId='';
  if(mode==='invalid-state')reply.state='unknown';
  f.kv.set(f.key,reply);
  const before=JSON.stringify([...f.kv]),diagnostics:ReaderDiagnostic[]=[],verify=vi.fn(async()=>true);
  await f.router.outcomes.withDiagnostics(diagnostics,verify).consultations('p','c');
  expect(diagnostics).toEqual([{reader:'outcome',code:'malformed',key:f.key}]);
  expect(verify).not.toHaveBeenCalled();expect(JSON.stringify([...f.kv])).toBe(before);
 }finally{f.router.dispose();}
});

it('archive diagnostic route errors keep their original context and perform no writes',async()=>{
 const f=await replacementConsultation();
 try{
  const error=Error('replacement metadata unavailable: p/c2');
  const getMetadata=f.a.getMetadata.getMockImplementation()!;
  f.a.getMetadata.mockImplementation(async id=>{if(id==='c2')throw error;return getMetadata(id);});
  const before=JSON.stringify([...f.kv]);f.a.kvSet.mockClear();f.a.kvDelete.mockClear();
  await expect(f.read()).rejects.toBe(error);
  expect(JSON.stringify([...f.kv])).toBe(before);expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.kvDelete).not.toHaveBeenCalled();
 }finally{f.router.dispose();}
});

it.each(['unrelated-parent','foreign-route','invalid-route','wrong-outcome','wrong-child','missing-token'] as const)(
 'canonical archive consultation diagnostics retain %s after replacement',async mode=>{
 const f=await replacementConsultation();
 try{
  const reply={...f.kv.get(f.key) as Record<string,unknown>};
  if(mode==='unrelated-parent')reply.parentId='h';
  if(mode==='foreign-route')f.threads.c2!.projectId='foreign';
  if(mode==='invalid-route')f.meta.c2={coordinator:false};
  if(mode==='wrong-outcome')reply.outcomeId='unrelated';
  if(mode==='wrong-child')reply.askingChildId='h';
  if(mode==='missing-token')delete reply.token;
  f.kv.set(f.key,reply);
  const before=JSON.stringify([...f.kv]);f.a.kvSet.mockClear();f.a.kvDelete.mockClear();
  const facts=await f.read();
  expect(facts.incomplete).toContain(`outcome:malformed:${f.key}`);
  expect(archiveEligibility(facts,10**12,3).disposition).toBe('retained');
  expect(JSON.stringify([...f.kv])).toBe(before);expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.kvDelete).not.toHaveBeenCalled();
 }finally{f.router.dispose();}
});
