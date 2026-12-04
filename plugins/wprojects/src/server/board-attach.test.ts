import {mkdtemp,mkdir,writeFile,rm,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {beforeEach,afterEach,it,expect} from 'vitest';
import {BoardDelivery} from './board-attach';
import type {ServerAdapter} from '../types';
import type {BrainStore} from './brain';
let root:string,kv:Map<string,unknown>,board:BoardDelivery,adapter:ServerAdapter,brain:BrainStore;
const config={coordinatorThreadId:'c',board:{startReadChars:20000}};
const card=(scope='project',body='Fact',kind='state')=>`---\nname: fact\ntype: ${kind}\nscope: ${scope}\n---\n${body}`;
const blocks=(p:{blocks:{text:string}[]})=>p.blocks.map(b=>JSON.parse(b.text));
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'board-attach-'));kv=new Map();await mkdir(join(root,'memory'));await writeFile(join(root,'instructions.md'),'Rules');await writeFile(join(root,'memory','MEMORY.md'),'Index');await writeFile(join(root,'memory','a.md'),card());
const a={publishStateChanged:()=>{},kvGet:async(k:string)=>kv.get(k),kvSet:async(k:string,v:unknown)=>{kv.set(k,v);},getThread:async(id:string)=>({id,projectId:'p',title:id,parentThreadId:id==='c'?null:'c'}),getMetadata:async(id:string)=>id==='c'?{coordinator:true}:{projectChild:true,coordinatorThreadId:'c'},threadGraph:async()=>[{id:'c',parentThreadId:null,title:'c'},{id:'x',parentThreadId:'c',title:'x'}]} as unknown as ServerAdapter;
adapter=a;brain={path:()=>root,isEnabled:()=>true,read:async()=>config} as unknown as BrainStore;board=new BoardDelivery(adapter,brain);
});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
it('does not burst at upgrade; rules change offers a hidden snapshot to existing executor and coordinator',async()=>{await board.initialize('p');expect((await board.prepare('x')).blocks).toHaveLength(0);expect((await board.prepare('c')).blocks).toHaveLength(0);await writeFile(join(root,'instructions.md'),'Rules2');await board.refresh('p');for(const id of ['x','c']){const p=await board.prepare(id);expect(blocks(p).map(b=>b.schema)).toEqual(['wprojects.rules.v1','wprojects.board.v1']);expect(p.blocks.every(b=>b.visibility==='agent-only')).toBe(true);}});
it('new thread gets scoped snapshot; helper, archived and resolved get nothing',async()=>{await board.initialize('p');const p=await board.prepare('new');expect(blocks(p)[1].mode).toBe('snapshot');expect(blocks(p)[1].cards).toHaveLength(1);for(const extra of [{parentRole:'helper'},{resolved:true}])expect((await board.prepareFor('p','z','z','c',{projectChild:true,coordinatorThreadId:'c',...extra})).blocks).toHaveLength(0);});
it('only accepted sent delivery records offered; queued acceptance advances on dispatched, cancellation reoffers',async()=>{const p=await board.prepare('x');expect(kv.get('board-seen:x')).toBeUndefined();await board.accepted('x',p,{delivery:'queued',queuedMessage:{id:'q'}});expect((kv.get('board-seen:x') as {board?:number}).board).toBeUndefined();await board.queued('x','q',false);expect((await board.prepare('x')).blocks.length).toBe(2);await board.accepted('x',p,{delivery:'queued',queuedMessage:{id:'q2'}});await board.queued('x','q2',true);expect((await board.prepare('x')).blocks).toHaveLength(0);});
it('clears increment epoch, repeated echo is a no-op, stale acceptance discarded',async()=>{const old=await board.prepare('x');await board.invalidate('x');await board.accepted('x',old,{delivery:'sent'});expect((kv.get('board-seen:x') as {board?:number}).board).toBeUndefined();const next=await board.prepare('x');expect(blocks(next)[1].mode).toBe('snapshot');await board.accepted('x',next,{delivery:'sent'});await board.invalidate('x',1);expect((await board.prepare('x')).blocks).toHaveLength(0);await board.invalidate('x',2);expect((await board.prepare('x')).blocks).toHaveLength(2);});
it('delta deduplicates changed cards and excludes private, legacy and unscoped names, including deletions',async()=>{await writeFile(join(root,'memory','private.md'),card('coordinator','Private'));await board.refresh('p');const p=await board.prepare('x');await board.accepted('x',p,{delivery:'sent'});await writeFile(join(root,'memory','a.md'),card('project','Changed'));await board.refresh('p');await unlink(join(root,'memory','private.md'));await board.refresh('p');await writeFile(join(root,'memory','legacy.md'),card('project','Legacy','feedback'));await board.refresh('p');const delta=blocks(await board.prepare('x'))[0];expect(delta.mode).toBe('delta');expect(delta.cards.map((c:{file:string})=>c.file)).toEqual(['memory/a.md']);expect(JSON.stringify(delta)).not.toContain('private.md');expect(JSON.stringify(delta)).not.toContain('legacy.md');});
it('coordinator board growth carries nothing, while unknown executor refreshes once',async()=>{await board.initialize('p');await writeFile(join(root,'memory','a.md'),card('project','Changed'));await board.refresh('p');expect((await board.prepare('c')).blocks).toHaveLength(0);expect(blocks(await board.prepare('x'))[1].mode).toBe('snapshot');});
it('names full-card cuts within content budget and snapshots after >20 versions',async()=>{const p=await board.prepare('x');await board.accepted('x',p,{delivery:'sent'});await writeFile(join(root,'memory','large.md'),card('project','x'.repeat(6500)));await board.refresh('p');let b=blocks(await board.prepare('x'))[0];expect(b.omitted[0].file).toBe('memory/large.md');expect(b.omittedCount).toBe(1);for(let i=0;i<21;i++){await writeFile(join(root,'memory','a.md'),card('project',String(i)));await board.refresh('p');await board.store.scan('p');await board.refresh('p');}b=blocks(await board.prepare('x'))[0];expect(b.mode).toBe('snapshot');});
it('pending state survives service reconstruction and the signal honestly stays unavailable',async()=>{const p=await board.prepare('x');await board.accepted('x',p,{delivery:'queued',queuedMessage:{id:'q'}});await board.queued('x','q',true);const read=await board.read('p',['x']);expect(read?.threads[0]?.signal).toBe('unavailable');expect(read?.threads[0]?.behind).toBe(0);});

