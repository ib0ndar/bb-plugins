import type {ReadJoiners} from '../coalesce';
import {STATE_READ_CALLERS,stateReadCaller,type StateReadCaller} from '../state-read-caller';
import {randomUUID} from 'node:crypto';
import {observeStages} from './stage-observation';
import {toolStage,type ToolTiming} from './tool-deadline';

const stages=new Set([
 ...['total','config','counters','coordinator','children','rows','profiles','metadata','plans','router','rotation','tasksBoard','queues','board'].map(s=>'projectState.'+s),
 'listChildren.pages','listChildren.enrich','listChildren.index','rows.read',
 'readState.idleSignals','readState.snapshot','readState.outcomes','readState.nodes',
 'readState.outbox','readState.workOutcomes','readState.helperProgress',
 'tasksBoard.threads','tasksBoard.plans','tasksBoard.metadata',
]);

/** Each actual build emits one settlement; repeated stage durations accumulate. */
export function projectStateSpans<T>(run:()=>Promise<T>,log:(line:string)=>void,attribution:{projectId:string;caller:StateReadCaller;joiners:ReadJoiners}={projectId:'',caller:'other',joiners:{}}):Promise<T>{
 const invocationId=randomUUID(),durations:Record<string,number>={};
 let record:Record<string,unknown>|undefined;
 const work=observeStages(()=>toolStage('projectState.total',run),timing=>{
  if(!stages.has(timing.stage)||timing.phase!=='end'||timing.ms===undefined)return;
  if(timing.stage!=='projectState.total'){
   durations[timing.stage]=(durations[timing.stage]??0)+timing.ms;
   return;
  }
  // Whole monotonic milliseconds keep the fixed-name record compact. The native logger timestamps it.
  record={invocationId,tool:'projectState',stage:timing.stage,phase:'end',
   ms:Math.round(timing.ms),status:timing.status,
   projectId:/^proj_[a-zA-Z0-9]+$/.test(attribution.projectId)?attribution.projectId:'',caller:stateReadCaller(attribution.caller),
   stages:Object.fromEntries(Object.entries(durations).map(([stage,ms])=>[stage,Math.round(ms)])),
  };
 });
 // Serialize joiners at actual promise settlement, not at the inner total span's end.
 const emit=()=>{try{
  if(record)log('wprojects-tool-stage '+JSON.stringify({...record,joiners:Object.fromEntries(STATE_READ_CALLERS.flatMap(caller=>{
   const count=attribution.joiners[caller];return count!==undefined&&Number.isSafeInteger(count)&&count>0?[[caller,count]]:[];
  }))}));
 }catch{/* Diagnostics cannot change the read. */}};
 void work.then(emit,emit);
 return work;
}

/** One settlement per native tool call instead of a start/end record per stage (audit A6 F9). Stage durations accumulate
 * under their names; scheduler events keep their order inside the record; stages still open at settlement (a deadline) are named in `open`. Whatever arrives after the call settled (a late
 * scheduler settlement) is logged on its own, as before. `at` is the call's wall start; durations are whole monotonic ms. */
export function toolStageSettlement(log:(line:string)=>void,attribution:{invocationId:string;tool:string;threadId:string;projectId:string}){
 const at=Date.now(),started=performance.now(),stages:Record<string,number>={},failed:string[]=[],scheduling:unknown[]=[],open=new Map<string,number>();
 let settled=false;
 const write=(record:Record<string,unknown>)=>{try{log('wprojects-tool-stage '+JSON.stringify({...attribution,...record}));}catch{/* Diagnostics cannot affect tool results. */}};
 return {
  observe(timing:ToolTiming){
   if(settled||timing.callerSettled){write({...timing});return;}
   if(timing.scheduling){scheduling.push({...timing.scheduling,ms:Math.round(timing.scheduling.ms)});return;}
   if(timing.phase==='start'){open.set(timing.stage,(open.get(timing.stage)??0)+1);return;}
   const left=(open.get(timing.stage)??1)-1;if(left>0)open.set(timing.stage,left);else open.delete(timing.stage);
   if(timing.ms===undefined)return;
   stages[timing.stage]=(stages[timing.stage]??0)+timing.ms;
   if(timing.status==='error'&&!failed.includes(timing.stage))failed.push(timing.stage);
  },
  settle(status:'ok'|'error'){
   if(settled)return;settled=true;
   write({stage:'total',phase:'end',at,ms:Math.round(performance.now()-started),status,
    stages:Object.fromEntries(Object.entries(stages).map(([stage,ms])=>[stage,Math.round(ms)])),
    ...(failed.length?{failed}:{}),...(open.size?{open:[...open.keys()]}:{}),...(scheduling.length?{scheduling}:{})});
  },
 };
}
