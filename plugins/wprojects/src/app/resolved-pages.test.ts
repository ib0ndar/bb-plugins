import {expect,it,vi} from 'vitest';
import {ArchiveFailure,ResolvedPages} from './resolved-pages';
import type {ProjectThread} from '../types';
const row=(id:number)=>({id:String(id),archivedAt:100-id} as ProjectThread);
const initial=()=>Array.from({length:20},(_,i)=>row(i));
it('loads five, then five with atomic anchor overlap; mark-only active merge does not change cursor',async()=>{
 const rows=initial(),read=vi.fn(async(o:number,n:number)=>rows.slice(o,o+n));const p=new ResolvedPages(read);
 await p.ensure();expect(p.get().rows.map(r=>r.id)).toEqual(['0','1','2','3','4']);
 // A mark-only resolve happens in the live active roster; archived membership is identical.
 const knownActiveResolved=[row(99)];const more=p.more();expect(p.more()).toBe(more);await more;
 expect(new Set([...knownActiveResolved,...p.get().rows].map(r=>r.id)).size).toBe(11);
 expect(p.get().rows).toEqual(rows.slice(0,10));expect(read.mock.calls.map(([o,n])=>[o,n])).toEqual([[0,5],[4,6]]);
});
it.each(['archive','unarchive','anchor-removed'] as const)('%s before boundary reloads the window and equals a fresh read',async kind=>{
 let rows=initial();const read=vi.fn(async(o:number,n:number)=>rows.slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();
 if(kind==='archive')rows=[row(-1),...rows];else rows=rows.filter(r=>r.id!==(kind==='anchor-removed'?'4':'0'));
 await p.more();expect(p.get().rows).toEqual(rows.slice(0,10));expect(read.mock.calls.map(([o,n])=>[o,n])).toEqual([[0,5],[4,6],[0,10]]);
});
it('membership signal replaces the already shown window, without walking offsets',async()=>{
 let rows=initial();const read=vi.fn(async(o:number,n:number)=>rows.slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();await p.more();
 rows=rows.slice(2);p.invalidate();await p.ensure();expect(p.get().rows).toEqual(rows.slice(0,10));expect(read.mock.calls.at(-1)).toEqual([0,10,expect.any(AbortSignal)]);
});
it('a load-more response racing reload never publishes, even if transport ignores abort',async()=>{
 const rows=initial();let finish!:(r:ProjectThread[])=>void;let signal!:AbortSignal;
 const read=vi.fn(async(o:number,n:number,s:AbortSignal)=>{if(o===4){signal=s;return new Promise<ProjectThread[]>(r=>finish=r);}return rows.slice(o,o+n);});
 const p=new ResolvedPages(read);await p.ensure();const old=p.more();p.invalidate();rows.unshift(row(-1));await p.ensure();expect(signal.aborted).toBe(true);finish([row(4),...initial().slice(5,10)]);await old;expect(p.get().rows).toEqual(rows.slice(0,5));
});
it('cancels in-flight request on dispose and does not publish late data',async()=>{
 let finish!:(r:ProjectThread[])=>void;let signal!:AbortSignal;const p=new ResolvedPages(async(_o,_n,s)=>{signal=s;return new Promise(r=>finish=r);});const pending=p.ensure();p.dispose();expect(signal.aborted).toBe(true);finish(initial());await pending;expect(p.get().rows).toEqual([]);expect(await p.ensure()).toBe(false);
});
it('retrying More after an error does not inflate the window or hide remaining pages',async()=>{
 const rows=initial();let fail=true;
 const p=new ResolvedPages(async(o,n)=>{if(o===4&&fail){fail=false;throw Error('transient');}return rows.slice(o,o+n);});
 await p.ensure();await p.more();expect(p.get().error).toBe(true);expect(p.get().rows).toHaveLength(5);
 await p.more();expect(p.get().rows).toHaveLength(10);expect(p.get().more).toBe(true);
 await p.more();expect(p.get().rows).toHaveLength(15);expect(p.get().more).toBe(true);
 await p.more();expect(p.get().rows).toEqual(rows);
});
it('compatible demand and concurrent explicit Retry join; settled Retry renews only its chain',async()=>{
 let finish!:(rows:ProjectThread[])=>void;
 const read=vi.fn<(...args:any[])=>Promise<ProjectThread[]>>().mockRejectedValue(new ArchiveFailure('transport',new TypeError()));
 const p=new ResolvedPages(read);const first=p.ensure();expect(p.ensure()).toBe(first);await first;expect(read).toHaveBeenCalledTimes(2);
 read.mockImplementation(()=>new Promise(r=>finish=r));const retry=p.reload();expect(p.reload()).toBe(retry);expect(p.more()).not.toBe(retry);
 finish(initial().slice(0,5));await retry;expect(read).toHaveBeenCalledTimes(3);expect(p.get().error).toBe(false);
});
it.each(['retry-overlap','retry-fallback'])('shares one retry across anchor fallback: %s',async mode=>{
 const read=vi.fn(async(o:number,n:number)=>initial().slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();read.mockReset();
 if(mode==='retry-overlap')read.mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError())).mockResolvedValueOnce([row(90)]).mockResolvedValueOnce(initial().slice(0,10));
 else read.mockResolvedValueOnce([row(90)]).mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError())).mockResolvedValueOnce(initial().slice(0,10));
 await p.more();expect(read).toHaveBeenCalledTimes(3);expect(p.get().rows).toHaveLength(10);expect(p.get().target).toBe(10);
});
it('second failure after fallback cannot rearm retry; explicit Retry retains the failed target',async()=>{
 const read=vi.fn(async(o:number,n:number)=>initial().slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();read.mockReset();
 read.mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError())).mockResolvedValueOnce([row(90)]).mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError()));
 await p.more();expect(read).toHaveBeenCalledTimes(3);expect(p.get().rows).toHaveLength(5);expect(p.get().target).toBe(5);
 read.mockImplementation(async(o,n)=>initial().slice(o,o+n));await p.reload();expect(p.get().target).toBe(10);await p.more();expect(p.get().target).toBe(15);
});
it.each(['authorization','schema','refusal'] as const)('keeps %s mask through cancel/retry until current success',async category=>{
 const read=vi.fn(async(o:number,n:number)=>initial().slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();
 read.mockRejectedValueOnce(new ArchiveFailure(category,Error()));await p.more();expect(p.get().rows).toEqual([]);expect(p.get().error).toBe(true);
 p.setActive(false);p.setActive(true);await p.ensure();expect(p.get().rows).toHaveLength(10);
 read.mockRejectedValueOnce(new ArchiveFailure(category,Error()));await p.more();let finish!:(r:ProjectThread[])=>void;read.mockImplementation(()=>new Promise(r=>finish=r));
 const retry=p.reload();expect(p.get().rows).toEqual([]);finish(initial().slice(9,15));await retry;expect(p.get().rows).toHaveLength(15);
});
it('park fences an ignored abort and forbids automatic retry or publication',async()=>{
 let reject!:(error:unknown)=>void;const read=vi.fn(()=>new Promise<ProjectThread[]>((_r,j)=>reject=j));const p=new ResolvedPages(read);
 const pending=p.ensure();p.setActive(false);reject(new ArchiveFailure('transport',new TypeError()));await pending;
 expect(read).toHaveBeenCalledTimes(1);expect(p.get().rows).toEqual([]);expect(p.get().busy).toBe(false);
});
it('jumped display target reads a covering archive window, including event and reload recovery',async()=>{
 const rows=Array.from({length:35},(_,i)=>row(i)),read=vi.fn(async(o:number,n:number)=>rows.slice(o,o+n));const p=new ResolvedPages(read);
 await p.ensure();await p.more(20);expect(p.get().rows).toHaveLength(20);expect(p.get().more).toBe(true);expect(p.get().target).toBe(20);expect(read.mock.calls.map(([o,n])=>[o,n])).toEqual([[0,5],[0,20]]);
 p.invalidate();await p.ensure();expect(read.mock.calls.at(-1)).toEqual([0,20,expect.any(AbortSignal)]);await p.reload();expect(read.mock.calls.at(-1)).toEqual([0,20,expect.any(AbortSignal)]);
 await p.more();expect(read.mock.calls.at(-1)).toEqual([19,6,expect.any(AbortSignal)]);expect(p.get().rows).toHaveLength(25);expect(p.get().more).toBe(true);
 await p.more(40);expect(read.mock.calls.at(-1)).toEqual([0,40,expect.any(AbortSignal)]);expect(p.get().rows).toHaveLength(35);expect(p.get().more).toBe(false);
});
it('jumped More shares one retry allowance and later Retry freezes the same target',async()=>{
 const rows=Array.from({length:35},(_,i)=>row(i)),read=vi.fn(async(o:number,n:number)=>rows.slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();read.mockClear();
 read.mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError())).mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError()));
 await p.more(20);expect(read).toHaveBeenCalledTimes(2);expect(p.get().rows).toHaveLength(5);expect(p.get().target).toBe(5);
 read.mockClear();read.mockRejectedValueOnce(new ArchiveFailure('transport',new TypeError()));const retry=p.reload();expect(p.reload()).toBe(retry);await retry;
 expect(read.mock.calls.map(([o,n])=>[o,n])).toEqual([[0,20],[0,20]]);expect(p.get().rows).toHaveLength(20);expect(p.get().target).toBe(20);expect(p.get().more).toBe(true);
});
it('More cannot commit a different target by silently retrying a failed replacement',async()=>{
 const rows=initial(),read=vi.fn(async(o:number,n:number)=>rows.slice(o,o+n));const p=new ResolvedPages(read);await p.ensure();
 read.mockRejectedValueOnce(Error('reload unavailable'));p.invalidate();await p.ensure();expect(p.get().error).toBe(true);const calls=read.mock.calls.length;
 expect(await p.more(10)).toBe(false);expect(read).toHaveBeenCalledTimes(calls);expect(p.get().target).toBe(5);expect(p.get().error).toBe(true);
 await p.reload();await p.more(10);expect(p.get().target).toBe(10);expect(p.get().more).toBe(true);
});
it('zero live demand fences retry/publication even before the deferred abort',async()=>{
 let demand=true,reject!:(e:unknown)=>void;const read=vi.fn(()=>new Promise<ReturnType<typeof initial>>((_r,j)=>reject=j));const p=new ResolvedPages(read,true,()=>demand);
 const pending=p.ensure();demand=false;reject(new ArchiveFailure('transport',new TypeError()));await pending;expect(read).toHaveBeenCalledTimes(1);expect(p.get().rows).toEqual([]);p.cancel();
});
// Daily 2026-12-06: after a restart or reload the plugin answers 503 plugin_not_running ("starting"), and a project can refuse
// while its brain loads. Such a failure must heal by itself instead of leaving "Could not load resolved tasks." until an unrelated event.
it.each(['transport','other','refusal'] as const)('a transient %s failure heals by itself with backoff while active',async category=>{
 vi.useFakeTimers();
 try{
  const rows=initial();let failures=3;
  const read=vi.fn(async(o:number,n:number)=>{if(failures>0){failures--;throw new ArchiveFailure(category,Error('plugin_not_running'));}return rows.slice(o,o+n);});
  const p=new ResolvedPages(read);await p.ensure();
  expect(p.get().error).toBe(true);const first=read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(500);expect(read).toHaveBeenCalledTimes(first);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(p.get().error).toBe(false);expect(p.get().rows).toEqual(rows.slice(0,5));
  const settled=read.mock.calls.length;await vi.advanceTimersByTimeAsync(120_000);expect(read).toHaveBeenCalledTimes(settled);
 }finally{vi.useRealTimers();}
});
it('automatic recovery waits while parked, gives up on schema and stops on dispose',async()=>{
 vi.useFakeTimers();
 try{
  const read=vi.fn<(...args:any[])=>Promise<ProjectThread[]>>().mockRejectedValue(new ArchiveFailure('other',Error('starting')));
  const p=new ResolvedPages(read);await p.ensure();const calls=read.mock.calls.length;
  p.setActive(false);await vi.advanceTimersByTimeAsync(120_000);expect(read).toHaveBeenCalledTimes(calls);
  read.mockResolvedValue(initial().slice(0,5));p.setActive(true);await vi.advanceTimersByTimeAsync(0);expect(p.get().error).toBe(false);
  const s=new ResolvedPages(vi.fn<(...args:any[])=>Promise<ProjectThread[]>>().mockRejectedValue(new ArchiveFailure('schema',Error())));await s.ensure();
  await vi.advanceTimersByTimeAsync(120_000);expect(s.get().error).toBe(true);
  const d=vi.fn<(...args:any[])=>Promise<ProjectThread[]>>().mockRejectedValue(new ArchiveFailure('other',Error()));const q=new ResolvedPages(d);await q.ensure();
  const before=d.mock.calls.length;q.dispose();await vi.advanceTimersByTimeAsync(120_000);expect(d).toHaveBeenCalledTimes(before);
 }finally{vi.useRealTimers();}
});
