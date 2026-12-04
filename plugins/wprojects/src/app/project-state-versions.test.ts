// @vitest-environment jsdom
// Client merge, unchanged answers and the rollback rule (versioned-project-state 2.1–2.2).
import {afterEach,expect,it,vi} from 'vitest';
import {createProjectStateOwner} from './project-state-owner';
import {mergeAnswer,projectFacts} from './project-facts';
import {stateAnswer} from '../server/state-versions';
import type {EnabledProjectState,KnownSections,OutcomeView,ProjectState,ProjectStateAnswer} from '../types';

const flush=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
afterEach(()=>{projectFacts.clear();vi.useRealTimers();});
const outcome=(taskStatus:OutcomeView['taskStatus'],since=1)=>({since,taskStatus,taskManaged:true}) as OutcomeView;
const build=(extra:Record<string,unknown>={})=>({enabled:true,projectId:'p',next:null,coordinatorThreadId:'c',paused:false,spawnsUsed:0,brainPath:'/b',claudeAcceptEditsInPlay:false,
 waiting:{revision:'w',attention:[],ready:[]},outcomes:{live:outcome('working'),old:outcome('done')},nextChangeInMs:500,nextChangeKey:'k',...extra}) as unknown as EnabledProjectState;
/** A current server: each read answers from a fresh build, through a structured clone as over RPC. */
function server(initial:EnabledProjectState){
 let current=initial;const sent:Array<KnownSections|undefined>=[];
 const read=vi.fn(async(_fresh:boolean,_caller:unknown,_recovery?:unknown,known?:KnownSections)=>{sent.push(known);return structuredClone(stateAnswer({...current},known).answer) as ProjectStateAnswer;});
 return {read,sent,set(next:EnabledProjectState){current=next;},source:{read,allow:()=>true,background:false}};
}
const facts=(state:ProjectState|null)=>{if(!state)return state;const {nextChangeInMs:_d,nextChangeKey:_k,...rest}=state;return rest;};
const full=(state:EnabledProjectState)=>facts(stateAnswer({...state},undefined).answer as ProjectState);

it('sends {} first, then the held versions; an unchanged answer keeps the same state object and publishes nothing',async()=>{
 const owner=createProjectStateOwner(),s=server(build());
 const release=owner.retain('p',s.source);await flush();
 const first=projectFacts.get('p');
 expect(s.sent).toEqual([{}]);
 expect(first.state).toEqual(full(build()));
 const listener=vi.fn(),unsubscribe=projectFacts.subscribe(listener);
 try{
  owner.invalidate('p','event','visibility');await flush();
  expect(s.sent[1]).toEqual((first.state as EnabledProjectState).sectionVersions);
  expect(projectFacts.get('p')).toBe(first);expect(listener).not.toHaveBeenCalled();
  // A pending (event) read shows loading, then returns to the very same state object.
  owner.invalidate('p');await flush();
  expect(projectFacts.get('p').state).toBe(first.state);
 }finally{unsubscribe();release();}
});

it('merges a delta into what a full read at the same instant shows, settled moves included',async()=>{
 const owner=createProjectStateOwner(),s=server(build());
 const release=owner.retain('p',s.source);await flush();
 const steps=[
  build({outcomes:{live:outcome('needs-you'),old:outcome('done')}}),
  build({outcomes:{live:outcome('done'),old:outcome('done')}}),
  build({outcomes:{live:outcome('working'),old:outcome('done'),fresh:outcome('working',2)},paused:true}),
  build({outcomes:{old:outcome('done')},waiting:{revision:'x',attention:['a'],ready:[]}}),
 ];
 try{
  for(const next of steps){
   s.set(next);owner.invalidate('p','event','visibility');await flush();
   const answered=s.read.mock.results.at(-1)!.value as Promise<ProjectStateAnswer>;
   expect(await answered).toHaveProperty('delta',true);
   expect(projectFacts.get('p').state).toEqual(full(next));
  }
  expect(s.sent.slice(1).map(known=>Object.keys(known??{}).length)).toEqual(steps.map(()=>7));
 }finally{release();}
});

it('drops held versions on an answer that does not fit and reads once with {}',async()=>{
 const owner=createProjectStateOwner(),s=server(build());
 const release=owner.retain('p',s.source);await flush();
 const held=projectFacts.get('p').state as EnabledProjectState;
 // A delta built against other versions than the held ones (for example after a lost answer).
 // A delta that names only the summary while its outcome version differs from the held one (for example after a lost answer).
 const moved=build({paused:true,outcomes:{live:outcome('done'),old:outcome('done')}}),movedVersions=stateAnswer(moved,undefined).answer as EnabledProjectState;
 s.read.mockImplementationOnce(async(_f,_c,_r,known)=>{s.sent.push(known);return structuredClone(stateAnswer(moved,{...movedVersions.sectionVersions,summary:'other'}).answer) as ProjectStateAnswer;});
 s.set(moved);
 try{
  owner.invalidate('p','event','visibility');await flush();
  expect(s.read).toHaveBeenCalledTimes(3);
  expect(s.sent.slice(1)).toEqual([held.sectionVersions,{}]);
  expect(projectFacts.get('p').state).toEqual(full(moved));
 }finally{release();}
});

