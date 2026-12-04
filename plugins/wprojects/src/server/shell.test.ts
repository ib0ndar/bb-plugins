import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShellService } from './shell';
import { BrainStore } from './brain';
import { DEFAULT_APPEARANCE, type ProjectRecord, type ShellRuntime } from '../shell-contract';
import type { ServerAdapter } from '../types';
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();});
async function fixture() {
  const dir=await mkdtemp(join(tmpdir(),'m45-shell-'));const kv=new Map();
  const records:ProjectRecord[]=[{id:'proj_one',name:'One',sources:[{hostId:'host_test',path:'/workspace'}]}];
  const adapter={kvGet:vi.fn(async(k:string)=>structuredClone(kv.get(k))),kvSet:vi.fn(async(k:string,v:unknown)=>{kv.set(k,structuredClone(v));}),publishStateChanged:vi.fn(),getThread:vi.fn(async()=>null)} as unknown as ServerAdapter;
  const brain=new BrainStore(dir,adapter);await brain.init();
  cleanup.push(async()=>{brain.dispose();await rm(dir,{recursive:true,force:true});});
  const runtime:ShellRuntime={projects:vi.fn(async()=>records),defaults:vi.fn(async()=>({providerId:'codex',model:'cheap',effort:'low'})),create:vi.fn(async(name,hostId,path)=>{const p={id:'proj_created',name,sources:[{hostId,path}]};records.push(p);return p;})};
  const service=new ShellService(runtime,adapter,brain);
  return {dir,kv,brain,service,runtime,adapter,records};
}
describe('owner shell custody',()=>{
  it('persists reversible sidebar archive without changing the host project or brain',async()=>{
    const f=await fixture();await f.service.setup('proj_one');
    const before=await readFile(join(f.brain.path('proj_one'),'project.json'),'utf8');
    const saved=await f.service.preferences({version:0,pinned:[],order:['proj_one'],archived:['proj_one']} as any);
    expect(saved).toMatchObject({archived:['proj_one']});
    expect((await f.service.roster()).projects).toHaveLength(1);
    expect(await readFile(join(f.brain.path('proj_one'),'project.json'),'utf8')).toBe(before);
    expect((await f.service.preferences({...saved,archived:[]} as any)).archived).toEqual([]);
  });
  it('keeps coordinator identity discoverable after disabling WProjects',async()=>{
    const f=await fixture();await f.service.setup('proj_one');
    const config=await f.brain.read('proj_one');await f.brain.save({...config,coordinatorThreadId:'thr_coordinator'});
    await f.brain.disable('proj_one');
    expect(await f.service.project('proj_one')).toMatchObject({enabled:false,coordinatorId:'thr_coordinator'});
  });
  it('keeps identity/discovery when execution config is broken; saves appearance separately',async()=>{
    const f=await fixture();await f.service.setup('proj_one');const config=join(f.brain.path('proj_one'),'project.json');
    const before=await readFile(config,'utf8');await f.service.appearance('proj_one','absent',{version:1,icon:'Compass',color:'indigo'});
    expect(await readFile(config,'utf8')).toBe(before);
    await writeFile(config,'{broken');
    expect((await f.service.roster()).projects[0]).toMatchObject({name:'One',presentation:{color:'indigo'},coordinatorStatus:'unavailable',notice:expect.any(String)});
  });
  it('rejects stale presentation versions and symlinks without touching their targets',async()=>{
    const f=await fixture();await f.service.setup('proj_one');await f.service.appearance('proj_one','absent',DEFAULT_APPEARANCE);
    await expect(f.service.appearance('proj_one','absent',{...DEFAULT_APPEARANCE,color:'rose'})).rejects.toThrow('changed');
    f.kv.delete('appearance:v2:project:proj_one');
    const file=join(f.brain.path('proj_one'),'presentation.json');const target=join(f.dir,'outside');await writeFile(target,'preserve');await symlink(target,file);
    expect(await f.service.project('proj_one')).toMatchObject({presentationVersion:'unavailable',presentationNotice:expect.any(String)});
    await expect(f.service.appearance('proj_one','unavailable',DEFAULT_APPEARANCE)).rejects.toThrow();expect(await readFile(target,'utf8')).toBe('preserve');
  });
  it('uses a durable creation receipt after lost response; retry creates no duplicate or agent',async()=>{
    const f=await fixture();
    vi.mocked(f.runtime.create).mockImplementationOnce(async(name,hostId,path)=>{f.records.push({id:'proj_created',name,sources:[{hostId,path}]});throw Error('lost response');});
    const input={requestId:crypto.randomUUID(),name:'Created',hostId:'host_test',path:'/source',goal:'A goal',appearance:DEFAULT_APPEARANCE};
    expect(await f.service.create(input)).toMatchObject({id:'proj_created'});
    expect(await f.service.create(input)).toMatchObject({id:'proj_created',coordinatorId:null,coordinatorStatus:'none'});
    expect(await f.service.create(input)).toMatchObject({id:'proj_created'});expect(f.runtime.create).toHaveBeenCalledTimes(1);
    expect(await readFile(join(f.brain.path('proj_created'),'goal.md'),'utf8')).toBe('A goal\n');
  });
  it('refuses ambiguous creation and preference conflicts without a second write',async()=>{
    const f=await fixture();vi.mocked(f.runtime.create).mockRejectedValue(new Error('unknown'));
    const input={requestId:crypto.randomUUID(),name:'Created',hostId:'host_test',path:'/source',appearance:DEFAULT_APPEARANCE};
    await expect(f.service.create(input)).rejects.toThrow();await expect(f.service.create(input)).rejects.toThrow('unknown');expect(f.runtime.create).toHaveBeenCalledTimes(1);
    await f.service.preferences({version:0,pinned:['proj_one'],order:['proj_one']});
    await expect(f.service.preferences({version:0,pinned:[],order:[]})).rejects.toThrow('changed');
    expect(f.kv.get('shell-preferences:v1')).toEqual({version:1,pinned:['proj_one'],order:['proj_one']});
    expect([...f.kv.keys()].some(k=>k.includes('sidebar.pluginPanelOrder'))).toBe(false);
  });
});

