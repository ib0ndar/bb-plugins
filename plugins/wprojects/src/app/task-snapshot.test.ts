import { expect, it, vi } from 'vitest';
import { createTaskSnapshots, reconcileTaskSnapshot } from './task-snapshot';
import { makeThread } from './test-utils';
const facts={outcomes:{thr_a:{since:100,taskManaged:true,route:{loop:false,retrying:true,retried:false,failedTwice:false,deliveryFailed:false,queued:true}}},marks:{thr_a:false},lastResults:{thr_a:'Result'},cutover:10};
const thread=makeThread({id:'thr_a',parentId:'coord',updatedAt:100});
it('restores outcomes, marks, results and cutover after a storage-only reload',()=>{
 const entries=new Map<string,string>();const storage=()=>({getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}});
 createTaskSnapshots(storage).set('coord',facts);
 expect(createTaskSnapshots(storage).get('coord')).toEqual(facts);
 expect(createTaskSnapshots(storage).get('foreign')).toBeUndefined();
 const store=createTaskSnapshots(storage);store.clear('coord');expect(createTaskSnapshots(storage).get('coord')).toBeUndefined();
});
it('ignores invalid, oversized and denied storage without breaking memory presentation',()=>{
 for(const raw of ['{','[]','x'.repeat(600001)])expect(createTaskSnapshots(()=>({getItem:()=>raw,setItem:()=>{},removeItem:()=>{}})).get('coord')).toBeUndefined();
 const store=createTaskSnapshots(()=>{throw Error('denied');});store.set('coord',facts);expect(store.get('coord')).toEqual(facts);store.clear('coord');expect(store.get('coord')).toBeUndefined();
});
it('fresh closure and archive beat cached open, fresh false reopens, removed ids disappear',()=>{
 expect(reconcileTaskSnapshot(facts,[thread],{thr_a:true}).marks.thr_a).toBe(true);
 expect(reconcileTaskSnapshot(facts,[{...thread,archivedAt:200}],{thr_a:false}).marks.thr_a).toBe(true);
 expect(reconcileTaskSnapshot({...facts,marks:{thr_a:true}},[thread],{thr_a:false}).marks.thr_a).toBe(false);
 expect(reconcileTaskSnapshot(facts,[],{})).toMatchObject({outcomes:{},marks:{},lastResults:{}});
});
it('snapshot routing never fabricates working or queued activity while native facts refresh',()=>{
 const display=reconcileTaskSnapshot(facts,[thread],{});
 expect(display.outcomes.thr_a?.route).toMatchObject({retrying:false,queued:false});
});
it('bounds saved records and validates before use',()=>{
 const store=createTaskSnapshots(()=>{throw Error('denied');});const marks=Object.fromEntries(Array.from({length:2200},(_,i)=>[`thr_${i}`,false]));
 store.set('coord',{outcomes:{},marks,lastResults:{}});expect(Object.keys(store.get('coord')!.marks)).toHaveLength(2000);
});
it('does not rewrite unchanged snapshots during repeated renders',()=>{
 let writes=0;const store=createTaskSnapshots(()=>({getItem:()=>null,setItem:()=>{writes++;},removeItem:()=>{}}));store.set('coord',facts);store.set('coord',facts);expect(writes).toBe(1);
});
it('round trips every OutcomeView status field through persisted storage',()=>{
 const entries=new Map<string,string>();const storage=()=>({getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}});
 const value={...facts,outcomes:{thr_a:{...facts.outcomes.thr_a,taskStatus:'blocked' as const,taskReason:'Waiting for dependency',nextActor:null}}};
 createTaskSnapshots(storage).set('coord',value);
 expect(createTaskSnapshots(storage).get('coord')).toEqual(value);
});
it('drops malformed entries independently while keeping valid rows on write and reload',()=>{
 const entries=new Map<string,string>();const storage=()=>({getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}});
 const mixed={...facts,outcomes:{...facts.outcomes,bad:{since:'invalid',ownerDirect:false}},marks:{...facts.marks,bad:'invalid'},lastResults:{...facts.lastResults,bad:500}};
 entries.set('wprojects:tasks:v1:coord',JSON.stringify({version:1,...mixed}));
 expect(createTaskSnapshots(storage).get('coord')).toEqual(facts);
 entries.set('wprojects:tasks:v1:badcutover',JSON.stringify({version:1,...facts,cutover:'invalid'}));
 const {cutover:_,...withoutCutover}=facts;expect(createTaskSnapshots(storage).get('badcutover')).toEqual(withoutCutover);
 const store=createTaskSnapshots(storage);store.set('coord',mixed as any);
 expect(store.get('coord')).toEqual(facts);
 expect(createTaskSnapshots(storage).get('coord')).toEqual(facts);
});
it('prunes persisted old coordinators across independent store lifetimes',()=>{
 const entries=new Map<string,string>();entries.set('unrelated','keep');
 const storage=()=>({get length(){return entries.size;},key:(i:number)=>[...entries.keys()][i]??null,getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}});
 for(let i=0;i<101;i++)createTaskSnapshots(storage).set(`coord_${String(i).padStart(3,'0')}`,facts);
 expect([...entries.keys()].filter(k=>k.startsWith('wprojects:tasks:v1:'))).toHaveLength(100);
 expect(createTaskSnapshots(storage).get('coord_000')).toBeUndefined();
 expect(createTaskSnapshots(storage).get('coord_100')).toEqual(facts);expect(entries.get('unrelated')).toBe('keep');
});
it('round-trips waiting, native question and turn-bound DTOs through storage',()=>{
 const entries=new Map<string,string>(),storage=()=>({getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}});
 const value={...facts,waiting:{revision:'r',attention:[],ready:[]},questions:{thr_a:{kind:'approval' as const,text:'Waiting for approval'}},turnOutcomes:{thr_a:{latestWorkTurn:'t',running:false,state:'outcome' as const,hasAnyOutcome:true,outcome:{outcomeId:'o',threadId:'thr_a',kind:'result' as const,summary:'exact summary',createdAt:2}}}};
 createTaskSnapshots(storage).set('coord',value);expect(createTaskSnapshots(storage).get('coord')).toEqual(value);
});

