import {writeFileSync} from 'node:fs';
import {afterEach, expect, it, vi} from 'vitest';
import {AsyncLocalStorage, AsyncResource} from 'node:async_hooks';
import {admissionFixture, cleanup} from './admission-simulation-fixture';
import {beginToolCommit, withoutToolBudget, withToolDeadline} from './tool-deadline';
import {KV_KEYS, TOOL_NAMES} from '../types';

const identity=vi.hoisted(()=>({next:0}));
vi.mock('node:crypto',async importOriginal=>({...await importOriginal<typeof import('node:crypto')>(),
 randomUUID:()=>`00000000-0000-4000-8000-${(++identity.next).toString(16).padStart(12,'0')}`}));

// Optional presentation readers also touch the synthetic fixture directory.
// Resolve those reads synchronously at the port so OS completion ordering cannot
// advance the workload differently between runs. No production filesystem code
// or real project files are changed.
vi.mock('node:fs/promises',async importOriginal=>{
 const actual=await importOriginal<typeof import('node:fs/promises')>();
 const sync=await import('node:fs');
 return {...actual,readFile:async(...args:Parameters<typeof actual.readFile>)=>sync.readFileSync(...args as Parameters<typeof sync.readFileSync>),
  stat:async(...args:Parameters<typeof actual.stat>)=>sync.statSync(...args as Parameters<typeof sync.statSync>),
  lstat:async(...args:Parameters<typeof actual.lstat>)=>sync.lstatSync(...args as Parameters<typeof sync.lstatSync>),
  readdir:async(...args:Parameters<typeof actual.readdir>)=>sync.readdirSync(...args as Parameters<typeof sync.readdirSync>)};
});

