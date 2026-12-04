import {expect,it,vi} from 'vitest';
import {SingleFlight} from './single-flight';
import {installVirtualClock,deferred} from './tool-concurrency/virtual-runtime';
it('replaces a lost read after5000ms and late settlement cannot remove its replacement',async()=>{
 const clock=installVirtualClock();
 try{
  const flight=new SingleFlight<string,number>(),old=deferred<number>(),fresh=deferred<number>();
  const first=flight.run('x',()=>old.promise);
  await clock.advance(4999);expect(flight.run('x',async()=>99)).toBe(first);
  await clock.advance(1);const replacement=flight.run('x',()=>fresh.promise);expect(replacement).not.toBe(first);
  old.resolve(1);await clock.advance(0);expect(await first).toBe(1);
  expect(flight.run('x',async()=>99)).toBe(replacement);
  fresh.resolve(2);expect(await replacement).toBe(2);
  expect(await flight.run('x',async()=>3)).toBe(3);
 }finally{clock.restore();}
});
it('joins only pending work, removes failures and never caches completed values',async()=>{
 const flight=new SingleFlight<string,number>();let resolve!:(value:number)=>void;
 const load=vi.fn(()=>new Promise<number>(r=>{resolve=r;}));
 const a=flight.run('x',load),b=flight.run('x',load);await Promise.resolve();
 expect(load).toHaveBeenCalledTimes(1);resolve(1);expect(await a).toBe(1);expect(await b).toBe(1);
 expect(await flight.run('x',async()=>2)).toBe(2);
 await expect(flight.run('x',async()=>{throw Error('failed');})).rejects.toThrow('failed');
 expect(await flight.run('x',async()=>3)).toBe(3);
});
it('isolates keys and rejects new joins on close without abandoning actual settlement',async()=>{
 const flight=new SingleFlight<string,number>();let resolve!:(value:number)=>void;
 const a=flight.run('a',()=>new Promise<number>(r=>{resolve=r;}));await Promise.resolve();
 expect(await flight.run('b',async()=>2)).toBe(2);flight.close();
 await expect(flight.run('a',async()=>4)).rejects.toThrow('closed');resolve(1);expect(await a).toBe(1);
});

it('reports join/miss without allowing diagnostic failure to change the read',async()=>{
 const observe=vi.fn((_joined:boolean)=>{throw Error('diagnostic unavailable');});
 const f=new SingleFlight<string,number>(observe);
 const a=f.run('x',async()=>1),b=f.run('x',async()=>2);expect(await a).toBe(1);expect(await b).toBe(1);
 expect(observe.mock.calls).toEqual([[false],[true]]);
});
