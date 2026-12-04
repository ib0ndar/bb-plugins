import { RESULT_PREVIEW_MAX } from '../server/report-message';
import {routeViewSchema} from '../shell-contract';
import {waitingSchema,questionSchema} from '../server/waiting';
import {latestWorkSchema} from '../server/work-outcome-view';
import type {EnabledProjectState} from '../types';
// Presentation only: never use these facts to authorize an action or navigation.
import { z } from 'zod';
import type { OutcomeView, ProjectThread } from '../types';
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'> & Partial<Pick<globalThis.Storage,'length'|'key'>>;
const PREFIX='wprojects:tasks:v1:';
const KEEP=100;
const route=routeViewSchema;
const outcome = z.object({since:z.number().finite(),reopenedAt:z.number().finite().optional(),taskManaged:z.boolean().optional(),role:z.string().max(200).optional(),route:route.optional(),taskStatus:z.enum(['queued','error','needs-you','working','needs-attention','blocked','ready','done']).optional(),taskReason:z.string().max(2000).optional(),nextActor:z.string().max(200).nullable().optional()});
const schema = z.object({version:z.literal(1),outcomes:z.record(z.string(),z.unknown()),marks:z.record(z.string(),z.unknown()),lastResults:z.record(z.string(),z.unknown()),waiting:waitingSchema.optional(),questions:z.record(z.string(),questionSchema).optional(),turnOutcomes:z.record(z.string(),latestWorkSchema).optional(),cutover:z.unknown().optional()});
export interface TaskSnapshot extends Pick<EnabledProjectState,'waiting'|'questions'|'turnOutcomes'> {outcomes:Record<string,OutcomeView>;marks:Record<string,boolean>;lastResults:Record<string,string>;cutover?:number}
const MAX_BYTES=600000;
const bounded=<T,>(values:Record<string,T>)=>Object.fromEntries(Object.entries(values).slice(-2000));
const validEntries=<T,>(values:Record<string,unknown>,entry:z.ZodType<T>):Record<string,T>=>Object.fromEntries(Object.entries(values).flatMap(([id,value])=>{const parsed=entry.safeParse(value);return parsed.success?[[id,parsed.data]]:[];}));
const decode=(value:z.infer<typeof schema>):TaskSnapshot=>({...(value.waiting?{waiting:value.waiting}:{}),...(value.questions?{questions:value.questions}:{}),...(value.turnOutcomes?{turnOutcomes:value.turnOutcomes}:{}),outcomes:validEntries(value.outcomes,outcome),marks:validEntries(value.marks,z.boolean()),lastResults:validEntries(value.lastResults,z.string().max(RESULT_PREVIEW_MAX)),...(typeof value.cutover==='number' && Number.isFinite(value.cutover)?{cutover:value.cutover}:{})});
export function createTaskSnapshots(storage:()=>Storage=()=>localStorage) {
  const cache=new Map<string,TaskSnapshot>();
  const serialized=new Map<string,string>();
  const key=(id:string)=>`${PREFIX}${id}`;
  const remember=(id:string,value:TaskSnapshot)=>{cache.set(id,value);if(cache.size>100){const oldest=cache.keys().next().value!;cache.delete(oldest);serialized.delete(oldest);}};
  /**
   * Keeps the newest KEEP snapshots by the save time each stored payload carries (owner decision `qst_mvqcr4sevh`).
   * Every prune reads each stored payload's `savedAt` from its tail (written last by this and the previous version) and
   * parses none; a payload without that tail counts as oldest. An older client after a rollback writes, rewrites and
   * prunes the same keys, so no copy of the times is kept between writes.
   */
  const prune=(disk:Storage,current:string)=>{
    if(!disk.key || disk.length===undefined)return;
    const stored:{name:string;at:number}[]=[];
    for(let i=0;i<disk.length;i++){
      const name=disk.key(i);if(!name?.startsWith(PREFIX))continue;
      const tail=name===key(current)?undefined:/"savedAt":(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\}$/.exec(disk.getItem(name)?.slice(-48) ?? '');
      stored.push({name,at:name===key(current)?Infinity:tail?Number(tail[1]):0});
    }
    stored.sort((a,b)=>a.at-b.at || a.name.localeCompare(b.name));
    for(const entry of stored.slice(0,Math.max(0,stored.length-KEEP))){disk.removeItem(entry.name);const id=entry.name.slice(PREFIX.length);cache.delete(id);serialized.delete(id);}
  };
  return {
    get(id:string):TaskSnapshot|undefined {
      if(cache.has(id))return cache.get(id);
      try {
        const raw=storage().getItem(key(id));if(!raw || raw.length>MAX_BYTES)return;
        const value=schema.parse(JSON.parse(raw));
        if([value.outcomes,value.marks,value.lastResults].some(v=>Object.keys(v).length>2000))return;
        const snapshot=decode(value);remember(id,snapshot);serialized.set(id,JSON.stringify({version:1,...snapshot}));return snapshot;
      } catch {return;}
    },
    set(id:string,value:TaskSnapshot) {
      const parsed=schema.safeParse({version:1,...value,outcomes:bounded(value.outcomes),marks:bounded(value.marks),lastResults:bounded(value.lastResults)});
      if(!parsed.success)return;
      const snapshot=decode(parsed.data);const raw=JSON.stringify({version:1,...snapshot});if(serialized.get(id)===raw)return;
      remember(id,snapshot);serialized.set(id,raw);
      try {const disk=storage();const saved=JSON.stringify({version:1,...snapshot,savedAt:Date.now()});if(saved.length<=MAX_BYTES)disk.setItem(key(id),saved);else disk.removeItem(key(id));prune(disk,id);} catch { /* Memory survives denied/full storage. */ }
    },
    clear(id:string){cache.delete(id);serialized.delete(id);try{storage().removeItem(key(id));}catch{/* best effort */}},
  };
}
export const taskSnapshots=createTaskSnapshots();

/** Current membership, lifecycle and successful marks always win over display history. */
export function reconcileTaskSnapshot(snapshot:TaskSnapshot,threads:readonly ProjectThread[],marks:Readonly<Record<string,boolean>>):TaskSnapshot {
  const ids=new Set(threads.map(t=>t.id));
  for(const e of snapshot.waiting?.attention??[])if(e.role==='coordinator')ids.add(e.threadId);
  return {
    ...(snapshot.waiting?{waiting:snapshot.waiting}:{}),
    ...(snapshot.questions?{questions:Object.fromEntries(Object.entries(snapshot.questions).filter(([id])=>ids.has(id)))}:{}),
    ...(snapshot.turnOutcomes?{turnOutcomes:Object.fromEntries(Object.entries(snapshot.turnOutcomes).filter(([id])=>ids.has(id)))}:{}),
    outcomes:Object.fromEntries(Object.entries(snapshot.outcomes).filter(([id])=>ids.has(id)).map(([id,value])=>[id,{...value,...(value.route?{route:{...value.route,retrying:false,queued:false}}:{})}])),
    marks:Object.fromEntries(threads.filter(t=>t.archivedAt!=null || t.id in marks || t.id in snapshot.marks).map(t=>[t.id,t.archivedAt!=null || (marks[t.id] ?? snapshot.marks[t.id])===true])),
    lastResults:Object.fromEntries(Object.entries(snapshot.lastResults).filter(([id])=>ids.has(id))),
    ...(snapshot.cutover!==undefined?{cutover:snapshot.cutover}:{}),
  };
}
