// Release-1 custody bridge, run once per project. Legacy boxes are read-only; their keys are never native turn identities.
import { createHash } from 'node:crypto';
import {recoveryCheckpoint} from './maintenance';
import { KV_KEYS as K, type ServerAdapter } from '../types';
import { Outcomes, OUTCOME_PREFIXES as P, outcomeKey, type OutcomeReceipt, type OutcomeRecord } from './outcomes';
interface LegacyEntry {
 directionId:string; helperId?:string; key:string; at:number; result?:string;
 failed?:boolean; kind?:'ready'|'failed'; handBack?:boolean; terminal?:boolean;
}
export const legacyAdoptedKey=(projectId:string)=>outcomeKey(P.migration,'legacy-adopted',projectId);
export async function adoptLegacyOutcomes(o:Outcomes,a:Pick<ServerAdapter,'getThread'|'getMetadata'|'isDescendant'>,projectId:string,coordinatorId:string,commit:(job:()=>Promise<void>,source?:string,dependencies?:readonly string[])=>Promise<void>=job=>job(),guard:()=>void=()=>{}) {
 const checkpoint=recoveryCheckpoint(guard);
 await checkpoint();
 if(await o.a.kvGet(legacyAdoptedKey(projectId)))return {ignoredControls:0,adopted:0,skipped:true};
 let ignoredControls=0,adopted=0;
 const entries=new Map<string,{entry:LegacyEntry;helper:boolean}>();
 for(const prefix of [K.routeOutboxPrefix,K.helperOutboxPrefix])for(const key of await o.a.kvList(prefix)){
  await checkpoint();
  const box=await o.a.kvGet<{projectId:string;entries:LegacyEntry[]}>(key);
  if(box?.projectId!==projectId||!Array.isArray(box.entries))continue;
  for(const e of box.entries){
   await checkpoint();
   if(e.handBack||/^(handBack|hand-back|handback)[:@/]/.test(e.key)){ignoredControls++;continue;}
   if(typeof e.key!=='string'||typeof e.directionId!=='string'||!Number.isFinite(e.at))continue;
   const helper=prefix===K.helperOutboxPrefix,source=helper?e.helperId:e.directionId;
   if(!source)continue;
   const id=JSON.stringify([helper,source,e.key]),old=entries.get(id);
   // Duplicate boxes must not reset a terminal fact.
   entries.set(id,{helper,entry:old?{...e,...old.entry,terminal:!!(e.terminal||old.entry.terminal)}:e});
  }
 }
 // Membership reads are preparation; the caller's commit only writes KV.
 for(const [identity,{entry:e,helper}] of entries){
  await checkpoint();
  const source=helper?e.helperId!:e.directionId,t=await a.getThread(source);
  await checkpoint();const root=await a.getThread(e.directionId);
  if(!t||!root||t.projectId!==projectId||root.projectId!==projectId||root.parentThreadId!==coordinatorId||!await a.isDescendant(source,coordinatorId))continue;
  await checkpoint();const rootMeta=await a.getMetadata(e.directionId);if(!rootMeta.projectChild||rootMeta.coordinatorThreadId!==coordinatorId)continue;
  await checkpoint();const meta=await a.getMetadata(source);if(!meta.projectChild||meta.coordinatorThreadId!==coordinatorId||!t.parentThreadId)continue;
  if(helper&&t.parentThreadId!==e.directionId)continue;
  const parentId=t.parentThreadId;
  await commit(async()=>{
  const digest=createHash('sha256').update(identity).digest('hex'),outcomeId=outcomeKey(P.record,projectId,source,'legacy',digest);
  const nativeFailure=helper?!!e.failed:e.kind==='failed';
  const record:OutcomeRecord={version:1,outcomeId,projectId,threadId:source,parentId,turnId:'legacy:'+digest,createdAt:e.at,kind:nativeFailure?'failure':'result',summary:typeof e.result==='string'&&e.result.trim()?e.result:nativeFailure?'Legacy pending native failure':'Legacy pending completion',evidence:[],implications:[],provenance:{kind:'legacy',key:e.key}};
  // A terminal legacy entry keeps its delivery-failed fact; the rest join the pending set.
  const terminalMissing=e.terminal&&!await o.a.kvGet(P.delivery+outcomeId);
  guard();
  if(terminalMissing)await o.a.kvSet(P.delivery+outcomeId,{state:'delivery-failed',at:e.at,reason:'legacy-transport-exhausted'} satisfies OutcomeReceipt);
  await o.insert(record,terminalMissing?undefined:guard);adopted++;
  },source,[e.directionId,coordinatorId]);
 }
 await checkpoint();await commit(async()=>{
  const key=legacyAdoptedKey(projectId);
  if(await o.a.kvGet(key))return;
  guard();
  await o.a.kvSet(key,{at:o.now(),adopted,ignoredControls});
 });
 return {ignoredControls,adopted,skipped:false};
}
