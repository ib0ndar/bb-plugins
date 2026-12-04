import {OutcomeDelivery} from "./outcome-delivery";
import {describe,expect,it,vi} from 'vitest';
import {verificationSchema,activeVerifiedClose,auditKey} from './verified-close';
import {auditSchema} from './verified-close-proof';
import {REOPEN_WINDOW_MS} from './verified-close-proof';

const digest='a'.repeat(40);
const proof=()=>({outcomeId:'o',latestWorkTurn:'t',revision:'b'.repeat(64),subject:{kind:'git',digest},review:{status:'PASS',threadId:'reviewer',subject:digest,href:'/review.md'},gates:{class:'logic',receipts:['unit','typecheck','build'].map(name=>({name,status:'PASS',subject:digest,command:name,href:'/checks.log'}))},release:{required:false,reason:'Internal artifact; release not required by DoD'}});

describe('verified-close proof and active audit',()=>{
 it('requires class checks, one exact subject and release receipts when required',()=>{
  expect(verificationSchema.safeParse(proof()).success).toBe(true);
  const p=proof();p.gates.receipts.pop();expect(verificationSchema.safeParse(p).success).toBe(false);
  const q=proof();q.review.subject='c'.repeat(40);expect(verificationSchema.safeParse(q).success).toBe(false);
  expect(verificationSchema.safeParse({...proof(),release:{required:true}}).success).toBe(false);
  expect(verificationSchema.safeParse({...proof(),gates:{class:'stored-data',receipts:proof().gates.receipts}}).success).toBe(false);
 });
 it('binds stored-data upgrade and release to the same previous/candidate pair',()=>{
  const previous='c'.repeat(40);
  const p={...proof(),gates:{class:'stored-data',receipts:[...proof().gates.receipts,{name:'e2e',status:'PASS',subject:digest,command:'e2e',href:'/e2e.log'},{name:'upgrade',status:'PASS',subject:digest,command:'upgrade',href:'/upgrade.log',previous,candidate:digest}]},release:{required:true,previous,new:digest,rollback:previous,href:'/release.log'}};
  expect(verificationSchema.safeParse(p).success).toBe(true);
  expect(verificationSchema.safeParse({...p,release:{...p.release,previous:'d'.repeat(40),rollback:'d'.repeat(40)}}).success).toBe(false);
 });
 it('does not infer verification from the legacy retention token or an inactive id',async()=>{
  const a={version:1,kind:'verified',operationId:'op',projectId:'p',threadId:'d',callerId:'c',createdAt:5,closedAt:5,verification:verificationSchema.parse(proof()),verifier:{id:'reviewer'},members:[{id:'d',state:'closed',closedAt:5}],status:'complete'};
  const get=vi.fn(async()=>a);
  expect(await activeVerifiedClose(get,'p','d',{resolved:true,closeReason:'quiet',closedAt:5,verifiedCloseId:'op'})).toBe('op');
  for(const meta of [{resolved:false,verifiedCloseId:'op'},{resolved:true,closeReason:'quiet',closedAt:6,verifiedCloseId:'op'},{resolved:true,closeReason:'quiet',closedAt:5},{resolved:true,closedAt:5,verifiedCloseId:'op'}])expect(await activeVerifiedClose(get,'p','d',meta as never)).toBeUndefined();
  expect(auditKey('p','op')).toBe('resolution-audit:p:op');
 });
});

