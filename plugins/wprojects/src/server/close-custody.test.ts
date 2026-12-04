import {describe,expect,it} from 'vitest';
import {automationHits,collectCustody,decideClose,matchTokens,parseAutomations,storagePaths,storageRefHits,unitHit,type CustodyIO,type CustodyReport,type ThreadFact} from './close-custody';
import {execPaths} from './custody-local';

const ROOT='/home/u/.bb/thread-storage/thr_core1',CHILD_ROOT='/home/u/.bb/thread-storage/thr_kid22';
const tokens={ids:['thr_core1','thr_kid22'],roots:[ROOT,CHILD_ROOT]};
// Shape of bb-core plugins/automations/src/rpc-types.ts automationsOverviewResponseSchema @ ffafedba.
const automation=(id:string,execution:object,enabled=true)=>({automation:{id,projectId:'proj_a',name:id,enabled,trigger:{triggerType:'once',runAt:1},execution,origin:{type:'user'},createdByThreadId:null,nextRunAt:null,lastRunAt:null,runCount:0,lastRunStatus:null,lastRunThreadId:null,lastError:null,createdAt:1,updatedAt:1},project:{id:'proj_a',name:'A'}});
const agent=(extra:object)=>({mode:'agent',prompt:'Check the build',providerId:'claude-code',model:'m',reasoningLevel:'medium',permissionMode:'auto',environment:{type:'project'},...extra});

describe('matching (D2)',()=>{
 it('audit: an automation targeting a subtree thread is a hit (auto_o3o06j8xil4)',()=>{
  const entries=parseAutomations({automations:[automation('auto_o3o06j8xil4',agent({targetThreadId:'thr_kid22'})),automation('auto_other',agent({targetThreadId:'thr_elsewhere'}))]})!;
  const {hits,info}=automationHits(entries,tokens,()=>undefined);
  expect(hits).toEqual([expect.objectContaining({ref:'automation:auto_o3o06j8xil4',kind:'automation',threadId:'thr_kid22'})]);
  expect(info).toEqual([]);
 });
 it('a prompt, inline script or stored script naming the subtree is a hit even when the target is outside',()=>{
  const entries=parseAutomations({automations:[
   automation('auto_prompt',agent({prompt:'Ping thr_core1 every hour',targetThreadId:'thr_elsewhere'})),
   automation('auto_inline',{mode:'script',script:`cat ${ROOT}/state.json`,timeoutMs:1,workingDirectory:{type:'automation-storage'}}),
   automation('auto_stored',{mode:'script',scriptFile:'run.sh',storedScriptPath:'/data/auto_stored/run.sh',timeoutMs:1,workingDirectory:{type:'automation-storage'}}),
  ]})!;
  const {hits}=automationHits(entries,tokens,e=>e.id==='auto_stored'?['thr_kid22']:undefined);
  expect(hits.map(h=>[h.ref,h.token])).toEqual([['automation:auto_prompt','thr_core1'],['automation:auto_inline','thr_core1'],['automation:auto_stored','thr_kid22']]);
  expect(hits[1]!.detail).toContain(ROOT);
  expect(JSON.stringify(hits)).not.toContain('state.json');
 });
 it('a disabled matching automation is information; an unreadable stored script of an enabled one blocks',()=>{
  const entries=parseAutomations({automations:[automation('auto_off',agent({targetThreadId:'thr_core1'}),false),
   automation('auto_lost',{mode:'script',scriptFile:'x.sh',storedScriptPath:'/gone/x.sh',timeoutMs:1,workingDirectory:{type:'automation-storage'}}),
   {automation:{id:'auto_bad',projectId:'p',name:'b',problem:'invalid-stored-data'},project:{id:'p',name:'P'}}]})!;
  const r=automationHits(entries,tokens,()=>null);
  expect(r.info.map(h=>h.ref)).toEqual(['automation:auto_off']);
  expect(r.hits.map(h=>h.detail)).toEqual([expect.stringContaining('stored script could not be read')]);
  expect(r.unreadable).toEqual(['auto_bad']);
 });
 it('an answer that does not match the expected shape is null (unchecked:automations)',()=>{
  expect(parseAutomations({rows:[]})).toBeNull();
  expect(parseAutomations({automations:[{automation:{id:'a'}}]})).toBeNull();
 });
 it('audit: a monitor unit runs a storage script that tells the thread (one hop), and a systemd-run unit is transient',()=>{
  const unit=`[Service]\nExecStart=/usr/bin/bash ${ROOT}/monitor.sh --quiet\n`;
  expect(execPaths(unit)).toEqual(['/usr/bin/bash',`${ROOT}/monitor.sh`]);
  expect(matchTokens('#!/bin/sh\nbb thread tell thr_core1 "check"\n',tokens)).toEqual(['thr_core1']);
  const transient='[Service]\nExecStart="/usr/bin/bash" "-c" "sleep 600; bb thread tell thr_kid22 final"\n';
  expect(unitHit({name:'run-r1.service',transient:true,tokens:matchTokens(transient,tokens)})).toMatchObject({ref:'unit:run-r1.service',kind:'unit',transient:true,token:'thr_kid22'});
 });
 it('audit: brain or repository text referencing a storage file finds the path; ids alone never match a repository',()=>{
  const brain=`Schemes: [schemes.md](${ROOT}/schemes.md). Inventory at ${ROOT}/inv/list.md.`;
  expect(storagePaths(brain,ROOT)).toEqual([`${ROOT}/schemes.md`,`${ROOT}/inv/list.md`]);
  expect(storagePaths(`${ROOT}2/other`,ROOT)).toEqual([]);
  expect(matchTokens('Provenance: thr_core1 decided this (spec/decisions.md).',tokens,false)).toEqual([]);
  expect(matchTokens(`see ${ROOT}/x`,tokens,false)).toEqual([ROOT]);
  expect(matchTokens('thr_core12 and xthr_core1',tokens)).toEqual([]);
  const hits=storageRefHits('/repo',[{file:'a.md',root:ROOT,threadId:'thr_core1'},{file:'b.md',root:ROOT,threadId:'thr_core1'},{file:'a.md',root:ROOT,threadId:'thr_core1'}]);
  expect(hits).toEqual([expect.objectContaining({ref:'storage-ref:/repo:thr_core1',files:['a.md','b.md']})]);
 });
});

