import {expect,it,vi} from 'vitest';
import {OutcomeDelivery,cadence,dueIn,COORDINATOR_CADENCE as C} from './outcome-delivery';
import {ownerActivityFromEvents,type OwnerActivityEvent as E} from './owner-activity';
import {outcomeFixture} from './outcome-test-utils';
const r=(createdAt=0,kind='result')=>({createdAt,kind} as Parameters<typeof cadence>[0][number]);
const rk=(createdAt:number,kind:string,next?:string)=>({createdAt,kind,...(next?{next}:{})} as Parameters<typeof cadence>[0][number]);
it('D4 dueIn: question, failure, scope-change and next:owner are fast; routine is undefined; progress is never due',()=>{
 for(const kind of ['question','failure','scope-change'])expect(dueIn(rk(0,kind),C)).toBe(C.fast);
 expect(dueIn(rk(0,'result','owner'),C)).toBe(C.fast);expect(dueIn(rk(0,'scope-change','owner'),C)).toBe(C.fast);
 expect(dueIn(rk(0,'result'),C)).toBeUndefined();expect(dueIn(rk(0,'result','parent'),C)).toBeUndefined();
 for(const next of ['self','helper'])expect(dueIn(rk(0,'result',next),C)).toBeUndefined();
 expect(C.fast).toBe(10_000);
});
it('D4 cadence: urgent records are due at 10 s through any owner hold, progress never makes a send due',()=>{
 const busy={queuedOwner:true,runningOwner:true};
 for(const kind of ['question','failure','scope-change'])expect(cadence([rk(0,kind)],C.fast,busy,C)).toEqual({send:true,wakeAt:C.fast});
 expect(cadence([rk(0,'failure')],C.fast-1,busy,C)).toEqual({send:false,wakeAt:C.fast});
 expect(cadence([rk(0,'result','owner')],C.fast,busy,C).send).toBe(true);
 expect(cadence([rk(0,'result','owner')],C.fast-1,busy,C).wakeAt).toBe(C.fast);
 expect(cadence([rk(0,'result')],C.fast,undefined,C).send).toBe(false);
 expect(cadence([rk(0,'result','self')],C.starvation*10,undefined,C).send).toBe(false);
 expect(cadence([rk(0,'result','helper')],C.starvation*10,undefined,C).wakeAt).toBe(Infinity);
});
it('batches routine by oldest age, fifth count and urgent piggyback',()=>{
 expect(cadence([r(),r(120000),r(240000)],C.routineAge-1)).toEqual({send:false,wakeAt:C.routineAge});
 expect(cadence([r(),r(120000),r(240000)],C.routineAge).send).toBe(true);
 expect(cadence(Array.from({length:5},()=>r()),1).send).toBe(true);
 expect(cadence([r(170000),r(175000),r(0,'question')],180000,{queuedOwner:true,runningOwner:true}).send).toBe(true);
});
it.each([{queuedOwner:true,runningOwner:false},{queuedOwner:false,runningOwner:true}])('holds without spinning and bypasses at starvation %j',hold=>{
 expect(cadence([r()],600000,hold)).toEqual({send:false,wakeAt:C.starvation});
 expect(cadence([r()],C.starvation,hold).send).toBe(true);
});
it('quiet deadline and unknown facts are fail open',()=>{
 expect(cadence([r()],600000,{queuedOwner:false,runningOwner:false,lastOwnerTerminalAt:590000})).toEqual({send:false,wakeAt:770000});
 expect(cadence([r()],600000).send).toBe(true);
});
const event=(seq:number,type:string,extra:Partial<E>={}):E=>({seq,createdAt:seq*1000,type,...extra});
const turn=(owner=true)=>[event(1,'client/turn/requested',{requestId:'a',owner}),event(2,'turn/started',{turnId:'t'}),event(3,'turn/input/accepted',{turnId:'t',requestId:'a'})];
it('requires the initiating acceptance and never turns a steer into an owner turn',()=>{
 expect(ownerActivityFromEvents(false,turn())).toMatchObject({runningOwner:true});
 const service=[...turn(false),event(4,'client/turn/requested',{requestId:'b',owner:true}),event(5,'turn/input/accepted',{turnId:'t',requestId:'b'}),event(6,'turn/completed',{turnId:'t'})];
 expect(ownerActivityFromEvents(false,service)).toEqual({queuedOwner:false,runningOwner:false});
 expect(ownerActivityFromEvents(false,[...turn(),event(4,'turn/completed',{turnId:'t'})])).toMatchObject({lastOwnerTerminalAt:4000,runningOwner:false});
 expect(ownerActivityFromEvents(false,[...turn(),event(4,'system/thread/interrupted')])).toMatchObject({runningOwner:false,lastOwnerTerminalAt:4000});
 expect(ownerActivityFromEvents(false,turn().slice(1))).toBeUndefined();
 expect(ownerActivityFromEvents(false,turn().slice(2))).toBeUndefined();
 expect(ownerActivityFromEvents(false,[event(1,'client/turn/requested',{requestId:'reject',owner:true})])).toEqual({queuedOwner:false,runningOwner:false});
});
it('holds new batches, resumes after restart/quiet, and fails open on read error',async()=>{
 const f=outcomeFixture(),id=await f.submit();f.at(600000);
 f.a.ownerActivity.mockResolvedValue({queuedOwner:true,runningOwner:false});await f.flush();
 expect(f.batches()).toEqual([]);expect(f.schedule).toHaveBeenLastCalledWith('p',1200000);
 f.a.ownerActivity.mockResolvedValue({queuedOwner:false,runningOwner:false,lastOwnerTerminalAt:600000});
 await f.d.rearm('p','c',async()=>false,async()=>false);expect(f.schedule).toHaveBeenLastCalledWith('p',180000);
 f.at(780000);f.a.ownerActivity.mockRejectedValue(Error('read failed'));await f.flush();expect(f.receipt(id)?.state).toBe('accepted');
});
it('keeps uncertain frozen payload and probes despite owner arriving after freeze',async()=>{
 const f=outcomeFixture(),id=await f.submit();f.at(600000);f.once.send.mockRejectedValueOnce(Error('lost'));
 await f.flush();const frozen=structuredClone(f.batches());expect(frozen).toHaveLength(1);
 f.a.ownerActivity.mockResolvedValue({queuedOwner:true,runningOwner:true});f.at(900000);
 f.once.probe.mockResolvedValueOnce({state:'accepted'});await f.flush();expect(f.receipt(id)?.state).toBe('accepted');expect(f.once.send).toHaveBeenCalledTimes(1);
});
it('urgent kinds bypass the helper hold; pending interaction outranks starvation',async()=>{
 for(const kind of ['question','failure','scope-change'] as const){
  const f=outcomeFixture(),id=await f.submit('d',{kind,...(kind==='question'?{question:'Which?'}:{})});
  f.at(C.fast-1);await f.flush({helperWork:true});expect(f.sent).toEqual([]);
  f.at(C.fast);await f.flush({helperWork:true});expect(f.receipt(id)?.state).toBe('accepted');expect(f.sent).toHaveLength(1);
 }
 const g=outcomeFixture();await g.submit('d');g.at(C.starvation);await g.flush({blocked:true});expect(g.sent).toEqual([]);
});
it('consultation identity survives urgent piggyback and all chunks are carried',async()=>{
 const f=outcomeFixture();await f.submit('d',{kind:'question',question:'Which?'});
 for(let i=0;i<9;i++)await f.submit('d',{summary:String(i)});
 f.at(180000);await f.flush();expect(f.sent).toHaveLength(2);
 const records=f.sent.flatMap(s=>s.envelope.records);expect(records).toHaveLength(10);
 const question=records.find(r=>r.kind==='question')!;
 expect(question).toMatchObject({outcomeId:expect.any(String),threadId:'d',question:'Which?',askingChildId:'d'});expect(question.consultationId).toBe(question.outcomeId);
 for(const r of records.filter(r=>r.kind!=='question'))expect(r).not.toHaveProperty('consultationId');
});
it('T1 retains newest-record 60-second coalescing',async()=>{
 const f=outcomeFixture();await f.submit('h');f.at(20000);await f.submit('h',{summary:'second'});f.at(60000);await f.flush();expect(f.sent).toEqual([]);
 f.at(80000);await f.flush();expect(f.sent).toHaveLength(1);expect(f.sent[0]?.target).toBe('d');
});

