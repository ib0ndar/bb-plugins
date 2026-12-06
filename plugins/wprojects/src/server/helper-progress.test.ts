import {describe,expect,it,vi} from 'vitest';
import {NATIVE_EDGE_MAX,NATIVE_EDGE_TTL_MS,nativeEdgeReader,readHelperProgress} from './helper-progress';
import {SettledReads} from './settled-reads';
const record={outcomeId:'o',threadId:'h',kind:'result' as const,summary:'Checkpoint',createdAt:1};
const fixture=()=>({port:{latestWorkOutcome:vi.fn(async()=>({latestWorkTurn:'t',running:false,state:'outcome' as const,outcome:record})),hasAnyOutcome:async()=>true,readOutcome:async()=>record,latestTerminal:async()=>undefined},receipt:vi.fn(async()=>({state:'accepted' as const,at:1})),signals:vi.fn(async()=>({pending:false,busy:false,queuedWork:'none' as const}))});
it('closes only idle helpers with a delivered terminal outcome and no work',async()=>{
 const f=fixture();expect(await readHelperProgress('p','c',[{id:'h',parentThreadId:'r',status:'idle'}],f.port,f.receipt,f.signals)).toEqual({h:'result'});
});
it.each(['queued','busy','pending','running','undelivered','obsolete','no-outcome','root','unknown'] as const)('keeps %s helpers open',async mode=>{
 const f=fixture();if(mode==='queued')f.signals.mockResolvedValue({pending:false,busy:false,queuedWork:'waiting'} as never);
 if(mode==='busy')f.signals.mockResolvedValue({pending:false,busy:true,queuedWork:'none'});
 if(mode==='pending')f.signals.mockResolvedValue({pending:true,busy:false,queuedWork:'none'});
 if(mode==='unknown')f.signals.mockResolvedValue({pending:false,busy:false} as never);
 if(mode==='running')f.port.latestWorkOutcome.mockResolvedValue({latestWorkTurn:'t',running:true,state:'outcome',outcome:record});
 if(mode==='no-outcome')f.port.latestWorkOutcome.mockResolvedValue({state:'none',running:false} as never);
 if(mode==='undelivered')f.receipt.mockResolvedValue(undefined as never);
 if(mode==='obsolete')f.receipt.mockResolvedValue({state:'terminal-obsolete',at:1} as never);
 expect(await readHelperProgress('p','c',[{id:'h',parentThreadId:mode==='root'?'c':'r',status:'idle'}],f.port,f.receipt,f.signals)).toEqual({});
});

it('retains delivery failure and a newer failure rather than a prior success',async()=>{
 const f=fixture();f.port.readOutcome=async()=>({...record,kind:'failure'} as never);f.port.latestWorkOutcome.mockResolvedValue({latestWorkTurn:'t',running:false,state:'outcome',outcome:{...record,kind:'failure'}} as never);
 expect(await readHelperProgress('p','c',[{id:'h',parentThreadId:'r',status:'idle'}],f.port,f.receipt,f.signals)).toEqual({h:'failure'});
});
it.each(['delivery-failed','read-error','signals-error'] as const)('does not hide open work on %s',async mode=>{
 const f=fixture();if(mode==='delivery-failed')f.receipt.mockResolvedValue({state:'delivery-failed',at:1} as never);
 if(mode==='read-error')f.port.latestWorkOutcome.mockRejectedValue(new Error('unreadable'));
 if(mode==='signals-error')f.signals.mockRejectedValue(new Error('unreadable'));
 expect(await readHelperProgress('p','c',[{id:'h',parentThreadId:'r',status:'idle'}],f.port,f.receipt,f.signals)).toEqual({});
});

