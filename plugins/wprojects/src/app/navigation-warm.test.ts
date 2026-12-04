import { expect, it, vi } from 'vitest';
import { createNavigationWarmReads } from './navigation-reads';
it('uses only explicitly warmed reads for at most 2 seconds from request start', async()=>{
  let now=0; const cache=createNavigationWarmReads(()=>now); const read=vi.fn(async()=> 'ready');
  cache.warm('project:a',read);
  await expect(cache.read('project:a',read)).resolves.toBe('ready');
  expect(read).toHaveBeenCalledTimes(1);
  now=2001;
  await cache.read('project:a',read); await cache.read('project:a',read);
  expect(read).toHaveBeenCalledTimes(3);
});
it('discards failures and isolates identities', async()=>{
  const cache=createNavigationWarmReads(); const read=vi.fn().mockRejectedValueOnce(Error('failed')).mockResolvedValue('ready');
  cache.warm('a',read); await Promise.resolve(); await Promise.resolve();
  await expect(cache.read('a',read)).resolves.toBe('ready');
  await cache.read('b',read); expect(read).toHaveBeenCalledTimes(3);
});
it('revalidates a warmed request that expires while navigation waits',async()=>{
  let now=0; const cache=createNavigationWarmReads(()=>now); let finish!:(value:string)=>void;
  const read=vi.fn().mockImplementationOnce(()=>new Promise<string>(resolve=>{finish=resolve;})).mockResolvedValue('fresh');
  cache.warm('a',read); const result=cache.read('a',read);now=2001;finish('old');
  await expect(result).resolves.toBe('fresh');expect(read).toHaveBeenCalledTimes(2);
});

it('retries freshly when an in-flight warm fails after click, and propagates fresh failure',async()=>{
  const cache=createNavigationWarmReads();let fail!:(error:Error)=>void;
  const read=vi.fn().mockImplementationOnce(()=>new Promise<string>((_,reject)=>{fail=reject;})).mockResolvedValueOnce('fresh').mockRejectedValueOnce(Error('fresh failed'));
  cache.warm('project:a',read);const navigation=cache.read('project:a',read);
  fail(Error('warm failed'));
  await expect(navigation).resolves.toBe('fresh');expect(read).toHaveBeenCalledTimes(2);
  await expect(cache.read('project:a',read)).rejects.toThrow('fresh failed');
});
