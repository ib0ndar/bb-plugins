// Exact P4 checks only. No exceptions are added to the shared upgrade comparators.
import assert from 'node:assert/strict';
export interface P4CustodySnapshot {kv:unknown[];metadata:unknown[];queues:unknown[]}
export function completedP4TimerPass(state:any,before:any,since:number):boolean{
 return typeof state?.lastAt==='number'&&state.lastAt>=since&&state.lastAt>before.lastAt&&state.startedAt===before.startedAt&&state.lastDeliveredAt===state.lastAt&&state.cycle===undefined&&state.lastError===undefined;
}
export function sameP4Custody(before:P4CustodySnapshot,after:P4CustodySnapshot){
 assert.deepEqual(after,before,'P4 discovery changed KV/journal, metadata or queued custody');
}
export function retainedP4Thread(row:{archivedAt?:number|null},metadata:Record<string,unknown>,expected:Record<string,unknown>){
 assert.equal(row.archivedAt,null,'P4 resolved fixture archived without admitted execution');
 assert.deepEqual(metadata,expected,'P4 resolution/custody bytes changed');
}
export function reopenedP4Thread(row:{archivedAt?:number|null},metadata:Record<string,unknown>,expected:Record<string,unknown>,since:number){
 assert.equal(row.archivedAt,null);assert.equal(metadata.resolved,false);
 assert(typeof metadata.reopenedAt==='number'&&metadata.reopenedAt>=since,'Owner reopen clock missing');
 for(const key of ['resolvedAt','closeReason','closedAt','verifiedCloseId'])assert.equal(metadata[key],undefined,`Reopen kept ${key}`);
 const strip=(m:Record<string,unknown>)=>Object.fromEntries(Object.entries(m).filter(([key])=>!['resolved','resolvedAt','closeReason','closedAt','verifiedCloseId','reopenedAt'].includes(key)));
 assert.deepEqual(strip(metadata),strip(expected),'Reopen changed unrelated custody metadata');
}
export function heldP4Manifest(result:any){
 assert.equal(result?.ok,true,'P4 discovery refused');
 assert.equal(result.archive?.authority,'discovery-only');
 assert.equal(result.archive?.execution?.enabled,false,'Diagnostic capability admitted execution');
 for(const field of ['native-runtime-admission','native-closure','source-exclusion','environment-users','owner-confirmation','durable-effects','review-custody','recovery'])assert(result.archive.incomplete?.includes(field),`Missing incomplete section: ${field}`);
 assert(result.archive.rows.every((r:any)=>r.disposition==='retained'),'P4 diagnostic admitted a member');
 if(result.archive.native?.status==='held')assert.equal(result.archive.native.diagnostic?.execution,'held');
 return result.archive;
}
