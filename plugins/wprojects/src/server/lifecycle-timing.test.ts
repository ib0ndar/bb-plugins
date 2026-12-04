import {expect,it,vi} from 'vitest';
import {disposalPhase} from './lifecycle-timing';

it.each(['start','end'])('cleanup runs and returns its value when the %s logger throws',async failure=>{
 const events:Record<string,unknown>[]=[];
 const log=(line:string)=>{const event=JSON.parse(line.slice('wprojects-dispose '.length));events.push(event);if(event.phase===failure)throw Error('logger unavailable');};
 const cleanup=vi.fn(async()=>42);
 expect(await disposalPhase(log,'brain',cleanup)).toBe(42);expect(cleanup).toHaveBeenCalledOnce();
 expect(events.map(e=>[e.name,e.phase,e.status])).toEqual([['brain','start','running'],['brain','end','ok']]);
 expect(events.every(e=>typeof e.at==='number'&&Number.isFinite(e.at)&&typeof e.ms==='number'&&e.ms>=0)).toBe(true);
});

it('a diagnostic failure preserves the original cleanup rejection and records error status',async()=>{
 const failure=Error('cleanup failed'),events:Record<string,unknown>[]=[];
 const log=(line:string)=>{events.push(JSON.parse(line.slice('wprojects-dispose '.length)));throw Error('logger unavailable');};
 await expect(disposalPhase(log,'protocol',async()=>{throw failure;})).rejects.toBe(failure);
 expect(events.map(e=>[e.phase,e.status])).toEqual([['start','running'],['end','error']]);
});
