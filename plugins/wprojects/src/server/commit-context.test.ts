import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {TOOL_NAMES} from '../types';
import {HOST_IO_DEBT,HostIoInCommit,activeCommit,gateHost,hostBoundary,hostIoDebt,hostIoStrict,runCommit} from './commit-context';
import {OperationScheduler} from './operation-scheduler';

/** R2 debt ratchet: commits that still issue host I/O. This list may only
 * shrink. Removing a label is a migration (prepare → commit → effect →
 * finalize); adding one needs a recorded decision in
 * openspec/changes/tool-concurrency-harness/r2-commit-discipline.md. */
const PINNED=[
 'catalog-write','direction-queue','mutation','profile-write','rotation','rotation-legacy',
 'thread-input','thread-mutation','wprojects_decide','wprojects_pause',
 'wprojects_queue','wprojects_remember','wprojects_restart',
 'wprojects_resume','wprojects_wake',
];
/** Migrated in R2; the gate refuses host I/O in these commits. */
const MIGRATED=['journal-record','wprojects_send','wprojects_spawn','wprojects_resolve','wprojects_outcome','delivery-unit','thread-idle','coordinator-label','close-sweep-commit','queue-close'];
/** Every keyed label that is not debt, with what keeps it host-free. A new
 * keyed label must be added here (with a gate test) or to the debt list. */
const COVERED:Record<string,string>={
 // Strict gate in the H0 harness (tool-concurrency/harness.ts assertHostIo) and the named unit tests.
 wprojects_send:'H0 strict run; send-tool tests',wprojects_spawn:'H0 strict run; spawn tests',wprojects_resolve:'H0 strict run; r2-fence-races.test.ts',
 wprojects_outcome:'H0 strict run','journal-record':'H0 strict run (R4); journal-record.test.ts',
 'delivery-unit':'H0 strict run (group claim/final)','thread-idle':'H0 strict run; r2-fence-races.test.ts','stale-page':'H0 strict run (group claim)',
 'coordinator-label':'coordinator.test.ts "R2 gate: coordinator-label ..."','close-sweep-commit':'close-sweep.test.ts "R2 gate: close-sweep-commit ..."',
 'queue-close':'direction-queue-closing.test.ts "R2 gate: queue-close ..."',
 'question-resolution':'question-resolution-scope.test.ts "keeps question-resolution host reads outside the strict keyed gate"',
 // Host-free by construction: the commit body only reaches typed KV or local-file ports.
 'direction-cutover':'typed KV-only port (markDirectionCutover)','routing-gc':'typed KV and local-file ports (collectLegacyRouting)',
 'thread-write':'default label; its only caller passes thread-idle','native-send':'SendLane label: in-memory lane, not a scheduler commit',
 // Read-only tools run in protocol.observe: no keys, so never a commit.
 wprojects_profiles:'read-only tool (observe, unkeyed)',wprojects_report:'read-only tool (observe, unkeyed)',wprojects_sweep:'read-only tool (observe, unkeyed)',
 wprojects_post:'read-only tool (observe, unkeyed)',wprojects_profile_promote:'read-only tool (observe, unkeyed)',
 // Forwarded to the Models plugin (model-catalog-plugin 3.8): Models serialises its own writes; WProjects keeps no keyed commit.
 wprojects_profile_fork:'forwarded to Models (observe, unkeyed)',wprojects_profile_revert:'forwarded to Models (observe, unkeyed)',wprojects_apply_pack:'forwarded to Models (observe, unkeyed)',
};

