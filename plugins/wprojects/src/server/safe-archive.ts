// Discovery only. These ports intentionally have no write or native execution methods.
import type {ThreadMetadata} from '../types';
import type {ArchiveCapability} from './safe-archive-capability';

export const ARCHIVE_PAGE_SIZE = 20;
export const ARCHIVE_GRACE_MS = 72 * 60 * 60 * 1000;
export interface ArchiveIndexRow {id:string;parentThreadId:string|null;archivedAt:number|null}
export interface ArchivePage {rows:ArchiveIndexRow[];hasMore:boolean}
export interface ArchiveClocks {
 resolvedAt?:number; updatedAt?:number; latestAttentionAt?:number; reopenedAt?:number;
 closedAt?:number; outcomeAt?:number; workEndedAt?:number; latestEndedAt?:number;
 queueAddedAt?:number; queueClaimedAt?:number; queueRefusalAt?:number; queueUnconfirmedAt?:number; queueClosedAt?:number;
 routeFailureAt?:number; loopAt?:number;
}
export interface ArchiveFacts {
 id:string; title:string; parentThreadId:string|null; archivedAt:number|null; environmentId?:string|null;
 meta:ThreadMetadata; clocks:ArchiveClocks; holds:string[]; incomplete:string[];
 resolutionKind:'owner'|'quiet'|'verified'|'unknown'; auditRef?:string;
 source?:ArchiveSource;
}
export interface ArchiveSource {
 canonicalPath:string; commonDir:string; head:string; main:string; merged:boolean;
 preserveRef:string; preserveTarget:string|null; holds:string[];
}
export interface ArchiveReadPort {
 capabilities?():Promise<ArchiveCapability>;
 page(projectId:string,archived:boolean,offset:number,limit:number):Promise<ArchivePage>;
 facts(projectId:string,coordinatorId:string,row:ArchiveIndexRow):Promise<ArchiveFacts>;
}
export interface ArchiveObservation extends ArchiveFacts {eligibleAt?:number; disposition:'retained'|'candidate'}
export interface ArchiveManifest {version:1;authority:'discovery-only';projectId:string;coordinatorId:string;observedAt:number;execution:{enabled:false;reason:string};native:ArchiveCapability;rows:ArchiveObservation[];incomplete:string[];cursor?:string;nextCursor?:string}
// Native source/runtime admission, closure, workspace users, review custody and recovery
// are not supplied by native diagnostic v1. Never manufacture completeness.
export const ARCHIVE_MISSING = ['native-runtime-admission','native-closure','environment-users','source-exclusion','owner-confirmation','durable-effects','review-custody','recovery'] as const;
export const EXPLICIT_ARCHIVE_HOLDS:Readonly<Record<string,string>> = {
 thr_rsk8aruaba:'WP2-22: queued qmsg_7yv7xhthyb and feat/entity-appearance@f29df17d source/review/recovery debt',
 thr_b6i99trkjs:'steer pair source and historical queue custody unresolved',
 thr_px2vr92wk5:'steer pair source and historical queue custody unresolved',
};

