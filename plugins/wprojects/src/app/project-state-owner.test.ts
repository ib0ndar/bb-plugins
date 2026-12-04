// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {createProjectStateOwner} from './project-state-owner';
import {projectFacts} from './project-facts';
import type {ProjectState} from '../types';
const state=(projectId:string)=>({enabled:false,projectId,next:'enable'} as ProjectState);
const source=(read:()=>Promise<ProjectState|null>)=>({read,allow:()=>true,background:false});
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
afterEach(()=>{projectFacts.clear();vi.useRealTimers();});
it('admits a new follow-up when another event arrives after the queued read has started',async()=>{
 const owner=createProjectStateOwner(),answers:Array<(x:ProjectState)=>void>=[];
 const read=vi.fn(()=>new Promise<ProjectState>(resolve=>answers.push(resolve)));
 const release=owner.retain('one',source(read));
 owner.invalidate('one');await flush();answers[0]!(state('superseded'));await flush();
 expect(read).toHaveBeenCalledTimes(2);
 owner.invalidate('one');await flush();answers[1]!(state('also-superseded'));await flush();
 expect(read).toHaveBeenCalledTimes(3);
 expect(projectFacts.get('one').state).toBeNull();
 answers[2]!(state('fresh'));await flush();expect(projectFacts.get('one').state?.projectId).toBe('fresh');release();
});
it('cancels a queued follow-up on last release and fences a previous lifetime on remount',async()=>{
 const owner=createProjectStateOwner(),answers:Array<(x:ProjectState)=>void>=[];
 const read=vi.fn(()=>new Promise<ProjectState>(resolve=>answers.push(resolve)));
 const release=owner.retain('one',source(read));owner.invalidate('one');await flush();release();
 const releaseNew=owner.retain('one',source(read));
 answers[0]!(state('old-lifetime'));await flush();expect(read).toHaveBeenCalledTimes(2);expect(projectFacts.get('one').state).toBeNull();
 answers[1]!(state('new-lifetime'));await flush();expect(projectFacts.get('one').state?.projectId).toBe('new-lifetime');releaseNew();
});
it('isolates coordinators and retains the previous value on error, then recovers',async()=>{
 const owner=createProjectStateOwner();
 const read=vi.fn().mockResolvedValueOnce(state('A')).mockRejectedValueOnce(new Error('profiles.json: invalid')).mockResolvedValue(state('repaired'));
 const releaseA=owner.retain('one',source(read)),releaseB=owner.retain('two',source(async()=>state('B')));await flush();
 await owner.refresh('one');expect(projectFacts.get('one')).toMatchObject({status:'error',state:{projectId:'A'},error:'profiles.json: invalid'});
 expect(projectFacts.get('two')).toMatchObject({status:'ready',state:{projectId:'B'}});
 await owner.refresh('one');expect(projectFacts.get('one')).toMatchObject({status:'ready',state:{projectId:'repaired'}});expect(projectFacts.get('one').error).toBeUndefined();releaseA();releaseB();
});
it('cancels deferred initial work after last release without admitting a request',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn(async()=>state('never'));
 const release=owner.retain('one',{...source(read),background:true});release();await vi.advanceTimersByTimeAsync(2000);
 expect(read).not.toHaveBeenCalled();
});
it('releases a hidden Board reader without stopping the remaining live consumer or accepting hidden refresh',async()=>{
 const owner=createProjectStateOwner();let boardActive=true;
 const board=vi.fn(async()=>state('board')),sidebar=vi.fn(async()=>state('sidebar'));
 const releaseBoard=owner.retain('one',{...source(board),allow:()=>boardActive}),releaseSidebar=owner.retain('one',source(sidebar));await flush();
 boardActive=false;releaseBoard();await owner.refresh('one');expect(sidebar).toHaveBeenCalledTimes(1);expect(board).toHaveBeenCalledTimes(1);releaseSidebar();
});
it.each(['success','error'])('fences previous lifetime %s before a background remount reaches idle',async outcome=>{
 vi.useFakeTimers();const owner=createProjectStateOwner();
 let resolve!:(value:ProjectState)=>void,reject!:(error:Error)=>void;
 const old=vi.fn(()=>new Promise<ProjectState>((yes,no)=>{resolve=yes;reject=no;}));
 projectFacts.set('one',{status:'ready',state:state('cached')});
 const release=owner.retain('one',source(old));release();
 const retained=projectFacts.get('one');
 const fresh=vi.fn(async()=>state('fresh'));
 const releaseNew=owner.retain('one',{...source(fresh),background:true});
 if(outcome==='success')resolve(state('old-lifetime'));else reject(new Error('old error'));
 await flush();expect(fresh).not.toHaveBeenCalled();expect(projectFacts.get('one')).toBe(retained);
 await vi.advanceTimersByTimeAsync(2000);expect(projectFacts.get('one')).toMatchObject({status:'ready',state:{projectId:'fresh'}});releaseNew();
});
it('admits no recurring reads over multiple old polling periods',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn(async()=>state('same'));
 const release=owner.retain('one',source(read));await flush();
 const listener=vi.fn(),unsubscribe=projectFacts.subscribe(listener);
 try{await vi.advanceTimersByTimeAsync(90000);expect(read).toHaveBeenCalledTimes(1);expect(listener).not.toHaveBeenCalled();}
 finally{unsubscribe();release();}
});
it.each(['deadline','visibility'] as const)('publishes nothing for an identical %s recovery read with a pending boundary',async cause=>{
 vi.useFakeTimers();const owner=createProjectStateOwner();let finish!:(value:ProjectState)=>void;
 const initial={...state('one'),nextChangeInMs:100,nextChangeKey:'pending'};
 const read=vi.fn().mockResolvedValueOnce(initial).mockImplementationOnce(()=>new Promise<ProjectState>(resolve=>{finish=resolve;}));
 const release=owner.retain('one',source(read));await flush();
 const snapshot=projectFacts.get('one'),listener=vi.fn(),unsubscribe=projectFacts.subscribe(listener);
 try{
  if(cause==='deadline')await vi.advanceTimersByTimeAsync(100);
  else{
   Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));
   Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));await flush();
  }
  expect(read).toHaveBeenCalledTimes(2);expect(read).toHaveBeenLastCalledWith(true,cause==='deadline'?'explicit':'event',cause,{});
  expect(projectFacts.get('one')).toBe(snapshot);expect(listener).not.toHaveBeenCalled();
  finish({...initial,nextChangeInMs:50});await flush();
  expect(read).toHaveBeenCalledTimes(2);expect(projectFacts.get('one')).toBe(snapshot);expect(listener).not.toHaveBeenCalled();
 }finally{unsubscribe();release();}
});
it('keeps a queued visibility recovery quiet while preserving one fresh follow-up',async()=>{
 const owner=createProjectStateOwner();let finish!:(value:ProjectState)=>void;
 const read=vi.fn().mockResolvedValueOnce(state('one')).mockImplementationOnce(()=>new Promise<ProjectState>(resolve=>{finish=resolve;})).mockResolvedValue(state('one'));
 const release=owner.retain('one',source(read));await flush();
 const snapshot=projectFacts.get('one'),listener=vi.fn(),unsubscribe=projectFacts.subscribe(listener);
 try{
  owner.invalidate('one','event','visibility');await flush();
  owner.invalidate('one','event','visibility');await flush();
  expect(read).toHaveBeenCalledTimes(2);expect(listener).not.toHaveBeenCalled();expect(projectFacts.get('one')).toBe(snapshot);
  finish(state('superseded'));await flush();
  expect(read).toHaveBeenCalledTimes(3);expect(read).toHaveBeenLastCalledWith(true,'event','visibility',{});
  expect(projectFacts.get('one')).toBe(snapshot);expect(listener).not.toHaveBeenCalled();
 }finally{unsubscribe();release();}
});
it.each(['mount','event','mutation','retry','reconnect'] as const)('retains loading publication for %s reads',async cause=>{
 const owner=createProjectStateOwner();projectFacts.set('one',{status:'ready',state:state('one')});
 const read=vi.fn(async()=>state('one'));
 const release=owner.retain('one',source(read));
 try{
  expect(projectFacts.get('one').status).toBe('loading');await flush();
  if(cause==='mount')return;
  if(cause==='retry')void owner.refresh('one');
  else{owner.invalidate('one',cause==='mutation'?'mutation':'event',cause==='reconnect'?'reconnect':undefined);await Promise.resolve();}
  expect(projectFacts.get('one').status).toBe('loading');await flush();
  expect(projectFacts.get('one').status).toBe('ready');expect(read).toHaveBeenCalledTimes(2);
 }finally{release();}
});
it('consumes a deadline before refreshing even if successive facts keep its positive delay and wall clocks skew',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner();
 const read=vi.fn(async()=>({...state('one'),nextChangeInMs:100,nextChangeKey:'same'}));
 const release=owner.retain('one',source(read));await flush();vi.setSystemTime(-9e12);
 await vi.advanceTimersByTimeAsync(100);expect(read).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(90000);expect(read).toHaveBeenCalledTimes(2);release();
});
it.each([0,-1,NaN,Infinity])('rejects invalid deadline delay %s without spinning',async nextChangeInMs=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn(async()=>({...state('one'),nextChangeInMs,nextChangeKey:'invalid'}));
 const release=owner.retain('one',source(read));await flush();await vi.advanceTimersByTimeAsync(90000);expect(read).toHaveBeenCalledTimes(1);release();
});
it('does not automatically retry a deadline error, preserves facts and permits explicit Retry',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn().mockResolvedValueOnce({...state('one'),nextChangeKey:'once',nextChangeInMs:1}).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(state('recovered'));
 const release=owner.retain('one',source(read));await flush();await vi.advanceTimersByTimeAsync(90000);
 expect(read).toHaveBeenCalledTimes(2);expect(projectFacts.get('one')).toMatchObject({status:'error',state:{projectId:'one'}});
 await owner.refresh('one');expect(read).toHaveBeenCalledTimes(3);release();
});
it('replaces a deadline, clamps sub-ms delay and cancels on final release',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn().mockResolvedValueOnce({...state('one'),nextChangeKey:'old',nextChangeInMs:100}).mockResolvedValue({...state('one'),nextChangeKey:'new',nextChangeInMs:0.1});
 const release=owner.retain('one',source(read));await flush();await owner.refresh('one');
 await vi.advanceTimersByTimeAsync(0.5);expect(read).toHaveBeenCalledTimes(2);await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(3);
 release();await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(3);
});
it('defers hidden clock and missed-event recovery to one unconditional visibility read',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn(async()=>({...state('one'),nextChangeKey:'same',nextChangeInMs:100}));
 const release=owner.retain('one',source(read));await flush();Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
 await vi.advanceTimersByTimeAsync(500);owner.invalidate('one');await flush();expect(read).toHaveBeenCalledTimes(1);
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));await flush();expect(read).toHaveBeenCalledTimes(2);
 release();
});
it('chunks a long browser wait without reading before its monotonic due time',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=vi.fn(async()=>({...state('one'),nextChangeKey:'long',nextChangeInMs:2147483647+100}));
 const release=owner.retain('one',source(read));await flush();await vi.advanceTimersByTimeAsync(2147483647);expect(read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(100);expect(read).toHaveBeenCalledTimes(2);release();
});
it('settles the running read when last release cancels a queued follow-up',async()=>{
 const owner=createProjectStateOwner();let finish!:(value:ProjectState)=>void;
 projectFacts.set('one',{status:'ready',state:state('cached')});
 const read=vi.fn(()=>new Promise<ProjectState>(resolve=>{finish=resolve;}));
 const release=owner.retain('one',source(read));owner.invalidate('one');await flush();release();
 finish(state('settled'));await flush();expect(read).toHaveBeenCalledTimes(1);
 expect(projectFacts.get('one')).toMatchObject({status:'ready',state:{projectId:'settled'}});
});
it('allows late settlement after last release when no replacement lifetime exists',async()=>{
 const owner=createProjectStateOwner();let finish!:(value:ProjectState)=>void;
 const release=owner.retain('one',source(()=>new Promise<ProjectState>(resolve=>{finish=resolve;})));release();
 finish(state('settled'));await flush();expect(projectFacts.get('one')).toMatchObject({status:'ready',state:{projectId:'settled'}});
});

