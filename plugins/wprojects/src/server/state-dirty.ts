// Diagnostic aggregation only. No read admission or refresh scheduling.
export const STATE_DIRTY_WINDOW_MS=60_000;
export const STATE_CHANGE_KINDS=['created','active','idle','failed','archived','unarchived','deleted','parent','queued','dispatched','cancelled','interaction','read-state','title','environment','metadata'] as const;
export type StateChangeKind=typeof STATE_CHANGE_KINDS[number];
type Source='publish'|'interaction'|'realtime';
export function createStateDirtyCounts(log:(line:string)=>void,now=Date.now){
 const kinds=new Map<string,Partial<Record<StateChangeKind,number>>>();
 let since=now();const pending=new Map<string,Record<Source,number>>();
 return {
  // Called on the signal hot path: no clock, log or host work.
  count(projectId:string,source:Source,kind?:StateChangeKind){
   if(kind){const row=kinds.get(projectId)??{};row[kind]=(row[kind]??0)+1;kinds.set(projectId,row);}
   let counts=pending.get(projectId);
   if(!counts){counts={publish:0,interaction:0,realtime:0};pending.set(projectId,counts);}
   counts[source]++;
  },
  flush(){
   const at=now(),windowMs=at-since;if(windowMs<STATE_DIRTY_WINDOW_MS)return;
   since=at;const rows=[...pending];pending.clear();
   for(const [projectId,counts] of rows){
    if(projectId!==''&&!/^proj_[a-zA-Z0-9]+$/.test(projectId))continue;
    try{log('wprojects-state-dirty '+JSON.stringify({projectId,windowMs,counts,...(kinds.has(projectId)?{kinds:kinds.get(projectId)}:{})}));}catch{/* Diagnostics cannot change state work. */}
   }
   kinds.clear();
  },
 };
}
