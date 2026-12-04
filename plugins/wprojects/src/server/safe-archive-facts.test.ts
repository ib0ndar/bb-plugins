import {OutcomeDelivery} from "./outcome-delivery";
import {expect,it,vi} from 'vitest';
import type {ServerAdapter,IdleSignals,ThreadMetadata,RouteView,DirectionQueue} from '../types';
import type {Router} from './router';
import type {DirectionQueueService} from './direction-queue';
import type {OutcomeHostState,OutcomeRecord} from './outcomes';
import {archiveReadPort} from './safe-archive-facts';
import {discoverArchive} from './safe-archive';

function fixture(){
 const state={meta:{resolved:true,resolvedAt:100,projectChild:true,coordinatorThreadId:'thr_coord'} as ThreadMetadata,signals:{busy:false,pending:false,backgroundRunning:false,queuedWork:'none'} as IdleSignals,
  status:'idle',host:{seq:0} as OutcomeHostState,route:{} as RouteView,kind:'result' as 'result'|'question'|'failure'|'scope-change',running:false,workState:'outcome' as 'outcome'|'none'|'ended-without-report',questions:0,delivery:{queued:false,deliveryFailed:false},queues:[] as DirectionQueue[],pinned:false,requests:[] as {id:string;kind:string}[]};
 const row={id:'thr_fixture',parentThreadId:'thr_coord',archivedAt:null};
 const writes={kvSet:vi.fn(()=>{throw Error('KV write');}),kvDelete:vi.fn(()=>{throw Error('KV delete');}),patchMetadata:vi.fn(()=>{throw Error('metadata write');}),archiveThread:vi.fn(()=>{throw Error('archive');}),sendUserMessage:vi.fn(()=>{throw Error('message');})};
 const a={...writes,archiveObservation:<T>(read:()=>Promise<T>)=>read(),archiveReadPage:async()=>({rows:[row],hasMore:false}),getThread:async()=>({...row,projectId:'p',title:'Synthetic',status:state.status,updatedAt:100,latestAttentionAt:100}),rootThread:async()=>({...row,projectId:'p',pinned:state.pinned}),getMetadata:async()=>structuredClone(state.meta),idleSignals:async()=>state.signals,pendingRequests:async()=>state.requests,outcomeHost:async()=>state.host,kvGet:async()=>undefined,
  archiveWorkspace:async()=>({holds:[],incomplete:[]}),workOutcomes:{latestWorkOutcome:async()=>({latestWorkTurn:'work',running:state.running,state:state.workState,outcome:{outcomeId:'result',kind:state.kind,createdAt:100}}),hasAnyOutcome:async()=>true,readOutcome:async()=>({threadId:row.id,outcomeId:'result',kind:state.kind,createdAt:100,summary:'Fixture'})}} as unknown as ServerAdapter;
 const router={outcomeDelivery:{snapshot:async()=>({view:()=>state.delivery})},outcomes:{withDiagnostics:()=>({...a.workOutcomes,consultations:async()=>({total:state.questions})})},view:async()=>state.route} as unknown as Router;
 const queues={queues:async()=>state.queues} as unknown as DirectionQueueService;
 const read=()=>archiveReadPort(a,router,queues).facts('p','thr_coord',row);
 return {state,a,router,queues,writes,read};
}