import {VerifiedClose,orderedReads} from './verified-close';
import {ResolutionService} from './resolution';
import type {ServerAdapter,ThreadInfo,ThreadMetadata,ToolContext} from '../types';
import type {BrainStore} from './brain';
import type {Router} from './router';
import type {DirectionQueueService} from './direction-queue';
function closeFixture(){
 const ctx:ToolContext={projectId:'p',threadId:'c'};
 const rows:ThreadInfo[]=['d','h','reviewer'].map(id=>({id,projectId:'p',parentThreadId:id==='h'?'d':'c',createdAt:2,title:id,status:'idle',providerId:'codex',model:null,permissionMode:null,environmentId:null,turn:null}));
 const meta=new Map<string,ThreadMetadata>(rows.map(t=>[t.id,{projectChild:true,coordinatorThreadId:'c',...(t.id==='d'?{reopenedAt:4}:{})}]));
 const kv=new Map<string,unknown>([['direction-cutover',{at:1}]]),order:string[]=[];
 const works=new Map(rows.map(t=>[t.id,{latestWorkTurn:t.id==='d'?'t':'helper-turn',running:false,state:'outcome',outcome:{outcomeId:t.id==='d'?'o':'helper-result',kind:'result',createdAt:3}}]));
 const a={
  getThread:vi.fn(async(id:string)=>structuredClone(rows.find(r=>r.id===id)??null)),
  rootThread:vi.fn(async(id:string)=>{const row=rows.find(r=>r.id===id);return row?{...structuredClone(row),pinned:false,archivedAt:null}:null;}),
  threadGraph:vi.fn(async()=>structuredClone(rows)),getMetadata:vi.fn(async(id:string)=>structuredClone(meta.get(id)??{})),
  isDescendant:vi.fn(async()=>true),kvGet:vi.fn(async(k:string)=>structuredClone(kv.get(k))),kvSet:vi.fn(async(k:string,v:unknown)=>{order.push('audit');kv.set(k,structuredClone(v));}),
  idleSignals:vi.fn(async()=>({pending:false,busy:false,queuedWork:'none',backgroundRunning:false})),pendingRequests:vi.fn(async()=>[]),outcomeHost:vi.fn(async()=>({seq:1})),
  markResolved:vi.fn(async(id:string,_resolved:boolean,_by:unknown,extra:object)=>{order.push(id);const m={...meta.get(id),resolved:true,...extra};delete m.reopenedAt;meta.set(id,m);}),publishStateChanged:vi.fn(),
  workOutcomes:{latestWorkOutcome:vi.fn(async(_p:string,id:string)=>structuredClone(works.get(id))),hasAnyOutcome:vi.fn(async()=>true),readOutcome:vi.fn(async(_p:string,id:string)=>({outcomeId:id,threadId:id==='o'?'d':'h',kind:'result',createdAt:3,summary:'done'}))},
 } as unknown as ServerAdapter;
 const instructions={text:'## Deviations from the workflow\n- `ui-no-review`: UI only\n## Owner\nx\n'};
 const brain={isEnabled:()=>true,read:async()=>({projectId:'p',coordinatorThreadId:'c'}),readContext:async()=>({text:instructions.text,version:'v'})} as unknown as BrainStore;
 const router={outcomeDelivery:{snapshot:async()=>({view:()=>({queued:false,deliveryFailed:false})})},view:vi.fn(async()=>({})),outcomes:{consultations:async()=>({total:0}),turnRecords:async()=>[]}} as unknown as Router;
 const queues={queues:vi.fn(async()=>[])} as unknown as DirectionQueueService;
 const resolvedHook=vi.fn(async(_project:string,_thread:string,_by:string)=>{});
 const reload=()=>{const resolution=new ResolutionService(a,brain);resolution.onResolved=resolvedHook;return new VerifiedClose({adapter:a,brain,router,queues,resolution,now:()=>10});};
 const service=reload();
 const request=async()=>({...proof(),...await service.binding(ctx,'d')});
 return {a,brain,router,queues,service,ctx,meta,kv,order,rows,works,request,reload,instructions,resolvedHook};
}

