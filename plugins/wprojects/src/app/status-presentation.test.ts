import {expect,it} from 'vitest';
import {createStatusPresentation} from './status-presentation';
it('restores 50 known marks after reload, isolates projects and accepts changed statuses',()=>{
 const data=new Map<string,string>();const storage={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);}};
 const cache=createStatusPresentation(()=>storage);
 const marks=Object.fromEntries(Array.from({length:50},(_,i)=>[`thr_${i}`,i%2===0]));
 cache.update('proj_a',marks);
 expect(createStatusPresentation(()=>storage).get('proj_a')).toEqual(marks);
 expect(cache.get('proj_b')).toEqual({});
 cache.update('proj_a',{thr_0:false});expect(cache.get('proj_a').thr_0).toBe(false);
 expect(cache.get('proj_a').thr_new).toBeUndefined();
});
it('survives malformed and denied storage and retains memory',()=>{
 const cache=createStatusPresentation(()=>({getItem:()=>'{bad',setItem:()=>{throw Error('quota');}}));
 expect(cache.get('proj_a')).toEqual({});cache.update('proj_a',{thr_a:true});expect(cache.get('proj_a')).toEqual({thr_a:true});
});