/** All timestamps are evidence, never inferred from creation time or first observation. */
export function archiveEligibility(f:ArchiveFacts,now:number,rootDays:number|'never'):ArchiveObservation {
 const holds=[...f.holds],incomplete=[...f.incomplete];
 if(!f.meta.resolved)holds.push('unresolved');
 if(f.archivedAt!==null)holds.push('already-archived: retirement custody requires native readback');
 if(f.meta.reopenPending)holds.push('reopen-pending');
 if(EXPLICIT_ARCHIVE_HOLDS[f.id])holds.push(EXPLICIT_ARCHIVE_HOLDS[f.id]!);
 if(f.source)holds.push(...f.source.holds);
 const required=['resolvedAt','updatedAt','latestAttentionAt'] as const;
 for(const k of required)if(f.clocks[k]===undefined)incomplete.push(`clock:${k}`);
 const clocks=Object.entries(f.clocks).filter(([,v])=>v!==undefined);
 if(clocks.some(([,v])=>typeof v!=='number'||!Number.isSafeInteger(v)||v!<=0||v!>now))holds.push('invalid-or-future-clock');
 if(f.clocks.reopenedAt!==undefined&&f.clocks.resolvedAt!==undefined&&f.clocks.reopenedAt>=f.clocks.resolvedAt)holds.push('reopened-since-resolution');
 let eligibleAt:number|undefined;
 const delay=f.parentThreadId?3:rootDays;
 if(delay==='never')holds.push('root-never');
 else if(!Number.isFinite(delay)||delay<0)holds.push('invalid-retention');
 else if(!incomplete.some(v=>v.startsWith('clock:'))&&!holds.includes('invalid-or-future-clock')){
  eligibleAt=Math.max(...clocks.map(([,v])=>v!))+Math.max(ARCHIVE_GRACE_MS,delay*86400000);
  if(!Number.isSafeInteger(eligibleAt))holds.push('invalid-retention');
  else if(eligibleAt>now)holds.push('grace');
 }
 if(incomplete.length)holds.push('incomplete-custody');
 return {...f,holds:[...new Set(holds)],incomplete:[...new Set(incomplete)],...(eligibleAt===undefined?{}:{eligibleAt}),disposition:holds.length?'retained':'candidate'};
}

/** One bounded page; parent edges are observations, never the complete native closure. */
export async function discoverArchive(port:ArchiveReadPort,projectId:string,coordinatorId:string,now:number,rootDays:number|'never',cursor='live:0'):Promise<ArchiveManifest>{
 const match=/^(live|archived):(0|[1-9]\d{0,5})$/.exec(cursor);
 if(!match)throw Error('Invalid archive cursor');
 const archived=match[1]==='archived',offset=Number(match[2]);
 let native:ArchiveCapability;
 try{native=await port.capabilities?.()??{status:'unavailable'};}catch{native={status:'unreadable'};}
 const nativeHold=native.status==='held'?'native-execution-held':`native-contract-${native.status}`;
 const execution={enabled:false as const,reason:nativeHold};
 const incomplete:string[]=[...ARCHIVE_MISSING,...(native.status==='held'?[]:['native-contract'])];
 let page:ArchivePage;
 try{page=await port.page(projectId,archived,offset,ARCHIVE_PAGE_SIZE);}
 catch{return {version:1,authority:'discovery-only',projectId,coordinatorId,observedAt:now,execution,native,rows:[],incomplete:[...incomplete,'membership'],cursor};}
 if(page.rows.length>ARCHIVE_PAGE_SIZE||new Set(page.rows.map(r=>r.id)).size!==page.rows.length)throw Error('Invalid archive page');
 const rows:ArchiveObservation[]=[];
 for(const row of page.rows){
  let facts:ArchiveFacts;
  try{facts=await port.facts(projectId,coordinatorId,row);}
  catch{facts={...row,title:row.id,meta:{},clocks:{},holds:['facts-unavailable'],incomplete:['member'],resolutionKind:'unknown'};}
  if(facts.id!==row.id||facts.parentThreadId!==row.parentThreadId||facts.archivedAt!==row.archivedAt){facts={...facts,id:row.id,parentThreadId:row.parentThreadId,archivedAt:row.archivedAt,holds:[...facts.holds,'membership-changed']};}
  rows.push(archiveEligibility({...facts,holds:[...facts.holds,nativeHold],incomplete:[...facts.incomplete,...incomplete]},now,rootDays));
 }
 // Propagate observed descendant holds across archived intermediates in this page.
 const byId=new Map(rows.map(r=>[r.id,r]));
 for(const row of rows)if(row.holds.length){const seen=new Set([row.id]);let id=row.parentThreadId;while(id&&!seen.has(id)){seen.add(id);const parent=byId.get(id);if(!parent)break;parent.holds.push(`descendant-held:${row.id}`);parent.disposition='retained';id=parent.parentThreadId;}}
 const nextCursor=page.hasMore?`${archived?'archived':'live'}:${offset+page.rows.length}`:!archived?'archived:0':undefined;
 if(nextCursor||offset>0||archived)incomplete.push('membership-page');
 return {version:1,authority:'discovery-only',projectId,coordinatorId,observedAt:now,execution,native,rows,incomplete,...(nextCursor?{nextCursor}:{})};
}
