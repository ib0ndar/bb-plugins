import { afterEach, expect, it, vi } from 'vitest';
import { withToolDeadline, waitForToolOwner, beginToolCommit, toolPhase, toolStage, TOOL_TIMEOUT_MS, type ToolTiming, waitForToolLock, TOOL_QUEUE_TIMEOUT_MS } from './tool-deadline';
import { TOOL_NAMES } from '../types';

afterEach(() => vi.useRealTimers());
const ctx = { threadId: 't', projectId: 'p' };

it('separates queue, measured preflight and commit time without logging input', async () => {
  vi.useFakeTimers(); const timings:ToolTiming[]=[];
  const result=withToolDeadline(TOOL_NAMES.spawn,ctx,async()=>{
    await new Promise(resolve=>setTimeout(resolve,20));toolPhase('preflight');
    await toolStage('spawn.capacity',()=>new Promise(resolve=>setTimeout(resolve,30)));
    beginToolCommit(TOOL_NAMES.spawn);await new Promise(resolve=>setTimeout(resolve,40));return 42;
  },TOOL_TIMEOUT_MS,t=>timings.push(t));
  await vi.advanceTimersByTimeAsync(90);expect(await result).toBe(42);
  expect(timings.filter(t=>t.phase==='end').map(t=>[t.stage,t.ms,t.status])).toEqual([
    ['queue',20,'ok'],['spawn.capacity',30,'ok'],['preflight',30,'ok'],['commit',40,'ok'],
  ]);
  expect(JSON.stringify(timings)).not.toContain('threadId');
  expect(await withToolDeadline(TOOL_NAMES.profiles,ctx,async()=>42,TOOL_TIMEOUT_MS,()=>{throw Error('logger failed');})).toBe(42);
});

it('proves a deadline-expired spawn has not crossed SDK creation and cannot cross it later', async () => {
  vi.useFakeTimers(); let release!:()=>void; const created=vi.fn();
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  let late!:Promise<void>;
  const result=withToolDeadline(TOOL_NAMES.spawn,ctx,()=>{
    late=(async()=>{await blocked;beginToolCommit(TOOL_NAMES.spawn);created();})();return late;
  });
  const rejected=expect(result).rejects.toThrow('No thread was created by this call');
  try { await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS);await rejected; }
  finally {release();await late.catch(()=>{});}
  expect(created).not.toHaveBeenCalled();
});

it('does not let another tool remove its deadline through the commit exception', async () => {
  await expect(withToolDeadline(TOOL_NAMES.report, ctx, async () => { beginToolCommit(TOOL_NAMES.report); return 42; })).rejects.toThrow('Only spawn/send');
});

it.each(Object.values(TOOL_NAMES).filter(name => name !== TOOL_NAMES.profilePromote))('bounds %s even when a host promise never settles', async name => {
  vi.useFakeTimers();
  let signal!: AbortSignal;
  const work = withToolDeadline(name, ctx, async scoped => { signal = scoped.signal!; return new Promise<never>(() => {}); });
  const check = expect(work).rejects.toThrow(`${name} timed out after ${TOOL_TIMEOUT_MS} ms`);
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS);
  await check; expect(signal.aborted).toBe(true);
});

it('bounds promote reads before an owner interaction is identified', async () => {
  vi.useFakeTimers();
  const result = withToolDeadline(TOOL_NAMES.profilePromote, ctx, () => new Promise<never>(() => {}));
  const check = expect(result).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS); await check;
});

it('suspends only owner wait and resumes the remaining budget after the answer', async () => {
  vi.useFakeTimers(); let answer!: () => void;
  const owner = new Promise<void>(resolve => { answer = resolve; });
  const result = withToolDeadline('promote', ctx, async () => {
    await new Promise(resolve => setTimeout(resolve, 3_000));
    await waitForToolOwner(() => owner);
    return new Promise<never>(() => {}); // Stuck apply/queue after confirmation.
  });
  const check = expect(result).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(30_000);
  answer(); await vi.advanceTimersByTimeAsync(4_999);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1); await check;
});