describe('verified completion authority and commit',()=>{
 it('stops admitting member reads after sweep enrichment cancellation',async()=>{
  const f=closeFixture(),shared=await f.service.sharedContext('p'),controller=new AbortController();
  const original=vi.mocked(f.a.rootThread).getMockImplementation()!;
  vi.mocked(f.a.rootThread).mockImplementation(async id=>{const value=await original(id);controller.abort();return value;});
  await expect(f.service.binding(f.ctx,'d',{...shared,signal:controller.signal})).rejects.toThrow();
  expect(f.a.idleSignals).not.toHaveBeenCalled();
  expect(f.a.getThread).toHaveBeenCalledTimes(3); // membership + two members admitted before cancellation
  expect(f.a.markResolved).not.toHaveBeenCalled();
 });
 it('allows the direction reviewer to be a managed helper; independence still needs actual review assessment',async()=>{
  const f=closeFixture();f.rows.find(t=>t.id==='reviewer')!.parentThreadId='d';f.meta.get('reviewer')!.role='reviewer';
  const p=await f.request(),result=await f.service.close(f.ctx,'d',p);
  expect(result).toMatchObject({ok:true,status:'complete'});
  expect(f.kv.get(auditKey('p',result.operationId))).toMatchObject({verifier:{id:'reviewer',role:'reviewer'}});
 });
 it('refuses managed verifier labels when the thread is detached from this coordinator graph',async()=>{
  const f=closeFixture();f.rows.find(t=>t.id==='reviewer')!.parentThreadId=null;
  vi.mocked(f.a.isDescendant).mockImplementation(async id=>id!=='reviewer');
  const p=await f.request();await expect(f.service.close(f.ctx,'d',p)).rejects.toThrow('independent managed verifier required');
  expect(f.a.markResolved).not.toHaveBeenCalled();
 });
 it('closes descendants first without an owner turn, writes intent before atomic guards and replays once',async()=>{
  const f=closeFixture(),p=await f.request();
  const result=await f.service.close(f.ctx,'d',p);
  expect(result).toMatchObject({ok:true,status:'complete'});
  expect(f.order).toEqual(['audit','h','d','audit']);
  expect(f.resolvedHook.mock.calls.map(c=>c[1])).toEqual(['h','d']);
  for(const id of ['h','d'])expect(f.meta.get(id)).toMatchObject({resolved:true,closeReason:'quiet',closedAt:10,verifiedCloseId:result.operationId});
  const replay=await f.service.close(f.ctx,'d',p);expect(replay.ok).toBe(true);expect(f.a.markResolved).toHaveBeenCalledTimes(2);
  f.meta.set('d',{...f.meta.get('d'),resolved:false,reopenedAt:20,closeReason:undefined,verifiedCloseId:undefined,closedAt:undefined});
  await expect(f.service.close(f.ctx,'d',p)).rejects.toThrow('revision');
 });
 it.each(['wrong-caller','disabled','foreign-target','unmanaged-target','earlier','missing-result','failure','question-result','progress-result','stale','self-verifier','foreign-verifier','missing-verifier','busy-helper','queued','background','pending','pin','owner','unknown','delivery','retry','question','starting'])('refuses %s with no resolution writes',async kind=>{
  const f=closeFixture(),p=await f.request();let ctx=f.ctx;
  if(kind==='wrong-caller')ctx={...ctx,threadId:'other'};
  if(kind==='disabled')f.brain.isEnabled=()=>false;
  if(kind==='foreign-target')f.rows[0]!.projectId='foreign';
  if(kind==='unmanaged-target')f.meta.get('d')!.projectChild=false;
  if(kind==='earlier')f.rows[0]!.createdAt=0;
  if(kind==='missing-result')f.works.get('d')!.state='none';
  if(kind==='failure')f.works.get('d')!.outcome.kind='failure';
  if(kind==='question-result')f.works.get('d')!.outcome.kind='question';
  if(kind==='progress-result')vi.mocked(f.a.workOutcomes!.readOutcome).mockImplementation(async(_p,id)=>({outcomeId:id,threadId:id==='o'?'d':'h',kind:'result',createdAt:3,summary:'done',next:'helper'}) as never);
  if(kind==='stale')p.revision='f'.repeat(64);
  if(kind==='self-verifier')p.review.threadId='d';
  if(kind==='missing-verifier')p.review.threadId='missing';
  if(kind==='foreign-verifier')f.rows.find(r=>r.id==='reviewer')!.projectId='other';
  if(kind==='busy-helper')f.rows.find(r=>r.id==='h')!.status='starting';
  if(['queued','background','pending','unknown'].includes(kind))vi.mocked(f.a.idleSignals).mockResolvedValue({pending:kind==='pending',busy:false,queuedWork:kind==='queued'?'waiting':'none',backgroundRunning:kind==='background',...(kind==='unknown'?{queuedWork:undefined}:{})});
  if(kind==='pin')vi.mocked(f.a.rootThread).mockImplementation(async id=>({...f.rows.find(r=>r.id===id)!,updatedAt:1,pinned:true,archivedAt:null}));
  if(kind==='owner')vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:3,ownerEpisode:{requestId:'new',seq:3,closed:false}});
  if(kind==='delivery')f.router.outcomeDelivery.snapshot=async()=>({view:()=>({queued:true,deliveryFailed:false})}) as never;
  if(kind==='retry')vi.mocked(f.router.view).mockResolvedValue({retrying:true} as never);
  if(kind==='question')f.router.outcomes.consultations=async()=>({total:1}) as never;
  if(kind==='starting'){f.meta.get('d')!.directionQueue={queueId:'q',itemId:'i',claimId:'claim'};vi.mocked(f.queues.queues).mockResolvedValue([{items:[{start:{claimId:'claim'}}]}] as never);}
  await expect(f.service.close(ctx,'d',p)).rejects.toThrow();expect(f.a.markResolved).not.toHaveBeenCalled();
 });
 it('C6 hook failures leave verified close complete and every member resolved',async()=>{
  const f=closeFixture(),p=await f.request();f.resolvedHook.mockRejectedValue(Error('decision hook failed'));
  expect(await f.service.close(f.ctx,'d',p)).toMatchObject({ok:true,status:'complete'});
  expect(f.meta.get('d')?.resolved).toBe(true);expect(f.meta.get('h')?.resolved).toBe(true);
  expect(f.resolvedHook.mock.calls.map(c=>c[1])).toEqual(['h','d']);
 });
 it('refuses intent storage failure before effects',async()=>{
  const f=closeFixture(),p=await f.request();vi.mocked(f.a.kvSet).mockRejectedValue(Error('disk'));
  await expect(f.service.close(f.ctx,'d',p)).rejects.toThrow('disk');expect(f.a.markResolved).not.toHaveBeenCalled();
 });
 it.each(['owner','helper','reopen','write'])('reports partial after %s arrives during cascade',async kind=>{
  const f=closeFixture(),p=await f.request(),original=vi.mocked(f.a.markResolved).getMockImplementation()!;
  vi.mocked(f.a.markResolved).mockImplementation(async(...args)=>{
   await original(...args);
   if(kind==='owner')f.service.noteOwnerActivity();
   if(kind==='helper')f.rows.find(r=>r.id==='h')!.status='active';
   if(kind==='reopen')f.meta.get('d')!.reopenedAt=20;
   if(kind==='write')throw Error('response lost after write');
  });
  const result=await f.service.close(f.ctx,'d',p);
  expect(result).toMatchObject({ok:false,status:'partial'});expect(f.meta.get('d')?.resolved).not.toBe(true);
  expect(result.members.find(m=>m.id==='h')).toMatchObject({state:'closed',closedAt:10});
 });
 it('reconciles a lost final audit write after reload using intent and metadata',async()=>{
  const f=closeFixture(),p=await f.request(),write=vi.mocked(f.a.kvSet).getMockImplementation()!;
  vi.mocked(f.a.kvSet).mockImplementationOnce(write).mockRejectedValueOnce(Error('disk'));
  const result=await f.service.close(f.ctx,'d',p);expect(result).toMatchObject({ok:false,status:'pending-finalization'});
  vi.mocked(f.a.kvSet).mockImplementation(write);
  expect(await f.reload().close(f.ctx,'d',p)).toMatchObject({ok:true,status:'complete'});
  expect(f.a.markResolved).toHaveBeenCalledTimes(2);
 });
});

