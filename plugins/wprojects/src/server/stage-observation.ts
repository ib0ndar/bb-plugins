import {AsyncLocalStorage} from 'node:async_hooks';
import type {ToolTiming} from './tool-deadline';

const observers=new AsyncLocalStorage<(stage:string)=>((status:'ok'|'error')=>void)>();

/** Diagnostic spans only: no deadline, lock, cancellation or write authority. */
export async function observeStages<T>(run:()=>Promise<T>,observe:(timing:ToolTiming)=>void):Promise<T>{
 let open=true;
 const emit=(timing:ToolTiming)=>{try{observe(timing);}catch{/* Logging cannot change the read. */}};
 try{return await observers.run(stage=>{
  if(!open)return ()=>{};
  const at=Date.now(),start=performance.now();emit({stage,phase:'start',at});
  return status=>emit({stage,phase:'end',at:Date.now(),ms:performance.now()-start,status});
 },run);}finally{open=false;}
}

export function observedStage(stage:string){return observers.getStore()?.(stage);}
export function outsideStageObservation<T>(run:()=>T):T{return observers.exit(run);}