it('restart recomputes cadence and reads fresh owner facts without a saved hold',async()=>{
 const f=outcomeFixture(),id=await f.submit();
 f.a.ownerActivity.mockResolvedValue({queuedOwner:true,runningOwner:false});f.at(600000);await f.flush();
 f.a.ownerActivity.mockResolvedValue(undefined);
 const restarted=new OutcomeDelivery(f.o,f.a as never,f.service,()=>600000,f.schedule,f.riders);
 await restarted.flush('p','c',async()=>false,async()=>false);
 expect(f.receipt(id)?.state).toBe('accepted');expect(f.sent).toHaveLength(1);
});
it('owner arriving between freeze and native send cannot change frozen custody',async()=>{
 const f=outcomeFixture(),id=await f.submit();f.at(600000);
 const send=f.once.send.getMockImplementation()!;
 f.once.send.mockImplementation(async(s,before)=>{
  f.a.ownerActivity.mockResolvedValue({queuedOwner:true,runningOwner:true});return send(s,before);
 });
 await f.flush();expect(f.receipt(id)?.state).toBe('accepted');expect(f.sent).toHaveLength(1);
});
it('urgent from a helper-held direction sends at the fast cadence and carries independent routine',async()=>{
 const f=outcomeFixture();f.threads.d2={...f.threads.d!,id:'d2'};f.meta.d2={...f.meta.d};
 const urgent=await f.submit('d',{kind:'failure'});f.at(5000);const routine=await f.submit('d2');
 f.at(C.fast-1);await f.d.flush('p','c',async()=>false,async id=>id==='d');expect(f.sent).toEqual([]);
 f.at(C.fast);await f.d.flush('p','c',async()=>false,async id=>id==='d');
 expect(f.receipt(urgent)?.state).toBe('accepted');expect(f.receipt(routine)?.state).toBe('accepted');
 expect(f.sent).toHaveLength(1);expect(f.sent[0]?.envelope.records.map(r=>r.threadId).sort()).toEqual(['d','d2']);
});

