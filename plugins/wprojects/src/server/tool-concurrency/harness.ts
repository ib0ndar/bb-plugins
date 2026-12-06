import * as adapterRuntime from '../../bb-adapter-server';
import * as deadline from '../tool-deadline';
import {AsyncLocalStorage} from 'node:async_hooks';
import {vi} from 'vitest';
import {admissionFixture} from '../admission-simulation-fixture';
import {beginToolCommit,toolStage,withoutToolBudget,type ToolTiming} from '../tool-deadline';
import {operationLabel} from '../operation-scheduler';
import {activeCommit,assertHostIo} from '../commit-context';
import {registeredToolDriver} from './registered-tools';
import {KV_KEYS,TOOL_NAMES,type ThreadMetadata,type ServerAdapter,type ThreadInfo,type ThreadRow} from '../../types';
import {ThreadIndex} from '../thread-index';
import {SettledReads} from '../settled-reads';
import {OUTCOME_PREFIXES as P,outcomeKey} from '../outcomes';
import {authorityFence,type Fence} from '../authority-fence';
import {config,stats} from './config';
import {installVirtualClock,createLatencyTape,type VirtualClock} from './virtual-runtime';

export interface Call {id:number;tool:string;section?:string;hostReads?:Record<string,number>;outcomeReplays?:number;stampReads?:number;stampWrites?:number;helperCosts?:Record<string,{calls:number;ms:number}>;namedRowChunks?:number[];namedRowIds?:string[];boardGraphReads?:number;globalQueueReads?:number;globalQueueBytes?:number;observation?:boolean;settled?:number;at:number;end?:number;commit?:number;receipt?:number;error?:string;ownersAtArrival?:{jobId:number;label:string}[];ownersDuring?:{jobId:number;label:string}[];timings:ToolTiming[];}
const context=new AsyncLocalStorage<{id:number;stage?:string;helperPort?:string}>();
export type AdapterPorts=Pick<ServerAdapter,'prepareHostWrite'|'getThread'|'getMetadata'|'metadataBatch'|'listChildren'|'listChildFacts'|'listingPass'|'outsideListingPass'>;
const indexRow=({model:_m,effort:_e,permissionMode:_p,serviceTier:_s,turn:_t,...row}:ThreadInfo):ThreadRow=>({pinned:false,...row});
/** Lab-confirmed row clock: queue acceptance/cancel alone is not a turn transition. */
export function touchRow(row: ThreadInfo, event: 'start'|'complete'|'interrupt'|'dequeue'|'enqueue'|'cancel', at: number) {
 if(event!=='enqueue'&&event!=='cancel')row.updatedAt=Math.max(at,(row.updatedAt??0)+1);
}
export interface SimulationOptions {
 /** 'new' (A1r): a listing pass lists the project once ('pages') for its children and idle signals, a row pass reads its
  * named rows once ('read'), and the Tasks board reads plans ('read') over the indexed graph. 'old' prices every idle
  * signal one 'read' and has no pass, board or completed-turn ports (the R3/R4 receipts). */
 pricing?:'old'|'new';
 /** Separate workload; never changes the frozen default arrivals. */
 supplementary?:boolean;
 dailyScale?:boolean;
 /** Full workspace rows, 1 KiB text each; unrelated to the helper ID set. */
 globalQueueRows?:number;
 adapterExtension?:(ports:{clock:VirtualClock;seed:number;adapter:ServerAdapter;rows:Map<string,ThreadInfo>;metadata:Map<string,Record<string,unknown>>})=>Promise<{ports:Partial<AdapterPorts>;dispose?:()=>Promise<void>}>;
}
export async function simulate(options:SimulationOptions={}) {
 const clock=installVirtualClock(),sleep=clock.sleep;
 // Supplementary diagnostics retain completed stage durations even after the
 // unchanged tool deadline censors its response. No runtime budget is changed.
 const diagnosticSamples:Record<string,number[]>={},diagnosticCalls:{id:number;stage:string;ms:number}[]=[],pendingStages=new Set<Promise<unknown>>();
 const loadedJournal=new AsyncLocalStorage<boolean>();
 const displayObservations=new AsyncLocalStorage<Map<string,{rowAt:number;read:Promise<Pick<import('../outcomes').OutcomeHostState,'latestWork'>>}>>();
 const observations=new AsyncLocalStorage<Map<string,Promise<unknown>>>();
 let restoreInvoke=()=>{};
 const originalStage=deadline.toolStage;
 const stageSpy=options.dailyScale?vi.spyOn(deadline,'toolStage').mockImplementation((stage,run)=>{
  const at=performance.now(),job=context.run({...context.getStore()!,stage},()=>originalStage(stage,run));
  if(!stage.startsWith('tasksBoard.')&&stage!=='rows.read')return job;
  const id=context.getStore()?.id??0;
  const observed=job.finally(()=>{const ms=performance.now()-at;(diagnosticSamples[stage]??=[]).push(ms);diagnosticCalls.push({id,stage,ms});pendingStages.delete(observed);});
  pendingStages.add(observed);return observed;
 }):undefined;
 let fixture:Awaited<ReturnType<typeof admissionFixture>>|undefined;
 let extension:Awaited<ReturnType<NonNullable<SimulationOptions['adapterExtension']>>>|undefined;
 try {
 const f=fixture=await admissionFixture(true);let start=Date.now();
 vi.spyOn(f.p.maintenance,'scope').mockImplementation(run=>withoutToolBudget(run));
 f.rows.clear();f.rows.set('c',{...f.row('c',null),pinned:false});
 for(let i=0;i<20;i++){f.rows.set(`d${i}`,{...f.row(`d${i}`,'c'),pinned:false});for(let h=0;h<2;h++)f.rows.set(`h${i}-${h}`,f.row(`h${i}-${h}`,`d${i}`));}
 // Separate daily-scale population: 178 roots + 415 helpers = 593 descendants.
 if(options.dailyScale){
  f.rows.clear();f.rows.set('c',{...f.row('c',null),pinned:false});
  for(let i=0;i<178;i++)f.rows.set(`d${i}`,f.row(`d${i}`,'c'));
  for(let i=0;i<415;i++)f.rows.set(`h${i}`,{...f.row(`h${i}`,`d${i%178}`),status:i<407?'idle':'active',archivedAt:i<328?1:null});
  // Real native rows have a row clock; keep it explicit rather than inventing one in the display adapter.
  for(const row of f.rows.values())row.updatedAt=100;
  // Old helpers have terminal work but no S-1 row stamp.
  vi.mocked(f.a.outcomeHost).mockImplementation(async()=>({seq:100,latestWork:{id:'old-work',kind:'work',seq:100,running:false,endedAt:1}}));
 }
 vi.mocked(f.a.getMetadata).mockImplementation(async id=>({projectChild:id!=='c',coordinatorThreadId:'c',...(id.startsWith('h')?{directionThreadId:f.rows.get(id)?.parentThreadId??undefined,parentRole:'direction'}:{}),...f.metadata.get(id)}));
 vi.mocked(f.a.listChildren).mockImplementation(async id=>[...f.rows.values()].filter(t=>t.parentThreadId===id));
 f.a.metadataBatch=async ids=>Object.fromEntries(await Promise.all(ids.map(async id=>[id,await f.a.getMetadata(id)])));
 f.a.rootThread=async id=>({...f.rows.get(id)!,updatedAt:0,pinned:false,archivedAt:null});
 f.a.forwardToChild=async()=>({delivery:'sent'});
 f.a.idleSignals=async id=>({pending:false,busy:false,queuedWork:'none',...(id.startsWith('h')?{background:{commands:1,agents:0,since:start-600_000}}:{})});
 if(options.supplementary){
  for(const row of f.rows.values()){row.createdAt=2;row.updatedAt=100;}
  f.kv.set(KV_KEYS.directionCutover,{at:1});
  vi.mocked(f.a.outcomeHost).mockImplementation(async id=>({seq:1,latestWork:{id:'t',kind:'work',seq:1,running:false,endedAt:1},...(id==='d18'?{queuedOwner:true}:{})}));
  const signals=f.a.idleSignals;
  f.a.idleSignals=async id=>({...await signals(id),...(id==='d18'?{queuedWork:'waiting',busy:true}:{}),
   ...(id==='h10-0'?{backgroundRunning:true,busy:true,background:{commands:1,agents:0,since:start-600_000}}:{})});
 }
 const signalsOf=f.a.idleSignals,childrenOf=f.a.listChildren,pricing=options.pricing??'new';
 // The adapter's completed-turn memo (stale chip); priced one 'read' per call, never shared.
 if(pricing==='new')f.a.completedTurn=async t=>f.rows.get(t.id)?.turn??null;
 f.kv.set(KV_KEYS.routeStaleConfig,{repeatMinutes:2});
 const tape=createLatencyTape(),samples:Record<string,number[]>={},calls:Call[]=[],openRecordCounts:number[]=[];
 // Observe actual public invocation completion too: an 8s response may censor
 // ongoing read work. Never substitute completion time for successful-call p95.
 const invoke=f.p.invoke.bind(f.p);
 const invokeSpy=vi.spyOn(f.p,'invoke').mockImplementation((...args)=>{
  const call=calls.find(c=>c.id===context.getStore()?.id);
  const job=invoke(...args).finally(()=>{if(call)call.settled=Date.now()-start;pendingStages.delete(job);});
  pendingStages.add(job);return job;
 });
 restoreInvoke=()=>invokeSpy.mockRestore();

 // Structural rule (R2): every non-KV port call inside a scheduler commit is
 // recorded; the shared gate refuses it unless its label is pinned debt.
 const hostCallsInCommit:{label:string;port:string}[]=[];
 const gate=(port:string)=>{const commit=activeCommit();if(commit)hostCallsInCommit.push({label:commit.label,port});assertHostIo(port);};
 const latency=(kind:keyof typeof config.latency)=>tape.sample(context.getStore()?.id??0,kind,config.latency[kind]);
 const delay=async(kind:keyof typeof config.latency)=>{const call=calls.find(c=>c.id===context.getStore()?.id);if(call)(call.hostReads??={})[kind]=((call.hostReads??={})[kind]??0)+1;const ms=latency(kind);(samples[kind]??=[]).push(ms);const ctx=context.getStore();if(call&&ctx?.stage==='tasksBoard.helperProgress'){const key=ctx.helperPort??kind,cost=(call.helperCosts??={})[key]??={calls:0,ms:0};cost.calls++;cost.ms+=ms;}await sleep(ms);};
 // R3 thread index (the real class): one project listing ('pages') plus one metadata batch ('read') builds it; an
 // unknown id costs one 'read'. Rows, metadata, descendants, the project graph and child facts then cost no host call.
 const metadataOf=f.a.getMetadata as unknown as (id:string)=>Promise<Record<string,unknown>>;
 const index=new ThreadIndex({
  list:async(projectId,archived)=>{await delay('pages');return [...f.rows.values()].filter(t=>t.projectId===projectId&&(options.dailyScale?!!t.archivedAt===!!archived:!archived)).map(indexRow);},
  get:async id=>{await delay('read');const t=f.rows.get(id);return t?indexRow(t):null;},
  metadata:async id=>{await delay('read');return metadataOf(id);},
  metadataBatch:async ids=>{await delay('read');return Object.fromEntries(await Promise.all(ids.map(async id=>[id,await metadataOf(id)])));},
 });
 const transition=(id:string,event:Parameters<typeof touchRow>[1])=>{
  const row=f.rows.get(id);if(!row)return;
  touchRow(row,event,Date.now());index.apply(indexRow(row));
 };
 f.a.markResolved=async(id,resolved)=>{f.metadata.set(id,{...f.metadata.get(id),resolved});index.patched(id,{resolved});};
 for(const key of Object.keys(f.a)){
  const ports=f.a as unknown as Record<string,unknown>,fn=ports[key];
  if(typeof fn!=='function'||['publishStateChanged','deliveryLog','onceDelivery','forwardToChild','spawnChild'].includes(key))continue;
  const read=async(...args:unknown[])=>{
   if((key==='kvGet'||key==='kvSet')&&String(args[0]).startsWith('route-outcome-observed:host/')){const call=calls.find(c=>c.id===context.getStore()?.id);if(call){if(key==='kvGet')call.stampReads=(call.stampReads??0)+1;else call.stampWrites=(call.stampWrites??0)+1;}}
   if(!key.startsWith('kv'))gate(key);
   const kind=key.startsWith('kv')?'kv':key==='listChildren'||key==='threadGraph'?(context.getStore()?.stage==='spawn.capacity'?'capacity':'pages'):'read';
   // Native replay loads its journal before queue/events/row reads.
   if(key==='outcomeHost'&&!loadedJournal.getStore())await delay('kv');
   await delay(key==='getThread'&&operationLabel()==='journal-record'?'journalRead':kind);
   if(key==='getThread')await delay('read');
   if(key==='outcomeHost'){const call=calls.find(c=>c.id===context.getStore()?.id);if(call)call.outcomeReplays=(call.outcomeReplays??0)+1;await delay('read');await delay('read');}
   const result=await fn(...args);
   if(key==='sendUserMessage')transition(args[0] as string,(result as {delivery?:string})?.delivery==='queued'?'enqueue':'start');
   return result;
  };
  ports[key]=(...args:unknown[])=>{
   const observation=key==='outcomeHost'?observations.getStore():undefined;
   if(!observation)return context.run({...context.getStore()!,helperPort:key==='kvGet'&&String(args[0]).startsWith(P.delivery)?'receipt':key.startsWith('kv')?'KV':key},()=>read(...args));
   const id=args[0] as string;
   let job=observation.get(id);if(!job){job=read(...args);observation.set(id,job);}return job;
  };
 }
 // Daily-scale boards keep the production adapter's settled reads: its KV writes and deletes go through them.
 if(options.dailyScale){
  const settled=f.a.settled=new SettledReads(),set=f.a.kvSet,remove=f.a.kvDelete;
  f.a.kvSet=(key,value)=>settled.write(key,()=>set(key,value),value);
  f.a.kvDelete=key=>settled.write(key,()=>remove(key));
 }
 const observe=<T,>(read:()=>Promise<T>)=>{
  const call=calls.find(c=>c.id===context.getStore()?.id);if(call)call.observation=true;
  return observations.run(new Map(),read);
 };
 f.a.archiveObservation=observe;
 Object.assign(f.a,{
  threadRow:(id:string)=>index.row(id),getThreadIdentity:(id:string)=>index.row(id),
  getMetadata:async(id:string)=>await index.metadata(id) as ThreadMetadata,
  metadataBatch:async(ids:readonly string[])=>await index.metadataBatch(ids) as Record<string,ThreadMetadata>,
  isDescendant:(id:string,ancestor:string)=>index.isDescendant(id,ancestor),threadGraph:async(projectId:string)=>(await index.graph(projectId)).map(t=>({...t,title:t.title??undefined})),
  listChildFacts:async(id:string,projectId?:string)=>(await index.children(id,projectId)).map(t=>({...t,model:null,permissionMode:null,turn:null}) as unknown as ThreadInfo),
 } satisfies Partial<ServerAdapter>);
 if(pricing==='new'){
  // A listing pass lists the project once ('pages'), shared by its children and idle-signal reads (the adapter's
  // listProject); a row pass reads its named rows once ('read'), and an id it did not name costs one more 'read'.
  // Outside a pass every signals call keeps one 'read' (the documented gap: the adapter lists the project there).
  type Pass={open:boolean;listing?:Promise<void>;named?:Set<string>};
  const passes=new AsyncLocalStorage<Pass>(),live=()=>{const p=passes.getStore();return p?.open?p:undefined;};
  const listing=async()=>{const p=live();if(!p)return delay('pages');await (p.listing??=delay('pages'));};
  const rows=async(ids:readonly string[])=>{
   const p=live();
   if(p?.named){
    const missing=ids.filter(id=>!p.named!.has(id));
    // Price the checked runtime's named-row policy; older archives used one chunk at a time.
    const concurrency='NAMED_ROW_CONCURRENCY' in adapterRuntime?adapterRuntime.NAMED_ROW_CONCURRENCY as number:1;
    const chunks=Array.from({length:Math.ceil(missing.length/200)},(_,i)=>missing.slice(i*200,i*200+200));
    for(let at=0;at<chunks.length;at+=concurrency)await Promise.all(chunks.slice(at,at+concurrency).map(async chunk=>{
     const call=calls.find(c=>c.id===context.getStore()?.id);
     if(call){(call.namedRowChunks??=[]).push(chunk.length);(call.namedRowIds??=[]).push(...chunk);}
     await delay('read');
    }));
    for(const id of missing)p.named.add(id);
    return;
   }
   if(p)return listing();
   await delay('read');
  };
  const many=(queues:boolean)=>async(ids:string[],queueScope?:'workspace')=>{gate(queues?'idleSignalsMany':'statusSignalsMany');await rows(ids);
   if(queueScope==='workspace'){
    // One host call, plus explicit full-payload transfer and parse cost. Assumed
    // loopback rates: 10 MiB/s transfer, 50 MiB/s JSON parse (not live evidence).
    const payload=JSON.stringify(Array.from({length:options.globalQueueRows??4},(_,i)=>({id:'q'+i,threadId:'unrelated'+i,origin:null,originPluginId:null,initiator:'user',senderThreadId:null,content:[{type:'text',text:'x'.repeat(1024),mentions:[]}],model:'gpt-5',reasoningLevel:'medium',permissionMode:'full',serviceTier:'default',groupWithNext:false,sendAt:null,state:'queued',waitingOn:null,failureReason:null,payload:{kind:'inline'},editable:true,createdAt:1,updatedAt:1})));
    const bytes=Buffer.byteLength(payload),call=calls.find(c=>c.id===context.getStore()?.id);
    if(call){call.globalQueueReads=(call.globalQueueReads??0)+1;call.globalQueueBytes=(call.globalQueueBytes??0)+bytes;}
    await toolStage('tasksBoard.queue',async()=>{await delay('read');await sleep(Math.ceil(bytes/10485760*1000+bytes/52428800*1000));});
   }else if(queues)for(let at=0;at<ids.length;at+=8)await delay('read');
   return Object.fromEntries(await Promise.all(ids.map(async id=>[id,await signalsOf(id)])));};
  const pagedChildren=f.a.listChildren;
  const listingPass=<T>(job:()=>Promise<T>):Promise<T>=>{if(live())return job();const p:Pass={open:true};return passes.run(p,job).finally(()=>{p.open=false;});};
  Object.assign(f.a,{
   listingPass,outsideListingPass:<T>(job:()=>T):T=>passes.exit(job),
   displayOutcomeHost:async(id:string)=>{
    if(observations.getStore()&&(!displayObservations.getStore()||observations.getStore()!.has(id)))return f.a.outcomeHost(id);
    const p=live(),row=f.rows.get(id),rowAt=row?.updatedAt;
    if(!p?.named?.has(id)||row?.status!=='idle'||rowAt===undefined)return f.a.outcomeHost(id);
    const memo=displayObservations.getStore(),previous=memo?.get(id);
    if(previous?.rowAt===rowAt)return previous.read;
    const read=(async()=>{
      const key='route-outcome-observed:host/'+id;
      const cached=await f.a.kvGet<import('../outcomes').OutcomeHostState&{rowAt?:number}>(key);
      if(cached?.rowAt===rowAt)return {latestWork:cached.latestWork};
      const journal=await loadedJournal.run(true,()=>f.a.outcomeHost(id));
      if(!journal.queuedOwner&&!journal.active){const {queuedOwner:_queue,active:_active,...stable}=journal;await f.a.kvSet(key,{...stable,rowAt});}
      return journal;
    })();
    memo?.set(id,{rowAt,read});return read;
   },
   rowPass:<T>(_projectId:string,ids:readonly string[],job:()=>Promise<T>):Promise<T>=>listingPass(async()=>{const p=live()!;p.named??=new Set();await toolStage('rows.read',()=>rows(ids));return job();}),
   listChildren:async(id:string,projectId?:string,known?:ThreadInfo)=>{if(!live())return pagedChildren(id,projectId,known);gate('listChildren');await listing();return childrenOf(id,projectId,known);},
   // One host row plus the queue read.
   idleSignals:async(id:string)=>{gate('idleSignals');await rows([id]);await context.run({...context.getStore()!,helperPort:'idleSignals'},()=>delay('read'));return signalsOf(id);},
   statusSignalsMany:many(false),idleSignalsMany:many(true),
   readThreadPlans:async(ids:string[])=>{gate('readThreadPlans');await delay('read');return {errors:{},plans:Object.fromEntries(ids.map(threadId=>[threadId,{threadId,revision:1,current:null,previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]}]))};},
   // The indexed project graph: no host call.
   readBoardThreads:async(projectId:string)=>{const call=calls.find(c=>c.id===context.getStore()?.id);if(call)call.boardGraphReads=(call.boardGraphReads??0)+1;return (await index.graph(projectId)).map(({hostStatus,...t})=>({...t,status:hostStatus??t.status,model:null,permissionMode:null,turn:null}) as ThreadInfo);},
  } satisfies Partial<ServerAdapter>);
  f.a.archiveObservation=read=>passes.exit(()=>observe(read));
  f.a.displayObservation=read=>displayObservations.run(new Map(),()=>passes.exit(()=>observe(read)));
 }
 // Send preparation reads nothing; spawn reads its environment and the provider list in parallel (one 'read' each).
 f.a.prepareHostWrite=async(_p,_c,spawn)=>{await toolStage('host.prepare',async()=>{if(spawn)await Promise.all([toolStage('host.prepare.environment',()=>delay('read')),toolStage('host.prepare.providers',()=>delay('read'))]);});return {validate:async()=>{gate('host.validate');},run:job=>job()};};
 // The pre-SDK fence reads every row the claim captured (target, ancestors, caller) in parallel, one 'read' each, before the host effect begins.
 authorityFence(f.a).chain=(projectId,ids)=>index.chain(projectId,ids);
 const identity=(target:string,fence?:Fence)=>toolStage('host.identity',()=>Promise.all([...new Set([target,...(fence?.chain??[]).map(hop=>hop.id)])].map(()=>delay('read'))));
 const forward=f.a.forwardToChild,spawn=f.a.spawnChild;
 f.a.forwardToChild=async(...args)=>{gate('forwardToChild');args[4]?.throwIfAborted();await identity(args[0],args[5]);beginToolCommit(TOOL_NAMES.send);const call=calls.find(c=>c.id===context.getStore()?.id);if(call)call.commit=Date.now()-start;await delay('sendCommit');if(call)call.receipt=Date.now()-start;const result=await forward(...args);transition(args[0],result.delivery==='queued'?'enqueue':'start');return result;};
 f.a.spawnChild=async(...args)=>{gate('spawnChild');await identity(args[0].directionThreadId??args[0].coordinatorThreadId,args[1]);beginToolCommit(TOOL_NAMES.spawn);const call=calls.find(c=>c.id===context.getStore()?.id);if(call)call.commit=Date.now()-start;await delay('spawnCommit');if(call)call.receipt=Date.now()-start;
  const child=await spawn(...args);transition(child.id,'start');index.apply(indexRow(child));index.patched(child.id,{},[],await metadataOf(child.id));return child;};
 extension=await options.adapterExtension?.({clock,seed:config.seed,adapter:f.a,rows:f.rows,metadata:f.metadata});
 if(extension){
  // An adapter extension cannot override invocation, writes or scheduler policy.
  const allowed=new Set(['prepareHostWrite','getThread','getMetadata','metadataBatch','listChildren','listChildFacts','listingPass','outsideListingPass']);
  for(const key of Object.keys(extension.ports))if(!allowed.has(key))throw Error('Unsupported adapter extension port: '+key);
  Object.assign(f.a,extension.ports);
 }
 // Activation builds the index before any tool call; the workload clock starts after it.
 await clock.settle(index.warm('proj_queue'),60_000,100);start=Date.now();
 const driver=registeredToolDriver(f.p);
 const jobs:Promise<unknown>[]=[],arrivals:{at:number;label:string;run:()=>Promise<unknown>}[]=[];
 const add=(at:number,label:string,run:()=>Promise<unknown>)=>arrivals.push({at,label,run});
 if(options.supplementary){
  await clock.settle((async()=>{
   for(const id of ['d19',...Array.from({length:10},(_,i)=>`h${i}-0`)]){
    const record={version:1 as const,outcomeId:outcomeKey(P.record,'proj_queue',id,'t','supp'),projectId:'proj_queue',threadId:id,parentId:f.rows.get(id)!.parentThreadId!,turnId:'t',createdAt:1,kind:'result' as const,summary:'supplementary result',evidence:[],implications:[]};
    await f.p.router.outcomes.insert(record);
    if(id==='d19'){
     await f.a.kvSet(P.delivery+record.outcomeId,{state:'accepted',at:2});
     await f.a.kvDelete(f.p.router.outcomes.pendingKey('proj_queue',record.outcomeId));
    }
   }
  })(),60_000,100);
  start=Date.now();
 }
 if(options.dailyScale){
  await clock.settle((async()=>{
   for(let i=0;i<407;i++){
    const id=`h${i}`,kind=i%5===0?'failure' as const:'result' as const;
    const record={version:1 as const,outcomeId:outcomeKey(P.record,'proj_queue',id,'old-work','daily'),projectId:'proj_queue',threadId:id,parentId:f.rows.get(id)!.parentThreadId!,turnId:'old-work',createdAt:1,kind,summary:'Historical helper completion',evidence:[],implications:[]};
    await f.p.router.outcomes.insert(record);
    if(i%3!==0){await f.a.kvSet(P.delivery+record.outcomeId,{state:'accepted',at:2});await f.a.kvDelete(f.p.router.outcomes.pendingKey('proj_queue',record.outcomeId));}
   }
  })(),900_000,1000);
  start=Date.now();
 }
 let next=0;
 const tool=(at:number,name:keyof typeof TOOL_NAMES,args:unknown)=>add(at,name,async()=>{
  const id=context.getStore()!.id,call:Call={id,tool:name,...(name==='sweep'&&(args as {section?:string})?.section?{section:(args as {section:string}).section}:{}),at:Date.now()-start,ownersAtArrival:f.p.scheduler.owners([`project:proj_queue`]),timings:[]};calls.push(call);
  try{
   const result=await driver.invoke(TOOL_NAMES[name],args,f.ctx('c'),t=>{call.timings.push(t);if(t.phase==='start'){context.getStore()!.stage=t.stage;
    // Observation only: project holders seen as each stage starts (R4 holds are short, so arrival alone rarely meets one).
    for(const o of f.p.scheduler.owners([`project:proj_queue`]))if(!call.ownersDuring?.some(x=>x.jobId===o.jobId))(call.ownersDuring??=[]).push(o);}});
   const typed=result as {ok?:boolean;message?:string;refusal?:string}|undefined;
   if(typed?.ok===false)call.error=typed.message??typed.refusal;
  }catch(error){call.error=String(error);}finally{call.end=Date.now()-start;}
 });
 if(options.dailyScale){
  for(let at=5000;at<config.duration;at+=60000){tool(at,'sweep',{});tool(at+10000,'report',{threadId:'d0'});tool(at+20000,'sweep',{section:'tasksBoard'});}
 }else if(options.supplementary){
  // No flush: open records remain present for every probe, rather than turning
  // into long sendCommit holds and changing the measured read workload.
  for(let at=5000;at<config.duration;at+=30000){
   add(at-1000,'assert-open-records',async()=>{const count=(await f.p.router.outcomes.open('proj_queue')).filter(o=>!o.receipt).length;openRecordCounts.push(count);if(count!==10)throw Error('Supplementary open set changed');});
   tool(at,'sweep',{});tool(at,'sweep',{section:'tasksBoard'});
   tool(at,'sweep',{section:'pendingVerification'});tool(at,'report',{threadId:'h0-0'});
  }
 }else{
 for(let at=5000;at<config.duration;at+=config.burstEvery){
  tool(at,'send',{threadId:'d0',text:'fixed burst'});tool(at,'spawn',{profile:'general',role:'builder',prompt:'fixed burst'});
  tool(at,'resolve',{threadId:'d19',resolved:true,receipt:{none:'test close'}});tool(at,'report',{threadId:'d1'});tool(at,'sweep',{});tool(at,'send',{threadId:'d2',text:'fixed burst'});
 }
 // Read probes during known writer holds, including the long coordinator hold.
 for(const at of [6000,246000]){tool(at,'report',{threadId:'d1'});tool(at,'sweep',{});tool(at,'profiles',{});}
 for(let at=4000;at<config.duration;at+=12000){const id=`h${next++%20}-0`;add(at,'journal-record',()=>f.p.router.maintain('proj_queue',false,[id]));}
 for(let at=2000;at<config.duration;at+=2000)add(at,'delivery-unit',()=>f.p.router.flush('c'));
 for(let at=30000;at<config.duration;at+=30000){add(at,'stale-page',()=>f.p.router.stale.tick('proj_queue',['h0-0','h1-0']));add(at,'thread-idle',()=>{transition('h2-0','complete');return f.p.idle({thread:f.rows.get('h2-0')!,lastAssistantText:''});});}
 // Only rotation policy/effect is replaced. Protocol.idle decides ownership;
 // the original baseline held project:, while upstream rotation may release it.
 vi.spyOn(f.p.rotation,'afterTurn').mockImplementation(async()=>{await sleep(300_000);});
 add(240000,'rotation-hold',()=>f.p.idle({thread:f.rows.get('c')!,lastAssistantText:''}));
 // Seed a real outcome so flush exercises delivery-unit claims/effects/finals.
 add(500,'outcome',()=>f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'fixed background result'},f.ctx('h0-0')));
 }
 const once=f.a.onceDelivery!,originalSend=once.send.bind(once);
 once.send=async(state,before,fence)=>{gate('onceDelivery.send');await before();await delay('sendCommit');return originalSend(state,async()=>{},fence);};
 arrivals.sort((a,b)=>a.at-b.at);
 for(const [i,a] of arrivals.entries())setTimeout(()=>context.run({id:i+1},()=>{jobs.push(a.run().catch(error=>({backgroundError:String(error),label:a.label})));}),a.at);
 for(let elapsed=0;elapsed<config.duration;elapsed+=1000)await vi.advanceTimersByTimeAsync(1000);
 f.p.router.dispose();
 let done=false;const drain=Promise.all(jobs).then(()=>{done=true;});
 for(let i=0;!done&&i<900;i++)await vi.advanceTimersByTimeAsync(1000);
 if(!done)throw Error('Finite workload did not drain');await drain;
 await clock.settle(Promise.all([...pendingStages]),900_000,1000);
 let stopped=false;const stop=f.stop().then(()=>{stopped=true;});
 for(let i=0;!stopped&&i<900;i++)await vi.advanceTimersByTimeAsync(1000);
 if(!stopped)throw Error('Protocol did not dispose');await stop;

 const tools=Object.fromEntries([...new Set(calls.map(c=>c.tool+(c.section?':'+c.section:'')))].sort().map(name=>{
  const rows=calls.filter(c=>c.tool+(c.section?':'+c.section:'')===name),stages:Record<string,number[]>={};
  for(const c of rows)for(const t of c.timings)if(t.phase==='end'&&t.ms!==undefined)(stages[t.stage]??=[]).push(t.ms);
  return [name,{hostReads:rows.reduce<Record<string,number>>((all,c)=>{for(const [k,v]of Object.entries(c.hostReads??{}))all[k]=(all[k]??0)+v;return all;},{}),calls:rows.length,queueErrors:rows.filter(c=>c.error?.includes('queue wait exceeded')).length,activeErrors:rows.filter(c=>c.error?.includes('timed out after 8000')).length,otherErrors:rows.filter(c=>c.error&&!/queue wait exceeded|timed out after 8000/.test(c.error)).map(c=>c.error),
   commitStarts:stats(rows.flatMap(c=>c.commit===undefined?[]:[c.commit-c.at])),censored:rows.filter(c=>c.error&&c.commit===undefined).length,
   nonProvider:stats(rows.filter(c=>!c.error).map(c=>(c.commit??c.end!)-c.at+(c.receipt===undefined?0:c.end!-c.receipt))),
   stages:Object.fromEntries(Object.entries(stages).sort().map(([s,v])=>[s,stats(v)]))}];
 }));
 const refusals=f.events.filter(e=>e.phase==='cancel'&&e.priority==='foreground');
 const holders:Record<string,number>={};for(const e of refusals)for(const o of e.ownerDetails??[] )holders[o.label]=(holders[o.label]??0)+1;
 const reads=calls.filter(c=>['report','sweep','profiles'].includes(c.tool));
 return {diagnosticCalls,diagnosticStages:Object.fromEntries(Object.entries(diagnosticSamples).map(([key,v])=>[key,stats(v)])),globalQueueModel:{rows:options.globalQueueRows??4,textBytesPerRow:1024,transferBytesPerSecond:10485760,parseBytesPerSecond:52428800},scenario:options.dailyScale?'daily-scale':options.supplementary?'supplementary':'frozen-A1',openRecords:openRecordCounts.at(-1),openRecordCounts,schedulerMetrics:f.p.scheduler.diagnostics(),diagnostics:f.holds,seed:config.seed,duration:config.duration,arrivals:arrivals.map(({at,label})=>({at,label})),tools,
  backgroundErrors:(await Promise.all(jobs)).filter(x=>x&&typeof x==='object'&&'backgroundError' in x),
  readWaits:reads.flatMap(c=>c.timings).filter(t=>t.scheduling?.phase==='wait').length,readErrors:reads.filter(c=>c.error).length,
  refusals:refusals.map(e=>({tool:e.label,waitMs:e.ms,owners:e.ownerDetails})),holders,
  hostCallsInCommit:{total:hostCallsInCommit.length,byLabel:hostCallsInCommit.reduce<Record<string,number>>((all,c)=>{const key=c.label+' '+c.port;all[key]=(all[key]??0)+1;return all;},{})},
  hostLatencies:Object.fromEntries(Object.entries(samples).sort().map(([key,v])=>[key,stats(v)])),
  calls:calls.map(({timings,...c})=>c)};
 } finally {
  try {if(fixture)await clock.settle(fixture.stop(),900_000,1000);}
  finally {try {if(extension?.dispose)await clock.settle(extension.dispose(),900_000,1000);}finally{restoreInvoke();stageSpy?.mockRestore();clock.restore();}}
 }
}
export type Receipt=Awaited<ReturnType<typeof simulate>>;