it('does not continue after a late owner answer when the caller was aborted', async () => {
  vi.useFakeTimers(); let answer!: () => void, continuation!: Promise<void>;
  const owner = new Promise<void>(resolve => { answer = resolve; }), applied = vi.fn();
  const controller = new AbortController();
  const result = withToolDeadline('promote', { ...ctx, signal: controller.signal }, () => {
    continuation = (async () => { await waitForToolOwner(() => owner); applied(); })();
    return continuation;
  });
  const check = expect(result).rejects.toThrow('stopped');
  await vi.advanceTimersByTimeAsync(10_000);
  controller.abort(new Error('stopped')); await check;
  const late = expect(continuation).rejects.toThrow('stopped');
  answer(); await late; expect(applied).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('propagates caller cancellation and cleans its deadline after success', async () => {
  vi.useFakeTimers();
  expect(await withToolDeadline('tool', ctx, async () => 42)).toBe(42);
  expect(vi.getTimerCount()).toBe(0);
  const controller = new AbortController(), run = vi.fn();
  controller.abort(new Error('stopped'));
  await expect(withToolDeadline('tool', { ...ctx, signal: controller.signal }, run)).rejects.toThrow('stopped');
  expect(run).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
});

it('observes a late host rejection after returning a timeout', async () => {
  vi.useFakeTimers(); let reject!: (error: Error) => void;
  const result = withToolDeadline('send', ctx, () => new Promise((_, no) => { reject = no; }));
  const check = expect(result).rejects.toThrow('inspect state before retrying');
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS); await check;
  reject(new Error('late host error')); await Promise.resolve();
});

it('separates cumulative queue wait from active work and prevents late admission',async()=>{
 vi.useFakeTimers();let admit!:(()=>void),signal!:AbortSignal;
 const first=withToolDeadline('tool',ctx,async()=>{
  await new Promise(r=>setTimeout(r,7000));
  await waitForToolLock((scoped,onAdmitted)=>new Promise<void>((resolve,reject)=>{
   signal=scoped!;admit=()=>{signal.throwIfAborted();onAdmitted();resolve();};signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  return 42;
 });
 await vi.advanceTimersByTimeAsync(7000+1999);admit();expect(await first).toBe(42);
 const {OperationScheduler}=await import('./operation-scheduler'),scheduler=new OperationScheduler();let calls=0;
 const second=withToolDeadline('tool',ctx,async()=>{
  for(let i=0;i<2;i++){
   void scheduler.run(['p'],()=>new Promise<void>(r=>setTimeout(r,1100)),{label:'held'});
   await waitForToolLock((signal,onAdmitted)=>scheduler.run(['p'],async()=>{onAdmitted();calls++;},{label:'waiting',signal}));
  }
 });
 const check=expect(second).rejects.toThrow('queue wait');await vi.advanceTimersByTimeAsync(TOOL_QUEUE_TIMEOUT_MS);await check;
 await vi.advanceTimersByTimeAsync(300);await scheduler.dispose();expect(calls).toBe(1);
});
it('reports actual scheduler settlement after caller expiry without releasing its project',async()=>{
 const {OperationScheduler}=await import('./operation-scheduler'),{toolScheduling}=await import('./tool-deadline');
 vi.useFakeTimers();const events:ToolTiming[]=[],scheduler=new OperationScheduler(toolScheduling);let release!:()=>void,started=false;
 const result=withToolDeadline('tool',ctx,()=>waitForToolLock((signal,admit)=>scheduler.run(['project:p'],async()=>{admit();await new Promise<void>(r=>release=r);},{label:'bounded-write',signal})),10,e=>events.push(e));
 const expired=expect(result).rejects.toThrow('timed out');await vi.advanceTimersByTimeAsync(10);await expired;
 const next=scheduler.run(['project:p'],async()=>{started=true;},{label:'next'});expect(started).toBe(false);
 release();await next;expect(events.find(e=>e.scheduling?.phase==='settle')).toMatchObject({callerSettled:true,scheduling:{keys:['project:p'],priority:'foreground'}});await scheduler.dispose();
});
it('keeps cumulative queue budget across an owner wait and refuses expiry exactly at admission',async()=>{
 vi.useFakeTimers();const {OperationScheduler}=await import('./operation-scheduler'),s=new OperationScheduler();
 let clock=0;vi.spyOn(performance,'now').mockImplementation(()=>clock);
 let release!:()=>void,answer!:()=>void,queued!:()=>void;
 const secondReady=new Promise<void>(r=>{queued=r;});
 const owner=new Promise<void>(r=>{answer=r;});let calls=0;
 const action=withToolDeadline('tool',ctx,async()=>{
  await waitForToolLock((signal,admit)=>s.run(['p'],async()=>{admit();calls++;},{label:'first',signal}));
  await waitForToolOwner(()=>owner);
  await waitForToolLock((signal,admit)=>{const pending=s.run(['p'],async()=>{admit();calls++;},{label:'second',signal});queued();return pending;});
 });
 await vi.waitFor(()=>expect(calls).toBe(1));
 const held=s.run(['p'],()=>new Promise<void>(r=>{release=r;}),{label:'held'});
 clock=100_000;answer();await secondReady;
 // The owner wait consumed no queue time. The second queued acquisition does.
 clock+=TOOL_QUEUE_TIMEOUT_MS;const refused=expect(action).rejects.toThrow('queue wait');
 release();await refused;await held;expect(calls).toBe(1);await s.dispose();
});

it('closes every open nested or parallel stage on deadline, without a late ok receipt',async()=>{
 vi.useFakeTimers();const timings:ToolTiming[]=[];let release!:()=>void;
 const blocked=new Promise<void>(r=>release=r);
 const result=withToolDeadline(TOOL_NAMES.sweep,ctx,async()=>{
  toolPhase('preflight');
  await toolStage('tasksBoard.read',()=>Promise.all([
   toolStage('tasksBoard.helperProgress',()=>blocked),toolStage('parallel.read',()=>blocked),
  ]));
 },10,t=>timings.push(t));
 const expired=expect(result).rejects.toThrow('timed out');await vi.advanceTimersByTimeAsync(10);await expired;
 for(const stage of ['tasksBoard.read','tasksBoard.helperProgress','parallel.read'])
  expect(timings.filter(t=>t.stage===stage&&t.phase==='end')).toEqual([expect.objectContaining({status:'error',ms:10})]);
 const snapshot=[...timings];release();await vi.advanceTimersByTimeAsync(1);expect(timings).toEqual(snapshot);
});

it('lists only open nested and concurrent stages, deduped in start order',async()=>{
 vi.useFakeTimers();
 const blocked=new Promise<void>(()=>{});
 const result=withToolDeadline(TOOL_NAMES.sweep,ctx,async()=>{
  await toolStage('closed.read',async()=>{});
  await toolStage('tasksBoard.read',()=>Promise.all([
   toolStage('tasksBoard.helperProgress',()=>blocked),
   toolStage('parallel.read',()=>blocked),
   toolStage('parallel.read',async()=>{}),
   toolStage('parallel.read',()=>blocked),
  ]));
 },10);
 const error=result.catch(error=>error);
 await vi.advanceTimersByTimeAsync(10);
 expect((await error).message).toBe(`${TOOL_NAMES.sweep} timed out after 10 ms. The operation may have completed or may still finish; inspect state before retrying. Open stages: tasksBoard.read, tasksBoard.helperProgress, parallel.read.`);
});
it('keeps thread-specific diagnostic stage identity out of the public suffix',async()=>{
 vi.useFakeTimers();
 const result=withToolDeadline(TOOL_NAMES.sweep,ctx,()=>toolStage('sweep.binding.private-thread-id',()=>new Promise<void>(()=>{})),10);
 const error=result.catch(error=>error);await vi.advanceTimersByTimeAsync(10);
 expect((await error).message).toMatch(/ Open stages: sweep\.binding\.$/);
 expect((await error).message).not.toContain('private-thread-id');
});
it.each([TOOL_NAMES.spawn,TOOL_NAMES.send])('preserves %s pre-commit prefixes and flags with or without an open stage',async name=>{
 vi.useFakeTimers();
 const prefix=name===TOOL_NAMES.spawn
  ? `${name} timed out after 10 ms before SDK creation began. No thread was created by this call. The expired call cannot create one later.`
  : `${name} timed out after 10 ms before the host call began. Nothing was sent by this call and the expired call cannot send later; resend.`;
 for(const staged of [false,true]){
  const blocked=()=>new Promise<void>(()=>{});
  const result=withToolDeadline(name,ctx,()=>staged?toolStage('host.prepare',blocked):blocked(),10);
  const error=result.catch(error=>error);await vi.advanceTimersByTimeAsync(10);
  expect((await error).message).toBe(prefix+(staged?' Open stages: host.prepare.':''));
  expect((await error).preCommitSend).toBe(name===TOOL_NAMES.send?true:undefined);
 }
});

// A plugin deadline is not an acknowledgment from the native question queue.
it.each([TOOL_NAMES.outcome, TOOL_NAMES.report, TOOL_NAMES.sweep])(
 'does not mislabel %s expiry as send delivery', async name => {
  vi.useFakeTimers();
  const result = withToolDeadline(name, ctx, () => new Promise<never>(() => {}), 10);
  const error = result.catch(error => error as Error);
  await vi.advanceTimersByTimeAsync(10);
  const message = (await error).message;
  expect(message).not.toContain('Delivery is unknown');
  expect(message).toContain(name === TOOL_NAMES.outcome
   ? 'Outcome acceptance is unconfirmed; inspect the recorded outcome before retrying.'
   : 'The operation may have completed or may still finish; inspect state before retrying.');
 });
