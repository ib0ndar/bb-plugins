import {describe,it,expect,vi} from 'vitest';
import {readTasksBoard,compactTasksBoard} from './tasks-board-read';
import type {ServerAdapter,ThreadInfo,ProjectConfig} from '../types';
const thread=(id:string,parentThreadId:string|null,status='idle')=>({id,parentThreadId,status,title:id,projectId:'p',archivedAt:null}) as ThreadInfo;
const plan=(id:string,ownAttention='none',items:unknown[]=[])=>({threadId:id,revision:1,current:{sourceSeq:1,updatedAt:1,items},previousPlans:[],historyTruncated:false,ownAttention,attentionInteractionIds:[],unboundInteractionIds:[]});
function fixture(){
 const threads=[thread('root','coord'),thread('helper','root')];const plans:Record<string,unknown>={root:plan('root'),helper:plan('helper')};const marks:Record<string,{resolved?:boolean}>={};
 const a={getThread:vi.fn(async(id:string)=>threads.find(t=>t.id===id)??null),listChildren:vi.fn(async(id:string)=>id==='coord'?threads:threads.filter(t=>t.parentThreadId===id)),metadataBatch:vi.fn(async(ids:string[])=>Object.fromEntries(ids.map(id=>[id,marks[id]??{}]))),getMetadata:vi.fn(async(id:string)=>marks[id]??{}),readThreadPlans:vi.fn(async(ids:string[])=>({plans:Object.fromEntries(ids.map(id=>[id,plans[id]])),errors:{}}))} as unknown as ServerAdapter;
 return {a,threads,plans,marks,config:{coordinatorThreadId:'coord',projectId:'p'} as ProjectConfig};
}
describe('Tasks board reads use the UI row projection',()=>{
 it.each([['none','idle','idle'],['failed','idle','failed'],['needs_input','idle','needsYou'],['none','active','working'],['none','pending','waiting']] as const)('projects %s / %s as %s',async(attention,status,group)=>{
  const f=fixture();f.plans.root=plan('root',attention);f.threads[0]!.status=status;
  const r=await readTasksBoard(f.a,f.config,{threadId:'root'});
  expect(r).toMatchObject({status:'available',counts:null,rows:[{threadId:'root',rowThreadId:'root',group}]});
 });
 it('rolls a running helper up over an idle root and maps helper reports to that same row',async()=>{
  const f=fixture();f.threads[1]!.status='active';const r=await readTasksBoard(f.a,f.config,{threadId:'helper'});
  expect(r.rows?.[0]).toMatchObject({threadId:'helper',rowThreadId:'root',group:'working',ownAttention:'none'});
  expect(f.a.readThreadPlans).toHaveBeenCalledWith(['root','helper']);
 });
 it('keeps failure history under Resolved and helper failure does not fail the root',async()=>{
  const f=fixture();f.plans.helper=plan('helper','failed');
  expect((await readTasksBoard(f.a,f.config,{threadId:'root'})).rows?.[0]?.group).toBe('idle');
  f.plans.root=plan('root','failed');f.marks.root={resolved:true};
  expect((await readTasksBoard(f.a,f.config,{threadId:'root'})).rows?.[0]?.group).toBe('resolved');
 });
 it('rolls helper native input up, and ignores stale unfinished steps on an idle root',async()=>{
  const f=fixture();f.plans.helper=plan('helper','needs_input');
  expect((await readTasksBoard(f.a,f.config,{threadId:'root'})).rows?.[0]).toMatchObject({group:'needsYou',signalThreadId:'helper'});
  f.plans.helper=plan('helper');f.plans.root={...plan('root','none',[{id:'s',text:'Saved work',status:'in_progress',interactionIds:[]}]),current:{sourceSeq:1,updatedAt:1,staleSince:2,items:[{id:'s',text:'Saved work',status:'in_progress',interactionIds:[]}]}};
  expect((await readTasksBoard(f.a,f.config,{threadId:'root'})).rows?.[0]?.group).toBe('idle');
 });
 it('withholds a group and counts on missing or malformed required plan inputs',async()=>{
  const f=fixture();delete f.plans.helper;
  expect(await readTasksBoard(f.a,f.config,{})).toMatchObject({status:'partial',counts:null,rows:[{group:null}]});
  f.plans.helper={...plan('helper'),revision:-1};
  expect((await readTasksBoard(f.a,f.config,{})).rows?.[0]?.group).toBeNull();
 });
 it('does not turn unavailable metadata into open or missing capability into Idle',async()=>{
  const f=fixture();vi.mocked(f.a.metadataBatch).mockRejectedValue(new Error('gone'));vi.mocked(f.a.getMetadata).mockRejectedValue(new Error('gone'));
  expect(await readTasksBoard(f.a,f.config,{})).toMatchObject({status:'partial',counts:null});
  delete f.a.readThreadPlans;
  expect(await readTasksBoard(f.a,f.config,{})).toMatchObject({status:'unavailable',counts:null});
 });
 it('reads every thread plan in one adapter call; the adapter reads each thread itself',async()=>{
  const f=fixture();for(let i=0;i<43;i++){const id='batch'+i;f.threads.push(thread(id,'coord'));f.plans[id]=plan(id);}
  expect(await readTasksBoard(f.a,f.config,{})).toMatchObject({status:'available',total:44,counts:{idle:44}});
  expect(f.a.readThreadPlans).toHaveBeenCalledTimes(1);expect(vi.mocked(f.a.readThreadPlans!).mock.calls[0]![0]).toHaveLength(45);
 });
 it('pages all root groups with complete aggregate counts, without helpers counted as rows',async()=>{
  const f=fixture();for(let i=0;i<23;i++){const id='other'+i;f.threads.push(thread(id,'coord'));f.plans[id]=plan(id);}
  const one=await readTasksBoard(f.a,f.config,{}),two=await readTasksBoard(f.a,f.config,{cursor:'20'});
  expect(one).toMatchObject({status:'available',total:24,cursor:'20',counts:{idle:24}});expect(one.rows).toHaveLength(20);expect(two.rows).toHaveLength(4);
 });
});

