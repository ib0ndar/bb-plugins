import {expect,it,vi} from 'vitest';
import {projectRpc} from './rpc-project';
import type {ServerCtx} from './server-context';

it('reads at most four project counts at once and keeps other projects after a failed read',async()=>{
 const projects=Array.from({length:9},(_,i)=>({id:`p${i}`,enabled:true,coordinatorStatus:'ready',coordinatorId:`c${i}`}));
 let active=0,peak=0,release!:()=>void;
 const started:string[]=[];
 const barrier=new Promise<void>(resolve=>{release=resolve;});
 const handlers=projectRpc({protocol:{serial:(read:()=>unknown)=>read()},shell:{roster:async()=>({projects})},projectState:async(id:string)=>{
  started.push(id);active++;peak=Math.max(peak,active);
  try {await barrier;if(id==='p2')throw Error('unavailable');return {enabled:true,coordinatorThreadId:`c${id.slice(1)}`,agents:{working:1},running:{used:1}};}finally{active--;}
 }} as unknown as ServerCtx);
 const reading=handlers.roster({});
 try {await vi.waitFor(()=>expect(started.length).toBeGreaterThanOrEqual(4));expect(started).toHaveLength(4);}finally{release();}
 const result=await reading;
 expect(peak).toBe(4);expect(started).toHaveLength(9);
 expect(result.projects.filter(p=>p.agents).map(p=>p.id)).toEqual(['p0','p1','p3','p4','p5','p6','p7','p8']);
 expect(result.projects[2]?.agents).toBeUndefined();
});

it('answers a counts-free roster without reading any project state',async()=>{
 const projects=[{id:'p0',enabled:true,coordinatorStatus:'ready',coordinatorId:'c0'}];
 const projectState=vi.fn(async()=>({enabled:true,coordinatorThreadId:'c0',agents:{working:1},running:{used:1}}));
 const handlers=projectRpc({protocol:{serial:(read:()=>unknown)=>read()},shell:{roster:async()=>({projects:projects.map(p=>({...p})),preferences:{}})},projectState} as unknown as ServerCtx);
 const result=await handlers.roster({counts:false});
 expect(projectState).not.toHaveBeenCalled();
 expect(result.projects.map(p=>p.id)).toEqual(['p0']);
 expect(result.projects[0]?.agents).toBeUndefined();
 expect((await handlers.roster({})).projects[0]?.agents).toEqual({working:1});
});

it('reads the roster without waiting in the mutation queue',async()=>{
 const stuck=vi.fn(()=>new Promise<never>(()=>{}));
 const handlers=projectRpc({protocol:{serial:stuck},shell:{roster:async()=>({projects:[],preferences:{}})},projectState:vi.fn()} as unknown as ServerCtx);
 await expect(Promise.race([handlers.roster({counts:false}),new Promise(resolve=>setTimeout(()=>resolve('queued'),200))])).resolves.toEqual({projects:[],preferences:{}});
 expect(stuck).not.toHaveBeenCalled();
});