// Four-event turns exercise every possible page-cut offset. Older incomplete
// turns must never erase ownership established by the complete newest turn.
const historyTurn=(index:number,owner:boolean,ended=true):E[]=>{
 const seq=index*4+1,turnId='turn-'+index,requestId='request-'+index;
 return [event(seq,'client/turn/requested',{requestId,owner}),event(seq+1,'turn/started',{turnId}),
  event(seq+2,'turn/input/accepted',{turnId,requestId}),...(ended?[event(seq+3,'turn/completed',{turnId})]:[])];
};
it.each([0,1,2,3])('keeps the newest running owner at bounded page cut offset %i',offset=>{
 const history=Array.from({length:30},(_,i)=>historyTurn(i,false)).flat();
 const rows=[...history,...historyTurn(30,true,false)].slice(-(100-offset));
 expect(ownerActivityFromEvents(false,rows.reverse())).toEqual({queuedOwner:false,runningOwner:true});
});
it.each([0,1,2,3])('keeps the newest ended owner quiet deadline at page cut offset %i',offset=>{
 const history=Array.from({length:30},(_,i)=>historyTurn(i,false)).flat();
 const rows=[...history,...historyTurn(30,true)].slice(-(100-offset));
 expect(ownerActivityFromEvents(false,rows)).toEqual({queuedOwner:false,runningOwner:false,lastOwnerTerminalAt:124000});
});
it.each([0,1,2,3])('keeps the last proven owner terminal behind a newest service at cut offset %i',offset=>{
 const history=Array.from({length:30},(_,i)=>historyTurn(i,false)).flat();
 const rows=[...history,...historyTurn(30,true),...historyTurn(31,false,false)].slice(-(100-offset));
 expect(ownerActivityFromEvents(false,rows)).toEqual({queuedOwner:false,runningOwner:false,lastOwnerTerminalAt:124000});
});
it('does not invent a quiet deadline from an incomplete old owner, or newest ownership from a steer',()=>{
 const rows=[...historyTurn(0,true).slice(1),...historyTurn(1,false,false)];
 expect(ownerActivityFromEvents(false,rows)).toEqual({queuedOwner:false,runningOwner:false});
 const newest=historyTurn(1,true,false).slice(1);
 expect(ownerActivityFromEvents(false,[...historyTurn(0,false),...newest])).toBeUndefined();
 expect(ownerActivityFromEvents(false,historyTurn(1,true).slice(2))).toBeUndefined();
});

