import { describe, expect, it } from 'vitest';
import {readFileSync} from 'node:fs';
import {createReceipt,finishReceipt} from '../e2e/upgrade-receipt';
import {observation,needsYouObservation,sidebarMembership,needsYouCount,closeSweepRows,comparePluginKv,compareThreadMetadata,DIRECTION_QUEUE_MUTABLE_PREFIXES,type PluginKvRow,type OutcomeJournalShape,type OutcomeTurnShape,type OutcomeRequestShape} from '../e2e/upgrade-observations';
import type {HostJournal} from './server/outcome-host';
import type {HostOutcomeTurn} from './server/outcomes';
describe('upgrade observations',()=>{
 it('reads both legacy count badges and the waiting card header, refusing unreadable counts',()=>{
  expect(needsYouCount('1')).toBe(1);expect(needsYouCount('0')).toBe(0);
  expect(needsYouCount('Waiting for you · 12')).toBe(12);
  for(const text of ['', 'Waiting for you', 'invalid', 'Waiting for you · x'])expect(()=>needsYouCount(text)).toThrow('count');
 });
 it('reads complete canonical task counts without accepting partial or malformed labels',()=>{
  expect(needsYouCount('1 task')).toBe(1);
  expect(needsYouCount('0 tasks')).toBe(0);
  expect(needsYouCount('12 tasks')).toBe(12);
  for(const text of ['12 tasks shown','1 tasks','2 task','-1 tasks','1 task extra','9007199254740992 tasks'])expect(()=>needsYouCount(text)).toThrow('count');
 });
 it('retains failures and unavailable browser evidence across dimensions',()=>{
  const r=createReceipt('old','new');observation(r,'reports','missing','Browser unavailable');observation(r,'reports','pass');
  expect(r.checks.reports?.status).toBe('missing');observation(r,'reports','fail','Wrong report');observation(r,'reports','pass');
  expect(r.checks.reports?.status).toBe('fail');expect(finishReceipt(r)).toBe(false);
 });
 it('accepts observed checks initially missing',()=>{const r=createReceipt('old','new');observation(r,'reports','pass');expect(r.checks.reports?.status).toBe('pass');});
 it('allows only documented foreign-root filtering defect',()=>{expect(sidebarMembership(['local','foreign'],['local'],['foreign'],['child'])).toMatchObject([{status:'known-bug'}]);});
 it.each([['local','child'],['local','unknown'],['foreign'],['local','local']])('rejects descendant, unknown, missing and duplicate rows: %j',(...actual)=>{expect(()=>sidebarMembership(actual,['local'],['foreign'],['child'])).toThrow();});
 it('classifies a real count mismatch as fail and a locator error as missing',()=>{
  const mismatch=createReceipt('old','new');needsYouObservation(mismatch,0,1);expect(mismatch.checks['needs-you']?.status).toBe('fail');
  const unavailable=createReceipt('old','new');needsYouObservation(unavailable,undefined,1,new Error('No locator'));expect(unavailable.checks['needs-you']?.status).toBe('missing');
 });
 it('fails when the aggregate drops below the pending interactions, passes when failed directions raise it',()=>{
  const low=createReceipt('old','new');needsYouObservation(low,0,0,undefined,1);expect(low.checks['needs-you']?.status).toBe('fail');
  const raised=createReceipt('old','new');needsYouObservation(raised,1,1,undefined,0);expect(raised.checks['needs-you']?.status).toBe('pass');
 });
 it('classifies retired roots by id without allowing a current coordinator with the same title',()=>{
  expect(sidebarMembership(['thr_root','thr_retired'],['thr_root'],[],[],['thr_retired'],['thr_current'])).toEqual([]);
  expect(()=>sidebarMembership(['thr_root','thr_current'],['thr_root'],['thr_current'],[],[],['thr_current'])).toThrow('Coordinator leaked');
 });

 it('close-and-sweep: added state rows pass the byte comparison; a lab knob or a malformed row fails',()=>{
  const before=[{key:'route-x:p',value:'{"a":1}',updated_at:1}];
  const state={key:'close-sweep:p',value:JSON.stringify({startedAt:1,lastAt:2,lastDeliveredAt:3}),updated_at:9};
  comparePluginKv(before,[...before,state]);closeSweepRows([...before,state]);
  expect(()=>closeSweepRows([{key:'close-config',value:'{}'}])).toThrow('close-config');
  expect(()=>closeSweepRows([{key:'close-sweep:p',value:'{"lastAt":1}'}])).toThrow('startedAt');
  expect(()=>comparePluginKv(before,[{...before[0]!,value:'{"a":2}'}])).toThrow('Changed immutable');
 });

 it('close-and-sweep: thread metadata is equal apart from the added keys',()=>{
  const row=(id:string,m:object)=>({thread_id:id,metadata_json:JSON.stringify(m)});
  const before=[row('a',{resolved:true,role:'x'}),row('b',{resolved:false})];
  compareThreadMetadata(before,[row('a',{role:'x',resolved:true,reopenedAt:5}),row('b',{resolved:false,closeReason:'quiet',closedAt:9})]);
  expect(()=>compareThreadMetadata(before,[row('a',{resolved:false,role:'x'}),before[1]!])).toThrow('Changed thread metadata: a');
  expect(()=>compareThreadMetadata(before,[before[0]!])).toThrow('Removed thread metadata: b');
  const closed=[row('c',{resolved:true,resolvedAt:7,closeReason:'quiet',closedAt:7})];
  compareThreadMetadata(closed,closed);
  expect(()=>compareThreadMetadata(closed,[row('c',{resolved:true,resolvedAt:7})])).toThrow('Changed close metadata: c');
  expect(()=>compareThreadMetadata(closed,[row('c',{resolved:true,resolvedAt:7,closeReason:'quiet',closedAt:8})])).toThrow('Changed close metadata: c');
 });
});

