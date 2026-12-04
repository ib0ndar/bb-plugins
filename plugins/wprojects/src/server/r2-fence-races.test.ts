import {afterEach,expect,it,vi} from 'vitest';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {authorityFence} from './authority-fence';
import {TOOL_NAMES,type ThreadInfo} from '../types';

const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>{release=r;});return {promise,release};};
afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();vi.restoreAllMocks();});
const refused=(value:unknown)=>typeof value==='object'&&value!==null&&'ok' in value&&value.ok===false;

/** Resolve revokes first, then walks: `d` (direction) owns helper `h`. */
async function fixture(){
 const f=await admissionFixture(true),marked:string[]=[];
 f.a.markResolved=vi.fn(async(id:string,resolved:boolean)=>{marked.push(id);f.metadata.set(id,{...f.metadata.get(id),resolved});});
 vi.mocked(f.a.spawnChild).mockImplementation((async(request:{directionThreadId?:string})=>{
  const child=f.row('spawn-'+(f.rows.size+1),request.directionThreadId??'c');f.rows.set(child.id,child);return child;
 }) as never);
 const resolve=()=>f.p.invoke(TOOL_NAMES.resolve,{threadId:'d',resolved:true,receipt:{none:'test close'}},f.ctx('c'));
 return {...f,marked,resolve};
}

it('P1-2: a spawn under the subtree committed after the resolve revoke is refused before any SDK call',async()=>{
 const f=await fixture(),graph=latch(),entered=latch(),read=f.a.threadGraph;
 let reads=0; // the first read is the custody check before the claim; the second is the walk's
 f.a.threadGraph=vi.fn(async(project:string)=>{if(++reads>1){entered.release();await graph.promise;}return read(project);}) as never;
 const resolving=f.resolve();await entered.promise;
 // The resolve's claim has committed; the walk has not read the subtree yet.
 expect(authorityFence(f.a).revoking(['d'])).toBe(true);
 const spawn=await f.p.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'work',direction:'d'},f.ctx('c'));
 expect(refused(spawn)).toBe(true);expect(f.a.spawnChild).not.toHaveBeenCalled();
 graph.release();expect(refused(await resolving)).toBe(false);
 expect(f.marked).toEqual(['h','d']);expect(authorityFence(f.a).revoking(['d','h'])).toBe(false);
});

it('P1-2: a spawn whose SDK create finished before the resolve revoke has its child resolved by the walk',async()=>{
 const f=await fixture();
 const spawn=await f.p.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'work',direction:'d'},f.ctx('c'));
 expect(refused(spawn)).toBe(false);
 const child=[...f.rows.values()].find((row:ThreadInfo)=>row.id.startsWith('spawn-'))!;
 expect(child.parentThreadId).toBe('d');
 expect(refused(await f.resolve())).toBe(false);
 expect(f.marked).toContain(child.id);expect(f.marked.at(-1)).toBe('d');
});

it('P1-2: a send to a helper the walk already checked is refused until the resolve ends',async()=>{
 const f=await fixture(),check=latch(),entered=latch(),pending=f.a.pendingRequests;
 f.rows.set('h2',f.row('h2','d'));
 f.a.pendingRequests=vi.fn(async(id:string)=>{if(id==='h2'){entered.release();await check.promise;}return pending(id);}) as never;
 const resolving=f.resolve();await entered.promise;
 // `h` is checked idle and no mark has started: a send would reactivate it
 // after the check, and the walk would then resolve a working helper.
 expect(f.marked).toEqual([]);
 const sent=f.sent.length,send=await f.p.invoke(TOOL_NAMES.send,{threadId:'h',text:'more work'},f.ctx('c'));
 expect(send).toMatchObject({ok:false,delivery:"not-sent",phase:"reserve"});expect(f.sent.length).toBe(sent);expect(f.a.sendUserMessage).not.toHaveBeenCalled();
 check.release();expect(refused(await resolving)).toBe(false);expect(f.marked).toEqual(['h2','h','d']);
 expect(refused(await f.p.invoke(TOOL_NAMES.send,{threadId:'h',text:'after'},f.ctx('c')))).toBe(true);
});

