import { mkdtemp, mkdir, readFile, rm, writeFile, unlink, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BoardStore, parseCard, boardHealth } from './board';
vi.mock('node:fs/promises',async importOriginal=>{const fs=await importOriginal<typeof import('node:fs/promises')>();return {...fs,readdir:vi.fn(fs.readdir),open:vi.fn(fs.open)};});
let root:string, kv:Map<string,unknown>, board:BoardStore;
const card=(body='Fact', extra='')=>`---\nname: Test\ndescription: A fact\nmetadata:\n  type: state\n  scope: project\n${extra}---\n${body}`;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'wp-board-'));await mkdir(join(root,'memory'));await writeFile(join(root,'instructions.md'),'Rules');kv=new Map();board=new BoardStore({root:()=>root,kvGet:async<T>(k:string)=>kv.get(k) as T|null,kvSet:async(k,v)=>{kv.set(k,v);}});});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
it('tolerates metadata and legacy; top-level scope wins',()=>{expect(parseCard('x.md',card()).scope).toEqual(['project']);expect(parseCard('x.md',card().replace('metadata:', 'scope: thr_a\nmetadata:')).scope).toEqual(['thr_a']);expect(parseCard('x.md','plain text').kind).toBe('legacy');});
it('versions only edits, excludes inbox, writes recoverable private history, never edits memory',async()=>{const text=card();await writeFile(join(root,'memory','a.md'),text);await mkdir(join(root,'memory','inbox'));await writeFile(join(root,'memory','inbox','ignored.md'),'ignore');const a=await board.scan('p');expect(a.version).toBe(1);expect(a.initial).toBe(true);expect(Object.keys(a.cards)).toEqual(['a.md']);expect((await board.scan('p')).version).toBe(1);await writeFile(join(root,'memory','a.md'),card('New'));const b=await board.scan('p');expect(b.version).toBe(2);await unlink(join(root,'memory','a.md'));const c=await board.scan('p');expect(c.version).toBe(3);expect((await board.delta('p',0)).map(x=>x.operation)).toEqual(['add','update','delete']);expect(await readFile(join(root,'board','history','a.md','v1.md'),'utf8')).toBe(text);expect((await stat(join(root,'board','log.jsonl'))).mode&0o777).toBe(0o600);});
it('serializes scans and coalesces two edits before scanning',async()=>{await writeFile(join(root,'memory','a.md'),card('one'));await writeFile(join(root,'memory','a.md'),card('two'));const scans=await Promise.all([board.scan('p'),board.scan('p'),board.scan('p')]);expect(scans.map(x=>x.version)).toEqual([1,1,1]);expect((await readFile(join(root,'board','log.jsonl'),'utf8')).trim().split('\n')).toHaveLength(1);});
it('replays history/log after ledger failure without duplication',async()=>{await writeFile(join(root,'memory','a.md'),card());let fail=true;const b=new BoardStore({root:()=>root,kvGet:async<T>(k:string)=>kv.get(k) as T|null,kvSet:async(k,v)=>{if(fail){fail=false;throw new Error('crash');}kv.set(k,v);}});expect((await b.scan('p')).errors.length).toBeGreaterThan(0);const recovered=await b.scan('p');expect(recovered.version).toBe(1);expect(await b.delta('p',0)).toHaveLength(1);});
it('refuses a symlink in board output path and keeps ledger unchanged',async()=>{await mkdir(join(root,'elsewhere'));await symlink(join(root,'elsewhere'),join(root,'board'));await writeFile(join(root,'memory','a.md'),card());expect((await board.scan('p')).errors.length).toBeGreaterThan(0);expect(kv.has('board:p')).toBe(false);});
it('unreadable card is not deletion and failed listing preserves version',async()=>{await writeFile(join(root,'memory','a.md'),card());await board.scan('p');await unlink(join(root,'memory','a.md'));await mkdir(join(root,'memory','a.md'));const scan=await board.scan('p');expect(scan.version).toBe(1);expect(scan.cards['a.md']).toBeDefined();expect(scan.errors.length).toBeGreaterThan(0);await rm(join(root,'memory'),{recursive:true});expect((await board.scan('p')).version).toBe(1);});
it('measures health without enforcement',async()=>{await writeFile(join(root,'memory','a.md'),card('x'.repeat(2200),'  review-by: 2020-01-01\n'));await writeFile(join(root,'memory','MEMORY.md'),'index');const scan=await board.scan('p');const health=boardHealth(scan,{},[],new Date('2026-11-07'));expect(health.line).toContain('a.md');expect(health.line).toContain('expired');expect(await readFile(join(root,'memory','a.md'),'utf8')).toContain('x'.repeat(2200));});