it('RPC output keeps the board read model instead of stripping offered versions',async()=>{
  const {rpcContract}=await import('../bb-adapter-server');
  const state={enabled:true,next:null,projectId:'p',coordinatorThreadId:'c',paused:false,spawnsUsed:0,brainPath:'/brain',claudeAcceptEditsInPlay:false,board:{version:1,rules:'hash',threads:[{id:'x',board:1,rules:'hash',behind:0,signal:'unavailable'}]}};
  const parsed=rpcContract.projectState.output.parse(state);expect(parsed.enabled&&'board' in parsed&&parsed.board).toEqual(state.board);
});

it('falls back to snapshot for a missing intermediate log version',async()=>{
  const first=await board.prepare('x');await board.accepted('x',first,{delivery:'sent'});
  for(let i=0;i<3;i++){await writeFile(join(root,'memory','a.md'),card('project',String(i)));await board.refresh('p');await board.store.scan('p');await board.refresh('p');}
  const logPath=join(root,'board','log.jsonl');const {readFile}=await import('node:fs/promises');
  const lines=(await readFile(logPath,'utf8')).trim().split('\n').filter(line=>JSON.parse(line).version!==3);
  await writeFile(logPath,lines.join('\n')+'\n');
  expect(blocks(await board.prepare('x'))[0].mode).toBe('snapshot');
});

