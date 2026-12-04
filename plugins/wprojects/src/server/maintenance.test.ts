import {expect,it,vi} from 'vitest';
import {Maintenance} from './maintenance';
import {setImmediate as yieldTurn} from 'node:timers/promises';
const gate=()=>{let release!:()=>void;return {promise:new Promise<void>(r=>release=r),release:()=>release()};};

it('cooperative recovery stops at the next checkpoint but drains an admitted effect and receipt',async()=>{
 const m=new Maintenance(),g=gate(),effects:string[]=[];
 const work=m.run('activation:p',async()=>{
  effects.push('effect');await g.promise;effects.push('receipt');
  await m.checkpoint();effects.push('next-unit');
 });
 const result=expect(work).rejects.toThrow('unloading');await Promise.resolve();
 let stopped=false;const stop=m.dispose().then(()=>{stopped=true;});
 await Promise.resolve();expect(stopped).toBe(false);
 g.release();await result;await stop;expect(effects).toEqual(['effect','receipt']);
});

it('a long checkpointed pass yields to the event loop and observes unload before resuming',async()=>{
 const m=new Maintenance();let resumed=false;
 const work=m.run('activation:p',async()=>{
  // Force the time slice to expire without depending on host CPU speed.
  const clock=vi.spyOn(performance,'now').mockReturnValue(1e12);
  try{await m.checkpoint();resumed=true;}finally{clock.mockRestore();}
 });
 const result=expect(work).rejects.toThrow('unloading');
 // Registered before pump's job microtask: this immediate closes maintenance
 // before the checkpoint's yield resumes. A missing yield would set resumed.
 await yieldTurn();await m.dispose();await result;expect(resumed).toBe(false);
});
it('bounds preparations to two and coalesces repeated triggers to one successor',async()=>{
 const m=new Maintenance(),g=gate(),events:string[]=[];
 const a=vi.fn(async()=>{events.push('a');if(events.length===1)await g.promise;});
 const first=m.run('a',a);await Promise.resolve();m.run('a',a);m.run('a',a);
 const b=m.run('b',async()=>{events.push('b');await g.promise;});
 const c=m.run('c',async()=>{events.push('c');});await Promise.resolve();expect(events).toEqual(['a','b']);
 g.release();await Promise.all([first,b,c]);expect(a).toHaveBeenCalledTimes(2);expect(events).toContain('c');await m.dispose();
});
it('disposal prevents successors and drains work; rejection cannot poison another key',async()=>{
 const m=new Maintenance(),g=gate(),job=vi.fn(()=>g.promise),a=m.run('a',job);await Promise.resolve();m.run('a',job);
 const b=m.run('b',async()=>{throw Error('bad');});await expect(b).rejects.toThrow('bad');
 const stop=m.dispose();g.release();await Promise.all([a,stop]);expect(job).toHaveBeenCalledTimes(1);
 await expect(m.run('c',async()=>{})).rejects.toThrow('unloading');
});
it('starts background preparation outside triggering operation async scopes',async()=>{
 const {AsyncLocalStorage}=await import('node:async_hooks'),scope=new AsyncLocalStorage<string>();
 const m=new Maintenance(),seen:(string|undefined)[]=[];
 await scope.run('foreground-prepared-catalog',()=>m.run('p',async()=>{seen.push(scope.getStore());}));
 expect(seen).toEqual([undefined]);await m.dispose();
});

it('refreshes a real profile catalog rather than inheriting the foreground prepared view',async()=>{
 const {ProfilesStore}=await import('./legacy-profiles-fixture');
 const catalog=vi.fn(async()=>[{id:'fresh-provider'}]);
 const store=new ProfilesStore({dataDir:'/unused',enabledIds:()=>[]} as never,{providerCatalog:catalog} as never),m=new Maintenance();
 let seen:unknown;
 await store.withCatalog('p',[{id:'foreground-provider'}] as never,()=>m.run('catalog',async()=>{seen=await store.catalog('p',true);}));
 expect(catalog).toHaveBeenCalledTimes(1);expect(seen).toEqual([{id:'fresh-provider'}]);await m.dispose();
});

it('R2: router timers and stale ticks never wait behind recovery workflows',async()=>{
 const {maintenanceLane}=await import('./maintenance');
 expect(['router-timer:flush:c','stale:h'].map(maintenanceLane)).toEqual(['events','events']);
 expect(['activation:p','journal:p','daily:p','queue:p','labels:p'].map(maintenanceLane)).toEqual(['recovery','recovery','recovery','recovery','recovery']);
 const m=new Maintenance(),g=gate(),events:string[]=[];
 const slow=['activation:p','journal:p','daily:p'].map(key=>m.run(key,async()=>{events.push(key);await g.promise;}));
 await m.run('router-timer:due',async()=>{events.push('timer');});
 await m.run('stale:p',async()=>{events.push('stale');});
 expect(events).toEqual(['activation:p','journal:p','timer','stale']);
 g.release();await Promise.all(slow);expect(events).toContain('daily:p');
 await m.dispose();await expect(m.run('router-timer:x',async()=>{})).rejects.toThrow('unloading');
});
