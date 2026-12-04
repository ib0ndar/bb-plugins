import {TimingMetrics} from './timing-metrics';
/** Per-target FIFO used by every native send. A rejection never poisons a lane. */
export class SendLane {
 private tails=new Map<string,Promise<unknown>>();
 private metrics=new TimingMetrics();
 constructor(private clock:()=>number=()=>performance.now(),private observe:(label:string,waitMs:number,holdMs:number)=>void=()=>{}){}
 diagnostics(){return this.metrics.snapshot();}
 async run<T>(target:string,send:()=>Promise<T>,label='native-send'):Promise<T>{
  const queued=this.clock(),previous=this.tails.get(target);let admitted=queued;
  const next=(previous?previous.catch(()=>{}):Promise.resolve()).then(async()=>{
   admitted=this.clock();this.metrics.record(target+'/'+label,'wait',admitted-queued);
   try{return await send();}finally{
    const hold=this.clock()-admitted;this.metrics.record(target+'/'+label,'hold',hold);
    try{this.observe(label,admitted-queued,hold);}catch{/* Diagnostics never change acceptance. */}
   }
  });this.tails.set(target,next);
  try{return await next;}finally{if(this.tails.get(target)===next)this.tails.delete(target);}
 }
}
