import {expect,it,vi} from 'vitest';
import {OperationScheduler} from './operation-scheduler';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
const options={label:'test'};
it('isolates projects while excluding intersecting resource sets',async()=>{
 const s=new OperationScheduler(),gate=deferred(),events:string[]=[];
 const a=s.run(['project:a'],async()=>{events.push('a');await gate.promise;},options);
 const again=s.run(['project:a'],async()=>{events.push('a2');},options);
 await s.run(['project:b'],async()=>{events.push('b');},options);
 expect(events).toEqual(['a','b']);gate.resolve();await Promise.all([a,again]);expect(events).toEqual(['a','b','a2']);
});
it('admits complete resource sets atomically and retains FIFO for runnable overlapping peers',async()=>{
 const s=new OperationScheduler(),gate=deferred(),events:string[]=[];
 const a=s.run(['global'],()=>gate.promise,options);
 const b=s.run(['global','project:a'],async()=>{events.push('b');},options);
 const c=s.run(['global','project:a'],async()=>{events.push('c');},options);
 await s.run(['project:b'],async()=>{events.push('independent');},options);
 expect(events).toEqual(['independent']);gate.resolve();await Promise.all([a,b,c]);expect(events).toEqual(['independent','b','c']);
});
it('prefers foreground but admits waiting maintenance after eight foreground commits',async()=>{
 const s=new OperationScheduler(),gate=deferred(),events:string[]=[];
 const running=s.run(['p'],()=>gate.promise,options);
 const maintenance=s.run(['p'],async()=>{events.push('maintenance');},{label:'scan',priority:'maintenance'});
 const calls=Array.from({length:10},(_,i)=>s.run(['p'],async()=>{events.push(String(i));},options));
 gate.resolve();await Promise.all([running,maintenance,...calls]);
 expect(events.indexOf('maintenance')).toBe(8);
});
it('removes cancelled pending work without freeing executing ownership',async()=>{
 const s=new OperationScheduler(),gate=deferred(),controller=new AbortController(),late=vi.fn();
 const running=s.run(['p'],()=>gate.promise,options);
 const pending=s.run(['p'],late,{...options,signal:controller.signal});
 const refused=expect(pending).rejects.toThrow('cancelled');controller.abort(Error('cancelled'));await refused;
 let admitted=false;const next=s.run(['p'],async()=>{admitted=true;},options);
 await Promise.resolve();expect(admitted).toBe(false);gate.resolve();await Promise.all([running,next]);expect(late).not.toHaveBeenCalled();
});
it('rejects new and pending jobs at dispose and drains active jobs after failures',async()=>{
 const s=new OperationScheduler(),gate=deferred(),late=vi.fn();
 const running=s.run(['p'],()=>gate.promise,options);
 const pending=s.run(['p'],late,options);const refused=expect(pending).rejects.toThrow('unloading');
 let drained=false;const stop=s.dispose().then(()=>{drained=true;});await refused;expect(drained).toBe(false);
 await expect(s.run(['q'],late,options)).rejects.toThrow('unloading');gate.resolve();await running;await stop;expect(late).not.toHaveBeenCalled();
 const fresh=new OperationScheduler();await expect(fresh.run(['p'],async()=>{throw Error('broken');},options)).rejects.toThrow('broken');
 expect(await fresh.run(['p'],async()=>42,options)).toBe(42);
});
it('releases a checked shared resource while retaining project receipt ownership',async()=>{
 const s=new OperationScheduler(),gate=deferred();let entered=false;
 const first=s.run(['global','p'],async release=>{release(['global']);await gate.promise;},options);
 await s.run(['global','q'],async()=>{},options);
 const next=s.run(['p'],async()=>{entered=true;},options);
 await Promise.resolve();expect(entered).toBe(false);gate.resolve();await Promise.all([first,next]);
});
it('isolates diagnostic failures and reports actual settlement after caller cancellation',async()=>{
 const events:string[]=[],gate=deferred(),controller=new AbortController();
 const s=new OperationScheduler(e=>{events.push(e.phase);throw Error('telemetry failed');});
 const work=s.run(['p'],()=>gate.promise,{...options,signal:controller.signal});
 await Promise.resolve();controller.abort();expect(events).toEqual(['wait','admit']);
 gate.resolve();await work;expect(events).toEqual(['wait','admit','settle']);await s.dispose();
});
it('captures each enqueuer async context across a different owners settlement',async()=>{
 const {AsyncLocalStorage}=await import('node:async_hooks'),scope=new AsyncLocalStorage<string>(),events:string[]=[];
 const s=new OperationScheduler(e=>{if(e.phase==='admit')events.push('event:'+scope.getStore());}),g=deferred();
 const a=scope.run('a',()=>s.run(['p'],()=>g.promise,options));
 const b=scope.run('b',()=>s.run(['p'],async()=>{events.push('work:'+scope.getStore());},options));
 g.resolve();await Promise.all([a,b]);expect(events).toEqual(['event:a','event:b','work:b']);
});


it('does not let a project-blocked waiter reserve a free shared catalog against another project',async()=>{
 const s=new OperationScheduler(),g=deferred(),events:string[]=[];
 const active=s.run(['project:a','global'],async release=>{events.push('a1');release(['global']);await g.promise;},options);
 await Promise.resolve();await Promise.resolve();
 const queued=s.run(['project:a','global'],async()=>{events.push('a2');},options);
 const independent=s.run(['project:b','global'],async()=>{events.push('b');},options);
 await Promise.resolve();await Promise.resolve();expect(events).toEqual(['a1','b']);
 g.resolve();await Promise.all([active,queued,independent]);expect(events).toEqual(['a1','b','a2']);
});

it('emits deduplicated active owner labels captured when each job waits',async()=>{
 const events:import('./operation-scheduler').SchedulingEvent[]=[],s=new OperationScheduler(e=>events.push(e)),g=deferred(),h=deferred();
 const a=s.run(['p','global'],()=>g.promise,{label:'delivery-unit'});
 const b=s.run(['q'],()=>h.promise,{label:'stale-page'});
 const c=s.run(['p','global','q'],async()=>{},{label:'resolve'});
 const waiting=events.find(e=>e.label==='resolve'&&e.phase==='wait')!;
 expect(waiting.owners).toEqual([1,2]);
 expect(waiting).toMatchObject({ownerLabels:[{jobId:1,label:'delivery-unit'},{jobId:2,label:'stale-page'}]});
 g.resolve();h.resolve();await Promise.all([a,b,c]);
 expect(waiting).toMatchObject({ownerLabels:[{jobId:1,label:'delivery-unit'},{jobId:2,label:'stale-page'}]});
});