it.each([
 ['provider-error',(s:ReturnType<typeof fixture>['state'])=>{s.status='error';}],
 ['provider-running',(s:ReturnType<typeof fixture>['state'])=>{s.status='active';}],
 ['pinned',(s:ReturnType<typeof fixture>['state'])=>{s.pinned=true;}],
 ['work-running',(s:ReturnType<typeof fixture>['state'])=>{s.running=true;}],
 ['pending-interaction',(s:ReturnType<typeof fixture>['state'])=>{s.requests=[{id:'q',kind:'question'}];}],
 ['queued-failed',(s:ReturnType<typeof fixture>['state'])=>{s.signals.queuedWork='failed';}],
 ['queued-waiting',(s:ReturnType<typeof fixture>['state'])=>{s.signals.queuedWork='waiting';}],
 ['background-work',(s:ReturnType<typeof fixture>['state'])=>{s.signals.backgroundRunning=true;}],
 ['retry-or-scheduled-work',(s:ReturnType<typeof fixture>['state'])=>{s.route.retrying=true;}],
 ['unresolved-route-error',(s:ReturnType<typeof fixture>['state'])=>{s.route.failedTwice=true;}],
 ['pending-failure',(s:ReturnType<typeof fixture>['state'])=>{s.kind='failure';}],
 ['unanswered-question',(s:ReturnType<typeof fixture>['state'])=>{s.kind='question';}],
 ['unanswered-question',(s:ReturnType<typeof fixture>['state'])=>{s.questions=1;}],
 ['undelivered-outcome',(s:ReturnType<typeof fixture>['state'])=>{s.delivery.queued=true;}],
 ['owner-episode',(s:ReturnType<typeof fixture>['state'])=>{s.host.queuedOwner=true;}],
 ['missing-current-report',(s:ReturnType<typeof fixture>['state'])=>{s.workState='ended-without-report';}],
 ['foreign-or-unmanaged',(s:ReturnType<typeof fixture>['state'])=>{s.meta.coordinatorThreadId='thr_foreign';}],
] as const)('canonical custody hold: %s',async(expected,change)=>{
 const f=fixture();change(f.state);expect((await f.read()).holds).toContain(expected);
});
it('unknown provider facts and malformed queue claims remain incomplete',async()=>{
 const f=fixture();delete f.state.signals.queuedWork;delete f.state.signals.backgroundRunning;
 f.state.meta.directionQueue={queueId:'q',itemId:'i',claimId:'c'};
 expect((await f.read()).incomplete).toEqual(expect.arrayContaining(['provider-work','queue-claim']));
});
it('discovery consumes canonical reads and writes no KV, metadata, archive or messages',async()=>{
 const f=fixture(),before=structuredClone(f.state);
 const result=await discoverArchive(archiveReadPort(f.a,f.router,f.queues),'p','thr_coord',1000000000,3);
 expect(result.rows[0]).toMatchObject({disposition:'retained',resolutionKind:'owner',holds:expect.arrayContaining(['native-contract-unavailable'])});
 for(const write of Object.values(f.writes))expect(write).not.toHaveBeenCalled();expect(f.state).toEqual(before);
});
it('retains only the member with unknown question routing and continues the archive page',async()=>{
 const f=fixture(),rows=['thr_unknown','thr_known'].map(id=>({id,parentThreadId:'thr_coord',archivedAt:null}));
 const get=f.a.getThread,root=f.a.rootThread;
 f.a.getThread=async id=>{const t=await get(id);return t?{...t,id}:null;};
 f.a.rootThread=async id=>{const t=await root(id);return t?{...t,id}:null;};
 f.a.archiveReadPage=async()=>({rows,hasMore:false});
 f.router.outcomeDelivery.route=async record=>record.threadId==='thr_unknown'?{held:'unavailable'}:{target:'thr_coord'};
 f.router.outcomes.withDiagnostics=(_diagnostics,verify)=>({
  ...f.a.workOutcomes,
  consultations:async(_project:string,parentId:string)=>{
   await verify!({threadId:parentId} as OutcomeRecord,'thr_coord');return {total:0,items:[]};
  },
 }) as unknown as ReturnType<Router['outcomes']['withDiagnostics']>;
 const result=await discoverArchive(archiveReadPort(f.a,f.router,f.queues),'p','thr_coord',1000000000,3);
 expect(result.rows).toHaveLength(2);
 expect(result.rows[0]).toMatchObject({id:'thr_unknown',disposition:'retained',holds:expect.arrayContaining(['facts-unavailable']),incomplete:expect.arrayContaining(['member'])});
 expect(result.rows[1]).toMatchObject({id:'thr_known',title:'Synthetic'});
 expect(result.rows[1]!.incomplete).not.toContain('member');
 for(const write of Object.values(f.writes))expect(write).not.toHaveBeenCalled();
});
it('a missing verified audit retains its binding and never turns it into an owner resolution',async()=>{
 const f=fixture();f.state.meta={...f.state.meta,closeReason:'quiet',closedAt:100,verifiedCloseId:'missing'};
 expect(await f.read()).toMatchObject({resolutionKind:'unknown',incomplete:['verified-close-audit']});
});
it('missing read-only native scope refuses before invoking any potentially durable reader',async()=>{
 const f=fixture();delete f.a.archiveObservation;
 const reader=vi.spyOn(f.a,'outcomeHost');
 await expect(f.read()).rejects.toThrow(/Read-only/);expect(reader).not.toHaveBeenCalled();
});

it('S4 archive holds undelivered descendants using fresh host chain hops',async()=>{
 const f=fixture(),get=vi.fn(async(id:string)=>({id,projectId:'p',parentThreadId:id==='outsider'?'thr_fixture':id==='thr_fixture'?'thr_coord':null,title:id,status:'idle',updatedAt:100,latestAttentionAt:100}));
 f.a.getThread=get as never;
 f.a.threadRow=vi.fn(async()=>null);
 const open=[{record:{outcomeId:'pending',threadId:'outsider',parentId:'thr_fixture',projectId:'p',kind:'result',createdAt:3}}];
 const outcomes={withDiagnostics:()=>({open:async()=>open}),a:{kvList:async()=>[]}};
 const delivery=new OutcomeDelivery(outcomes as never,f.a,{} as never,()=>10,()=>{},async()=>({lines:[],snapshot:{}}));
 vi.spyOn(f.router.outcomeDelivery,'snapshot').mockImplementation((...args)=>delivery.snapshot(...args));
 const facts=await f.read();
 expect(facts.holds).toContain('undelivered-outcome');
 expect(get).toHaveBeenCalledWith('outsider');
 expect(get).toHaveBeenCalledWith('thr_coord');
 expect(f.a.threadRow).not.toHaveBeenCalled();
});