describe('review is optional (owner 2026-11-18)',()=>{
 const unreviewed=(p:ReturnType<typeof proof>)=>{const {review:_r,...rest}=p;return rest;};
 it('the proof schema accepts no review, still binds gates and subject, and still validates a supplied review',()=>{
  expect(verificationSchema.safeParse(unreviewed(proof())).success).toBe(true);
  expect(verificationSchema.safeParse(proof()).success).toBe(true);
  const w=unreviewed(proof());w.gates.receipts.pop();expect(verificationSchema.safeParse(w).success).toBe(false);
  const x=unreviewed(proof());x.gates.receipts[0]!.subject='c'.repeat(40);expect(verificationSchema.safeParse(x).success).toBe(false);
  const y=proof();y.review!.subject='c'.repeat(40);expect(verificationSchema.safeParse(y).success).toBe(false);
 });
 it('closes without a review; the audit records no verifier',async()=>{
  const f=closeFixture(),p=unreviewed(await f.request()),result=await f.service.close(f.ctx,'d',p);
  expect(result).toMatchObject({ok:true,status:'complete'});
  const audit=f.kv.get(auditKey('p',result.operationId)) as Record<string,unknown>;
  expect(audit.verifier).toBeUndefined();expect(audit.waiverStamp).toBeUndefined();
  expect(f.meta.get('d')).toMatchObject({resolved:true,verifiedCloseId:result.operationId});
 });
 it.each(['self-verifier','missing-verifier','foreign-verifier'])('a supplied invalid review still refuses without effects: %s',async kind=>{
  const f=closeFixture(),p=await f.request();
  if(kind==='self-verifier')p.review!.threadId='d';
  if(kind==='missing-verifier')p.review!.threadId='missing';
  if(kind==='foreign-verifier')f.rows.find(r=>r.id==='reviewer')!.projectId='other';
  await expect(f.service.close(f.ctx,'d',p)).rejects.toThrow('independent managed verifier required');
  expect(f.a.markResolved).not.toHaveBeenCalled();expect(f.order).toEqual([]);
 });
 it('a new waiver is refused: the input is retired, with no effects',async()=>{
  const f=closeFixture(),p={...unreviewed(await f.request()),waiver:{deviation:'ui-no-review',taskClass:'ui'}};
  await expect(f.service.close(f.ctx,'d',p)).rejects.toThrow('waiver is retired');
  expect(f.a.markResolved).not.toHaveBeenCalled();expect(f.order).toEqual([]);
 });
 it('an audit written while waivers existed still parses',()=>{
  const legacy={version:1,kind:'verified',operationId:'op',projectId:'p',threadId:'d',callerId:'c',createdAt:5,closedAt:5,verification:{...unreviewed(proof()),waiver:{deviation:'ui-no-review',taskClass:'ui'}},waiverStamp:'a'.repeat(64),members:[{id:'d',state:'closed',closedAt:5}],status:'complete'};
  expect(auditSchema.safeParse(legacy).success).toBe(true);
 });
});

