import { expect, it, vi } from "vitest";
import { createCoalescer, createSharedRead, type ReadJoiners } from "./coalesce";

const gate = () => { let open!: () => void; const wait = new Promise<void>(r => { open = r; }); return { wait, open }; };

it("runs one read for a lone caller and one follow-up for a burst", async () => {
  const run = createCoalescer<number>();
  const first = gate(); let n = 0;
  const read = vi.fn(async () => { const id = ++n; if (id === 1) await first.wait; return id; });
  const a = run("k", read), b = run("k", read), c = run("k", read);
  first.open();
  expect(await a).toBe(1);
  expect(await b).toBe(2); // started after b arrived, so it is never older than b's call
  expect(await c).toBe(2); // shares b's follow-up
  expect(read).toHaveBeenCalledTimes(2);
  expect(await run("k", read)).toBe(3); // the flight is gone once settled
});

it("keeps keys independent and survives a failed read", async () => {
  const run = createCoalescer<string>();
  await expect(run("a", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  expect(await run("a", async () => "ok")).toBe("ok");
  const slow = gate();
  const a = run("a", async () => { await slow.wait; return "a"; });
  expect(await run("b", async () => "b")).toBe("b");
  slow.open(); expect(await a).toBe("a");
});

it("a queued follow-up still runs when the read it waited for failed", async () => {
  const run = createCoalescer<number>();
  const first = gate();
  const a = run("k", async () => { await first.wait; throw new Error("first"); }).catch(e => (e as Error).message);
  const b = run("k", async () => 2);
  first.open();
  expect(await a).toBe("first");
  expect(await b).toBe(2);
});

it("shared read reuses a result younger than maxAge and refetches after it", async () => {
  vi.useFakeTimers();
  try {
    const read = createSharedRead<number>(); let n = 0;
    const fetch = async () => ++n;
    expect(await read("k", fetch, 1000)).toBe(1);
    vi.advanceTimersByTime(500);
    expect(await read("k", fetch, 1000)).toBe(1);
    vi.advanceTimersByTime(600);
    expect(await read("k", fetch, 1000)).toBe(2);
    expect(await read("k", fetch)).toBe(3); // maxAge 0 always reads
  } finally { vi.useRealTimers(); }
});

it("keeps single-flight when a continuation of the settling read asks again", async () => {
  const run = createCoalescer<number>();
  const first = gate(); let running = 0, peak = 0, n = 0;
  const read = async () => { const id = ++n; running++; peak = Math.max(peak, running); if (id === 1) await first.wait; await Promise.resolve(); running--; return id; };
  const a = run("k", read);
  const b = run("k", read); // queued behind a
  const c = a.then(() => run("k", read)); // asks again the moment a settles
  first.open();
  await Promise.all([a, b, c]);
  expect(peak).toBe(1);
});

it("polls join pending reads while explicit refresh still queues a fresh follow-up", async () => {
  const read = createSharedRead<number>();
  const first = gate(); let n = 0;
  const fetch = vi.fn(async () => { const id = ++n; if (id === 1) await first.wait; return id; });
  const initial = read('pending-poll', fetch);
  const poll = read('pending-poll', fetch, 1000);
  first.open();
  expect(await initial).toBe(1);
  expect(await poll).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  const next = gate();
  const explicit = read('pending-poll', async () => { await next.wait; return 2; });
  const newest = read('pending-poll', async () => 3);
  const joined = read('pending-poll', fetch, 1000);
  next.open();
  expect(await explicit).toBe(2);
  expect(await newest).toBe(3);
  expect(await joined).toBe(3); // never return an older cached value over an in-flight refresh
});

it("a poll shares pending failure and the next poll can recover", async () => {
  const read = createSharedRead<number>(); const first = gate();
  const initial = read('poll-failure', async () => { await first.wait; throw new Error('offline'); });
  const poll = read('poll-failure', async () => 99, 1000);
  const checked = Promise.all([expect(initial).rejects.toThrow('offline'), expect(poll).rejects.toThrow('offline')]);
  first.open(); await checked;
  expect(await read('poll-failure', async () => 2, 1000)).toBe(2);
});

it('display joins the running build even when explicit callers queued a follow-up',async()=>{
 const run=createCoalescer<number>(),first=gate();let n=0;
 const read=vi.fn(async()=>{const value=++n;if(value===1)await first.wait;return value;});
 const a=run('k',read),b=run('k',read),c=run('k',read);
 const displays=Array.from({length:10},()=>run('k',read,'display'));
 first.open();expect(await a).toBe(1);expect(await Promise.all(displays)).toEqual(Array(10).fill(1));
 expect(await b).toBe(2);expect(await c).toBe(2);expect(read).toHaveBeenCalledTimes(2);
 expect(await run('k',read,'display')).toBe(3);
});
it('display shares errors and does not retain a completed result',async()=>{
 const run=createCoalescer<number>(),first=gate();
 const a=run('k',async()=>{await first.wait;throw Error('offline');},'display');
 const b=run('k',async()=>99,'display');
 const settled=Promise.allSettled([a,b]);first.open();
 expect((await settled).map(r=>r.status)).toEqual(['rejected','rejected']);
 expect(await run('k',async()=>2,'display')).toBe(2);
});
it('explicit mutation readback sees the version captured after its call',async()=>{
 const run=createCoalescer<number>(),first=gate();let version=1,builds=0;
 const read=async()=>{const snapshot=version;if(++builds===1)await first.wait;return snapshot;};
 const poll=run('k',read,'display');version=2;
 const changed=run('k',read),alsoChanged=run('k',read);first.open();
 expect(await poll).toBe(1);expect(await changed).toBe(2);expect(await alsoChanged).toBe(2);expect(builds).toBe(2);
});
it('display arriving between settlement and follow-up start never reuses the completed result',async()=>{
 const run=createCoalescer<number>(),first=gate();let n=0;
 const read=async()=>{const value=++n;if(value===1)await first.wait;return value;};
 const a=run('k',read,'display');
 const display=a.then(()=>run('k',read,'display'));
 const explicit=run('k',read);
 first.open();expect(await display).toBe(2);expect(await explicit).toBe(2);expect(n).toBe(2);
});

it('counts joiners on their actual running or shared follow-up build, independently by caller',async()=>{
 const run=createCoalescer<number>(),first=gate(),second=gate();
 const maps:ReadJoiners[]=[];
 const read=async(joiners:ReadJoiners)=>{maps.push(joiners);const n=maps.length;await(n===1?first:second).wait;return n;};
 const a=run('k',read,'display','poll');
 const poll=run('k',read,'display','poll'),roster=run('k',read,'display','roster');
 const explicit=run('k',read,'explicit','event'),shared=run('k',read,'explicit','mutation');
 expect(maps).toEqual([{poll:1,roster:1}]);first.open();await a;
 // At this point the follow-up may still be in the settlement microtask gap.
 const late=run('k',read,'display','cli');
 await Promise.resolve();await Promise.resolve();
 expect(maps).toEqual([{poll:1,roster:1},{mutation:1,cli:1}]);
 second.open();await Promise.all([poll,roster,explicit,shared,late]);
 expect(await run('k',async joiners=>{expect(joiners).toEqual({});return 3;},'display','poll')).toBe(3);
});