it('versions index edits and retains recoverable index history',async()=>{await writeFile(join(root,'memory','MEMORY.md'),'one');expect((await board.scan('p')).version).toBe(1);await writeFile(join(root,'memory','MEMORY.md'),'two');const scan=await board.scan('p');expect(scan.version).toBe(2);expect(scan.index).toBe('two');expect(await readFile(join(root,'board','history','MEMORY.md','v1.md'),'utf8')).toBe('one');expect(Object.keys(scan.cards)).toHaveLength(0);});

it.each([undefined,{cardChars:4000,indexLines:80,startReadChars:5000,future:{preserved:true}}])('BrainStore saves preserve optional board meaning through pause/resume/replacement: %j',async settings=>{
  const {BrainStore,configSchema}=await import('./brain');
  const brain=new BrainStore(root,{publishStateChanged:()=>{}} as unknown as import('../types').ServerAdapter);
  const projectId='proj_test';await mkdir(brain.path(projectId),{recursive:true});
  const choice={providerId:'codex',model:'test',effort:'high'};
  let config:import('../types').ProjectConfig=configSchema.parse({version:1,projectId,coordinator:choice,threads:choice,coordinatorThreadId:'thr_old',paused:false,caps:{maxSpawns:1},...(settings?{board:settings}:{})});
  for(const patch of [{paused:true},{paused:false},{coordinatorThreadId:'thr_new'}]){
    config={...config,...patch};await brain.save(config);const saved=JSON.parse(await readFile(join(brain.path(projectId),'project.json'),'utf8'));expect(saved.board).toEqual(settings);expect('board' in saved).toBe(settings!==undefined);config=await brain.read(projectId,false);
  }
});
it('an existing matching history file is reusable after crash before log',async()=>{
  await writeFile(join(root,'memory','a.md'),card());await mkdir(join(root,'board','history','a.md'),{recursive:true});await writeFile(join(root,'board','history','a.md','v1.md'),card(),{mode:0o600});
  const snapshot=await board.scan('p');expect(snapshot.errors).toEqual([]);expect(await board.delta('p',0)).toHaveLength(1);expect(snapshot.version).toBe(1);
});
it('refuses a symlink log and reports failure without writing the target',async()=>{
  await writeFile(join(root,'memory','a.md'),card());await mkdir(join(root,'board'));await writeFile(join(root,'target'),'secret');await symlink(join(root,'target'),join(root,'board','log.jsonl'));
  expect((await board.scan('p')).errors).toContain('Board scan failed');expect(await readFile(join(root,'target'),'utf8')).toBe('secret');expect(kv.has('board:p')).toBe(false);
});
it('rules version changes independently and healthy boards add no line',async()=>{
  await writeFile(join(root,'memory','a.md'),card());const first=await board.scan('p');await writeFile(join(root,'instructions.md'),'new rules');const next=await board.scan('p');expect(next.rules).not.toBe(first.rules);expect(next.version).toBe(first.version);expect(boardHealth(next).line).toBe(null);expect(next.initial).toBe(false);
});