it.each(['project','x','Named executor','coordinator','other',''])('scope recipient table: %s',async scope=>{
  await writeFile(join(root,'memory','a.md'),card(scope));await board.refresh('p');
  const p=await board.prepareFor('p','x','Named executor','c',{projectChild:true,coordinatorThreadId:'c'});
  expect(blocks(p)[1].cards.length).toBe(['project','x','Named executor'].includes(scope)?1:0);
});
it.each([6000,20000])('content budget %i preserves whole cards and names omissions',async budget=>{
  await writeFile(join(root,'memory','MEMORY.md'),'Index');await board.refresh('p');
  if(budget===6000){const p=await board.prepare('x');await board.accepted('x',p,{delivery:'sent'});}
  await writeFile(join(root,'memory','b.md'),card('project','B'.repeat(budget-200)));await board.refresh('p');
  await writeFile(join(root,'memory','c.md'),card('project','C'.repeat(300)));await board.refresh('p');
  const envelope=blocks(await board.prepare('x')).at(-1);
  const chars=(envelope.index?.length??0)+envelope.cards.reduce((n:number,c:any)=>n+(c.text?.length??0),0);
  expect(chars).toBeLessThanOrEqual(budget);expect(envelope.omittedCount).toBeGreaterThan(0);
  expect(envelope.omitted.every((c:any)=>c.file&&c.name&&c.operation)).toBe(true);
});
it('rules cut names the missing length and oversized index is named',async()=>{
  await writeFile(join(root,'instructions.md'),'R'.repeat(17000));await board.refresh('p');await writeFile(join(root,'memory','MEMORY.md'),'I'.repeat(21000));await board.refresh('p');
  const [rules,snapshot]=blocks(await board.prepare('x'));
  expect(rules.text).toHaveLength(16000);expect(rules.omittedChars).toBe(1000);
  expect(snapshot.index).toHaveLength(20000);expect(snapshot.omitted.some((x:any)=>x.file==='memory/MEMORY.md')).toBe(true);
});
it('queued offers survive process replacement, and lost queued rows are dropped without offering',async()=>{
  const p=await board.prepare('x');await board.accepted('x',p,{delivery:'queued',queuedMessage:{id:'q'}});
  board=new BoardDelivery(adapter,brain);await board.queued('x','q',true);
  expect((await board.prepare('x')).blocks).toHaveLength(0);
  await board.invalidate('x');await board.accepted('x',await board.prepare('x'),{delivery:'queued',queuedMessage:{id:'lost'}});
  board=new BoardDelivery(adapter,brain);await board.reconcilePending('x',[]);
  expect((kv.get('board-seen:x') as any).pending).toEqual({});expect((await board.prepare('x')).blocks).toHaveLength(2);
});
it.each([true,false])('host queue report before send acceptance is preserved: dispatched=%s',async dispatched=>{
  const p=await board.prepare('x');await board.queued('x','q',dispatched);
  await board.accepted('x',p,{delivery:'queued',queuedMessage:{id:'q'}});
  expect((kv.get('board-seen:x') as any).board).toBe(dispatched?p.offer!.board:undefined);
  expect(Object.keys((kv.get('board-seen:x') as any).pending)).toHaveLength(0);
});
it('failure between host accept and ledger write only duplicates an offer after restart',async()=>{
  const p=await board.prepare('x'),set=adapter.kvSet;
  adapter.kvSet=async()=>{throw Error('crash after accept');};
  await expect(board.accepted('x',p,{delivery:'sent'})).rejects.toThrow('crash');adapter.kvSet=set;
  board=new BoardDelivery(adapter,brain);expect((await board.prepare('x')).offer).toMatchObject({board:p.offer!.board,rules:p.offer!.rules});
});
it('later compaction invalidates queued custody, older events do nothing and invalidate sends nothing',async()=>{
  const p=await board.prepare('x');await board.accepted('x',p,{delivery:'queued',queuedMessage:{id:'q'}});
  await board.invalidate('x',4);await board.queued('x','q',true);expect((kv.get('board-seen:x') as any).board).toBeUndefined();
  const fresh=await board.prepare('x');await board.accepted('x',fresh,{delivery:'sent'});await board.invalidate('x',3);await board.invalidate('x',4);
  expect((await board.prepare('x')).blocks).toHaveLength(0);expect((await board.read('p',['x']))!.threads[0]!.signal).toBe('unavailable');
});

it('a late queued dispatch cannot lower the accepted board or rules',async()=>{
  const old=await board.prepare('x');await board.accepted('x',old,{delivery:'queued',queuedMessage:{id:'old'}});
  await writeFile(join(root,'memory','a.md'),card('project','NEW'));await board.refresh('p');await writeFile(join(root,'instructions.md'),'NEW RULES');await board.refresh('p');
  const fresh=await board.prepare('x');await board.accepted('x',fresh,{delivery:'sent'});
  await board.queued('x','old',true);expect(kv.get('board-seen:x')).toMatchObject({...fresh.offer,pending:{}});expect((await board.prepare('x')).blocks).toHaveLength(0);
});
it('initial adoption shares receipt ownership with accepted delivery',async()=>{
 let release!:()=>void,started!:()=>void,reads=0;
 const ready=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r),get=adapter.kvGet;
 adapter.kvGet=async <T>(k:string)=>{if(k==='board-seen:x'){reads++;if(reads===1){started();await gate;return undefined as T;}}return get<T>(k);};
 const init=board.initialize('p');await ready;
 const accepted=board.accepted('x',{blocks:[],offer:{board:3,rules:'new',epoch:0,at:10}},{delivery:'sent'});
 for(let i=0;i<20;i++)await Promise.resolve();
 try{expect(reads).toBe(1);}finally{release();await Promise.all([init,accepted]);}
 expect(kv.get('board-seen:x')).toMatchObject({board:3,rules:'new',unknown:false});
});
it('a prepared older offer cannot regress a newer accepted receipt',async()=>{
 const offer=(board:number,at:number)=>({blocks:[],offer:{board,rules:String(board),epoch:0,at}});
 await board.accepted('x',offer(3,20),{delivery:'sent'});await board.accepted('x',offer(2,10),{delivery:'sent'});
 expect(kv.get('board-seen:x')).toMatchObject({board:3,rules:'3',at:20});
});
it('close drains an in-flight board receipt and rejects subsequent scans',async()=>{
 const prepared=await board.prepare('x');const original=adapter.kvSet;
 let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
 adapter.kvSet=async(k,v)=>{if(k==='board-seen:x'){entered();await gate;}await original(k,v);};
 const accepted=board.accepted('x',prepared,{delivery:'sent'});await ready;
 let done=false;const closing=board.close().then(()=>{done=true;});await Promise.resolve();expect(done).toBe(false);
 release();await Promise.all([accepted,closing]);expect(kv.get('board-seen:x')).toHaveProperty('board');
 await expect(board.store.scan('p')).rejects.toThrow('unloading');
});