describe('native activity settlement during upgrade',()=>{
 const measured=JSON.parse(readFileSync(new URL('./fixtures/upgrade-activity-settlement.json',import.meta.url),'utf8')) as {before:PluginKvRow[];after:PluginKvRow[]};
 const rows=()=>structuredClone(measured);
 const activity=(pair:ReturnType<typeof rows>,phase:'before'|'after')=>JSON.parse(pair[phase][0]!.value);
 const host=(pair:ReturnType<typeof rows>,phase:'before'|'after')=>JSON.parse(pair[phase][1]!.value);
 const putHost=(pair:ReturnType<typeof rows>,phase:'before'|'after',journal:any)=>{pair[phase][1]!.value=JSON.stringify(journal);};
 const progress=DIRECTION_QUEUE_MUTABLE_PREFIXES.find(r=>r.prefix==='route-outcome-observed:host/')!.changeAllowed!;
 const refuses=(pair:ReturnType<typeof rows>)=>expect(()=>comparePluginKv(pair.before,pair.after)).toThrow('Unmeasured mutable KV change: route-outcome-observed:activity/');

 it('accepts the measured active-to-idle pair only with its exact native settlement journal',()=>{
  const pair=rows();expect(progress(host(pair,'before'),host(pair,'after'))).toBe(true);
  expect(()=>comparePluginKv(pair.before,pair.after)).not.toThrow();
 });
 it('keeps the existing same-status monotone-time rule without a companion journal',()=>{
  const pair=rows();pair.after[0]!.value=JSON.stringify({...activity(pair,'after'),status:'active'});
  comparePluginKv(pair.before.slice(0,1),pair.after.slice(0,1));
 });
 it('keeps two-argument activity rule calls valid and refuses unwitnessed status changes',()=>{
  const pair=rows(),rule=DIRECTION_QUEUE_MUTABLE_PREFIXES.find(r=>r.prefix==='route-outcome-observed:activity/')!;
  expect(rule.changeAllowed!(activity(pair,'before'),activity(pair,'after'))).toBe(false);
  expect(rule.changeAllowed!(activity(pair,'before'),{...activity(pair,'after'),status:'active'})).toBe(true);
 });
 it.each(['both absent','before absent','after absent','unchanged','wrong id','empty id','malformed JSON','unknown schema field','regressed seq'])('refuses missing or invalid companion journal: %s',kind=>{
  const pair=rows();
  if(kind==='both absent'){pair.before.splice(1);pair.after.splice(1);}
  if(kind==='before absent')pair.before.splice(1);
  if(kind==='after absent')pair.after.splice(1);
  if(kind==='unchanged')pair.after[1]=structuredClone(pair.before[1]!);
  if(kind==='wrong id')for(const snapshot of [pair.before,pair.after])snapshot[1]!.key='route-outcome-observed:host/foreign';
  if(kind==='empty id')for(const snapshot of [pair.before,pair.after])for(const row of snapshot)row.key=row.key.replace('thr_xza5ewpawd','');
  if(kind==='malformed JSON')pair.after[1]!.value='{';
  if(kind==='unknown schema field')putHost(pair,'after',{...host(pair,'after'),extra:true});
  if(kind==='regressed seq')putHost(pair,'after',{...host(pair,'after'),seq:host(pair,'before').seq-1});
  refuses(pair);
 });
 it('accepts the measured settlement whose idle journal carries the plugin\'s rowAt display stamp',()=>{
  const pair=JSON.parse(readFileSync(new URL('./fixtures/upgrade-activity-settlement-rowat.json',import.meta.url),'utf8')) as {before:PluginKvRow[];after:PluginKvRow[]};
  expect(JSON.parse(pair.after[1]!.value).rowAt).toBeTypeOf('number');
  expect(()=>comparePluginKv(pair.before,pair.after)).not.toThrow();
  const bad=structuredClone(pair);bad.after[1]!.value=JSON.stringify({...JSON.parse(bad.after[1]!.value),rowAt:'now'});
  expect(()=>comparePluginKv(bad.before,bad.after)).toThrow('Unmeasured mutable KV change: route-outcome-observed:activity/');
 });
 it('snapshots every field the plugin\'s host journal can persist',()=>{
  // A field the plugin adds to HostJournal must be added here too, or the upgrade gate refuses the previous plugin's own rows.
  type Covers<A,B>=[Exclude<keyof A,keyof B>] extends [never]?true:Exclude<keyof A,keyof B>;
  const covered:[Covers<HostJournal,OutcomeJournalShape>,Covers<HostOutcomeTurn,OutcomeTurnShape>,Covers<HostJournal['requests'][string],OutcomeRequestShape>]=[true,true,true];
  expect(covered).toEqual([true,true,true]);
 });
 it('refuses a progressed journal with an added turn still running',()=>{
  const pair=rows(),next=host(pair,'after'),last=next.turns.at(-1);
  last.running=true;delete last.endedAt;next.active={...last};next.latest={...last};putHost(pair,'after',next);
  expect(progress(host(pair,'before'),next)).toBe(true);refuses(pair);
 });
 it('requires a previously running turn even if activity claimed active',()=>{
  const pair=rows(),old=host(pair,'before'),next=host(pair,'after');
  old.turns[1]={...next.turns[1]};old.latest={...old.turns[1]};old.latestWork={...old.turns[1]};old.ownerEpisode.closed=true;delete old.active;putHost(pair,'before',old);
  expect(progress(old,next)).toBe(true);refuses(pair);
 });
 it.each(['after new activity','before old activity','missing added end'])('refuses unbounded turn completion: %s',kind=>{
  const pair=rows(),next=host(pair,'after');
  if(kind==='after new activity'){next.turns.at(-1).endedAt=activity(pair,'after').updatedAt+1;next.latest={...next.turns.at(-1)};}
  if(kind==='before old activity'){next.turns[1].endedAt=activity(pair,'before').updatedAt-1;next.latestWork={...next.turns[1]};}
  if(kind==='missing added end'){delete next.turns.at(-1).endedAt;next.latest={...next.turns.at(-1)};}
  putHost(pair,'after',next);expect(progress(host(pair,'before'),next)).toBe(true);refuses(pair);
 });
 it.each([0,-1])('refuses a non-advancing activity clock (%d)',delta=>{
  const pair=rows();pair.after[0]!.value=JSON.stringify({...activity(pair,'after'),updatedAt:activity(pair,'before').updatedAt+delta});refuses(pair);
 });
 it.each([['idle','active'],['active','error'],['active','unknown']])('keeps unmeasured %s-to-%s transitions closed', (before,after)=>{
  const pair=rows();pair.before[0]!.value=JSON.stringify({...activity(pair,'before'),status:before});pair.after[0]!.value=JSON.stringify({...activity(pair,'after'),status:after});refuses(pair);
 });
 it('does not exempt unrelated KV or metadata changes alongside a witnessed settlement',()=>{
  const pair=rows(),old={key:'unrelated',value:'{"value":1}',updated_at:1};
  expect(()=>comparePluginKv([old,...pair.before],[{...old,value:'{"value":2}'},...pair.after])).toThrow('Changed immutable KV row: unrelated');
  expect(()=>compareThreadMetadata([{thread_id:'fixture',metadata_json:'{"resolved":true}'}],[{thread_id:'fixture',metadata_json:'{"resolved":false}'}])).toThrow('Changed thread metadata');
 });
});

