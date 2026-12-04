import {expect,it} from 'vitest';
import {createStateDirtyCounts} from './state-dirty';

it('aggregates input sources and realtime output per project, emitting at most once per minute',()=>{
 let now=0;const lines:string[]=[];const counts=createStateDirtyCounts(line=>lines.push(line),()=>now);
 counts.count('proj_big','publish');counts.count('proj_big','publish');counts.count('proj_big','interaction');counts.count('proj_big','realtime');counts.count('proj_small','publish');
 now=59999;counts.flush();expect(lines).toHaveLength(0);
 now=60000;counts.flush();expect(lines).toHaveLength(2);
 expect(lines.map(line=>JSON.parse(line.slice('wprojects-state-dirty '.length)))).toEqual([
  {projectId:'proj_big',windowMs:60000,counts:{publish:2,interaction:1,realtime:1}},
  {projectId:'proj_small',windowMs:60000,counts:{publish:1,interaction:0,realtime:0}},
 ]);
 counts.count('proj_big','publish');counts.flush();now=119999;counts.flush();expect(lines).toHaveLength(2);
 now=120000;counts.flush();expect(lines).toHaveLength(3);
 expect(JSON.parse(lines[2]!.slice('wprojects-state-dirty '.length))).toMatchObject({projectId:'proj_big',counts:{publish:1,interaction:0,realtime:0}});
 now=180000;counts.flush();expect(lines).toHaveLength(3);
});
it('stays silent at zero, retains broadcast scope, and emits no free-text project keys',()=>{
 let now=0;const lines:string[]=[];const counts=createStateDirtyCounts(line=>lines.push(line),()=>now);
 now=60000;counts.flush();expect(lines).toEqual([]);
 counts.count('','publish');counts.count('private title','publish');now=120000;counts.flush();
 expect(lines).toHaveLength(1);expect(lines[0]).not.toContain('private');expect(JSON.parse(lines[0]!.slice('wprojects-state-dirty '.length))).toMatchObject({projectId:''});
});
it('a failed diagnostic sink cannot affect a future minute',()=>{
 let now=0,calls=0;const counts=createStateDirtyCounts(()=>{calls++;throw Error('sink');},()=>now);
 counts.count('proj_big','publish');now=60000;expect(()=>counts.flush()).not.toThrow();
 counts.count('proj_big','publish');now=120000;counts.flush();expect(calls).toBe(2);
});
