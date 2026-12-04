import {expect,it,vi} from 'vitest';
import {existsSync} from 'node:fs';
type Lane={run<T>(target:string,run:()=>Promise<T>,label?:string):Promise<T>;diagnostics():unknown};
async function lane(clock:()=>number):Promise<Lane>{
 expect(existsSync(new URL('./send-lane.ts',import.meta.url)),'D7 lane instrumentation').toBe(true);
 const path='./send-lane';const module=await import(path) as {SendLane:new(clock:()=>number)=>Lane};return new module.SendLane(clock);
}
it('D7 lane: failed sends release order, unrelated targets progress and wait/hold aggregates are exact',async()=>{
 let now=0;const l=await lane(()=>now);let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const a=l.run('t',async()=>{await gate;throw Error('transport');},'delivery');const failure=expect(a).rejects.toThrow('transport');
 const second=vi.fn(async()=>{now=35;});const b=l.run('t',second,'digest');
 await l.run('other',async()=>{});expect(second).not.toHaveBeenCalled();now=20;release();await Promise.all([failure,b]);
 expect(l.diagnostics()).toMatchObject({'t/delivery':{wait:{count:1,max:0},hold:{count:1,max:20}},'t/digest':{wait:{count:1,max:20},hold:{count:1,max:15}}});
});