it('rejects oversized result entries on write and persisted reload, preserving valid results',()=>{
 const entries=new Map<string,string>();const storage=()=>({getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}});
 const value={...facts,lastResults:{short:'x'.repeat(200),long:'x'.repeat(201)}};
 const expected={...facts,lastResults:{short:'x'.repeat(200)}};
 entries.set('wprojects:tasks:v1:coord',JSON.stringify({version:1,...value}));
 expect(createTaskSnapshots(storage).get('coord')).toEqual(expected);
 const store=createTaskSnapshots(storage);store.set('coord',value);expect(store.get('coord')).toEqual(expected);
 expect(createTaskSnapshots(storage).get('coord')).toEqual(expected);
});

it('strips retired action fields from historical snapshots and retains display facts',()=>{
 const waiting={revision:'old',attention:[],ready:[{id:'o',kind:'result',threadId:'thr_a',title:'Old',role:'direction',text:'Done',at:1,openId:'thr_a',mark:'✓',actions:['accept','return']}]};
 const raw=JSON.stringify({version:1,...facts,waiting});
 const restored=createTaskSnapshots(()=>({getItem:()=>raw,setItem:()=>{},removeItem:()=>{}})).get('coord')!;
 expect(restored.waiting?.ready[0]).not.toHaveProperty('actions');
 expect(restored.waiting?.ready[0]?.text).toBe('Done');
});

