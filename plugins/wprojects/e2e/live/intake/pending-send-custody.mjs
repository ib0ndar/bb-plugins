import assert from 'node:assert/strict';
import {until} from '../harness.mjs';
const prefix='bb-pending-send/';
function parsedCandidates(rawCandidates){
 return rawCandidates.map(([key,raw])=>{
  try{return {key,raw,scope:JSON.parse(key.slice(prefix.length)),journal:JSON.parse(raw)};}
  catch(error){return {key,raw,error:String(error)};}
 });
}
// Only reads the real document/storage/lock manager. Private owner status is not
// exposed by the host; record that limit rather than inventing an internal status.
export async function journalSnapshot(page){
 const snapshot=await page.evaluate(async()=>{
  const value={origin:location.origin,at:Date.now(),freshDocument:window.opener===null&&performance.getEntriesByType('navigation')[0]?.type==='navigate',rawCandidates:[],banners:[]};
  try{value.rawCandidates=Object.entries(sessionStorage).filter(([key])=>key.startsWith('bb-pending-send/'));}catch(error){value.storageError=String(error);}
  try{value.locks=await navigator.locks.query();}catch(error){value.locksError=String(error);}
  value.banners=[...document.querySelectorAll('[role="status"]')].map(node=>node.textContent).filter(text=>/Restoring pending sends|Reload recovery unavailable|Not saved for reload|Kept in this tab/.test(text));
  return value;
 });
 snapshot.candidates=parsedCandidates(snapshot.rawCandidates);
 snapshot.journalStatus={privateStatus:'NOT_EXPOSED',banners:snapshot.banners,source:'passive storage / lock / banner observations'};
 return snapshot;
}
export function assertJournalReady(snapshot,data){
 try{
  assert(!snapshot.storageError&&!snapshot.locksError,'Storage and Web Locks must be readable');
  // A fresh no-opener tab has no copied journal. Thus the matching unique
  // journal lock belongs to this document; reload/duplicate attribution refuses.
  assert(snapshot.freshDocument,'Fresh no-opener navigation required for lock attribution');
  const candidates=parsedCandidates(snapshot.rawCandidates);assert.equal(candidates.length,1,'Exactly one journal scope required');
  const {key,scope,journal,error}=candidates[0];assert(!error,'Malformed journal/scope');
  assert(Array.isArray(scope)&&scope.length===4&&scope[0]===snapshot.origin&&scope[2]===data,'Wrong journal scope');
  assert(typeof scope[1]==='string'&&scope[1].length&&typeof scope[3]==='string'&&scope[3].length,'Known host and identity required');
  if(scope[3]!=='signed-out'){const identity=JSON.parse(scope[3]);assert(Array.isArray(identity)&&identity.length===3&&identity.every(v=>typeof v==='string'&&v.length),'Invalid account identity');}
  assert.equal(journal.version,1);assert.match(journal.journalId,/^[a-f0-9-]{36}$/i);assert.deepEqual(journal.entries,[],'Fresh journal must start empty');
  const lockName=`bb-pending-send/${key}/${journal.journalId}`,held=snapshot.locks?.held?.filter(lock=>lock.name===lockName);
  assert.equal(held?.length,1,'Exactly one real held journal lock required');assert.equal(held[0].mode,'exclusive');assert(held[0].clientId,'Lock holder identity required');
  assert(!snapshot.locks.pending.some(lock=>lock.name===lockName),'Journal lock still pending');
  assert(!snapshot.banners.some(text=>/Restoring pending sends|Reload recovery unavailable|Not saved for reload/.test(text)),'Journal recovery is not ready');
  return {key,journalId:journal.journalId,lock:held[0],status:'OWNED_STORAGE_AND_LOCK_OBSERVED',attribution:'fresh no-opener tab; unique journal ID'};
 }catch(cause){const error=new Error('Journal ownership/storage preflight refused: '+cause.message,{cause});error.code='JOURNAL_PREFLIGHT_REFUSED';error.journalEvidence=snapshot;throw error;}
}
export async function journalPreflight(page,data){
 let last;
 try{return await until(async()=>{const snapshot=await journalSnapshot(page);try{return {...snapshot,admission:assertJournalReady(snapshot,data)};}catch(error){last=error;return false;}},'journal readiness before arm',5000);}
 catch(error){throw last??error;}
}
// Observe actual sessionStorage writes through CDP. Never patch Storage or the app.
export async function custodyTrace(page,marker){
 const samples=[];let session,finished=false;
 try{
  session=await page.context().newCDPSession(page);const origin=new URL(page.url()).origin;
  await session.send('DOMStorage.enable');
  const {frameTree}=await session.send('Page.getFrameTree');
  const {storageKey}=await session.send('Storage.getStorageKeyForFrame',{frameId:frameTree.frame.id});
  const values=new Map((await session.send('DOMStorage.getDOMStorageItems',{storageId:{storageKey,isLocalStorage:false}})).entries);
  const sample=kind=>{
   const rawCandidates=[...values].filter(([key])=>key.startsWith(prefix)),parsed=rawCandidates.map(([key,raw])=>{try{return {key,entries:JSON.parse(raw).entries??[]};}catch(error){return {key,error:String(error)};}});
   const entries=parsed.flatMap(value=>Array.isArray(value.entries)?value.entries:[]).filter(entry=>JSON.stringify(entry).includes(marker));
   samples.push({kind,at:Date.now(),rawCandidates,parseErrors:parsed.filter(value=>value.error),count:entries.length,entries});
  };
  const belongs=e=>!e.storageId.isLocalStorage&&(e.storageId.securityOrigin===origin||e.storageId.storageKey===storageKey);
  for(const event of ['domStorageItemAdded','domStorageItemUpdated'])session.on('DOMStorage.'+event,e=>{if(belongs(e)){values.set(e.key,e.newValue);sample(event);}});
  session.on('DOMStorage.domStorageItemRemoved',e=>{if(belongs(e)){values.delete(e.key);sample('removed');}});
  session.on('DOMStorage.domStorageItemsCleared',e=>{if(belongs(e)){values.clear();sample('cleared');}});
  sample('initial');
  return {samples,count:()=>samples.at(-1).count,async finish(){if(!finished){sample('final');finished=true;await session.detach();}return samples;}};
 }catch(error){error.custodyEvidence={samples,error:String(error)};await session?.detach().catch(()=>{});throw error;}
}
export async function retainJournalEvidence(page,trace){
 const evidence={samples:trace?.samples??[]};
 if(!page)return {...evidence,snapshot:{status:'NOT_CREATED'}};
 try{evidence.snapshot=await journalSnapshot(page);}catch(error){evidence.snapshot={error:String(error)};}
 try{if(trace)evidence.samples=await trace.finish();}catch(error){evidence.finishError=String(error);}
 return evidence;
}
export function assertRetiredOnce(samples,submission){
 const counts=samples.map(s=>s.count).filter((count,i,all)=>!i||count!==all[i-1]);
 assert.deepEqual(counts,[0,1,0],'Sender custody must be created once, retired once, never resurrected');
 const owned=samples.filter(s=>s.count===1);
 assert(owned.length&&owned.every(s=>s.entries[0].submissionIds.includes(submission)),'Exact sender submission custody');
}
