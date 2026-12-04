import {describe,expect,it,vi} from 'vitest';
import {sweepResolvedChats} from './resolved-sweep';
import {ARCHIVE_GRACE_MS,archiveEligibility,discoverArchive,EXPLICIT_ARCHIVE_HOLDS,type ArchiveFacts,type ArchiveClocks,type ArchiveReadPort} from './safe-archive';
import {archiveCapability} from './safe-archive-capability';
import type {ServerAdapter} from '../types';

it('P4 holds owner-resolved archive without native guards and exact batch consent',async()=>{
 const row={id:'owner',projectId:'p',parentThreadId:null,status:'idle',updatedAt:1,pinned:false,archivedAt:null};
 const writes={patchMetadata:vi.fn(),archiveThread:vi.fn(),markResolved:vi.fn(),sendUserMessage:vi.fn()};
 const adapter={...writes,listLiveThreads:async()=>[row],threadGraph:async()=>[row],getMetadata:async()=>({resolved:true,resolvedAt:1}),rootThread:async()=>row,pendingRequests:async()=>[],worktreeState:async()=>({safe:true})} as unknown as ServerAdapter;
 await sweepResolvedChats(adapter,3,100*86400000);
 expect(writes.archiveThread).not.toHaveBeenCalled();
 expect(writes.patchMetadata).not.toHaveBeenCalled();
});

const RESOLVED=100*86400000,NOW=RESOLVED+ARCHIVE_GRACE_MS;
const fact=(over:Partial<ArchiveFacts>={}):ArchiveFacts=>({id:'thr_fixture',title:'Synthetic P4',parentThreadId:'thr_coord',archivedAt:null,meta:{resolved:true,resolvedAt:RESOLVED},clocks:{resolvedAt:RESOLVED,updatedAt:RESOLVED-1000,latestAttentionAt:RESOLVED-1000},holds:[],incomplete:[],resolutionKind:'owner',...over});
const clockFields:(keyof ArchiveClocks)[]=['resolvedAt','updatedAt','latestAttentionAt','closedAt','outcomeAt','workEndedAt','latestEndedAt','queueAddedAt','queueClaimedAt','queueRefusalAt','queueUnconfirmedAt','queueClosedAt','routeFailureAt','loopAt'];

describe('P4 custody eligibility, separate from completion and authority',()=>{
 it('retains at 71:59:59.999 and reaches only candidate at 72h after restart',()=>{
  expect(archiveEligibility(fact(),NOW-1,3)).toMatchObject({disposition:'retained',holds:['grace']});
  expect(archiveEligibility(structuredClone(fact()),NOW,3)).toMatchObject({disposition:'candidate',eligibleAt:NOW});
 });
 it.each(clockFields)('later custody clock %s restarts the whole 72h grace',key=>{
  const f=fact();f.clocks[key]=RESOLVED+1;
  expect(archiveEligibility(f,NOW,3)).toMatchObject({disposition:'retained',eligibleAt:NOW+1,holds:['grace']});
 });
 it('a reopen cancels old resolution eligibility rather than backdating it',()=>{
  const f=fact();f.clocks.reopenedAt=RESOLVED+1;
  expect(archiveEligibility(f,NOW,3).holds).toContain('reopened-since-resolution');
  f.clocks.resolvedAt=RESOLVED+2;
  expect(archiveEligibility(f,NOW+2,3).holds).not.toContain('reopened-since-resolution');
 });
 it.each([undefined,0,-1,NaN,Infinity,NOW+1])('legacy/invalid/future resolution clock %s never backdates',value=>{
  const f=fact();f.clocks.resolvedAt=value;
  expect(archiveEligibility(f,NOW,3).disposition).toBe('retained');
 });
 it.each(['updatedAt','latestAttentionAt'] as const)('missing %s stays unknown',key=>{
  const f=fact();delete f.clocks[key];
  expect(archiveEligibility(f,NOW,3)).toMatchObject({disposition:'retained',incomplete:[`clock:${key}`]});
 });
 it('root Never and longer delay survive; shorter preference cannot reduce 72h',()=>{
  const f=fact({parentThreadId:null});
  expect(archiveEligibility(f,NOW,'never').holds).toContain('root-never');
  expect(archiveEligibility(f,NOW,10)).toMatchObject({eligibleAt:RESOLVED+10*86400000,disposition:'retained'});
  expect(archiveEligibility(f,NOW-1,1).holds).toContain('grace');
  expect(archiveEligibility(fact(),NOW,'never').disposition).toBe('candidate'); // root-only preference
 });
 it.each(['owner','quiet','verified'] as const)('%s resolution does not assert successful work, debt PASS or consent',resolutionKind=>{
  const f=fact({resolutionKind,incomplete:['review-custody']});
  expect(archiveEligibility(f,NOW,3).disposition).toBe('retained');
 });
 it('idle is not resolution; archived intermediates and reopen-pending are held',()=>{
  expect(archiveEligibility(fact({meta:{}}),NOW,3).holds).toContain('unresolved');
  expect(archiveEligibility(fact({archivedAt:RESOLVED}),NOW,3).holds).toContain('already-archived: retirement custody requires native readback');
  expect(archiveEligibility(fact({meta:{resolved:true,reopenPending:true}}),NOW,3).holds).toContain('reopen-pending');
 });
 it.each(Object.keys(EXPLICIT_ARCHIVE_HOLDS))('retains explicit historical hold %s even after debt transfer',id=>{
  const f=fact({id});expect(archiveEligibility(f,NOW,3).holds).toContain(EXPLICIT_ARCHIVE_HOLDS[id]);
 });
});

