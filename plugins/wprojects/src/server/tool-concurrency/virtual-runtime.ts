/** Test support only. No scheduler, tool budget or SDK policy is implemented here. */
import {AsyncResource} from 'node:async_hooks';
import {vi} from 'vitest';
import {config} from './config';

export type LatencyAnchors = readonly [number, number, number];
export interface VirtualClock {
 sleep(ms:number):Promise<void>;
 advance(ms:number):Promise<void>;
 settle<T>(work:Promise<T>,maxMs:number,stepMs?:number):Promise<T>;
 restore():void;
}
export function installVirtualClock(epochMs=10_000_000):VirtualClock {
 if(vi.isFakeTimers())throw Error('Install one H0 virtual clock per scenario');
 // setImmediate is virtual too: a real event-loop turn (`turnEventLoop`) costs microseconds, but parked on a real one a walk
 // lets `advanceTimersByTimeAsync` jump the virtual clock up to its whole step, billing each turn as up to a second.
 vi.useFakeTimers({toFake:['Date','performance','setImmediate','setTimeout','clearTimeout','setInterval','clearInterval']});
 vi.setSystemTime(epochMs);
 const timer=setTimeout,interval=setInterval;
 const timeoutSpy=vi.spyOn(globalThis,'setTimeout').mockImplementation(((fn:(...args:unknown[])=>void,ms?:number,...args:unknown[])=>timer(AsyncResource.bind(fn),ms,...args)) as typeof setTimeout);
 const intervalSpy=vi.spyOn(globalThis,'setInterval').mockImplementation(((fn:(...args:unknown[])=>void,ms?:number,...args:unknown[])=>interval(AsyncResource.bind(fn),ms,...args)) as typeof setInterval);
 return {
  sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  advance:async ms=>{await vi.advanceTimersByTimeAsync(ms);},
  async settle<T>(work:Promise<T>,maxMs:number,stepMs=1):Promise<T>{
   if(!Number.isFinite(maxMs)||maxMs<0||!Number.isFinite(stepMs)||stepMs<=0)throw Error('Finite nonnegative drain budget and positive step required');
   let result:PromiseSettledResult<T>|undefined;
   // Attach both handlers before advancing; a rejected SDK/deadline is observed immediately.
   void work.then(value=>{result={status:'fulfilled',value};},reason=>{result={status:'rejected',reason};});
   await vi.advanceTimersByTimeAsync(0);
   for(let elapsed=0;!result&&elapsed<maxMs;){const step=Math.min(stepMs,maxMs-elapsed);await vi.advanceTimersByTimeAsync(step);elapsed+=step;}
   if(!result)throw Error(`Virtual work did not settle within ${maxMs} ms`);
   if(result.status==='rejected')throw result.reason;
   return result.value;
  },
  restore(){timeoutSpy.mockRestore();intervalSpy.mockRestore();vi.useRealTimers();},
 };
}
export function deferred<T>() {
 let resolve!:(value:T|PromiseLike<T>)=>void,reject!:(reason?:unknown)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}
export function createLatencyTape(seed:number=config.seed) {
 const ordinals=new Map<string,number>();
 return {sample(arrivalId:number,port:string,anchors:LatencyAnchors):number {
  const key=`${arrivalId}/${port}`,ordinal=ordinals.get(key)??0;ordinals.set(key,ordinal+1);
  // Keep H0's existing stream byte-for-byte: independent arrival/port ordinals.
  let state=seed^arrivalId*2654435761^ordinal*2246822519;
  for(const c of port){state^=c.charCodeAt(0);state^=state<<13;state^=state>>>17;state^=state<<5;}
  const u=(state>>>0)/4294967296,[p50,p95,max]=anchors;
  return Math.round(u<=.5?p50:u<=.95?p95:max);
 }};
}
export interface SdkTiming {arrivalId:number;startedAt:number;endedAt?:number;ms?:number;status?:'ok'|'error'}
interface SdkSamples {started:number;completed:number;failed:number;active:number;maxActive:number;timings:SdkTiming[]}
/** Wrap the fake SDK entry, never the real adapter method. Includes injected SDK latency. */
export function createSdkProbe(clock:VirtualClock,tape=createLatencyTape()) {
 const rows=new Map<string,SdkSamples>();
 return {
  async run<T>(arrivalId:number,port:string,anchors:LatencyAnchors,sdkEffect:()=>Promise<T>|T):Promise<T>{
   const row=rows.get(port)??{started:0,completed:0,failed:0,active:0,maxActive:0,timings:[]};rows.set(port,row);
   const timing:SdkTiming={arrivalId,startedAt:performance.now()};row.timings.push(timing);
   row.started++;row.active++;row.maxActive=Math.max(row.maxActive,row.active);
   try {await clock.sleep(tape.sample(arrivalId,port,anchors));const value=await sdkEffect();row.completed++;timing.status='ok';return value;}
   catch(error){row.failed++;timing.status='error';throw error;}
   finally{row.active--;timing.endedAt=performance.now();timing.ms=timing.endedAt-timing.startedAt;}
  },
  snapshot:()=>Object.fromEntries([...rows].sort(([a],[b])=>a.localeCompare(b)).map(([port,row])=>[port,structuredClone(row)])),
 };
}