describe('recent verified close (coordinator reopen exception)',()=>{
 const closed=(f:ReturnType<typeof closeFixture>,closedAt:number,now=closedAt)=>{
  f.meta.set('d',{projectChild:true,coordinatorThreadId:'c',resolved:true,closeReason:'quiet',closedAt,verifiedCloseId:'op'});
  f.kv.set(auditKey('p','op'),{version:1,kind:'verified',operationId:'op',projectId:'p',threadId:'d',callerId:'c',createdAt:closedAt,closedAt,verification:verificationSchema.parse(proof()),verifier:{id:'reviewer'},members:[{id:'d',state:'closed',closedAt}],status:'complete'});
  return new VerifiedClose({adapter:f.a,brain:f.brain,router:f.router,queues:f.queues,resolution:new ResolutionService(f.a,f.brain),now:()=>now});
 };
 it('returns the operation id inside the window and not after it',async()=>{
  const f=closeFixture();
  expect(await closed(f,10,10+REOPEN_WINDOW_MS).recentVerifiedClose(f.ctx,'d')).toBe('op');
  expect(await closed(f,10,10+REOPEN_WINDOW_MS+1).recentVerifiedClose(f.ctx,'d')).toBeUndefined();
  expect(await closed(f,100,50).recentVerifiedClose(f.ctx,'d')).toBeUndefined(); // closedAt in the future of the clock
 });
 it.each(['never-verified','legacy-token','audit-missing','helper','foreign-coordinator','not-resolved'])('refuses: %s',async kind=>{
  const f=closeFixture(),svc=closed(f,10);
  if(kind==='never-verified')f.meta.set('d',{projectChild:true,coordinatorThreadId:'c',resolved:true,closedAt:10});
  if(kind==='legacy-token')f.meta.set('d',{projectChild:true,coordinatorThreadId:'c',resolved:true,closedAt:10,verifiedCloseId:'op'});
  if(kind==='audit-missing')f.kv.delete(auditKey('p','op'));
  if(kind==='foreign-coordinator')f.meta.get('d')!.coordinatorThreadId='other';
  if(kind==='not-resolved')f.meta.get('d')!.resolved=false;
  const target=kind==='helper'?'h':'d';
  expect(await svc.recentVerifiedClose(f.ctx,target)).toBeUndefined();
 });
 it('keeps the reopen record once the reopen has landed, and refuses an archived direction',async()=>{
  const f=closeFixture(),svc=closed(f,10);
  await svc.noteRecentReopen(f.ctx,'op','UI bug');
  f.meta.set('d',{projectChild:true,coordinatorThreadId:'c',resolved:false}); // the reopen persisted; a later failure asks to withdraw
  await svc.noteRecentReopen(f.ctx,'op',undefined);
  expect(f.kv.get(auditKey('p','op'))).toMatchObject({reopened:{reason:'UI bug'}});
  const g=closeFixture(),archived=closed(g,10);
  expect(await archived.recentVerifiedClose(g.ctx,'d')).toBe('op'); // control: live direction
  const live=g.a.getThread as unknown as ReturnType<typeof vi.fn>;
  live.mockImplementation(async()=>({id:'d',projectId:'p',parentThreadId:'c',createdAt:2,title:'d',status:'idle',providerId:'codex',model:null,permissionMode:null,environmentId:null,turn:null,archivedAt:1}));
  expect(await archived.recentVerifiedClose(g.ctx,'d')).toBeUndefined();
 });
 it('writes the reopen onto the audit and withdraws it',async()=>{
  const f=closeFixture(),svc=closed(f,10);
  await svc.noteRecentReopen(f.ctx,'op','UI bug');
  expect(f.kv.get(auditKey('p','op'))).toMatchObject({reopened:{at:10,by:'coordinator-recent',callerId:'c',reason:'UI bug'}});
  await svc.noteRecentReopen(f.ctx,'op',undefined);
  expect((f.kv.get(auditKey('p','op')) as Record<string,unknown>).reopened).toBeUndefined();
 });
});

