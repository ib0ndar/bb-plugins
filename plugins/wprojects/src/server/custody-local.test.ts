import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {afterEach,describe,expect,it} from 'vitest';
import {brainRefs,repoRefs,scanUnits,unitDirs,type Git} from './custody-local';

const dirs:string[]=[];
afterEach(async()=>{for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true});});
const temp=async()=>{const d=await mkdtemp(join(tmpdir(),'wprojects-custody-'));dirs.push(d);return d;};
const signal=new AbortController().signal;
const run=promisify(execFile);
const git:Git=async(args,s)=>(await run('git',args,{signal:s})).stdout;

describe('systemd user units (read-only file reads)',()=>{
 it('reads persistent and transient units, one hop through ExecStart, and returns no file contents',async()=>{
  const d=await temp(),storage=join(d,'thread-storage','thr_core1');
  const tokens={ids:['thr_core1','thr_kid22'],roots:[storage]};
  await mkdir(join(d,'user','watch.service.d'),{recursive:true});await mkdir(join(d,'transient'));await mkdir(storage,{recursive:true});
  await writeFile(join(storage,'monitor.sh'),'#!/bin/sh\nSECRET=hunter2\nbb thread tell thr_core1 "tick"\n');
  await writeFile(join(d,'user','monitor.service'),`[Service]\nExecStart=/bin/sh ${storage}/monitor.sh\n`);
  await writeFile(join(d,'user','monitor.timer'),'[Timer]\nOnCalendar=hourly\n');
  await writeFile(join(d,'user','noted.service'),'# was used by thr_kid22 once\n[Service]\nExecStart=/bin/true\n');
  await writeFile(join(d,'user','watch.service.d','override.conf'),'[Service]\nEnvironment=T=thr_kid22\n');
  await writeFile(join(d,'transient','run-r9.service'),'[Service]\nExecStart="/bin/sh" "-c" "sleep 60; bb thread tell thr_kid22 done"\n');
  const units=await scanUnits(tokens,signal,{persistent:join(d,'user'),transient:join(d,'transient')});
  expect(units).toEqual(expect.arrayContaining([
   {name:'monitor.service',transient:false,tokens:['thr_core1',storage]},
   {name:'monitor.service',transient:false,tokens:['thr_core1'],via:`${storage}/monitor.sh`},
   {name:'noted.service',transient:false,tokens:['thr_kid22']}, // comment only: a hit the coordinator overrides as a false positive
   {name:'watch.service',transient:false,tokens:['thr_kid22']},
   {name:'run-r9.service',transient:true,tokens:['thr_kid22']},
  ]));
  expect(units).toHaveLength(5);
  expect(JSON.stringify(units)).not.toMatch(/hunter2|OnCalendar|sleep 60/);
 });
 it('missing directories are checked with no hits',async()=>{
  const d=await temp();
  expect(await scanUnits({ids:['thr_x'],roots:[]},signal,{persistent:join(d,'nope'),transient:join(d,'none')})).toEqual([]);
 });
 it('directories come from XDG defaults or the lab fixture root',()=>{
  expect(unitDirs({XDG_CONFIG_HOME:'/c',XDG_RUNTIME_DIR:'/r'})).toEqual({persistent:'/c/systemd/user',transient:'/r/systemd/transient'});
  expect(unitDirs({WPROJECTS_CUSTODY_SYSTEMD_ROOT:'/lab/units',XDG_CONFIG_HOME:'/c'})).toEqual({persistent:'/lab/units/user',transient:'/lab/units/transient'});
 });
});

describe('storage references',()=>{
 const repo=async(files:Record<string,string>)=>{
  const d=await temp();await git(['init','-q','-b','main',d],signal);
  for(const [name,body] of Object.entries(files)){await mkdir(join(d,name,'..'),{recursive:true});await writeFile(join(d,name),body);}
  await git(['-C',d,'add','.'],signal);await git(['-C',d,'-c','user.email=t@t','-c','user.name=t','commit','-qm','x'],signal);
  return d;
 };
 it('finds existing referenced storage files on main and skips dangling ones and ids',async()=>{
  const s=await temp(),root=join(s,'thr_core1');await mkdir(root);await writeFile(join(root,'schemes.md'),'x');
  const r=await repo({'docs/a.md':`Schemes: ${root}/schemes.md.`,'docs/b.md':`Gone: ${root}/deleted.md`,'spec/c.md':'Provenance thr_core1','docs/d:e.md':`(${root}/schemes.md)`});
  const roots=new Map([['thr_core1',root]]);
  expect((await repoRefs(git,r,roots,signal)).map(m=>m.file).sort()).toEqual(['docs/a.md','docs/d:e.md']);
 });
 it('no match is an empty answer; a timeout rejects (the caller reports unchecked:storage-ref@<repo>)',async()=>{
  const s=await temp(),r=await repo({'a.md':'nothing'});
  expect(await repoRefs(git,r,new Map([['thr_core1',join(s,'thr_core1')]]),signal)).toEqual([]);
  await expect(repoRefs(git,r,new Map([['thr_core1',s]]),AbortSignal.abort())).rejects.toThrow();
 });
 it('reads the brain directory',async()=>{
  const s=await temp(),root=join(s,'thr_core1');await mkdir(root);await writeFile(join(root,'inventory.md'),'x');
  const brain=await temp();await mkdir(join(brain,'memory'));
  await writeFile(join(brain,'memory','MEMORY.md'),`- inventory: ${root}/inventory.md`);await writeFile(join(brain,'goal.md'),'no refs');
  expect(await brainRefs(brain,new Map([['thr_core1',root]]),signal)).toEqual([{file:'memory/MEMORY.md',root,threadId:'thr_core1'}]);
 });
});