const report=(over:Partial<CustodyReport>={}):CustodyReport=>({subtree:['thr_core1','thr_kid22'],checked:['questions','worktree','storage','storage-ref','automations','systemd'],hits:[],info:[],storageRoots:{thr_core1:ROOT},existing:{'/home/u/shots/a.png':'/home/u/shots/a.png',[`${ROOT}/shot.png`]:`${ROOT}/shot.png`,'/home/u/link.png':`${ROOT}/real.png`},...over});
const facts=new Map<string,ThreadFact>([['thr_owner',{exists:true}],['thr_core1',{exists:true}],['thr_done',{exists:true,resolved:true}],['thr_arch',{exists:true,archived:true}],['thr_chat',{exists:true}]]);
const none={none:'duplicate of thr_owner'};
const unit={ref:'unit:run-r1.service',kind:'unit' as const,detail:'transient',transient:true as const};

describe('overrides (D3)',()=>{
 it('a blocking hit refuses the close until its custody is named',()=>{
  const r=report({hits:[unit]});
  expect(decideClose(r,[],none,facts)).toMatchObject({ok:false,message:expect.stringContaining('unit:run-r1.service'),hits:[unit]});
  const ok=decideClose(r,[{ref:unit.ref,owner:'thr_owner',reason:'S3b watch moves to CORE'}],none,facts);
  expect(ok).toMatchObject({ok:true,close:{overrides:['unit:run-r1.service — owner: @thread:thr_owner — S3b watch moves to CORE — transient: lost on reboot']}});
 });
 it('a false positive needs a reason and clears the hit',()=>{
  expect(decideClose(report({hits:[unit]}),[{ref:unit.ref,falsePositive:true,reason:'comment only'}],none,facts)).toMatchObject({ok:true,close:{overrides:[expect.stringContaining('false positive — comment only')]}});
 });
 it.each([['thr_core1','inside the closing subtree'],['thr_done','resolved'],['thr_arch','archived'],['thr_missing','does not exist']])('owner %s is refused (%s)',(owner,why)=>{
  expect(decideClose(report({hits:[unit]}),[{ref:unit.ref,owner,reason:'x'}],none,facts)).toMatchObject({ok:false,message:expect.stringContaining(why)});
 });
 it('a stale override and a duplicate are refused with the current hits',()=>{
  expect(decideClose(report({hits:[unit]}),[{ref:'automation:auto_gone',owner:'thr_owner',reason:'x'}],none,facts)).toMatchObject({ok:false,message:expect.stringContaining('did not report'),hits:[unit]});
  expect(decideClose(report({hits:[unit]}),[{ref:unit.ref,falsePositive:true,reason:'x'},{ref:unit.ref,falsePositive:true,reason:'y'}],none,facts)).toMatchObject({ok:false,message:expect.stringContaining('twice')});
 });
 it('an unchecked source blocks and takes the same override',()=>{
  const hit={ref:'unchecked:automations',kind:'unchecked' as const,detail:'automations could not be checked: timeout'};
  expect(decideClose(report({hits:[hit]}),[],none,facts).ok).toBe(false);
  expect(decideClose(report({hits:[hit]}),[{ref:hit.ref,falsePositive:true,reason:'plugin off on this bb'}],none,facts).ok).toBe(true);
 });
});

