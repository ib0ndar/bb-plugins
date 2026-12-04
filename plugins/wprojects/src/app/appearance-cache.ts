import type { AppearanceRecord, Entity } from '../appearance-contract';
const key=(entity:Entity)=>`${entity.kind}:${entity.id}`;
/** Mounted consumers only; coalesce one turn's requests into bounded RPC batches. */
export function createAppearanceCache(read:(entities:Entity[],revisions:Record<string,string>)=>Promise<{records:Record<string,AppearanceRecord>;errors:string[]}>) {
  const records=new Map<string,AppearanceRecord>();const active=new Map<string,{entity:Entity;listeners:Set<()=>void>}>();
  const pending=new Set<string>();let scheduled=false;let generation=0;
  function queue(id:string){pending.add(id);if(!scheduled){scheduled=true;queueMicrotask(()=>void flush());}}
  async function flush(){scheduled=false;const ids=[...pending].filter(id=>active.has(id));pending.clear();const current=generation;
    for(let i=0;i<ids.length;i+=100){const batch=ids.slice(i,i+100);try{const result=await read(batch.map(id=>active.get(id)!.entity),Object.fromEntries(batch.flatMap(id=>{const record=records.get(id);return record?[[id,record.revision]]:[];})));if(current!==generation)continue;for(const id of batch){const value=result.records[id];if(value&&value.revision!==records.get(id)?.revision){records.set(id,value);active.get(id)?.listeners.forEach(fn=>fn());}}}catch{/* last known remains navigable; editor owns actionable read errors */}}
  }
  return {get:(entity:Entity)=>records.get(key(entity)),subscribe(entity:Entity,listener:()=>void){const id=key(entity);let entry=active.get(id);if(!entry){entry={entity,listeners:new Set()};active.set(id,entry);queue(id);}entry.listeners.add(listener);return()=>{entry!.listeners.delete(listener);if(!entry!.listeners.size)active.delete(id);};},invalidate(){generation++;for(const id of active.keys())queue(id);}};
}
