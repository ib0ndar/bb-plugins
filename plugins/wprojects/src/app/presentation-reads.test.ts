import { describe,it,expect,vi } from 'vitest';
import { createPresentationReads } from './presentation-reads';
const deferred=<T>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};};
describe('presentation read ownership',()=>{
  it('shares overlaps, batches the union, and reuses completed display reads',async()=>{
    const fetch=vi.fn((keys:readonly string[])=>new Map(keys.map(key=>[key,Promise.resolve(key)])));
    const store=createPresentationReads(fetch);
    expect(await Promise.all([store.read('a'),store.read('a'),store.read('b')])).toEqual(['a','a','b']);
    await store.read('a');expect(fetch).toHaveBeenCalledExactlyOnceWith(['a','b']);
  });
  it('coalesces signal and poll, fencing an older inflight result',async()=>{
    const old=deferred<string>();
    const fetch=vi.fn().mockReturnValueOnce(new Map([['a',old.promise]])).mockReturnValue(new Map([['a',Promise.resolve('new')]]));
    const store=createPresentationReads<string>(fetch);
    const before=store.read('a');await Promise.resolve();await Promise.resolve();
    store.invalidate();const signal=store.read('a');store.invalidate();const poll=store.read('a');
    expect(await signal).toBe('new');expect(await poll).toBe('new');old.resolve('old');
    expect(await before).toBe('old');expect(await store.read('a')).toBe('new');expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('does not cache failures or cross project keys; cleanup unsubscribes notifications',async()=>{
    const fetch=vi.fn().mockImplementationOnce(()=>new Map([['p1',Promise.reject(Error('offline'))]])).mockImplementation((keys:readonly string[])=>new Map(keys.map(key=>[key,Promise.resolve(key)])));
    const store=createPresentationReads<string>(fetch);await expect(store.read('p1')).rejects.toThrow('offline');
    expect(await store.read('p1')).toBe('p1');expect(await store.read('p2')).toBe('p2');
    const listener=vi.fn();const stop=store.subscribe(listener);store.invalidate(undefined,true);stop();store.invalidate(undefined,true);
    expect(listener).toHaveBeenCalledTimes(1);expect(fetch).toHaveBeenCalledTimes(3);
  });
});