it('shares one listing pass across terminal-helper signal reads',async()=>{
 const f=fixture();let inside=false;const reads:boolean[]=[];
 f.threads.push(thread('second','root'));f.plans.second=plan('second');
 f.a.listingPass=vi.fn(async job=>{inside=true;try{return await job();}finally{inside=false;}});
 const outcome=(id:string)=>({outcomeId:'o-'+id,threadId:id,kind:'result' as const,summary:'Delivered',createdAt:1});
 f.a.workOutcomes={latestWorkOutcome:async(_p,id)=>({latestWorkTurn:'t',running:false,state:'outcome',outcome:outcome(id)}),hasAnyOutcome:async()=>true,readOutcome:async(_p,id)=>outcome(id.slice(2)),latestTerminal:async()=>undefined};
 f.a.kvGet=vi.fn(async()=>undefined) as typeof f.a.kvGet;
 f.a.idleSignals=vi.fn(async()=>{reads.push(inside);return {pending:false,busy:false,queuedWork:'none' as const};});
 expect((await readTasksBoard(f.a,f.config,{})).status).toBe('available');
 expect(reads).toEqual([true,true]);
 expect(f.a.listingPass).toHaveBeenCalledTimes(1);
});

// Protect the board summary against raw-plan counting, invented roles and missing-coverage zeros.
describe('board summary display facts',()=>{
 it('uses the UI presentation list for progress, including closed failed history and one helper reference',async()=>{
  const f=fixture();f.threads[0]!.title='A real title';
  f.plans.root=plan('root','none',[{id:'s1',text:'Finished',status:'completed',interactionIds:[]},{id:'s2',text:'Failed',status:'failed',interactionIds:[]}]);
  f.plans.helper=plan('helper','none',[{id:'a',text:'One',status:'completed',interactionIds:[]},{id:'b',text:'Two',status:'completed',interactionIds:[]}]);
  f.marks.root={resolved:true,role:'builder'} as typeof f.marks[string];
  const r=await readTasksBoard(f.a,f.config,{});
  expect(r.rows?.[0]).toMatchObject({title:'A real title',role:'builder',progress:{done:2,total:3},group:'resolved'});
 });
 it('omits progress for skipped-only closed rows exactly as the UI does',async()=>{
  const f=fixture();
  f.plans.root=plan('root','none',[{id:'left',text:'Left unfinished',status:'pending',interactionIds:[]}]);
  f.marks.root={resolved:true};
  const r=await readTasksBoard(f.a,f.config,{});
  expect(r.rows?.[0]).toMatchObject({progress:null,group:'resolved'});
  expect(compactTasksBoard(r).rows?.[0]?.[4]).toBeNull();
 });
 it('excludes skipped root items and helper refs from mixed report progress',async()=>{
  const f=fixture();
  f.plans.root=plan('root','none',[
   {id:'done',text:'Done',status:'completed',interactionIds:[]},
   {id:'skip',text:'Abandoned',status:'pending',interactionIds:[]},
   {id:'failed',text:'Failure',status:'failed',interactionIds:[]},
  ]);
  f.marks.root={resolved:true};
  const r=await readTasksBoard(f.a,f.config,{});
  expect(r.rows?.[0]?.progress).toEqual({done:1,total:2});
  expect(compactTasksBoard(r).rows?.[0]?.[4]).toBe('1/2');
 });
 it('withholds progress with incomplete member coverage and does not invent a role',async()=>{
  const f=fixture();delete f.plans.helper;
  const r=await readTasksBoard(f.a,f.config,{});
  expect(r.rows?.[0]).toMatchObject({title:'root',role:null,progress:null,group:null});
 });
});

