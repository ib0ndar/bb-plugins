// Canonical close/work/queue/outcome readers; never resolves, repairs, delivers or prunes.
import type {ServerAdapter} from '../types';
import {UnknownQuestionRoute,type ReaderDiagnostic} from './outcomes';
import type {Router} from './router';
import type {DirectionQueueService} from './direction-queue';
import {readWorkOutcome} from './work-outcome-view';
import {activeVerifiedClose,auditKey} from './verified-close-proof';
import type {ArchiveReadPort,ArchiveClocks} from './safe-archive';

export function archiveReadPort(a:ServerAdapter,router:Router,queues:DirectionQueueService):ArchiveReadPort {
 return {
   async page(projectId,archived,offset,limit){
   if(!a.archiveReadPage)throw Error('Bounded membership reader unavailable');
   return a.archiveReadPage(projectId,archived,offset,limit);
  },
  async facts(projectId,coordinatorId,row){
   if(!a.archiveObservation)throw Error('Read-only native observation unavailable');
   return a.archiveObservation(async()=>{
   const holds:string[]=[],incomplete:string[]=[],diagnostics:ReaderDiagnostic[]=[];
   const outcomes=router.outcomes.withDiagnostics(diagnostics,async(record,parentId)=>{
    const route=await router.outcomeDelivery.route(record);
    if('held' in route)throw new UnknownQuestionRoute(route.held);
    return 'target' in route&&route.target===parentId;
   });
   const [t,root,m]=await Promise.all([a.getThread(row.id),a.rootThread(row.id),a.getMetadata(row.id)]);
   if(!t||!root||t.projectId!==projectId||root.projectId!==projectId)throw Error('Thread unavailable');
   if(t.id===coordinatorId||m.coordinator)holds.push('coordinator');
   if(t.parentThreadId&&(!m.projectChild||m.coordinatorThreadId!==coordinatorId))holds.push('foreign-or-unmanaged');
   if(root.pinned)holds.push('pinned');
   if(['active','starting','stopping','pending'].includes(t.status))holds.push('provider-running');
   if(t.status==='error')holds.push('provider-error');
   if(!a.workOutcomes)throw Error('Canonical work port unavailable');
   const shared=Promise.all([router.outcomeDelivery.snapshot(projectId,diagnostics),queues.queues(projectId)]).then(([delivery,queues])=>({delivery,queues}));
   const [signals,requests,work,host,{delivery,queues:qs},questions,workspace]=await Promise.all([
    a.idleSignals(row.id),a.pendingRequests(row.id),readWorkOutcome(outcomes,projectId,row.id),a.outcomeHost(row.id),shared,
    outcomes.consultations(projectId,row.id),
    a.archiveWorkspace?a.archiveWorkspace(row.id):{holds:[],incomplete:['workspace']},
   ]);
   const route=await router.view(t,m,delivery);
   incomplete.push(...diagnostics.map(d=>`${d.reader}:${d.code}:${d.key}`));
   if(signals.queuedWork===undefined||typeof signals.backgroundRunning!=='boolean')incomplete.push('provider-work');
   if(signals.busy||work.running)holds.push('work-running');
   if(signals.pending||requests.length)holds.push('pending-interaction');
   if(signals.queuedWork&&signals.queuedWork!=='none')holds.push(`queued-${signals.queuedWork}`);
   if(signals.backgroundRunning)holds.push('background-work');
   if(route.retrying||route.sendAt!==undefined)holds.push('retry-or-scheduled-work');
   if(route.failedTwice||route.loop)holds.push('unresolved-route-error');
   if(work.state==='ended-without-report'||work.state==='none'||work.state==='outcome'&&!work.outcome)holds.push('missing-current-report');
   if(work.outcome?.kind==='failure')holds.push('pending-failure');
   if(work.outcome?.kind==='question'||questions.total)holds.push('unanswered-question');
   if(work.outcome?.kind==='scope-change')holds.push('unreconciled-scope');
   if(delivery.view(row.id).queued||delivery.view(row.id).deliveryFailed||route.deliveryDeferred)holds.push('undelivered-outcome');
   if(host.queuedOwner||host.ownerEpisode&&!host.ownerEpisode.closed)holds.push('owner-episode');
   const queueClocks:ArchiveClocks={};
   if(m.directionQueue){
    const q=qs.find(q=>q.id===m.directionQueue!.queueId),item=q?.items.find(i=>i.id===m.directionQueue!.itemId);
    Object.assign(queueClocks,{queueAddedAt:item?.addedAt,queueClaimedAt:item?.start?.claimedAt,queueRefusalAt:item?.refusal?.at,queueUnconfirmedAt:item?.start?.unconfirmed?.at,queueClosedAt:q?.closedAt});
    if(!item||item.start?.claimId!==m.directionQueue.claimId)incomplete.push('queue-claim');
    else if(!item.start.executorThreadId||item.start.executorThreadId!==row.id)holds.push('executor-starting-or-reassigned');
   }
   // Retain any executor that still owns a live queue. Transfer never satisfies debt.
   if(qs.some(q=>q.closedAt===undefined&&q.items.some(i=>i.start?.executorThreadId===row.id&&!i.cancelledAt)))holds.push('queue-custody');
   let resolutionKind:'owner'|'quiet'|'verified'|'unknown'=m.closeReason?'quiet':'owner';
   let auditRef:string|undefined;
   if(m.verifiedCloseId){const operation=await activeVerifiedClose(k=>a.kvGet(k),projectId,row.id,m);if(operation){resolutionKind='verified';auditRef=auditKey(projectId,operation);}else{resolutionKind='unknown';incomplete.push('verified-close-audit');}}
   return {id:row.id,title:(t.title??row.id).slice(0,200),parentThreadId:t.parentThreadId,archivedAt:t.archivedAt??null,environmentId:t.environmentId,meta:m,
    clocks:{resolvedAt:m.resolvedAt,updatedAt:t.updatedAt,latestAttentionAt:t.latestAttentionAt,reopenedAt:m.reopenedAt,closedAt:m.closedAt,outcomeAt:work.outcome?.createdAt,workEndedAt:host.latestWork?.endedAt,latestEndedAt:host.latest?.endedAt,routeFailureAt:route.failureAt,loopAt:route.loopAt,...queueClocks},
    holds:[...holds,...workspace.holds],incomplete:[...incomplete,...workspace.incomplete],resolutionKind,...(auditRef?{auditRef}:{}),...('source' in workspace&&workspace.source?{source:workspace.source}:{})};
   });
  },
 };
}
