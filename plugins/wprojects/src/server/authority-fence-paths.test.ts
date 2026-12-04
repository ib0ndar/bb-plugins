import {afterEach,expect,it,vi} from 'vitest';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {authorityFence} from './authority-fence';
import {CoordinatorService} from './coordinator';
const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>{release=r;});return {promise,release};};
afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();});

it.each(['replace','cancel','release-failure'] as const)('D2: real coordinator %s fences every transition write, replacement and reparent on both sides',async mode=>{
 const f=await admissionFixture(true),authority=authorityFence(f.a),original=authority.revoke.bind(authority),seen:string[]=[];
 vi.spyOn(authority,'revoke').mockImplementation(async(kind,id,write)=>{
  const project=kind==='transition'?'proj_queue':'other',threads=kind==='thread'?[id]:[];
  const before=authority.capture(project,threads);let during:()=>boolean=()=>true;
  try{return await original(kind,id,async()=>{expect(before()).toBe(false);during=authority.capture(project,threads);seen.push(kind+':'+id);return write();});}
  finally{expect(during()).toBe(false);}
 });
 f.a.listChildren=async()=>[...f.rows.values()].filter(t=>t.id!=='c');
 f.a.findCoordinatorAttempt=async()=>null;
 f.a.createCoordinator=async()=>{f.rows.set('new',f.row('new',null));return 'new';};
 f.a.reparentThread=async(id,parent)=>{f.rows.get(id)!.parentThreadId=parent;};
 f.a.stopThread=async()=>{};f.a.releaseCoordinator=async()=>{};
 const save=f.brain.save.bind(f.brain);f.brain.save=async config=>{seen.push('save');await save(config);};
 if(mode==='cancel')vi.spyOn(f.brain,'save').mockRejectedValueOnce(Error('disk failed'));
 if(mode==='release-failure')f.a.releaseCoordinator=async()=>{throw Error('release failed');};
 const service=new CoordinatorService(f.a,f.brain),request={replace:true,yes:true,providerId:'codex',model:'gpt-6.1-sol',effort:'high'};
 if(mode==='replace')await service.run('proj_queue',request);
 else{
  await expect(service.run('proj_queue',request)).rejects.toThrow();
  if(mode==='cancel')await service.run('proj_queue',{recover:true,cancel:true});
 }
 expect(seen.filter(value=>value==='transition:proj_queue').length).toBeGreaterThanOrEqual(5);
 expect(seen).toContain('thread:d');expect(seen).toContain('thread:d2');
 if(mode!=='cancel')expect(seen).toContain('save');
});

it.each([false,true])('D2: project disable revokes before its first await and on settlement, failed=%s',async fail=>{
 const f=await admissionFixture(true),authority=authorityFence(f.a),entered=latch(),gate=latch(),before=authority.capture('proj_queue',['arbitrary-unlisted-child']);
 const set=f.a.kvSet;f.a.kvSet=async(key,value)=>{if(key==='enabled-projects'){entered.release();await gate.promise;if(fail)throw Error('write failed');}return set(key,value);};
 const disabling=f.brain.disable('proj_queue');const rejected=fail?expect(disabling).rejects.toThrow('write failed'):undefined;
 await entered.promise;expect(before()).toBe(false);const during=authority.capture('proj_queue',['another-unlisted-child']);gate.release();
 if(rejected)await rejected;else await disabling;expect(during()).toBe(false);
});

it('D2: discovering a root after host reads retains the pre-read generation snapshot',async()=>{
 const authority=authorityFence({});expect(authority).toHaveProperty('snapshot');
 const snapshot=Reflect.get(authority,'snapshot').call(authority,'p') as (threads:readonly string[])=>()=>boolean;
 await authority.revoke('thread','late-discovered-root',async()=>{});
 expect(snapshot(['late-discovered-root'])()).toBe(false);expect(snapshot(['unrelated'])()).toBe(true);
 await authority.revoke('transition','p',async()=>{});expect(snapshot(['unrelated'])()).toBe(false);
});

it('P1-3: two overlapping revocations of one thread never let a capture authorize until both end',async()=>{
 const authority=authorityFence({}),first=latch(),second=latch();
 const a=authority.revoke('thread','t',()=>first.promise),b=authority.revoke('thread','t',()=>second.promise);
 const both=authority.capture('p',['t']);expect(both()).toBe(false);
 first.release();await a;
 // Parity read two bumps per writer as settled here; one revocation is still running.
 const middle=authority.capture('p',['t']);expect(middle()).toBe(false);expect(authority.revoking(['t'])).toBe(true);
 second.release();await b;
 expect(middle()).toBe(false);expect(both()).toBe(false);
 const after=authority.capture('p',['t']);expect(after()).toBe(true);
 const end=authority.begin('thread','t');expect(after()).toBe(false);end();end();
 expect(authority.revoking(['t'])).toBe(false);expect(authority.capture('p',['t'])()).toBe(true);
});