it('compacts available and partial pages without inventing counts or discarding pagination',async()=>{
 const f=fixture();for(let i=0;i<20;i++){const id='page'+i;f.threads.push(thread(id,'coord'));f.plans[id]=plan(id);}
 const full=await readTasksBoard(f.a,f.config,{});
 const compact=compactTasksBoard(full);
 expect(compact).toMatchObject({status:'available',counts:{idle:21},columns:['id','title','group','role','progress'],total:21,cursor:'20'});
 expect(compact.rows?.[0]).toEqual(['root','root','Idle',null,'0/1']);
 const last=compactTasksBoard(await readTasksBoard(f.a,f.config,{cursor:compact.cursor}));
 expect(last.rows).toHaveLength(1);expect(last).not.toHaveProperty('cursor');
 delete f.plans.helper;
 expect(compactTasksBoard(await readTasksBoard(f.a,f.config,{}))).toMatchObject({status:'partial',counts:null,rows:expect.arrayContaining([['root','root',null,null,null]])});
 delete f.a.readThreadPlans;
 expect(compactTasksBoard(await readTasksBoard(f.a,f.config,{}))).toMatchObject({status:'unavailable',counts:null,reason:'canonical-plan-read-unavailable'});
});

it('archived helper terminal failure still changes the shared UI progress',async()=>{
 const f=fixture();f.threads[1]!.archivedAt=1;
 const {boardEntries}=await import('../tasks-board');
 const {rowProgress}=await import('../app/thread-row-model');
 const threads=f.threads.map(t=>({...t,parentId:t.parentThreadId,title:t.id}));
 const plans={plans:f.plans as Record<string,import('../app/thread-plans').ThreadPlanView>,errors:{}};
 const known=boardEntries('coord',threads,plans,{}, {helper:'failure'})[0]!;
 const omitted=boardEntries('coord',threads,plans,{})[0]!;
 expect(known.group).toBe(omitted.group);
 expect(rowProgress(known.steps)).toMatchObject({done:0,total:1});
 expect(rowProgress(omitted.steps)).toMatchObject({done:1,total:1});
});
it('archived roots still require canonical plans for attention and progress',async()=>{
 const f=fixture();f.threads[0]!.archivedAt=1;f.plans.root=plan('root','needs_input');
 expect((await readTasksBoard(f.a,f.config,{})).rows?.[0]?.group).toBe('needsYou');
 delete f.plans.root;
 expect(await readTasksBoard(f.a,f.config,{})).toMatchObject({status:'partial',counts:null,rows:[{group:null}]});
});

it('names all indexed board members, including archived deep helpers, without changing the projection',async()=>{
 const f=fixture();f.threads[1]!.archivedAt=1;
 f.threads.push(thread('deep','helper'));f.plans.deep=plan('deep','failed');f.marks.deep={resolved:true};
 f.a.readBoardThreads=vi.fn(async()=>f.threads);
 const expected=await readTasksBoard(f.a,f.config,{});
 vi.mocked(f.a.readBoardThreads).mockClear();
 f.a.rowPass=vi.fn(async(_project,ids,job)=>{
  expect(ids).toEqual(['coord','root','helper','deep']);return job();
 });
 const actual=await readTasksBoard(f.a,f.config,{});
 expect({...actual,observedAt:0}).toEqual({...expected,observedAt:0});
 expect(f.a.readBoardThreads).toHaveBeenCalledTimes(2);
 expect(f.a.rowPass).toHaveBeenCalledTimes(1);
});

