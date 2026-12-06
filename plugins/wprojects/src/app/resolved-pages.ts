import type {ProjectThread} from '../types';
export const RESOLVED_PAGE=5;
export type ArchiveRead=(offset:number,limit:number,signal:AbortSignal)=>Promise<ProjectThread[]>;
export type ArchiveFailureCategory='transport'|'authorization'|'schema'|'refusal'|'other';
/** Classified only at the adapter's raw RPC rejection boundary. */
export class ArchiveFailure extends Error {
 constructor(readonly category:ArchiveFailureCategory,cause:unknown){super('Archive read failed',{cause});}
}
type Operation={replace:boolean;target:number};
// A failed read heals by itself while the Board is active: a restart or reload answers 503 "starting" (or a refusal while the
// project loads) for seconds to minutes, and no other signal is guaranteed to follow. Schema and authorization stay manual.
const RECOVERY_MS=[1_000,2_000,5_000,10_000,30_000];
const recoverable=(category:ArchiveFailureCategory)=>category==='transport'||category==='other'||category==='refusal';
export class ResolvedPages {
 private controller?:AbortController;
 private generation=0;
 private listeners=new Set<()=>void>();
 private dirty=true;
 private desired=RESOLVED_PAGE;
 private retained:ProjectThread[]=[];
 private failed?:Operation;
 private flight?:{operation:Operation;promise:Promise<boolean>};
 private masked=false;
 private recovery?:ReturnType<typeof setTimeout>;
 private recoveries=0;
 private value={rows:[] as ProjectThread[],busy:false,error:false,more:true,target:RESOLVED_PAGE,category:null as ArchiveFailureCategory|null};
 constructor(private read:ArchiveRead,private active=true,private admitted:()=>boolean=()=>true){}
 get=()=>this.value;
 subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>{this.listeners.delete(fn);};};
 private publish(patch:Partial<typeof this.value>){this.value={...this.value,...patch};for(const fn of this.listeners)fn();}
 setActive(active:boolean){if(this.active===active)return;this.active=active;if(!active)this.cancel();else void this.ensure();}
 cancel(){this.stopRecovery();this.generation++;this.controller?.abort();this.controller=undefined;this.flight=undefined;this.dirty=true;this.publish({busy:false});}
 dispose(){this.active=false;this.cancel();this.retained=[];this.desired=RESOLVED_PAGE;this.failed=undefined;this.masked=false;this.publish({rows:[],error:false,more:true,target:RESOLVED_PAGE,category:null});}
 invalidate(){this.cancel();}
 private stopRecovery(){if(this.recovery!==undefined)clearTimeout(this.recovery);this.recovery=undefined;}
 private scheduleRecovery(){
  this.stopRecovery();
  const delay=RECOVERY_MS[Math.min(this.recoveries++,RECOVERY_MS.length-1)];
  this.recovery=setTimeout(()=>{this.recovery=undefined;if(this.failed&&!this.flight)void this.load(this.failed);},delay);
 }
 ensure(){return this.flight?.promise ?? (this.dirty?this.load({replace:true,target:this.failed?.target??this.desired}):undefined);}
 more=(target?:number)=>{
  if(this.flight)return !this.flight.operation.replace&&(target===undefined||this.flight.operation.target===target)?this.flight.promise:Promise.resolve(false);
  if(this.failed&&target!==undefined&&target!==this.failed.target)return Promise.resolve(false);
  return this.load(this.failed ?? {replace:false,target:target??this.desired+RESOLVED_PAGE});
 };
 reload=()=>this.flight?.promise ?? this.load(this.failed ?? {replace:true,target:this.desired});
 private load(operation:Operation):Promise<boolean>{
  if(!this.active||!this.admitted())return Promise.resolve(false);
  const controller=new AbortController();this.controller=controller;
  const generation=++this.generation;
  const current=()=>this.active&&this.admitted()&&generation===this.generation&&!controller.signal.aborted;
  let retryUsed=false;
  const read=async(offset:number,limit:number)=>{
   if(!current())throw new DOMException('Retired archive read','AbortError');
   try{return await this.read(offset,limit,controller.signal);}
   catch(error){
    if(!current()||retryUsed||!(error instanceof ArchiveFailure)||error.category!=='transport')throw error;
    retryUsed=true;
    return this.read(offset,limit,controller.signal);
   }
  };
  const previous=this.retained;
  this.publish({busy:true,error:false});
  const promise=(async()=>{
   try{
    let rows:ProjectThread[];
    // A merged UI window can jump over several archive pages. Cover that
    // target in one bounded read before deriving exhaustion from its length.
    if(operation.replace||this.dirty||!previous.length||operation.target>previous.length+RESOLVED_PAGE)rows=await read(0,operation.target);
    else{
     const page=await read(previous.length-1,RESOLVED_PAGE+1);
     const anchor=previous.at(-1)!;
     if(page[0]?.id===anchor.id&&page[0]?.archivedAt===anchor.archivedAt)rows=[...previous,...page.slice(1)];
     else rows=await read(0,operation.target);
    }
    if(!current())return false;
    this.desired=operation.target;this.dirty=false;this.failed=undefined;this.masked=false;this.recoveries=0;
    this.retained=[...new Map(rows.map(r=>[r.id,r])).values()];
    this.publish({rows:this.retained,busy:false,error:false,more:rows.length>=operation.target,target:operation.target,category:null});return true;
   }catch(error){
    if(current()){
     this.failed=operation;
     const category=error instanceof ArchiveFailure?error.category:'other';
     this.masked ||= category==='authorization'||category==='schema'||category==='refusal';
     this.publish({rows:this.masked?[]:this.retained,busy:false,error:true,category});
     if(recoverable(category))this.scheduleRecovery();
    }
    return false;
   }finally{if(generation===this.generation){this.flight=undefined;this.controller=undefined;}}
  })();
  this.flight={operation,promise};return promise;
 }
}