describe('measured provider-question interruption on restart',()=>{
 const measured=JSON.parse(readFileSync(new URL('./fixtures/upgrade-provider-restart.json',import.meta.url),'utf8'));
 it('keeps the reproduced released-baseline failure unless its exact restart witness is present',()=>{
  expect(()=>comparePluginKv(measured.before,measured.after)).toThrow('Unmeasured mutable KV change');
  expect(()=>comparePluginKv(measured.before,measured.after,undefined,undefined,measured.restart)).not.toThrow();
 });
 // Second measurement (2026-12-05): the turn end and the error status were written 1-2 ms before the host's
 // interrupted event, the reverse of the first. Only membership in the restart window is a stable fact.
 it('accepts the measured run where the host event lands after the turn end and the status change',()=>{
  const late=JSON.parse(readFileSync(new URL('./fixtures/upgrade-provider-restart-late-event.json',import.meta.url),'utf8'));
  expect(()=>comparePluginKv(late.before,late.after)).toThrow('Unmeasured mutable KV change');
  expect(()=>comparePluginKv(late.before,late.after,undefined,undefined,late.restart)).not.toThrow();
  expect(()=>comparePluginKv(late.before,late.after,undefined,undefined,{...late.restart,startedAt:late.restart.interruptedAt})).toThrow('Unmeasured mutable KV change');
 });
 it.each([
  {phase:'after-install'},{threadId:'thr_other'},{turnId:'other-turn'},{interactionId:'qst_other'},
  {interruptedAt:measured.restart.observedAt+1},{interruptedAt:measured.restart.startedAt-1},
  {startedAt:measured.restart.interruptedAt+1},{observedAt:measured.restart.interruptedAt-1},
 ])('refuses a mismatched or out-of-phase witness: %j',delta=>{
  expect(()=>comparePluginKv(measured.before,measured.after,undefined,undefined,{...measured.restart,...delta})).toThrow('Unmeasured mutable KV change');
 });
 it('still rejects unrelated KV mutation alongside the witnessed interruption',()=>{
  const row={key:'unrelated',value:'{}'};
  expect(()=>comparePluginKv([...measured.before,row],[...measured.after,{...row,value:'{"changed":true}'}],undefined,undefined,measured.restart)).toThrow('Changed immutable KV row');
 });
});