describe('bounded read-only manifest',()=>{
 const port=(facts:ArchiveFacts[]):ArchiveReadPort=>({page:async(_p,archived,offset,limit)=>{const rows=facts.filter(f=>(f.archivedAt!==null)===archived);return {rows:rows.slice(offset,offset+limit),hasMore:rows.length>offset+limit};},facts:async(_p,_c,row)=>facts.find(f=>f.id===row.id)!});
 it('known diagnostic v1 stays held and does not assert native closure/source/runtime admission',async()=>{
  const p=port([fact({resolutionKind:'owner'}),fact({id:'thr_quiet',resolutionKind:'quiet'})]);
  p.capabilities=async()=>archiveCapability({safeArchive:{version:1,execution:'held',ownerConfirmation:'unsupported',sourceExclusion:'unsupported',durableEffects:'unsupported'}});
  const result=await discoverArchive(p,'p','c',NOW,3);
  expect(result).toMatchObject({native:{status:'held'},execution:{enabled:false,reason:'native-execution-held'}});
  expect(result.incomplete).not.toContain('native-contract');
  expect(result.incomplete).toEqual(expect.arrayContaining(['native-closure','native-runtime-admission','source-exclusion']));
  expect(result.rows.every(r=>r.disposition==='retained'&&r.holds.includes('native-execution-held'))).toBe(true);
 });
 it('reads 20 live rows then the remainder and archived rows, with explicit incomplete sections',async()=>{
  const rows=Array.from({length:23},(_,i)=>fact({id:`thr_fixture${i}`}));rows.push(fact({id:'thr_old',archivedAt:RESOLVED}));
  const p=port(rows),read=vi.fn(p.facts);p.facts=read;const before=structuredClone(rows);
  const first=await discoverArchive(Object.freeze(p),'p','c',NOW,3);
  expect(first.rows).toHaveLength(20);expect(read).toHaveBeenCalledTimes(20);expect(first.nextCursor).toBe('live:20');
  const second=await discoverArchive(p,'p','c',NOW,3,first.nextCursor);
  expect(second.rows).toHaveLength(3);expect(second.nextCursor).toBe('archived:0');
  const last=await discoverArchive(p,'p','c',NOW,3,second.nextCursor);
  expect(last.rows.map(r=>r.id)).toEqual(['thr_old']);expect(last).not.toHaveProperty('nextCursor');
  expect(first.execution).toEqual({enabled:false,reason:'native-contract-unavailable'});
  expect(first.incomplete).toEqual(expect.arrayContaining(['native-closure','environment-users','review-custody','recovery','membership-page']));
  expect([...first.rows,...second.rows,...last.rows].every(r=>r.disposition==='retained')).toBe(true);
  expect(rows).toEqual(before);
 });
 it('propagates holds across an archived intermediate without treating parent edges as native closure',async()=>{
  const p=port([fact({id:'thr_root',parentThreadId:null}),fact({id:'thr_mid',parentThreadId:'thr_root',archivedAt:1}),fact({id:'thr_leaf',parentThreadId:'thr_mid',holds:['pinned']})]);
  // Complete observed page supplied by a synthetic native closure fixture.
  p.page=async()=>({rows:[{id:'thr_root',parentThreadId:null,archivedAt:null},{id:'thr_mid',parentThreadId:'thr_root',archivedAt:1},{id:'thr_leaf',parentThreadId:'thr_mid',archivedAt:null}],hasMore:false});
  const result=await discoverArchive(p,'p','c',NOW,3);
  expect(result.rows[0]!.holds).toContain('descendant-held:thr_leaf');
  expect(result.incomplete).toContain('native-closure');
 });
 it('isolates unreadable members and marks failed or missing membership',async()=>{
  const p=port([fact()]);p.facts=async()=>{throw Error('offline');};
  expect((await discoverArchive(p,'p','c',NOW,3)).rows[0]!.holds).toContain('facts-unavailable');
  p.page=async()=>{throw Error('offline');};
  expect(await discoverArchive(p,'p','c',NOW,3)).toMatchObject({rows:[],incomplete:expect.arrayContaining(['membership']),cursor:'live:0'});
 });
 it('rejects forged cursors and changed membership never gains authority',async()=>{
  const p=port([fact()]);await expect(discoverArchive(p,'p','c',NOW,3,'-1')).rejects.toThrow();
  p.facts=async()=>fact({parentThreadId:'thr_foreign'});
  expect((await discoverArchive(p,'p','c',NOW,3)).rows[0]!.holds).toContain('membership-changed');
 });
});