describe('R2 host-I/O debt ratchet',()=>{
 it('pins the debt list; it may only shrink',()=>{
  for(const label of HOST_IO_DEBT)expect(PINNED,`new host-I/O debt ${label}`).toContain(label);
  expect([...HOST_IO_DEBT].sort()).toEqual([...PINNED].sort());
 });
 it('keeps migrated commits off the debt list',()=>{for(const label of MIGRATED)expect(HOST_IO_DEBT.has(label)).toBe(false);});
 it('classifies every keyed label in the source as debt or covered',()=>{
  const files=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):e.name.endsWith('.ts')&&!e.name.includes('.test.')&&!e.name.includes('fixture')?[join(dir,e.name)]:[]);
  const found=new Set<string>();
  for(const file of files(join(import.meta.dirname,'..'))){
   const source=readFileSync(file,'utf8');
   // Option labels, default parameters, labels followed by a priority, and a
   // trailing positional label after the job argument.
   for(const pattern of [/'([a-z][a-z0-9_-]*)'\s*,\s*'(?:maintenance|foreground)'/g,/\blabel\s*:\s*'([a-z][a-z0-9_-]*)'/g,/\blabel\s*=\s*'([a-z][a-z0-9_-]*)'/g,/[)}]\s*,\s*'([a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)'\s*[,)]/g])
    for(const match of source.matchAll(pattern))found.add(match[1]!);
  }
  // Every tool commits under its own name (protocol.invoke).
  for(const name of Object.values(TOOL_NAMES))found.add(name);
  const unclassified=[...found].filter(label=>!HOST_IO_DEBT.has(label)&&!(label in COVERED));
  expect(unclassified,'add a gate test and a COVERED row, or a recorded debt decision').toEqual([]);
  for(const label of MIGRATED)expect(COVERED[label],label).toBeTruthy();
  // No stale rows: every debt or covered label still exists in the source.
  expect([...HOST_IO_DEBT,...Object.keys(COVERED)].filter(label=>!found.has(label)),'stale classification').toEqual([]);
 });
 it('installs the gate at every server adapter entry point that receives the host API',()=>{
  const source=readFileSync(join(import.meta.dirname,'..','bb-adapter-server.ts'),'utf8');
  const entries=[...source.matchAll(/export (?:const (\w+)\s*:\s*\w+\s*=\s*\(bb\)[^{]*\{|(?:async )?function (\w+)\s*\(\s*bb\s*:\s*BbPluginApi[^)]*\)[^{]*\{)\s*\n([^\n]*)/g)];
  const ungated=entries.filter(m=>!/^\s*bb\s*=\s*hostBoundary\(bb\)/.test(m[3]!)).map(m=>m[1]??m[2]);
  // Settings register declarations only; execution
  // details is called by RPC handlers outside scheduler commits.
  expect(ungated.sort()).toEqual(['defineSettings','threadExecutionDetails']);
  expect(entries.length).toBeGreaterThanOrEqual(7);
 });
});

describe('R2 commit gate',()=>{
 const host=()=>{const calls:string[]=[];return {calls,api:{sdk:{threads:{get:async(id:string)=>{calls.push('get:'+id);return id;},list:async()=>[]},files:{read:async()=>'brain'}},
  storage:{kv:{get:async()=>1}}}};};
 it('refuses SDK calls inside a migrated commit and allows them outside',async()=>{
  const {api,calls}=host(),bb=hostBoundary(api);
  expect(await bb.sdk.threads.get('a')).toBe('a');
  await runCommit('wprojects_send',['project:p'],()=>true,async()=>{
   expect(()=>bb.sdk.threads.get('b')).toThrow(HostIoInCommit);
   expect(()=>bb.sdk.threads.list()).toThrow(/inside commit wprojects_send/);
   expect(await bb.sdk.files.read()).toBe('brain');expect(await bb.storage.kv.get()).toBe(1);
  });
  expect(calls).toEqual(['get:a']);
 });
 it('counts debt commits (and their finalizers) instead of refusing',async()=>{
  const {api}=host(),bb=hostBoundary(api),before=hostIoDebt()['rotation']??0;
  await runCommit('rotation:final',['thread:t'],()=>true,()=>bb.sdk.threads.get('c'));
  expect(hostIoDebt()['rotation']).toBe(before+1);
 });
 it('production mode logs the first violation of a label with its stack, counts every one and proceeds',async()=>{
  const {api,calls}=host(),errors:string[]=[];(api as {log?:object}).log={error:(message:string)=>errors.push(message)};
  const bb=hostBoundary(api),was=hostIoStrict(false),before=hostIoDebt()['unlisted:r2-unlisted']??0;
  try{
   await runCommit('r2-unlisted',['project:p'],()=>true,async()=>{expect(await bb.sdk.threads.get('x')).toBe('x');expect(await bb.sdk.threads.list()).toEqual([]);});
   await runCommit('r2-unlisted:final',['project:p'],()=>true,async()=>{expect(await bb.sdk.threads.get('y')).toBe('y');});
  }finally{hostIoStrict(was);}
  expect(calls).toEqual(['get:x','get:y']);
  expect(errors).toHaveLength(1);expect(errors[0]).toMatch(/^wprojects-host-io-in-commit label=r2-unlisted port=sdk\.threads\.get keys=project:p\n.*HostIoInCommit/s);
  expect(hostIoDebt()['unlisted:r2-unlisted']).toBe(before+3);
  await runCommit('r2-unlisted',['project:p'],()=>true,async()=>{expect(()=>bb.sdk.threads.get('z')).toThrow(HostIoInCommit);});
 });
 it('treats work that outlived its keys as outside the commit',async()=>{
  const {api}=host(),bb=hostBoundary(api);let held=true;
  await runCommit('wprojects_send',['project:p'],()=>held,async()=>{held=false;expect(activeCommit()).toBeUndefined();expect(await bb.sdk.threads.get('d')).toBe('d');});
 });
 it('keeps one stable proxy per host object',()=>{
  const {api}=host(),bb=hostBoundary(api);
  expect(hostBoundary(api)).toBe(bb);expect(hostBoundary(bb)).toBe(bb);expect(bb.sdk).toBe(bb.sdk);expect(bb.sdk.threads).toBe(bb.sdk.threads);
  const gated=gateHost({a:{b:()=>1}});expect(gated.a).toBe(gated.a);
 });
 it('marks every keyed scheduler job, never the unkeyed group effect',async()=>{
  const s=new OperationScheduler(),seen:Record<string,string|undefined>={};
  await s.run(['project:p'],async()=>{seen.run=activeCommit()?.label;},{label:'mutation'});
  await s.group({label:'wprojects_send',claim:{keys:['project:p'],run:async()=>{seen.claim=activeCommit()?.label;return 1;}},
   effect:async()=>{seen.effect=activeCommit()?.label;},finalize:{keys:['project:p'],run:async()=>{seen.final=activeCommit()?.label;}}});
  expect(seen).toEqual({run:'mutation',claim:'wprojects_send',effect:undefined,final:'wprojects_send:final'});
 });
});