describe('receipt (D4)',()=>{
 const item=(seen:object,owner='thr_owner')=>({items:[{item:'Tasks board v2',seen,owner} as never]});
 it('renders one line per item',()=>{
  const d=decideClose(report(),[],{items:[{item:'Tasks board v2',seen:{screenshot:'/home/u/shots/a.png'},owner:'thr_owner'},{item:'Daily release',seen:{ownerMessage:'thr_chat#msg=42'},owner:'thr_owner'}]},facts);
  expect(d).toMatchObject({ok:true,close:{delivery:'complete',lines:['Tasks board v2 — seen: /home/u/shots/a.png — owner: @thread:thr_owner','Daily release — seen: @thread:thr_chat#msg=42 — owner: @thread:thr_owner']}});
 });
 it('a screenshot inside the closing storage is refused; a missing one too',()=>{
  expect(decideClose(report(),[],item({screenshot:`${ROOT}/shot.png`}),facts)).toMatchObject({ok:false,message:expect.stringContaining('would be lost')});
  expect(decideClose(report(),[],item({screenshot:'/home/u/shots/none.png'}),facts)).toMatchObject({ok:false,message:expect.stringContaining('existing absolute path')});
  // A symlink outside the storage that resolves into it is refused too.
  expect(decideClose(report(),[],item({screenshot:'/home/u/link.png'}),facts)).toMatchObject({ok:false,message:expect.stringContaining('would be lost')});
 });
 it('not visible succeeds and marks the delivery partial',()=>{
  expect(decideClose(report(),[],item({notVisible:'merged, not installed'}),facts)).toMatchObject({ok:true,close:{delivery:'partial',lines:[expect.stringContaining('not visible (merged, not installed) — delivery partial')]}});
 });
 it('nothing shipped succeeds with its reason; owners and message threads are validated',()=>{
  expect(decideClose(report(),[],none,facts)).toMatchObject({ok:true,close:{delivery:'nothing-shipped',lines:['Nothing shipped — duplicate of thr_owner']}});
  expect(decideClose(report(),[],item({notVisible:'x'},'thr_kid22'),facts)).toMatchObject({ok:false,message:expect.stringContaining('receipt owner')});
  expect(decideClose(report(),[],item({ownerMessage:'thr_missing#msg=1'}),facts)).toMatchObject({ok:false,message:expect.stringContaining('does not exist')});
  expect(decideClose(report(),[],undefined,facts)).toMatchObject({ok:false,message:expect.stringContaining('receipt')});
 });
});