// Payload-free pruning (versioned-project-state 2.4).
const enumerable=()=>{const entries=new Map<string,string>();return {entries,storage:()=>({get length(){return entries.size;},key:(i:number)=>[...entries.keys()][i]??null,getItem:(k:string)=>entries.get(k)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},removeItem:(k:string)=>{entries.delete(k);}})};};
const parses=(job:()=>void)=>{const parse=JSON.parse;const seen:number[]=[];JSON.parse=((text:string,reviver?:Parameters<typeof parse>[1])=>{seen.push(text.length);return parse(text,reviver);}) as typeof parse;try{job();}finally{JSON.parse=parse;}return seen;};
const old=(i:number)=>JSON.stringify({version:1,...facts,savedAt:i});
it('prunes 120 stored snapshots by their savedAt tails, parsing none, from any store lifetime',()=>{
 const {entries,storage}=enumerable();
 for(let i=0;i<120;i++)entries.set(`wprojects:tasks:v1:old${String(i).padStart(3,'0')}`,old(i));
 entries.set('wprojects:tasks:v1:broken','{"version":1');// no savedAt tail: counted oldest
 const store=createTaskSnapshots(storage);
 expect(parses(()=>store.set('coord',facts))).toEqual([]);
 expect([...entries.keys()].filter(k=>k.startsWith('wprojects:tasks:v1:'))).toHaveLength(100);
 expect(entries.has('wprojects:tasks:v1:broken')).toBe(false);
 expect(entries.has('wprojects:tasks:v1:old020')).toBe(false);expect(entries.has('wprojects:tasks:v1:old021')).toBe(true);
 for(const writer of [store,createTaskSnapshots(storage)])expect(parses(()=>writer.set(`next${Math.random()}`,facts))).toEqual([]);
 expect([...entries.keys()].filter(k=>k.startsWith('wprojects:tasks:v1:'))).toHaveLength(100);
});
it('keeps snapshots written by the previous version readable',()=>{
 const {storage}=enumerable();const disk=storage();
 disk.setItem('wprojects:tasks:v1:coord',old(5));
 expect(createTaskSnapshots(storage).get('coord')).toEqual(facts);
 createTaskSnapshots(storage).set('other',facts);
 expect(createTaskSnapshots(storage).get('coord')).toEqual(facts);
});
/** The previous version's write (edade058 task-snapshot.ts:24-50): the payload, then a prune over every stored payload; no index. */
function legacyWrite(entries:Map<string,string>,id:string,at:number){
 const prefix='wprojects:tasks:v1:';entries.set(prefix+id,old(at));
 const stored=[...entries.keys()].filter(k=>k.startsWith(prefix)).map(k=>({k,at:k===prefix+id?Infinity:JSON.parse(entries.get(k)!).savedAt as number})).sort((a,b)=>a.at-b.at||a.k.localeCompare(b.k));
 for(const entry of stored.slice(0,Math.max(0,stored.length-100)))entries.delete(entry.k);
}
it('evicts by every stored save time: an older client rewrote, added or back-dated snapshots between two writes',()=>{
 const {entries,storage}=enumerable(),prefix='wprojects:tasks:v1:',now=vi.spyOn(Date,'now');
 const p=(i:number)=>`p${String(i).padStart(3,'0')}`;
 /** Stored id → savedAt, read back from every payload. */
 const stored=()=>Object.fromEntries([...entries.keys()].filter(k=>k.startsWith(prefix)).map(k=>[k.slice(prefix.length),JSON.parse(entries.get(k)!).savedAt as number]));
 const newest=(times:Record<string,number>)=>Object.fromEntries(Object.entries(times).sort((a,b)=>b[1]-a[1]).slice(0,100));
 try{
  const store=createTaskSnapshots(storage);
  for(let i=0;i<100;i++){now.mockReturnValue(1000+i);store.set(p(i),{...facts,lastResults:{i:String(i)}});}
  // Rolled back: the older client rewrites p000 and p099 and adds q; its own prune removes p001.
  legacyWrite(entries,p(0),5000);legacyWrite(entries,p(99),5001);legacyWrite(entries,'q',5002);
  let model=stored();expect(model).not.toHaveProperty(p(1));
  // Upgraded again: the next write keeps exactly the newest 100 by their stored times.
  now.mockReturnValue(6000);
  const work=parses(()=>createTaskSnapshots(storage).set('r',facts));
  model={...model,r:6000};
  expect(stored()).toEqual(newest(model));
  expect(stored()).toMatchObject({[p(0)]:5000,[p(99)]:5001,q:5002,r:6000});
  // Rolled back with a clock set back: p050 is rewritten with an older time than any other; the next write evicts it.
  legacyWrite(entries,p(50),900);
  now.mockReturnValue(7000);
  createTaskSnapshots(storage).set('s',facts);
  model={...stored()};
  expect(model).not.toHaveProperty(p(50));expect(model).toHaveProperty(p(3));
  expect(Object.keys(model)).toHaveLength(100);
  // Cost: the write parsed nothing; it read each stored payload's tail.
  expect(work).toEqual([]);
 }finally{now.mockRestore();}
});
