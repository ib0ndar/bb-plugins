import { expect, it } from 'vitest';
import { readBatches } from './read-batches';
it('overlaps independent reads, bounds pressure to eight and preserves input order',async()=>{
 let active=0,peak=0;const release: (()=>void)[]=[];
 const result=readBatches(Array.from({length:19},(_,i)=>i),async i=>{active++;peak=Math.max(peak,active);await new Promise<void>(r=>release.push(r));active--;return i*2;});
 expect(active).toBe(8);
 while(release.length || active){release.splice(0).reverse().forEach(r=>r());await new Promise(r=>setTimeout(r,0));}
 expect(await result).toEqual(Array.from({length:19},(_,i)=>i*2));expect(peak).toBe(8);
});
it('propagates a read failure',async()=>{
 await expect(readBatches([1,2,3],async i=>{if(i===2)throw Error('storage unavailable');return i;})).rejects.toThrow('storage unavailable');
});
