import {expect,it} from 'vitest';
import {projectPresentation as store} from './project-presentation';
import type {ShellProject} from '../shell-contract';
const project=(id:string,color:'rose'|'teal',version:string):ShellProject=>({id,name:id,enabled:true,coordinatorId:null,coordinatorStatus:'none',transition:false,canCancelTransition:false,presentation:{version:1,icon:'Folder',color},presentationVersion:version});
it('fresh server reads replace a seed and older replies cannot undo the newer version',()=>{
 const id='proj_order';store.seed(project(id,'rose','seed'));
 const older=store.beginRequest(),fresh=store.beginRequest();
 store.seed(project(id,'teal','new'),fresh);
 store.seed(project(id,'rose','old'),older);
 expect(store.get(id)?.presentationVersion).toBe('new');
 expect(store.get(id)?.presentation.color).toBe('teal');
});
it('a successful presentation write fences polls already in flight, even those started after the write',()=>{
 const id='proj_write';const oldPoll=store.beginRequest(),write=store.beginRequest(),duringWritePoll=store.beginRequest();
 store.seed(project(id,'teal','saved'),write,true);
 store.seed(project(id,'rose','old'),oldPoll);
 store.seed(project(id,'rose','old'),duringWritePoll);
 expect(store.get(id)?.presentationVersion).toBe('saved');
 store.seed(project(id,'rose','external-edit'),store.beginRequest());
 expect(store.get(id)?.presentationVersion).toBe('external-edit');
});

it('restores identity and rows in a new store, scopes coordinator and drops expired or malformed snapshots',async()=>{
 const {createProjectPresentation}=await import('./project-presentation');
 const {makeThread}=await import('./test-utils');
 const data=new Map<string,string>();const storage=()=>({getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);}});
 const first=createProjectPresentation(storage);first.seed(project('proj_cold','teal','one'));first.seedThreads('proj_cold','thr_coord',[makeThread({id:'thr_child'})]);
 const cold=createProjectPresentation(storage);
 expect(cold.get('proj_cold')?.presentation.color).toBe('teal');
 expect(cold.getThreads('proj_cold','thr_coord')?.[0]?.id).toBe('thr_child');
 expect(cold.getThreads('proj_cold','thr_other')).toBeUndefined();
 expect(cold.getThreads('proj_other','thr_coord')).toBeUndefined();
 const key='wprojects:project:v1:proj_cold';const old=JSON.parse(data.get(key)!);old.at=0;data.set(key,JSON.stringify(old));
 expect(createProjectPresentation(storage).get('proj_cold')).toBeUndefined();
 data.set(key,'{bad');expect(createProjectPresentation(storage).get('proj_cold')).toBeUndefined();
});
it('keeps snapshots usable with blocked storage',async()=>{
 const {createProjectPresentation}=await import('./project-presentation');
 const cache=createProjectPresentation(()=>{throw Error('disabled');});cache.seed(project('proj_memory','teal','one'));
 expect(cache.get('proj_memory')?.name).toBe('proj_memory');
});
it('does not persist volatile counts or notify identity listeners on roster polls',async()=>{
 const {createProjectPresentation}=await import('./project-presentation');
 const data=new Map<string,string>();const cache=createProjectPresentation(()=>({getItem:k=>data.get(k)??null,setItem:(k,v)=>{data.set(k,v);}}));
 let calls=0;cache.subscribe(()=>calls++);
 const p=project('proj_pulse','teal','same');cache.seed(p);
 const volatile={...p,agents:{needsYou:1,failed:0,working:0,ready:0,waiting:0,resolved:0},running:{used:0,cap:10}};
 cache.seed(volatile);cache.seed(p);
 expect(calls).toBe(1);
 expect(cache.get(p.id)?.agents).toBeUndefined();
 expect(data.get('wprojects:project:v1:'+p.id)).not.toContain('"agents"');
 expect(data.get('wprojects:project:v1:'+p.id)).not.toContain('"running"');
 expect(volatile.agents.needsYou).toBe(1);
});