it('keeps known facts and versions through an error and Retry',async()=>{
 const owner=createProjectStateOwner(),s=server(build());
 const release=owner.retain('p',s.source);await flush();
 const held=projectFacts.get('p').state as EnabledProjectState;
 s.read.mockRejectedValueOnce(new Error('offline'));
 try{
  await owner.refresh('p');
  expect(projectFacts.get('p')).toMatchObject({status:'error',readError:'offline'});
  expect(projectFacts.get('p').state).toBe(held);
  await owner.refresh('p');
  expect(s.sent.at(-1)).toEqual(held.sectionVersions);
  expect(projectFacts.get('p')).toMatchObject({status:'ready'});expect(projectFacts.get('p').state).toBe(held);
 }finally{release();}
});

it('repeats a read once without versions when an older strict server rejects them, then sends none until reload',async()=>{
 const owner=createProjectStateOwner(),legacy=build();
 const reject=Object.assign(new Error('Invalid input'),{code:'invalid_input',issues:[{code:'unrecognized_keys',keys:['known'],path:[]}]});
 const sent:unknown[]=[];
 const read=vi.fn(async(_f:boolean,_c:unknown,_r?:unknown,known?:KnownSections)=>{sent.push(known);if(known)throw reject;return structuredClone(legacy) as ProjectState;});
 const release=owner.retain('p',{read,allow:()=>true,background:false});await flush();
 try{
  expect(sent).toEqual([{},undefined]);
  expect(projectFacts.get('p')).toMatchObject({status:'ready',state:facts(legacy)});
  owner.invalidate('p','event','visibility');await flush();
  expect(sent).toEqual([{},undefined,undefined]);
  expect(read).toHaveBeenCalledTimes(3);
 }finally{release();}
});

it('does not take an unrelated invalid input for a rollback',async()=>{
 const owner=createProjectStateOwner();
 const reject=Object.assign(new Error('Invalid input'),{code:'invalid_input',issues:[{code:'invalid_type',path:['threadId']}]});
 const read=vi.fn(async()=>{throw reject;});
 const release=owner.retain('p',{read,allow:()=>true,background:false});await flush();
 try{expect(read).toHaveBeenCalledTimes(1);expect(projectFacts.get('p').status).toBe('error');}finally{release();}
});

it('merges pure: unchanged needs the held version, a delta needs matching versions for every section it omits',()=>{
 const a=stateAnswer(build(),{}).answer,merged=mergeAnswer(undefined,a)!;
 expect(merged.state).toEqual(full(build()));
 const v=(merged.state as EnabledProjectState).sectionVersions!;
 expect(mergeAnswer(undefined,stateAnswer(build(),v).answer)).toBeUndefined();
 expect(mergeAnswer(merged.held,stateAnswer(build(),v).answer)!.state).toBe(merged.state);
 expect(mergeAnswer(undefined,stateAnswer(build({paused:true}),{...v,summary:'x'}).answer)).toBeUndefined();
 const bogus={...stateAnswer(build({paused:true}),{...v,summary:'x'}).answer,waiting:{revision:'z',attention:[],ready:[]}} as ProjectStateAnswer;
 expect(mergeAnswer(merged.held,bogus)).toBeUndefined();// a field of a section the delta does not name
});

it('takes a delta naming a section outside the closed list for a misfit',()=>{
 const merged=mergeAnswer(undefined,stateAnswer(build(),{}).answer)!,v=(merged.state as EnabledProjectState).sectionVersions!;
 const extra={...stateAnswer(build({paused:true}),v).answer,changed:['summary','extra']} as unknown as ProjectStateAnswer;
 expect(mergeAnswer(merged.held,extra)).toBeUndefined();
});

it('reads once with {} after an answer the host could not validate, and leaves a repeat failure to Retry',async()=>{
 const owner=createProjectStateOwner(),s=server(build());
 const release=owner.retain('p',s.source);await flush();
 const held=projectFacts.get('p').state as EnabledProjectState;
 const bad=()=>Object.assign(new Error('Invalid output'),{code:'invalid_output'});
 try{
  s.read.mockImplementationOnce(async(_f,_c,_r,known)=>{s.sent.push(known);throw bad();});
  s.set(build({paused:true}));owner.invalidate('p','event','visibility');await flush();
  expect(s.sent.slice(1)).toEqual([held.sectionVersions,{}]);
  expect(projectFacts.get('p')).toMatchObject({status:'ready',state:full(build({paused:true}))});
  // Both the versioned read and its single {} repeat fail: an ordinary error, then Retry reads with {}.
  s.read.mockImplementationOnce(async(_f,_c,_r,known)=>{s.sent.push(known);throw bad();}).mockImplementationOnce(async(_f,_c,_r,known)=>{s.sent.push(known);throw bad();});
  const before=s.sent.length;
  await owner.refresh('p');
  expect(s.sent.length-before).toBe(2);
  expect(projectFacts.get('p')).toMatchObject({status:'error',readError:'Invalid output'});
  await owner.refresh('p');
  expect(s.sent.at(-1)).toEqual({});
  expect(projectFacts.get('p')).toMatchObject({status:'ready',state:full(build({paused:true}))});
 }finally{release();}
});