for(const [name,input] of [['question',{kind:'question',question:'Which?'}],['failure',{kind:'failure'}],['scope-change',{kind:'scope-change'}],['next:owner result',{next:'owner'}]] as const)
it(`D4 ${name} reaches an idle coordinator at 10 s, not 180 s; the 60 s helper window floor does not apply`,async()=>{
 const f=outcomeFixture(),id=await f.submit('d',input as never);
 f.at(C.fast-1);await f.flush();expect(f.sent).toEqual([]);expect(f.schedule).toHaveBeenLastCalledWith('p',1);
 f.at(C.fast);await f.flush();expect(f.receipt(id)?.state).toBe('accepted');expect(f.sent).toHaveLength(1);expect(f.sent[0]?.target).toBe('c');
});
it('D4 a routine result is unchanged and rides along with a fast record',async()=>{
 const f=outcomeFixture(),routine=await f.submit('d');
 f.at(C.fast);await f.flush();expect(f.sent).toEqual([]);expect(f.schedule).toHaveBeenLastCalledWith('p',C.routineAge-C.fast);
 const urgent=await f.submit('d',{kind:'failure'});f.at(C.fast*2);await f.flush();
 expect(f.receipt(urgent)?.state).toBe('accepted');expect(f.receipt(routine)?.state).toBe('accepted');expect(f.sent).toHaveLength(1);
});
it('D4 progress is never due, however old',async()=>{
 const f=outcomeFixture(),id=await f.submit('d',{next:'self'});
 f.at(C.starvation*2);await f.flush();expect(f.sent).toEqual([]);expect(f.receipt(id)).toBeUndefined();
});
it('D4 a next:owner result passes a running helper hold; a plain result is still held',async()=>{
 const f=outcomeFixture(),owner=await f.submit('d',{next:'owner'});
 f.at(C.fast);await f.flush({helperWork:true});expect(f.receipt(owner)?.state).toBe('accepted');expect(f.sent[0]!.envelope.records[0]!.note).toBeUndefined();
 const g=outcomeFixture(),plain=await g.submit('d');
 g.at(C.routineAge);await g.flush({helperWork:true});expect(g.sent).toEqual([]);expect(g.receipt(plain)).toBeUndefined();
});
it('D4 urgent records ignore owner activity at 10 s; a routine result stays held',async()=>{
 const busy={queuedOwner:true,runningOwner:true};
 for(const input of [{kind:'failure'},{next:'owner'}] as const){
  const f=outcomeFixture();f.a.ownerActivity.mockResolvedValue(busy);const id=await f.submit('d',input as never);
  f.at(C.fast);await f.flush();expect(f.receipt(id)?.state).toBe('accepted');expect(f.a.ownerActivity).not.toHaveBeenCalled();
 }
 const g=outcomeFixture();g.a.ownerActivity.mockResolvedValue(busy);await g.submit('d');
 g.at(C.routineAge);await g.flush();expect(g.sent).toEqual([]);
});
it('D4 a fast record does not beat a native pending interaction or a once backoff',async()=>{
 const f=outcomeFixture(),id=await f.submit('d',{kind:'failure'});
 f.at(C.fast);await f.flush({blocked:true});expect(f.sent).toEqual([]);expect(f.receipt(id)).toBeUndefined();
 f.a.idleSignals.mockResolvedValue({pending:true});await f.flush();expect(f.sent).toEqual([]);
 f.a.idleSignals.mockResolvedValue({pending:false});
 f.once.send.mockRejectedValueOnce(Error('response lost'));await f.flush();expect(f.once.send).toHaveBeenCalledTimes(1);
 f.at(C.fast+1000);await f.flush();expect(f.once.send).toHaveBeenCalledTimes(1);expect(f.sent).toEqual([]);
});