// Fixed seed and latency table; fake performance.now measures actual async critical path.
describe('sweep shared verification reads',()=>{
 it('shares project reads for 12 directions x 10 members and preserves sequential bindings',async()=>{
  vi.useFakeTimers({toFake:['Date','performance','setTimeout','clearTimeout']});
  try{
   const f=closeFixture();f.rows.splice(0);f.meta.clear();f.works.clear();
   for(let d=0;d<12;d++)for(let m=0;m<10;m++){
    const id=`d${d}-${m}`;
    f.rows.push({id,projectId:'p',parentThreadId:m?`d${d}-0`:'c',createdAt:2,title:id,status:'idle',providerId:'codex',model:null,permissionMode:null,environmentId:null,turn:null});
    f.meta.set(id,{projectChild:true,coordinatorThreadId:'c'});
    f.works.set(id,{latestWorkTurn:id,running:false,state:'outcome',outcome:{outcomeId:id,kind:'result',createdAt:3}});
   }
   vi.mocked(f.a.workOutcomes!.readOutcome).mockImplementation(async(_p,id)=>({outcomeId:id,threadId:id,kind:'result',createdAt:3,summary:'done'}) as never);
   let seed=17;const counts:Record<string,number>={};
   const wrap=(obj:any,key:string)=>{const original=obj[key].bind(obj);obj[key]=async(...args:any[])=>{counts[key]=(counts[key]??0)+1;seed=(seed*1664525+1013904223)>>>0;await new Promise(r=>setTimeout(r,20+seed%11));return original(...args);};};
   for(const key of ['getThread','rootThread','getMetadata','threadGraph','idleSignals','pendingRequests','outcomeHost','kvGet'])wrap(f.a,key);
   wrap(f.queues,'queues');wrap(f.router.outcomeDelivery,'snapshot');
   const start=performance.now();const beforeP=(async()=>{const out=[];for(let d=0;d<12;d++)out.push(await f.service.binding(f.ctx,`d${d}-0`));return out;})();
   await vi.runAllTimersAsync();const before=await beforeP,beforeMs=performance.now()-start;
   for(const k of Object.keys(counts))counts[k]=0;
   const afterStart=performance.now();const afterP=(async()=>{
    const context=await (f.service as any).sharedContext('p');
    return orderedReads(Array.from({length:12},(_,d)=>d),4,d=>(f.service.binding as any)(f.ctx,`d${d}-0`,context));
   })();
   await vi.runAllTimersAsync();
   const after=await afterP,afterMs=performance.now()-afterStart;
   expect(after).toEqual(before);expect(counts.threadGraph).toBe(1);expect(counts.snapshot).toBe(1);expect(counts.queues).toBe(1);
   expect(afterMs).toBeLessThan(2000);expect(beforeMs).toBeGreaterThan(8000);
   console.log('SWEEP_LATENCY',JSON.stringify({beforeMs,afterMs,counts}));
  }finally{vi.useRealTimers();}
 });
 it('keeps the first sequential refusal when later members fail faster',async()=>{
  const f=closeFixture();f.rows[0]!.status='active';f.meta.get('h')!.projectChild=false;
  await expect(f.service.binding(f.ctx,'d')).rejects.toThrow('subtree is busy');
  const shared=await (f.service as any).sharedContext('p');
  await expect((f.service.binding as any)(f.ctx,'d',shared)).rejects.toThrow('subtree is busy');
 });
});