it('allows a corrected draft after definitive rejection, preserving unknown-outcome protection',async()=>{
  const {ProjectCreateRejected}=await import('../shell-contract');const f=await fixture();
  vi.mocked(f.runtime.create).mockRejectedValueOnce(new ProjectCreateRejected('Invalid source'));
  const request={requestId:crypto.randomUUID(),name:'Created',hostId:'host_test',path:'/invalid',appearance:DEFAULT_APPEARANCE};
  await expect(f.service.create(request)).rejects.toThrow('Invalid source');
  expect(await f.service.create({...request,path:'/valid'})).toMatchObject({id:'proj_created'});
  expect(f.records.filter(p=>p.id==='proj_created')).toHaveLength(1);
});

it('recovers a created record even when SDK reports a terminal rejection; never rotates to a duplicate',async()=>{
  const {ProjectCreateRejected}=await import('../shell-contract');const f=await fixture();
  vi.mocked(f.runtime.create).mockImplementationOnce(async(name,hostId,path)=>{f.records.push({id:'proj_created',name,sources:[{hostId,path}]});throw new ProjectCreateRejected('source response failed');});
  const input={requestId:crypto.randomUUID(),name:'Created',hostId:'host_test',path:'/source',appearance:DEFAULT_APPEARANCE};
  expect(await f.service.create(input)).toMatchObject({id:'proj_created'});expect(await f.service.create(input)).toMatchObject({id:'proj_created'});
  expect(f.runtime.create).toHaveBeenCalledTimes(1);
});

it('preserves the receipt when terminal failure has multiple matching new records',async()=>{
  const {ProjectCreateRejected}=await import('../shell-contract');const f=await fixture();
  vi.mocked(f.runtime.create).mockImplementationOnce(async(name,hostId,path)=>{for(const id of ['proj_a','proj_b'])f.records.push({id,name,sources:[{hostId,path}]});throw new ProjectCreateRejected('ambiguous');});
  const input={requestId:crypto.randomUUID(),name:'Created',hostId:'host_test',path:'/source',appearance:DEFAULT_APPEARANCE};
  await expect(f.service.create(input)).rejects.toThrow('outcome unknown');await expect(f.service.create(input)).rejects.toThrow('outcome unknown');
  expect(f.runtime.create).toHaveBeenCalledTimes(1);
});

it('offers recovery cancellation only before the shared coordinator transaction commits',async()=>{
  const f=await fixture();await f.service.setup('proj_one');
  f.kv.set('coordinator-transition:proj_one',{oldId:null});
  expect(await f.service.project('proj_one')).toMatchObject({transition:true,canCancelTransition:true});
  const config=await f.brain.read('proj_one');await f.brain.save({...config,coordinatorThreadId:'thr_committed'});
  expect(await f.service.project('proj_one')).toMatchObject({transition:true,canCancelTransition:false});
});