it('uses host-healed raw member status after the named pass, rather than the pre-pass DTO',async()=>{
 const f=fixture();f.a.readBoardThreads=vi.fn(async()=>f.threads.map(t=>({...t})));
 f.a.rowPass=vi.fn(async(_project,_ids,job)=>{f.threads[1]!.status='active';return job();});
 expect((await readTasksBoard(f.a,f.config,{})).rows?.[0]?.group).toBe('working');
});

it.each(['members','rows sync','rows async'] as const)('propagates failed named board reads: %s',async failure=>{
 const f=fixture(),error=new Error('named read failed');
 f.a.rowPass=vi.fn(async(_project,_ids,job)=>job());
 if(failure==='members')f.a.readBoardThreads=vi.fn(async()=>{throw error;});
 else if(failure==='rows sync')f.a.rowPass=vi.fn(()=>{throw error;});
 else f.a.rowPass=vi.fn(async()=>{throw error;});
 await expect(readTasksBoard(f.a,f.config,{})).rejects.toBe(error);
 expect(f.a.readThreadPlans).not.toHaveBeenCalled();
});

it('preserves rows and leaves a thread whose plan read failed ungrouped',async()=>{
 const f=fixture();f.threads.splice(0);for(let i=0;i<41;i++){const id='p'+i;f.threads.push(thread(id,'coord'));f.plans[id]=plan(id);}
 vi.mocked(f.a.readThreadPlans!).mockImplementation(async ids=>({plans:Object.fromEntries(ids.filter(id=>id!=='p40').map(id=>[id,f.plans[id]])),errors:{p40:'plan-unavailable'}}));
 const one=await readTasksBoard(f.a,f.config,{});expect(one.status).toBe('partial');
 expect(one.rows?.map(r=>r.rowThreadId)).toEqual(f.threads.slice(0,20).map(t=>t.id));
 const page=await readTasksBoard(f.a,f.config,{cursor:'40'});
 expect(page.rows).toMatchObject([{rowThreadId:'p40',group:null}]);
});

it('the server board read gives the client group for the same background facts',async()=>{
 const {boardEntries}=await import('../tasks-board');
 const now=Date.now();
 const cases=[{commands:1,agents:0,since:now-60_000},{commands:0,agents:2,since:now-60_000},{commands:1,agents:0,since:now-31*60_000}] as const;
 for(const background of cases)for(const member of ['root','helper'] as const){
  const f=fixture();for(const t of f.threads)t.updatedAt=background.since;
  const signals=vi.fn(async(ids:string[])=>Object.fromEntries(ids.map(id=>[id,{pending:false,busy:true,...(id===member?{background}:{})}])));
  (f.a as ServerAdapter).statusSignalsMany=signals;
  const server=await readTasksBoard(f.a,f.config,{});
  expect(signals).toHaveBeenCalledWith(['root','helper']);
  const client=boardEntries('coord',f.threads.map(t=>({id:t.id,parentId:t.parentThreadId,title:t.id,status:t.status,updatedAt:background.since,backgroundCommands:t.id===member?background.commands:0,backgroundAgents:t.id===member?background.agents:0,backgroundActivityAt:background.since})),{plans:f.plans as any,errors:{}},{});
  expect(server.rows?.[0]?.group).toBe(client[0]!.group);
  expect(server.counts?.working).toBe(background.since>now-30*60_000?1:0);
 }
});

it('a failed signal read keeps the board read available without background grouping',async()=>{
 const f=fixture(),now=Date.now();for(const t of f.threads)t.updatedAt=now;
 (f.a as ServerAdapter).statusSignalsMany=async()=>{throw Error('signals failed');};
 const page=await readTasksBoard(f.a,f.config,{});
 expect(page.status).toBe('available');expect(page.rows?.[0]?.group).toBe('idle');
});

it('the row revision moves when background work changes the group',async()=>{
 const f=fixture(),now=Date.now();for(const t of f.threads)t.updatedAt=now;
 const before=(await readTasksBoard(f.a,f.config,{})).rows![0]!;
 (f.a as ServerAdapter).statusSignalsMany=async ids=>Object.fromEntries(ids.map(id=>[id,{pending:false,busy:true,...(id==='helper'?{background:{commands:1,agents:0,since:now}}:{})}]));
 const after=(await readTasksBoard(f.a,f.config,{})).rows![0]!;
 expect([before.group,after.group]).toEqual(['idle','working']);
 expect(after.revision).not.toBe(before.revision);
});