it.each([100,101])('arms the retained positive delay when response settlement is %s, at or past the server boundary',async settlement=>{
 vi.useFakeTimers();const owner=createProjectStateOwner();let finish!:(x:ProjectState)=>void;
 const read=vi.fn().mockImplementationOnce(()=>new Promise<ProjectState>(r=>{finish=r;})).mockResolvedValue({...state('one'),nextChangeKey:'same',nextChangeInMs:50});
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(settlement);
 finish({...state('one'),nextChangeKey:'same',nextChangeInMs:50});await flush();
 await vi.advanceTimersByTimeAsync(49);expect(read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(2);release();
});
it('keeps zero recurring builds for five projects in independent app contexts',async()=>{
 vi.useFakeTimers();const read=vi.fn(async()=>state('one'));
 const releases=[createProjectStateOwner(),createProjectStateOwner()].flatMap(owner=>Array.from({length:5},(_,i)=>[owner.retain(String(i),source(read)),owner.retain(String(i),source(read))]).flat());
 await flush();expect(read).toHaveBeenCalledTimes(10);await vi.advanceTimersByTimeAsync(120000);expect(read).toHaveBeenCalledTimes(10);releases.forEach(release=>release());
});
const heavy=(ms:number)=>vi.fn(()=>new Promise<ProjectState>(resolve=>setTimeout(()=>resolve(state('s')),ms)));
it('spaces event reads of a heavy project by the duty gap and collapses the events inside it into one trailing read',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(1000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(1);
 for(let i=0;i<5;i++)owner.invalidate('one');
 await vi.advanceTimersByTimeAsync(1999);expect(read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(2);expect(read).toHaveBeenCalledTimes(2);
 owner.invalidate('one');owner.invalidate('one');await vi.advanceTimersByTimeAsync(1000);
 await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(2000);expect(read).toHaveBeenCalledTimes(3);release();
});
it('never delays a fast read, a recovery, a replacement or an explicit refresh, and a fresh read supersedes a parked event read',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(1000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(1000);
 owner.invalidate('one');await vi.advanceTimersByTimeAsync(10);expect(read).toHaveBeenCalledTimes(1);
 owner.invalidate('one','event','visibility');await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(10000);expect(read).toHaveBeenCalledTimes(2);// the parked event read was covered by the visibility read
 owner.invalidate('one');owner.replace('one');await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(3);release();// (see the in-gap cases below)
 const quick=vi.fn(async()=>state('q')),releaseQuick=owner.retain('two',source(quick));await vi.advanceTimersByTimeAsync(1);
 owner.invalidate('two');await vi.advanceTimersByTimeAsync(1);expect(quick).toHaveBeenCalledTimes(2);releaseQuick();
});
it('caps the duty gap and cancels a parked event read on last release',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(60_000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(60_000);
 owner.invalidate('one');await vi.advanceTimersByTimeAsync(19_999);expect(read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(2);expect(read).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(60_000);owner.invalidate('one');await vi.advanceTimersByTimeAsync(1);release();
 await vi.advanceTimersByTimeAsync(60_000);expect(read).toHaveBeenCalledTimes(2);
});

it.each([
 ['replace after an event in the same tick',(o:ReturnType<typeof createProjectStateOwner>)=>{o.invalidate('one');o.replace('one');}],
 ['replace alone',(o:ReturnType<typeof createProjectStateOwner>)=>{o.replace('one');}],
 ['mutation after an event in the same tick',(o:ReturnType<typeof createProjectStateOwner>)=>{o.invalidate('one');o.invalidate('one','mutation');}],
 ['mutation before an event in the same tick',(o:ReturnType<typeof createProjectStateOwner>)=>{o.invalidate('one','mutation');o.invalidate('one');}],
])('reads at once inside the duty gap on %s',async(_name,act)=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(1000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(1);
 act(owner);await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(2);release();
});
it('a plain event inside the gap stays parked until the gap ends',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(1000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(1000);
 owner.invalidate('one');await vi.advanceTimersByTimeAsync(1500);expect(read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(600);expect(read).toHaveBeenCalledTimes(2);release();
});
it('an urgent signal does not leave the next plain event urgent, and a mutation keeps its caller label',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),callers:string[]=[];
 const read=vi.fn((_fresh:boolean,caller:string)=>{callers.push(caller);return new Promise<ProjectState>(resolve=>setTimeout(()=>resolve(state('s')),1000));});
 const release=owner.retain('one',{read:read as never,allow:()=>true,background:false});await vi.advanceTimersByTimeAsync(1000);
 owner.invalidate('one');owner.invalidate('one','mutation');await vi.advanceTimersByTimeAsync(1);expect(callers.at(-1)).toBe('mutation');
 await vi.advanceTimersByTimeAsync(1000);expect(read).toHaveBeenCalledTimes(2);
 owner.invalidate('one');await vi.advanceTimersByTimeAsync(1500);expect(read).toHaveBeenCalledTimes(2);// plain event parked again
 await vi.advanceTimersByTimeAsync(600);expect(read).toHaveBeenCalledTimes(3);release();
});
it('plain events in separate ticks inside the gap collapse into one trailing read',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(1000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(1000);
 for(let i=0;i<3;i++){owner.invalidate('one');await vi.advanceTimersByTimeAsync(100);}
 expect(read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(1800);expect(read).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(10_000);expect(read).toHaveBeenCalledTimes(2);release();
});
it('leaves no timer after the last release with an event read parked in the gap',async()=>{
 vi.useFakeTimers();const owner=createProjectStateOwner(),read=heavy(1000);
 const release=owner.retain('one',source(read));await vi.advanceTimersByTimeAsync(1000);
 owner.invalidate('one');await vi.advanceTimersByTimeAsync(10);expect(vi.getTimerCount()).toBeGreaterThan(0);
 release();expect(vi.getTimerCount()).toBe(0);
});