describe('native child-notice edge',()=>{
 const ended={latestWorkTurn:'t',running:false,state:'ended-without-report' as const};
 const run=(f:ReturnType<typeof fixture>,native:(id:string)=>Promise<boolean>,thread:Partial<{status:string;archivedAt:number|null}>={})=>readHelperProgress('p','c',[{id:'h',parentThreadId:'r',status:'idle',...thread}],f.port,f.receipt,f.signals,undefined,undefined,native);
 it('closes an ended leaf whose final message was the native notice',async()=>{
  const f=fixture();f.port.latestWorkOutcome.mockResolvedValue(ended as never);
  expect(await run(f,async()=>true)).toEqual({h:'result'});
 });
 it.each(['result','failure'] as const)('closes a natively delivered %s',async kind=>{
  const f=fixture();f.port.readOutcome=async()=>({...record,kind} as never);f.port.latestWorkOutcome.mockResolvedValue({latestWorkTurn:'t',running:false,state:'outcome',outcome:{...record,kind}} as never);
  f.receipt.mockResolvedValue({state:'terminal-obsolete',at:1,reason:'native-child-notice'} as never);
  const native=vi.fn(async()=>false);
  expect(await run(f,native)).toEqual({h:kind});
  expect(native).not.toHaveBeenCalled();
 });
 it.each(['plugin-edge','question','scope-change','progress','superseded','source-archived','running','paused','busy','queued','pending','background','archived'] as const)('keeps %s open',async mode=>{
  const f=fixture();f.port.latestWorkOutcome.mockResolvedValue(ended as never);
  const outcome=(o:object)=>{const r={...record,...o};f.port.readOutcome=async()=>r as never;f.port.latestWorkOutcome.mockResolvedValue({latestWorkTurn:'t',running:false,state:'outcome',outcome:r} as never);};
  if(mode==='question'||mode==='scope-change')outcome({kind:mode});
  if(mode==='progress')outcome({next:'self'});
  // Only the native notice stands for delivery; other obsolete reasons never close a reference.
  if(mode==='superseded'||mode==='source-archived'){outcome({});f.receipt.mockResolvedValue({state:'terminal-obsolete',at:1,reason:mode} as never);}
  if(mode==='running')f.port.latestWorkOutcome.mockResolvedValue({latestWorkTurn:'t',running:true,state:'none'} as never);
  if(mode==='paused')f.port.latestWorkOutcome.mockResolvedValue({latestWorkTurn:'t',running:false,state:'none'} as never);
  if(mode==='busy')f.signals.mockResolvedValue({pending:false,busy:true,queuedWork:'none'});
  if(mode==='queued')f.signals.mockResolvedValue({pending:false,busy:false,queuedWork:'waiting'} as never);
  if(mode==='pending')f.signals.mockResolvedValue({pending:true,busy:false,queuedWork:'none'});
  if(mode==='background')f.signals.mockResolvedValue({pending:false,busy:false,queuedWork:'none',backgroundRunning:true} as never);
  const native=vi.fn(async()=>mode!=='plugin-edge');
  expect(await run(f,native,mode==='archived'?{archivedAt:5}:{})).toEqual({});
  if(mode==='archived')expect(native).not.toHaveBeenCalled();
 });
 it('treats a failed edge read as a plugin edge',async()=>{
  const f=fixture();f.port.latestWorkOutcome.mockResolvedValue(ended as never);
  expect(await run(f,async()=>{throw new Error('host');})).toEqual({});
 });
});

describe('nativeEdgeReader',()=>{
 it('reads each thread once within the TTL and again after it; failures are not kept',async()=>{
  let now=0;const host=vi.fn(async(id:string)=>{if(id==='bad')throw new Error('host');return id==='leaf';});
  const read=nativeEdgeReader(host,()=>now);
  expect(await read('leaf')).toBe(true);expect(await read('leaf')).toBe(true);expect(await read('off')).toBe(false);
  expect(host).toHaveBeenCalledTimes(2);
  await expect(read('bad')).rejects.toThrow('host');await expect(read('bad')).rejects.toThrow('host');
  expect(host).toHaveBeenCalledTimes(4);
  now=NATIVE_EDGE_TTL_MS+1;expect(await read('leaf')).toBe(true);expect(host).toHaveBeenCalledTimes(5);
 });
 it('stays bounded',async()=>{
  const host=vi.fn(async()=>true);const read=nativeEdgeReader(host,()=>0);
  for(let i=0;i<=NATIVE_EDGE_MAX;i++)await read('t'+i);
  await read('t0');expect(host).toHaveBeenCalledTimes(NATIVE_EDGE_MAX+2);
  await read('t'+NATIVE_EDGE_MAX);expect(host).toHaveBeenCalledTimes(NATIVE_EDGE_MAX+2);
 });
});

it('turns the event loop between batches of a long helper walk',async()=>{
 // The reads are synchronous KV in the bb server: a walk that never leaves the microtask queue stalls every request.
 const f=fixture();let turned=false,seenAfterTurn=false;setImmediate(()=>{turned=true;});
 f.port.latestWorkOutcome.mockImplementation(async()=>{if(turned)seenAfterTurn=true;return {latestWorkTurn:'t',running:false,state:'outcome' as const,outcome:record};});
 const threads=Array.from({length:40},(_,i)=>({id:`h${i}`,parentThreadId:'r',status:'idle'}));
 await readHelperProgress('p','c',threads,f.port,f.receipt,f.signals);
 expect(seenAfterTurn).toBe(true);
});
it('keeps archived helpers\' marks for later walks, and a refresh re-reads them',async()=>{
 const f=fixture(),marks=new SettledReads();
 const own=(id:string)=>({...record,threadId:id,outcomeId:`o-${id}`});
 const port={latestWorkOutcome:vi.fn(async(_p:string,id:string)=>({latestWorkTurn:'t',running:false,state:'outcome' as const,outcome:own(id)})),hasAnyOutcome:async()=>true,readOutcome:async(_p:string,outcomeId:string)=>own(outcomeId.slice(2)),latestTerminal:async()=>undefined};
 const threads=[{id:'a',parentThreadId:'r',status:'idle',archivedAt:5,updatedAt:1},{id:'l',parentThreadId:'r',status:'idle',archivedAt:null,updatedAt:1}];
 const walk=()=>readHelperProgress('p','c',threads,port,f.receipt,f.signals,undefined,undefined,undefined,marks);
 const reads=()=>port.latestWorkOutcome.mock.calls.map(c=>c[1]);
 expect(await walk()).toEqual({a:'result',l:'result'});
 expect(await walk()).toEqual({a:'result',l:'result'});
 expect(reads()).toEqual(['a','l','l']);
 await marks.refresh(walk);
 expect(reads()).toEqual(['a','l','l','a','l']);
 // A row change or a KV write naming the helper drops its mark.
 threads[0]!.updatedAt=2;await walk();
 await marks.write('route-outcome-delivery:a',async()=>{});await walk();
 expect(reads().filter(id=>id==='a')).toHaveLength(4);
});