// Fixed before collecting a baseline: xorshift32, chronological stable insertion
// for equal arrival times, 10 directions each with two helpers. No random UUID
// participates in event ordering or in PRNG draws.
const seed=0x5eed, duration=3_600_000;
function random(){let state=seed;return ()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)/4294967296;};}
const stoppingJobs:(()=>Promise<void>)[]=[];
afterEach(async()=>{
 try{
  for(const stop of stoppingJobs.splice(0)){
   let done=false;const stopping=stop().finally(()=>{done=true;});
   for(let n=0;!done&&n<1800;n++)await vi.advanceTimersByTimeAsync(1000);
   expect(done,'fixture protocol disposal drains').toBe(true);await stopping;
  }
 }finally{
  // Real directory removal is outside both the workload and the simulated drain.
  // An OS I/O completion must not race a finite fake-clock pumping loop.
  vi.useRealTimers();for(const job of cleanup.splice(0))await job();
 }
});
it('S2b real-service measured send workload avoids send-owned refusals',async()=>{
 identity.next=0;
 vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout','setInterval','clearInterval','performance']});vi.setSystemTime(10_000_000);
 // Fake timers must retain the production timer's async context (including
 // tool budgets and arrival identity), just as Node timers do.
 const timer=setTimeout,interval=setInterval;
 vi.spyOn(globalThis,'setTimeout').mockImplementation(((fn:(...args:unknown[])=>void,ms?:number,...args:unknown[])=>timer(AsyncResource.bind(fn),ms,...args)) as typeof setTimeout);
 vi.spyOn(globalThis,'setInterval').mockImplementation(((fn:(...args:unknown[])=>void,ms?:number,...args:unknown[])=>interval(AsyncResource.bind(fn),ms,...args)) as typeof setInterval);
 const f=await admissionFixture(true),r=random(),start=Date.now();stoppingJobs.push(f.stop);
 // Maintenance deliberately exits the activation's async context. Preserve the
 // test-only arrival identity while retaining its real tool-budget exclusion.
 vi.spyOn(f.p.maintenance,'scope').mockImplementation(run=>withoutToolBudget(run));
 f.rows.clear();f.rows.set('c',f.row('c',null));
 for(let n=0;n<10;n++){
  const direction=`d${n}`;f.rows.set(direction,f.row(direction,'c'));
  for(let h=0;h<2;h++)f.rows.set(`h${n}-${h}`,f.row(`h${n}-${h}`,direction));
 }
 const children=[...f.rows.keys()].filter(id=>id!=='c'),stale=children.slice(0,20);
 const since=new Map(stale.map(id=>[id,start-Math.floor(r()*600_000)]));
 vi.mocked(f.a.getMetadata).mockImplementation(async id=>({projectChild:id!=='c',coordinatorThreadId:'c',...(id.startsWith('h')?{directionThreadId:f.rows.get(id)?.parentThreadId??undefined,parentRole:'direction'}:{}),...f.metadata.get(id)}));
 vi.mocked(f.a.listChildren).mockImplementation(async id=>[...f.rows.values()].filter(t=>t.id!==id&&t.parentThreadId===id));
 f.a.metadataBatch=async ids=>Object.fromEntries(await Promise.all(ids.map(async id=>[id,await f.a.getMetadata(id)])));
 f.a.forwardToChild=async()=>({delivery:'sent'});
 f.a.markResolved=async(id,resolved)=>{f.metadata.set(id,{...f.metadata.get(id),resolved});};
 f.a.pendingRequests=async()=>[];
 f.a.idleSignals=async id=>({pending:false,busy:false,queuedWork:'none',...(since.has(id)?{background:{commands:1,agents:0,since:since.get(id)!}}:{})});
 f.kv.set(KV_KEYS.routeStaleConfig,{repeatMinutes:2});
 const calls:Record<string,number>={};
 const laneTails=new Map<string,Promise<void>>();
 const laneSamples:Record<string,{wait:number[];hold:number[]}>={};
 const lane=async<T>(target:string,run:()=>Promise<T>):Promise<T>=>{
  const queued=performance.now(),previous=laneTails.get(target)??Promise.resolve();
  let release!:()=>void;const tail=new Promise<void>(resolve=>{release=resolve;});laneTails.set(target,tail);
  await previous;const admitted=performance.now();
  try{return await run();}finally{
   const samples=laneSamples[target]??={wait:[],hold:[]};samples.wait.push(admitted-queued);samples.hold.push(performance.now()-admitted);laneSamples[target]=samples;
   release();if(laneTails.get(target)===tail)laneTails.delete(target);
  }
 };
 const jobContext=new AsyncLocalStorage<number>();
 const packets=new Map<number,number[]>(),indices=new Map<string,number>();
 // Pre-draw two uniforms per port-kind/call ordinal for every arrival. Concurrent
 // calls consume only their own arrival's stream, never a global call-time PRNG.
 const kinds=['message','kv','spawn','write','read','forward'];
 const latency=(kind:string)=>{
  const job=jobContext.getStore()??0,key=job+':'+kind,index=indices.get(key)??0;
  indices.set(key,index+1);const packet=packets.get(job)!;
  const offset=kinds.indexOf(kind)*8192+index*2;
  if(index>=4096)throw Error('Fixed latency tape exhausted: '+key);
  const u=packet[offset]!,v=packet[offset+1]!;
  if(kind==='forward')return [1000,3000,...Array(10).fill(6000),10000,10000,15000,15000,20000,20000,30000,45000][Math.floor(u*20)]!;
  if(kind==='message')return u<.8?1000+v*2000:u<.95?5000+v*10000:40000+v*20000;
  if(kind==='kv')return 1+u*19;if(kind==='spawn')return 1000+u*2000;if(kind==='write')return 200+u*1800;
  return u<.9?5+v*25:50+v*150;
 };
 // Every async adapter entry, including KV and compound reads, draws at entry.
 // once.send is the single native message entry; its beforeSend callback remains
 // real and runs before simulated transport begins.
 const message=new Set(['sendUserMessage','forwardToChild','sendOutcomeReminder']);
 for(const key of Object.keys(f.a)){
  const fn=(f.a as unknown as Record<string,unknown>)[key];if(typeof fn!=='function'||['publishStateChanged','deliveryLog'].includes(key))continue;
  const kind=key==='forwardToChild'?'forward':message.has(key)?'message':key.startsWith('kv')?'kv':key==='spawnChild'?'spawn':['patchMetadata','markResolved','applyChatPolicy'].includes(key)?'write':'read';
  (f.a as unknown as Record<string,unknown>)[key]=async(...args:unknown[])=>{calls[key]=(calls[key]??0)+1;const effect=async()=>{if(key==='forwardToChild'){const signal=args[4] as AbortSignal|undefined,fence=args[5] as (()=>boolean)|undefined;if(signal?.aborted)throw Object.assign(Error('aborted'),{notSent:true});try{beginToolCommit(TOOL_NAMES.send);}catch(error){throw Object.assign(error as Error,{notSent:true});}if(fence&&!fence())throw Object.assign(Error('fenced'),{notSent:true,code:'fenced'});}await new Promise(resolve=>setTimeout(resolve,latency(kind)));return fn(...args);};return message.has(key)?lane(String(args[0]),effect):effect();};
 }
 const once=f.a.onceDelivery!;
 for(const key of ['sequence','probe'] as const){const original=once[key].bind(once);(once as unknown as Record<string,unknown>)[key]=async(...args:unknown[])=>{calls['once.'+key]=(calls['once.'+key]??0)+1;await new Promise(resolve=>setTimeout(resolve,latency('read')));return (original as (...args:unknown[])=>Promise<unknown>)(...args);};}
 const send=once.send.bind(once);
 once.send=async(state,before,fence)=>{calls['once.send']=(calls['once.send']??0)+1;return lane(state.target,async()=>{await before();if(fence&&!fence())throw Object.assign(Error('Authority revoked'),{notSent:true,code:'fenced'});await new Promise(resolve=>setTimeout(resolve,latency('message')));return send(state,async()=>{});});};
 const jobs:Promise<unknown>[]=[],results:{name:string;error?:string}[]=[],arrivals:{at:number;name:string;run:()=>Promise<unknown>}[]=[];
 const enqueue=(name:string,run:()=>Promise<unknown>)=>{jobs.push(run().then(()=>{results.push({name});},e=>{results.push({name,error:String(e)});}));};
 // Fix arrival draws before any service runs: batching, stale, tools by name.
 for(let at=2000;at<=duration;at+=2000)arrivals.push({at,name:'flush',run:()=>f.p.router.flush('c')});
 for(let at=30000;at<=duration;at+=30000)arrivals.push({at,name:'stale',run:()=>f.p.router.stale.tick('proj_queue',stale)});
 const rates={outcome:4.3,report:.4,resolve:.1,send:52/60,spawn:1.5,sweep:.25,wake:.25};let index=0;
 for(const name of Object.keys(rates).sort() as (keyof typeof rates)[]){
  let at=0;while((at+=name==='send'?duration/52:-Math.log(1-r())*60000/rates[name])<=duration){
   const child=children[index++%children.length]!;
   const args=name==='outcome'?{kind:'result',summary:`simulation ${index}`}:
    name==='send'?{threadId:child,text:'simulation'}:name==='spawn'?{role:'builder',prompt:'simulation'}:
    name==='report'?{threadId:child}:name==='resolve'?{threadId:child,resolved:true,receipt:{none:'test close'}}:name==='wake'?{inMinutes:1,note:'simulation'}:{};
   const caller=name==='outcome'||name==='wake'?child:'c';
   arrivals.push({at:Math.floor(at),name,run:()=>withToolDeadline(TOOL_NAMES[name],f.ctx(caller),ctx=>f.p.invoke(TOOL_NAMES[name],args,ctx))});
  }
 }
 // Frozen measured send table: p50 6s, p95 30s, max45s.
 // D6 close-sweep uses the real host message path while retaining project owner.
 for(let at=60000;at<=duration;at+=60000)arrivals.push({at,name:'close-sweep',run:()=>f.p.mutate('proj_queue',async()=>{await f.a.sendUserMessage('c','simulation','d0');},'close-sweep')});
 arrivals.sort((a,b)=>a.at-b.at);
 for(let id=0;id<=arrivals.length;id++)packets.set(id,Array.from({length:kinds.length*8192},()=>r()));
 for(const [index,event] of arrivals.entries())setTimeout(()=>jobContext.run(index+1,()=>enqueue(event.name,event.run)),event.at);
 for(let elapsed=0;elapsed<duration;elapsed+=1000){await vi.advanceTimersByTimeAsync(1000);}
 // Stop producers, then finish already-admitted work on the same fake clock.
 f.p.router.dispose();
 let drained=false;const drain=Promise.all(jobs).then(()=>{drained=true;});
 for(let n=0;!drained&&n<600;n++){await vi.advanceTimersByTimeAsync(1000);}
 expect(drained,'finite simulation drain').toBe(true);await drain;
 const keySamples:Record<string,{wait:number[];hold:number[]}>={};
 const admissions=new Map<number,number>(),holds:Record<string,number[]>={},attribution:Record<string,number>={};let refused=0;
 for(const event of f.events){
  if(event.phase==='admit')admissions.set(event.jobId,event.at);
  if(event.phase==='admit'||event.phase==='settle')for(const family of new Set(event.keys.map(key=>key.split(':')[0]!))){
   const key=family+'/'+event.label,samples=keySamples[key]??={wait:[],hold:[]};
   if(event.phase==='admit')samples.wait.push(event.ms);else samples.hold.push(event.at-admissions.get(event.jobId)!);
   keySamples[key]=samples;
  }
  if(event.phase==='settle'&&event.keys.some(k=>k.startsWith('project:'))){const list=holds[event.label]??=[];list.push(event.at-admissions.get(event.jobId)!);holds[event.label]=list;}
  if(event.phase==='cancel'){
   refused++;for(const label of new Set(event.ownerLabels?.map(o=>o.label)??[]))attribution[label]=(attribution[label]??0)+1;
  }
 }
 const maxima=Object.fromEntries(Object.entries(holds).map(([label,values])=>[label,Math.max(...values)]));
 const stats=(values:number[])=>{const sorted=[...values].sort((a,b)=>a-b);return {count:sorted.length,p50:sorted[Math.max(0,Math.ceil(sorted.length*.5)-1)]??0,p95:sorted[Math.max(0,Math.ceil(sorted.length*.95)-1)]??0,max:sorted.at(-1)??0};};
 const table=(samples:Record<string,{wait:number[];hold:number[]}>)=>Object.fromEntries(Object.entries(samples).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key,{wait:stats(value.wait),hold:stats(value.hold)}]));
 console.info('S2B_TABLES',JSON.stringify({keys:table(keySamples),lanes:table(laneSamples)}));
 console.info('S2B_ERRORS',JSON.stringify([...new Set(results.flatMap(row=>row.error?[row.error]:[]))]));
 console.info('S2B_BASELINE',JSON.stringify({seed,durationMs:duration,sendLatencyTableMs:[1000,3000,...Array(10).fill(6000),10000,10000,15000,15000,20000,20000,30000,45000],sendPreCommitRefusals:results.filter(row=>row.name==='send'&&row.error?.includes('queue wait')).length,children:children.length,arrivals:Object.fromEntries(Object.keys(rates).map(name=>[name,arrivals.filter(a=>a.name===name).length])),calls,refused,attribution,maxima,errors:results.filter(r=>r.error).reduce((out,row)=>{out[row.name]=(out[row.name]??0)+1;return out;},{} as Record<string,number>)}));
 if(process.env.S2B_RECEIPT)writeFileSync(process.env.S2B_RECEIPT,JSON.stringify({seed,durationMs:duration,sendLatencyTableMs:[1000,3000,...Array(10).fill(6000),10000,10000,15000,15000,20000,20000,30000,45000],sendPreCommitRefusals:results.filter(row=>row.name==='send'&&row.error?.includes('queue wait')).length,children:children.length,arrivals:Object.fromEntries(Object.keys(rates).map(name=>[name,arrivals.filter(a=>a.name===name).length])),calls,refused,attribution,maxima,keys:table(keySamples),lanes:table(laneSamples)},null,2)+'\n');
 const sendRefusals=attribution['wprojects_send']??0;
 if(process.env.S2B_BASELINE==='1'){
  expect(sendRefusals).toBeGreaterThanOrEqual(3);
  expect(maxima['wprojects_send']).toBeGreaterThan(15000);
 }else{
  expect(sendRefusals).toBe(0);
  expect(table(keySamples)['project/wprojects_send']!.hold.p95).toBeLessThan(1000);
 }
},120_000);