it.each(['history-only','log-before-ledger'])('recovers %s even when live card changes again without duplicate history/log',async crashPoint=>{
  await writeFile(join(root,'memory','a.md'),card('v1'));await board.scan('p');
  const saved=card('v2');await mkdir(join(root,'board','history','a.md'),{recursive:true});
  await writeFile(join(root,'board','history','a.md','v2.md'),saved,{mode:0o600});
  if(crashPoint==='log-before-ledger'){
    const {appendFile}=await import('node:fs/promises'),{createHash}=await import('node:crypto');
    const previous=parseCard('a.md',card('v1'));
    const text=await readFile(join(root,'board','log.jsonl'),'utf8');
    if(!text.split('\n').filter(Boolean).some(line=>JSON.parse(line).version===2))await appendFile(join(root,'board','log.jsonl'),JSON.stringify({version:2,at:new Date().toISOString(),file:'a.md',operation:'update',hash:createHash('sha256').update(saved).digest('hex'),previousHash:previous?.hash,description:'A fact',card:{...parseCard('a.md',saved),version:2,text:''}})+'\n');
  }
  await writeFile(join(root,'memory','a.md'),card('v3'));
  board=new BoardStore({root:()=>root,kvGet:async<T>(k:string)=>kv.get(k) as T|null,kvSet:async(k,v)=>{kv.set(k,v);}});
  const resumed=await board.scan('p');expect(resumed.errors).toEqual([]);expect(resumed.cards['a.md']?.text).toBe(card('v3'));expect(resumed.version).toBe(3);
  const again=await board.scan('p');expect(again.version).toBe(3);expect((await board.delta('p',0)).map(row=>[row.version,row.file])).toEqual([[1,'a.md'],[2,'a.md'],[3,'a.md']]);
  expect(await readFile(join(root,'board','history','a.md','v2.md'),'utf8')).toBe(saved);
  expect(await readFile(join(root,'board','history','a.md','v3.md'),'utf8')).toBe(card('v3'));
});

it('unchanged scans after reload use persisted stamps with no readdir, log read or kv.set',async()=>{
  await writeFile(join(root,'memory','a.md'),card());await board.scan('p');
  const fs=await import('node:fs/promises'),listing=vi.mocked(fs.readdir).mockClear(),opening=vi.mocked(fs.open).mockClear(),set=vi.fn(async(k:string,v:unknown)=>{kv.set(k,v);});
  const resumed=new BoardStore({root:()=>root,kvGet:async<T>(k:string)=>kv.get(k) as T|null,kvSet:set});
  try{const snapshot=await resumed.scan('p');expect(snapshot.errors).toEqual([]);expect(snapshot.boardBytes).toBeGreaterThan(0);expect(listing).not.toHaveBeenCalled();expect(set).not.toHaveBeenCalled();expect(opening.mock.calls.some(([p])=>String(p).endsWith('log.jsonl'))).toBe(false);}finally{listing.mockRestore();opening.mockRestore();}
});
it('scan failures are observable and never log card bodies',async()=>{
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  try{await writeFile(join(root,'memory','a.md'),card('PRIVATE BODY'));await mkdir(join(root,'board'));await symlink(join(root,'instructions.md'),join(root,'board','log.jsonl'));expect((await board.scan('p')).errors.length).toBeGreaterThan(0);expect(warn).toHaveBeenCalled();expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE BODY');}finally{warn.mockRestore();}
});

it('delta reads stop at the requested window and preserve UTF-8 across chunks',async()=>{
  await mkdir(join(root,'board'));const rows=Array.from({length:100},(_,i)=>JSON.stringify({version:i+1,description:'ж'.repeat(9000)}));
  await writeFile(join(root,'board','log.jsonl'),'unread old archive\n'+rows.join('\n')+'\n');
  const delta=await board.delta('p',98);expect(delta.map(r=>r.version)).toEqual([99,100]);expect(delta[0]?.description).toBe('ж'.repeat(9000));
});
