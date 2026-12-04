import { expect, it, vi } from 'vitest';
import { createAppearanceCache } from './appearance-cache';
it('batches mounted entities, deduplicates shared rows and refreshes on invalidation only',async()=>{
 const read=vi.fn(async()=>({records:{},errors:[]}));const cache=createAppearanceCache(read);const entity={kind:'thread' as const,id:'thr_one'};
 const stop=cache.subscribe(entity,()=>{});const stopOther=cache.subscribe(entity,()=>{});cache.subscribe({kind:'thread',id:'thr_two'},()=>{})();
 await Promise.resolve();expect(read).toHaveBeenCalledWith([entity],{});expect(read).toHaveBeenCalledTimes(1);
 stop();cache.invalidate();await Promise.resolve();expect(read).toHaveBeenCalledTimes(2);
 stopOther();cache.invalidate();await Promise.resolve();expect(read).toHaveBeenCalledTimes(2);
});
it('fences an old response after invalidation and caps batches at 100',async()=>{
 let finish!:(value:any)=>void;const read=vi.fn(()=>new Promise<any>(resolve=>{finish=resolve;}));const cache=createAppearanceCache(read);
 const entity={kind:'thread' as const,id:'thr_one'};cache.subscribe(entity,()=>{});await Promise.resolve();cache.invalidate();
 finish({records:{'thread:thr_one':{version:2,revision:'stale',visual:{kind:'default'}}},errors:[]});await Promise.resolve();await Promise.resolve();expect(cache.get(entity)).toBeUndefined();
 const chunks=vi.fn(async(_entities:import('../appearance-contract').Entity[])=>({records:{},errors:[]}));const many=createAppearanceCache(chunks);for(let i=0;i<205;i++)many.subscribe({kind:'thread',id:`thr_${i}`},()=>{});
 await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();expect(chunks.mock.calls.map(args=>args[0].length)).toEqual([100,100,5]);
});

it('sends known revisions and retains unchanged records without notifying consumers',async()=>{
 const entity={kind:'thread' as const,id:'thr_photo'};const record={version:2 as const,revision:'one',visual:{kind:'image' as const,data:'data:image/png;base64,photo'}};
 const read=vi.fn().mockResolvedValueOnce({records:{'thread:thr_photo':record},errors:[]}).mockResolvedValueOnce({records:{},errors:[]}).mockResolvedValueOnce({records:{'thread:thr_photo':{...record,revision:'two'}},errors:[]});
 const changed=vi.fn();const cache=createAppearanceCache(read);cache.subscribe(entity,changed);await Promise.resolve();await Promise.resolve();
 cache.invalidate();await Promise.resolve();await Promise.resolve();expect(read).toHaveBeenLastCalledWith([entity],{'thread:thr_photo':'one'});expect(cache.get(entity)).toBe(record);expect(changed).toHaveBeenCalledTimes(1);
 cache.invalidate();await Promise.resolve();await Promise.resolve();expect(cache.get(entity)?.revision).toBe('two');expect(changed).toHaveBeenCalledTimes(2);
});