it('S4 close keeps fresh chain hops and refuses a reparent missed by the index',async()=>{
 const f=closeFixture();
 const original=vi.mocked(f.a.getThread).getMockImplementation()!;
 vi.mocked(f.a.getThread).mockImplementation(async id=>id==='outsider'?{...f.rows[0]!,id,parentThreadId:'d'}:original(id));
 f.a.threadRow=vi.fn(async()=>null); // stale index did not see outsider move into d
 const open=[{record:{outcomeId:'pending',threadId:'outsider',parentId:'d',projectId:'p',kind:'result',createdAt:3}}];
 const outcomes={withDiagnostics:()=>({open:async()=>open}),a:{kvList:async()=>[]}};
 const delivery=new OutcomeDelivery(outcomes as never,f.a,{} as never,()=>10,()=>{},async()=>({lines:[],snapshot:{}}));
 vi.spyOn(f.router.outcomeDelivery,'snapshot').mockImplementation((...args)=>delivery.snapshot(...args));
 await expect(f.service.close(f.ctx,'d',proof())).rejects.toThrow('undelivered outcome');
 expect(f.a.getThread).toHaveBeenCalledWith('outsider');
 expect(f.a.getThread).toHaveBeenCalledWith('d');
 expect(f.a.threadRow).not.toHaveBeenCalled();
 expect(f.a.markResolved).not.toHaveBeenCalled();
});