it('navigation reads only thread identity, rejecting a foreign coordinator',async()=>{
  const f=await fixture();await f.service.setup('proj_one');
  await f.brain.save({...await f.brain.read('proj_one',false),coordinatorThreadId:'thr_coord'});
  f.adapter.getThreadIdentity=vi.fn(async()=>({id:'thr_coord',projectId:'proj_one',parentThreadId:null}));
  vi.mocked(f.adapter.getThread).mockImplementation(async()=>{throw Error('Execution/history must not be loaded');});
  expect(await f.service.project('proj_one')).toMatchObject({coordinatorStatus:'ready'});
  expect(f.adapter.getThread).not.toHaveBeenCalled();
  vi.mocked(f.adapter.getThreadIdentity).mockResolvedValue({id:'thr_coord',projectId:'proj_foreign',parentThreadId:null});
  expect(await f.service.project('proj_one')).toMatchObject({coordinatorStatus:'missing'});
});

it('refuses an identity snapshot changed by replacement during a navigation read',async()=>{
  const f=await fixture();await f.service.setup('proj_one');
  await f.brain.save({...await f.brain.read('proj_one',false),coordinatorThreadId:'thr_old'});
  f.adapter.getThreadIdentity=vi.fn(async()=>{
    await f.brain.save({...await f.brain.read('proj_one',false),coordinatorThreadId:'thr_new'});
    return {id:'thr_old',projectId:'proj_one',parentThreadId:null};
  });
  expect(await f.service.project('proj_one')).toMatchObject({coordinatorId:'thr_new',coordinatorStatus:'unavailable'});
});

it('edits an unconfigured project without coordinator setup and preserves v1 bytes after migration',async()=>{
 const f=await fixture();await f.service.setup('proj_one');await f.brain.disable('proj_one');
 const file=join(f.brain.path('proj_one'),'presentation.json');const text=JSON.stringify({version:1,icon:'Rocket',color:'cyan'});await writeFile(file,text);
 const before=await f.service.project('proj_one');expect(before.presentation).toMatchObject({icon:'Rocket',color:'cyan'});
 const next=await f.service.appearance('proj_one',before.presentationVersion,before.presentation);
 expect(next).toMatchObject({enabled:false,coordinatorId:null,presentation:{color:'cyan',icon:'Rocket'}});
 expect(await readFile(file,'utf8')).toBe(text);
 await writeFile(file,JSON.stringify({...before.presentation,color:'rose'}));
 expect((await f.service.project('proj_one')).presentation.color).toBe('cyan');
});

it('resolves pre-appearance projects through the same reader used by tab fallback',async()=>{
 const f=await fixture();await f.service.setup('proj_one');
 expect(await f.service.appearances.read({kind:'project',id:'proj_one'})).toMatchObject({visual:{kind:'icon',icon:'Folder'},color:'stone'});
 await writeFile(join(f.brain.path('proj_one'),'presentation.json'),JSON.stringify({version:1,icon:'Rocket',color:'cyan'}));
 expect(await f.service.appearances.read({kind:'project',id:'proj_one'})).toMatchObject({visual:{kind:'icon',icon:'Rocket'},color:'cyan'});
});

it('creation initialization uses the native identity and refuses edits made during defaults preparation',async()=>{
 const f=await fixture();const {Protocol}=await import('./protocol'),{projectRpc}=await import('./rpc-project');
 const protocol=new Protocol(f.adapter,f.brain,async()=>null);
 const rpc=projectRpc({adapter:f.adapter,brain:f.brain,protocol,shell:f.service} as never);
 let entered!:()=>void,release!:()=>void;
 const ready=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
 const defaults={providerId:'codex',model:'cheap',effort:'low'};
 vi.mocked(f.runtime.defaults).mockImplementationOnce(async()=>{entered();await gate;return defaults;});
 const input={requestId:crypto.randomUUID(),name:'Created',hostId:'host_test',path:'/source',goal:'Initial goal',appearance:DEFAULT_APPEARANCE};
 const creating=rpc.createProject(input);const rejected=expect(creating).rejects.toThrow('Goal changed');await ready;
 await protocol.mutate('proj_created',async()=>{
  await f.brain.enable('proj_created',defaults);
  await writeFile(join(f.brain.path('proj_created'),'goal.md'),'Owner edit');
 });
 release();await rejected;
 expect(await readFile(join(f.brain.path('proj_created'),'goal.md'),'utf8')).toBe('Owner edit');
 expect(f.runtime.create).toHaveBeenCalledTimes(1);
 expect(f.kv.get('project-creation:'+input.requestId)).not.toHaveProperty('complete');
 await protocol.dispose();
});
