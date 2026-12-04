/** Revocation generations are process-local. They attest plugin authority only;
 * host authority checks and the final pre-SDK comparison remain mandatory. */
export const REVOKERS=['transition','replacement','reparent','disable','resolve','archive','delete'] as const;
export type AuthorityKind='transition'|'thread';
/** A thread row an authority decision relied on, as the claim saw it. */
export interface ChainHop{id:string;projectId:string;parentThreadId:string|null;archived:boolean}
/** A captured fence. `chain` is what the pre-SDK host check compares, never the live index. */
export type Fence=(()=>boolean)&{chain?:readonly ChainHop[]};
/** Adds caller cancellation to a fence without dropping its captured chain (the pre-SDK host check needs it). */
export const whileLive=(fence:Fence,signal?:AbortSignal):Fence=>Object.assign(()=>!signal?.aborted&&fence(),{chain:fence.chain});
export class AuthorityFence {
 /** Monotonic per key: every begin and every end of a revocation advances it. */
 private generations=new Map<string,number>();
 /** Revocations of a key still running. Overlapping revocations of one key
  * each count, so no interleaving of their ends can look settled early. */
 private inflight=new Map<string,number>();
 /** The adapter's synchronous view of the listed threads and their ancestors, captured with the fence. */
 chain?:(project:string,threads:readonly string[])=>ChainHop[];
 private key(kind:AuthorityKind,id:string){return kind+':'+id;}
 private bump(key:string){this.generations.set(key,(this.generations.get(key)??0)+1);}
 capture(project:string,threads:readonly string[]):Fence{return this.snapshot(project)(threads);}
 /** Roots/coordinator can be discovered by host reads. Retain their pre-read
  * generations, then select only the rows this effect actually depends on, ancestors included.
  * A key with a revocation in flight at capture never authorizes: commits do
  * not re-read the host after capturing. The check also needs no revocation in
  * flight now and the generation unchanged since capture. */
 snapshot(project:string):(threads:readonly string[])=>Fence{
  const captured=new Map(this.generations);
  const busy=new Set([...this.inflight].filter(([,count])=>count>0).map(([key])=>key));
  return threads=>{
   const chain=this.chain?.(project,threads)??[];
   const keys=[this.key('transition',project),...new Set([...threads,...chain.map(hop=>hop.id)].map(id=>this.key('thread',id)))];
   return Object.assign(()=>keys.every(key=>!busy.has(key)&&!(this.inflight.get(key)??0)&&(this.generations.get(key)??0)===(captured.get(key)??0)),{chain});
  };
 }
 /** Opens a revocation of `kind:id`; the returned end is idempotent. Used where
  * the revocation spans more than one write (resolve: revoke, walk, mark). */
 begin(kind:AuthorityKind,id:string):()=>void{
  const key=this.key(kind,id);
  this.inflight.set(key,(this.inflight.get(key)??0)+1);this.bump(key);
  let open=true;
  return ()=>{
   if(!open)return;open=false;
   const left=(this.inflight.get(key)??1)-1;
   if(left>0)this.inflight.set(key,left);else this.inflight.delete(key);
   this.bump(key);
  };
 }
 async revoke<T>(kind:AuthorityKind,id:string,write:()=>Promise<T>):Promise<T>{
  const end=this.begin(kind,id);
  try{return await write();}finally{end();}
 }
 /** True while any revocation of these threads is running. */
 revoking(threads:readonly string[]):boolean{return threads.some(id=>(this.inflight.get(this.key('thread',id))??0)>0);}
 /** Core archive/delete events arrive after commit. No I/O or await here:
  * publish their observation atomically; the host still owns external authority. */
 observed(id:string){this.bump(this.key('thread',id));}
}
const fences=new WeakMap<object,AuthorityFence>();
/** One fence shared by services of the same adapter; no cross-instance state. */
export function authorityFence(adapter:object):AuthorityFence{
 let fence=fences.get(adapter);if(!fence){fence=new AuthorityFence();fences.set(adapter,fence);}return fence;
}
