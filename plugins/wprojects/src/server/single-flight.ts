/** Join pending reads for at most 5000 ms; completed values are never cached.
 * May return data older than the caller; never use for authority decisions. */
export class SingleFlight<K,V> {
 private pending=new Map<K,{work:Promise<V>;started:number}>();
 private closed=false;
 constructor(private observe?:(joined:boolean)=>void){}
 run(key:K,load:()=>Promise<V>):Promise<V>{
  if(this.closed)return Promise.reject(Error('Single-flight reads are closed'));
  const pending=this.pending.get(key),existing=pending&&performance.now()-pending.started<5000?pending:undefined;
  try{this.observe?.(existing!==undefined);}catch{/* Diagnostics never affect reads. */}
  if(existing)return existing.work;
  const work=Promise.resolve().then(load),entry={work,started:performance.now()};this.pending.set(key,entry);
  void work.finally(()=>{if(this.pending.get(key)===entry)this.pending.delete(key);}).catch(()=>{});
  return work;
 }
 close(){this.closed=true;this.pending.clear();}
}