describe('collection (D5)',()=>{
 const io=(over:Partial<CustodyIO>={}):CustodyIO=>({storageRoot:async id=>`/s/${id}`,openQuestions:async()=>[],worktree:async()=>({kind:'none'}),automations:async()=>({automations:[]}),
  scriptTokens:async()=>[],units:async()=>[],repoRefs:async()=>[],brainRefs:async()=>[],realPath:async p=>p,...over});
 const subject={projectId:'p',rootThreadId:'thr_core1',members:['thr_core1','thr_kid22'],brainDir:'/brain',paths:['/x.png']};
 it('a clean subtree has every source checked',async()=>{
  expect(await collectCustody(io(),subject)).toEqual({subtree:subject.members,checked:['questions','worktree','storage','storage-ref','automations','systemd'],hits:[],info:[],storageRoots:{thr_core1:'/s/thr_core1',thr_kid22:'/s/thr_kid22'},existing:{'/x.png':'/x.png'}});
 });
 it('an automation with invalid stored data fails the source closed, naming its id',async()=>{
  const r=await collectCustody(io({automations:async()=>({automations:[{automation:{id:'auto_bad',problem:'invalid-stored-data'}}]}),realPath:async()=>null}),subject);
  expect(r.hits).toEqual([expect.objectContaining({ref:'unchecked:automations',detail:expect.stringContaining('invalid stored data in auto_bad')})]);
  expect(r.checked).not.toContain('automations');expect(r.existing).toEqual({});
 });
 it('a stalled source returns within the budget as unchecked; late answers are ignored',async()=>{
  const started=Date.now();
  const r=await collectCustody(io({automations:()=>new Promise(()=>{}),openQuestions:async id=>id==='thr_kid22'?['qst_1']:[]}),subject,150);
  expect(Date.now()-started).toBeLessThan(1000);
  expect(r.hits.map(h=>h.ref)).toEqual(['question:qst_1','unchecked:automations']);
  expect(r.hits[1]!.detail).toContain('timeout');
  expect(r.checked).not.toContain('automations');
 });
 it('at most four member reads run at once',async()=>{
  let live=0,peak=0;
  const members=Array.from({length:10},(_,i)=>`thr_m${i}`);
  await collectCustody(io({storageRoot:async id=>{live++;peak=Math.max(peak,live);await new Promise(r=>setTimeout(r,5));live--;return `/s/${id}`;}}),{...subject,members});
  expect(peak).toBeLessThanOrEqual(4);
 });
 it('a remote environment makes worktree, systemd and storage-ref unchecked for that host; preserved commits are information',async()=>{
  const r=await collectCustody(io({worktree:async id=>id==='thr_core1'?{kind:'remote',hostId:'host_b'}:{kind:'unlanded',repo:'/r',reason:'commits not on main',preserved:true}}),subject);
  expect(r.hits.map(h=>h.ref).sort()).toEqual(['unchecked:storage-ref@host_b','unchecked:systemd@host_b','unchecked:worktree@host_b']);
  expect(r.info).toEqual([expect.objectContaining({ref:'worktree:thr_kid22',detail:expect.stringContaining('preserved')})]);
 });
 it('an unlanded worktree blocks and a thrown source is unchecked',async()=>{
  const r=await collectCustody(io({worktree:async()=>({kind:'unlanded',repo:'/r',branch:'b',reason:'uncommitted changes',preserved:false}),units:async()=>{throw new Error('EACCES');}}),{...subject,members:['thr_core1']});
  expect(r.hits.map(h=>h.ref)).toEqual(['unchecked:systemd','worktree:thr_core1']); // sorted by ref
 });
});