it.each(['resolve','disable'] as const)('P1-4: a %s landing after the reminder intent refuses the reminder at the pre-SDK fence',async revocation=>{
 const f=await fixture(),authority=authorityFence(f.a),get=f.a.getThread,set=f.a.kvSet;
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:2,latestWork:{id:'t2',kind:'work',seq:2,running:false,endedAt:1}} as never);
 let intent=false,revoked=false;
 f.a.kvSet=vi.fn(async(key:string,value:unknown)=>{if(key===f.p.router.outcomes.reminderKey('h','t2')&&(value as {state?:string}).state==='uncertain')intent=true;return set(key,value);}) as never;
 // The await between the intent commit and the send: the revocation completes in it.
 f.a.getThread=vi.fn(async(id:string)=>{
  if(id==='h'&&intent&&!revoked){revoked=true;await authority.revoke(revocation==='resolve'?'thread':'transition',revocation==='resolve'?'h':'proj_queue',async()=>{});}
  return get(id);
 }) as never;
 const reached:boolean[]=[];
 // The adapter contract: compare the fence synchronously right before the SDK call.
 vi.mocked(f.a.sendOutcomeReminder).mockImplementation(async(_id,_turn,fence)=>{
  if(fence&&!fence())throw Object.assign(Error('Authority revoked before send'),{notSent:true,code:'fenced'});
  reached.push(true);return {delivery:'sent'};
 });
 await f.p.idle({thread:f.rows.get('h')!,lastAssistantText:'done'} as never);
 expect(intent).toBe(true);expect(revoked).toBe(true);
 expect(f.a.sendOutcomeReminder).toHaveBeenCalledWith('h','t2',expect.any(Function));expect(reached).toEqual([]);
 // R4 P2-1: a fenced refusal provably sent nothing; its unfenced own-intent settlement lands despite the revocation.
 expect(f.kv.get(f.p.router.outcomes.reminderKey('h','t2'))).toMatchObject({state:'failed'});
});

/** Dispose while an extracted effect runs: dispose waits for it, and the
 * effect's settlement commit is still admitted. */
const disposeDuring=async(f:Awaited<ReturnType<typeof fixture>>,entered:Promise<void>,release:()=>void,work:Promise<unknown>)=>{
 await entered;let disposed=false;const disposing=f.stop().then(()=>{disposed=true;});
 await new Promise(r=>setTimeout(r,20));expect(disposed).toBe(false);
 release();const result=await work;await disposing;expect(disposed).toBe(true);return result;
};

it('P1-5: dispose during the idle reminder send waits for it and admits its settlement',async()=>{
 const f=await fixture(),send=latch(),entered=latch();
 vi.mocked(f.a.outcomeHost).mockResolvedValue({seq:2,latestWork:{id:'t2',kind:'work',seq:2,running:false,endedAt:1}} as never);
 vi.mocked(f.a.sendOutcomeReminder).mockImplementation(async()=>{entered.release();await send.promise;return {delivery:'sent'};});
 await disposeDuring(f,entered.promise,send.release,f.p.idle({thread:f.rows.get('h')!,lastAssistantText:'done'} as never));
 expect(f.kv.get(f.p.router.outcomes.reminderKey('h','t2'))).toMatchObject({state:'accepted'});
 expect(f.holds.filter(line=>/unloading/.test(line))).toEqual([]);
});

it('P1-5: dispose during the resolve walk waits for the marks',async()=>{
 const f=await fixture(),mark=latch(),entered=latch(),markResolved=f.a.markResolved;
 f.a.markResolved=vi.fn(async(id:string,resolved:boolean)=>{if(id==='h'){entered.release();await mark.promise;}return markResolved(id,resolved);}) as never;
 const result=await disposeDuring(f,entered.promise,mark.release,f.resolve());
 expect(refused(result)).toBe(false);expect(f.marked).toEqual(['h','d']);expect(authorityFence(f.a).revoking(['d','h'])).toBe(false);
});
