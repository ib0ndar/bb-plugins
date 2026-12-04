// Display reads only. Navigation and action guards keep their own fresh RPCs.
// One request owns each key; overlapping gate consumers batch their union.
export function createPresentationReads<T>(fetch: (keys: readonly string[]) => ReadonlyMap<string, Promise<T>>, maxAgeMs = 1000) {
  type Entry = { promise: Promise<T>; started: boolean; at: number; settled: boolean };
  const entries = new Map<string, Entry>();
  const queue = new Map<string, { entry: Entry; resolve: (value:T)=>void; reject:(error:unknown)=>void }>();
  const listeners = new Set<()=>void>();
  let scheduled = false;
  let shape = '';
  function prune() {for(const [id,item] of entries) if(entries.size>512 && item.settled)entries.delete(id);}
  function read(key:string): Promise<T> {
    const hit = entries.get(key);
    if (hit && (!hit.settled || Date.now()-hit.at < maxAgeMs)) return hit.promise;
    let resolve!:(value:T)=>void, reject!:(error:unknown)=>void;
    const entry:Entry = { promise:new Promise<T>((yes,no)=>{resolve=yes;reject=no;}), started:false, at:Date.now(), settled:false };
    entries.delete(key); entries.set(key,entry);
    queue.set(key,{entry,resolve,reject});
    if (!scheduled) {
      scheduled=true;
      queueMicrotask(()=>{
        scheduled=false;
        const batch=[...queue];queue.clear();
        batch.forEach(([,item])=>{item.entry.started=true;item.entry.at=Date.now();});
        // Dispatch the union together, but each key owns its own settlement.
        void Promise.resolve().then(()=>fetch(batch.map(([id])=>id))).then(reads=>{
          for(const [id,item] of batch) {
            const result=reads.get(id) ?? Promise.reject(new Error('Presentation read unavailable'));
            void result.then(value=>{
              item.entry.settled=true;
              item.resolve(value);
              prune();
            },error=>{if(entries.get(id)===item.entry)entries.delete(id);item.reject(error);});
          }
        },error=>{for(const [id,item] of batch){if(entries.get(id)===item.entry)entries.delete(id);item.reject(error);}});
        // Bound completed display results; never evict in-flight ownership.
        prune();
      });
    }
    return entry.promise;
  }
  function invalidate(keys?:readonly string[], notify=false) {
    for(const key of keys ?? [...entries.keys()]) {
      // All listeners in the same turn join the not-yet-started replacement.
      if(entries.get(key)?.started)entries.delete(key);
    }
    if(notify)listeners.forEach(fn=>fn());
  }
  return {
    read,
    invalidate,
    /** Shared host shape prevents each mounted hook invalidating the same change. */
    shape(next:string) {if(shape!==next){shape=next;invalidate();}},
    subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
    reset(){entries.clear();queue.clear();shape='';},
  };
}
