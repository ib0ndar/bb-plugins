// Derived fact-board ledger. The coordinator owns memory/; this module only reads it.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, parse, resolve } from 'node:path';

export interface BoardCard { hash:string; text:string; name:string; description:string; kind:string; scope:string[]; reviewBy?:string; version:number; malformed?:boolean }
export interface BoardLog { version:number; at:string; file:string; operation:'add'|'update'|'delete'; hash:string|null; previousHash:string|null; description:string; card:BoardCard }
export interface BoardSnapshot { version:number; rules:string; rulesText:string; index:string; cards:Record<string,BoardCard>; errors:string[]; initial:boolean; boardBytes:number; oldestInboxAt:number|null; lastScan:string }
interface Ledger { version:number; rules:string; cards:Record<string,BoardCard>; indexCard?:BoardCard; lastScan:string; boardBytes?:number; storage?:Record<string,string>; memory?:{stamp:string;files:string[]} }
interface Dependencies { kvGet<T>(key:string):Promise<T|null|undefined>; kvSet(key:string,value:unknown):Promise<void>; root(projectId:string):string }
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const absent=(e:unknown)=>(e as NodeJS.ErrnoException).code==='ENOENT';
const scalar=(v:string)=>v.trim().replace(/^(['"])(.*)\1$/,'$2');

/** Tolerant front matter: ordinary scalar fields, inline lists and block scope lists.
 * Unsupported YAML remains legacy/unscoped rather than widening delivery. */
export function parseCard(file:string,text:string):BoardCard {
  const top:Record<string,string>={}, meta:Record<string,string>={}; let malformed=false;
  const match=text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if(text.startsWith('---')&&!match)malformed=true;
  if(match){let inMeta=false,lastScope:Record<string,string>|null=null;
    for(const line of match[1]!.split(/\r?\n/)){
      if(!line.trim()||/^\s*#/.test(line))continue;
      if(/^metadata:\s*$/.test(line)){inMeta=true;continue;}
      const list=line.match(/^\s+-\s+(.+)$/);
      if(list&&lastScope){lastScope.scope+=(lastScope.scope?',':'')+scalar(list[1]!);continue;}
      const item=line.match(/^(\s*)([\w-]+):\s*(.*?)\s*$/);
      if(!item){malformed=true;lastScope=null;continue;}
      if(!item[1])inMeta=false;
      const target=item[1]&&inMeta?meta:top;
      target[item[2]!]=scalar(item[3]!);lastScope=item[2]==='scope'?target:null;
    }
  }
  const get=(key:string)=>top[key]??meta[key];
  const kind=get('type')??'legacy';
  const scope=(get('scope')??'').replace(/^\[|\]$/g,'').split(',').map(scalar).filter(Boolean);
  return {hash:hash(text),text,name:get('name')||file,description:get('description')||'',kind:['rule','state','lesson','reference'].includes(kind)?kind:'legacy',scope,reviewBy:get('review-by'),version:0,malformed};
}

/** Reject symlinks in every component, including ancestors of the project directory. */
async function safeDirectory(path:string,create=false):Promise<void>{
  const full=resolve(path), root=parse(full).root;let current=root;
  for(const part of full.slice(root.length).split('/').filter(Boolean)){
    current=join(current,part);
    try{if(!(await lstat(current)).isDirectory())throw new Error('Board path is not a directory');}
    catch(error){if(!create||!absent(error))throw error;try{await mkdir(current,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}if(!(await lstat(current)).isDirectory())throw new Error('Board path is not a directory');}
  }
}
async function textFile(path:string):Promise<string>{
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{if(!(await handle.stat()).isFile())throw new Error('Board source is not a regular file');return await handle.readFile('utf8');}finally{await handle.close();}
}
async function exclusive(path:string,text:string):Promise<void>{
  let handle;try{handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;if(await textFile(path)!==text)throw new Error('Board history conflict');return;}
  try{await handle.writeFile(text,'utf8');await handle.sync();}finally{await handle.close();}
}
// Read backwards only as far as the requested version window (never the full archive).
async function readLog(path:string,after:number):Promise<BoardLog[]>{
  let handle;try{handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if(absent(error))return [];throw error;}
  try{
    const stat=await handle.stat();if(!stat.isFile())throw Error('Board log is not a regular file');
    let position=stat.size,tail=Buffer.alloc(0);const rows:BoardLog[]=[];
    while(position>0){const length=Math.min(position,16384),chunk=Buffer.alloc(length);position-=length;await handle.read(chunk,0,length,position);const joined=Buffer.concat([chunk,tail]),lines=joined.toString('utf8').split('\n');
      // Retain the first partial UTF-8 line as bytes, not a decoded fragment.
      const split=joined.indexOf(10);tail=position>0?(split<0?joined:joined.subarray(0,split)):Buffer.alloc(0);
      const complete=position>0?lines.slice(1):lines;
      for(const line of complete.reverse()){if(!line)continue;const row=JSON.parse(line) as BoardLog;if(row.version<=after)return rows.reverse();rows.push(row);}
    }return rows.reverse();
  }finally{await handle.close();}
}
async function stamp(path:string):Promise<string>{try{const s=await lstat(path);return `${s.ino}:${s.mode}:${s.size}:${s.mtimeMs}`;}catch(e){if(absent(e))return 'absent';throw e;}}
async function storageUnchanged(output:string,stored:Record<string,string>|undefined){
  if(!stored)return false;
  for(const [path,value] of Object.entries(stored))if(await stamp(join(output,path))!==value)return false;
  return true;
}
async function appendLog(path:string,entries:BoardLog[]):Promise<void>{
  try{const created=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);await created.close();}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const handle=await open(path,constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW);
  try{if(!(await handle.stat()).isFile())throw Error('Board log is not a regular file');await handle.writeFile(entries.map(entry=>JSON.stringify(entry)+'\n').join(''),'utf8');await handle.sync();}finally{await handle.close();}
}
async function treeStats(path:string,skipIndex=false,storage?:Record<string,string>,base=path):Promise<{bytes:number;oldest:number|null}>{
  let bytes=0,oldest:number|null=null;
  try{await safeDirectory(path);if(storage)storage[path===base?'.':path.slice(base.length+1)]=await stamp(path);for(const entry of await readdir(path,{withFileTypes:true})){if(skipIndex&&entry.name==='MEMORY.md')continue;const p=join(path,entry.name);if(entry.isDirectory()){const child=await treeStats(p,skipIndex,storage,base);bytes+=child.bytes;if(child.oldest!==null)oldest=oldest===null?child.oldest:Math.min(oldest,child.oldest);}else if(entry.isFile()){const s=await lstat(p);if(storage&&entry.name==='log.jsonl')storage[p.slice(base.length+1)]=await stamp(p);bytes+=s.size;oldest=oldest===null?s.mtimeMs:Math.min(oldest,s.mtimeMs);}}}catch(error){if(!absent(error))throw error;}
  return {bytes,oldest};
}

export class BoardStore {
  private chains=new Map<string,Promise<BoardSnapshot>>();
  private closing=false;
  async close(){this.closing=true;await Promise.allSettled([...this.chains.values()]);}
  constructor(private deps:Dependencies){}
  scan(projectId:string):Promise<BoardSnapshot>{
    if(this.closing)return Promise.reject(new Error('WProjects board is unloading'));
    const previous=this.chains.get(projectId);const next=(previous?previous.catch(()=>{}):Promise.resolve()).then(()=>{if(this.closing)throw new Error('WProjects board is unloading');return this.read(projectId);});this.chains.set(projectId,next);
    void next.finally(()=>{if(this.chains.get(projectId)===next)this.chains.delete(projectId);}).catch(()=>{});return next;
  }
  /** Finish interrupted history/log versions before comparing the live files. The
   * files may have changed again while the process was down; they cannot reuse
   * the interrupted version's immutable history slot. */
  private async recover(projectId:string,output:string,previous:Ledger|null|undefined):Promise<Ledger|null|undefined>{
    try{await safeDirectory(output);}catch(error){if(absent(error))return previous;throw error;}
    const log=await readLog(join(output,'log.jsonl'),previous?.version??0);
    const history=join(output,'history');
    let directories:string[]=[];
    try{await safeDirectory(history);directories=(await readdir(history)).filter(file=>file.endsWith('.md'));}catch(error){if(!absent(error))throw error;}
    let ledger=previous;
    for(;;){
      const version=(ledger?.version??0)+1, rows=log.filter(row=>row.version===version);
      const stored=new Map<string,BoardCard>();
      for(const file of directories){
        const directory=join(history,file);await safeDirectory(directory);
        try{stored.set(file,{...parseCard(file,await textFile(join(directory,`v${version}.md`))),version});}catch(error){if(!absent(error))throw error;}
      }
      if(!rows.length&&!stored.size)return ledger;
      const cards:Record<string,BoardCard>={...ledger?.cards,...(ledger?.indexCard?{'MEMORY.md':ledger.indexCard}:{})};
      const at=new Date().toISOString(), additions:BoardLog[]=[];
      for(const [file,card] of stored){
        const row=rows.find(entry=>entry.file===file);
        if(row&&(row.operation==='delete'||row.hash!==card.hash))throw new Error('Board recovery history disagrees with log');
        if(!row)additions.push({version,at,file,operation:cards[file]?'update':'add',hash:card.hash,previousHash:cards[file]?.hash??null,description:card.description.slice(0,200),card:{...card,text:''}});
        cards[file]={...card,text:''};
      }
      for(const row of rows){
        if(!/^[^/\\]+\.md$/.test(row.file))throw new Error('Invalid board log path');
        if(row.operation==='delete')delete cards[row.file];
        else if(!stored.has(row.file))throw new Error('Board recovery history missing');
      }
      // Immutable history already exists. Complete the missing log rows before
      // the ledger; another crash safely repeats these same operations.
      if(additions.length){await appendLog(join(output,'log.jsonl'),additions);log.push(...additions);}
      const indexCard=cards['MEMORY.md'];delete cards['MEMORY.md'];
      const next:Ledger={version,rules:ledger?.rules??'',cards,...(indexCard?{indexCard}:{}),lastScan:at};
      await this.deps.kvSet('board:'+projectId,next);ledger=next;
    }
  }
  delta(projectId:string,after:number):Promise<BoardLog[]>{return readLog(join(this.deps.root(projectId),'board','log.jsonl'),after);}
  private async read(projectId:string):Promise<BoardSnapshot>{
    let ledger=await this.deps.kvGet<Ledger>('board:'+projectId);
    const result:BoardSnapshot={version:ledger?.version??0,rules:ledger?.rules??'',rulesText:'',index:'',cards:{...ledger?.cards},errors:[],initial:!ledger,boardBytes:0,oldestInboxAt:null,lastScan:ledger?.lastScan??''};
    try{
      const root=this.deps.root(projectId), memory=join(root,'memory'), output=join(root,'board');
      await safeDirectory(root);const stable=await storageUnchanged(output,ledger?.storage);
      if(!stable)ledger=await this.recover(projectId,output,ledger);
      result.version=ledger?.version??0;result.rules=ledger?.rules??'';result.cards={...ledger?.cards};
      await safeDirectory(memory);const memoryStamp=await stamp(memory);const files=ledger?.memory?.stamp===memoryStamp?ledger.memory.files:(await readdir(memory)).filter(file=>file.endsWith('.md')).sort();
      const cards:Record<string,BoardCard>={}; let indexCard=ledger?.indexCard;
      for(const file of files){try{const text=await textFile(join(memory,file));if(file==='MEMORY.md'){result.index=text;indexCard={...parseCard(file,text),version:ledger?.indexCard?.version??0};continue;}cards[file]=parseCard(file,text);cards[file].version=ledger?.cards[file]?.version??0;}catch(error){console.warn('WProjects board: unreadable card',file,error);result.errors.push('Unreadable card: '+file);if(ledger?.cards[file])cards[file]=ledger.cards[file];}}
      try{result.rulesText=await textFile(join(root,'instructions.md'));result.rules=hash(result.rulesText);}catch(error){console.warn('WProjects board: unreadable instructions',error);result.errors.push('Unreadable instructions.md');}
      const allCards:Record<string,BoardCard>={...cards,...(indexCard&&files.includes('MEMORY.md')?{'MEMORY.md':indexCard}:{})};
      const oldCards:Record<string,BoardCard>={...ledger?.cards,...(ledger?.indexCard?{'MEMORY.md':ledger.indexCard}:{})};
      const changed=Object.keys(allCards).filter(file=>allCards[file]!.hash!==oldCards[file]?.hash);
      const removed=Object.keys(oldCards).filter(file=>!files.includes(file));
      try{await safeDirectory(output);}catch(error){if(!absent(error))throw error;}
      if(changed.length||removed.length){
        const version=result.version+1, at=new Date().toISOString();
        await safeDirectory(output,true);const newEntries:BoardLog[]=[];
        for(const file of [...changed,...removed]){
          const current=allCards[file],previous=oldCards[file];
          if(current){current.version=version;const history=join(output,'history',file);await safeDirectory(history,true);await exclusive(join(history,`v${version}.md`),current.text);}
          const entry:BoardLog={version,at,file,operation:current?(previous?'update':'add'):'delete',hash:current?.hash??null,previousHash:previous?.hash??null,description:(current??previous)!.description.slice(0,200),card:{...(current??previous)!,text:""}};
          newEntries.push(entry);
        }
        if(newEntries.length){await appendLog(join(output,'log.jsonl'),newEntries);}
        result.version=version;
      }
      const changedStorage=!stable||changed.length>0||removed.length>0;
      const storage:Record<string,string>=changedStorage?{}:ledger!.storage!;
      result.boardBytes=changedStorage?(await treeStats(output,false,storage)).bytes:ledger!.boardBytes??0;
      // Missing paths are tracked too: creation after a crash must trigger recovery.
      for(const path of ['.','history','log.jsonl'])if(!(path in storage))storage[path]=await stamp(join(output,path));
      const lastScan=new Date().toISOString();
      if(changedStorage||result.rules!==ledger?.rules||memoryStamp!==ledger?.memory?.stamp)
        await this.deps.kvSet('board:'+projectId,{version:result.version,rules:result.rules,cards:Object.fromEntries(Object.entries(cards).map(([file,card])=>[file,{...card,text:""}])),...(allCards['MEMORY.md']?{indexCard:{...allCards['MEMORY.md'],text:""}} : {}),lastScan,boardBytes:result.boardBytes,storage,memory:{stamp:memoryStamp,files}} satisfies Ledger);
      result.cards=cards;result.lastScan=lastScan;result.oldestInboxAt=(await treeStats(join(memory,'inbox'),true)).oldest;
    }catch(error){console.warn('WProjects board: scan failed',error);result.errors.push('Board scan failed');result.version=ledger?.version??0;result.cards={...ledger?.cards};result.rules=ledger?.rules??'';}
    return result;
  }
}

export interface BoardLimits { indexLines?:number;cardChars?:number;startReadChars?:number }
export function boardHealth(snapshot:BoardSnapshot,limits:BoardLimits={},threads:{id:string;title?:string|null}[]=[],now=new Date()):{line:string|null;issues:string[];indexLines:number;snapshotChars:number;boardBytes:number;oldestInboxAt:number|null}{
  const issues=[...snapshot.errors], indexLines=snapshot.index?snapshot.index.trimEnd().split('\n').length:0;
  const cards=Object.entries(snapshot.cards),snapshotChars=snapshot.index.length+cards.reduce((sum,[,card])=>sum+card.text.length,0);
  if(indexLines>(limits.indexLines??40))issues.push(`index ${indexLines} lines`);
  if(snapshotChars>(limits.startReadChars??20000))issues.push(`snapshot ${snapshotChars} chars`);
  for(const [file,card] of cards){
    if(card.text.length>(limits.cardChars??2000))issues.push(`${file}: ${card.text.length} chars`);
    if(card.malformed)issues.push(`${file}: malformed`);
    if(card.kind==='legacy')issues.push(`${file}: unclassified legacy`);
    if(!card.scope.length)issues.push(`${file}: unscoped`);
    for(const scope of card.scope)if(!['project','coordinator'].includes(scope)&&!threads.some(t=>t.id===scope||t.title===scope))issues.push(`${file}: unresolved scope ${scope}`);
    if(card.kind==='state'&&card.reviewBy&&card.reviewBy<now.toISOString().slice(0,10))issues.push(`${file}: expired ${card.reviewBy}`);
  }
  if(snapshot.oldestInboxAt!==null&&now.getTime()-snapshot.oldestInboxAt>86400000)issues.push('inbox older than 24h');
  // Storage size is measured; no retention threshold or deletion is invented here.
  return {line:issues.length?`Board v${snapshot.version}: ${issues.join('; ')} (board ${snapshot.boardBytes} bytes)`:null,issues,indexLines,snapshotChars,boardBytes:snapshot.boardBytes,oldestInboxAt:snapshot.oldestInboxAt};
}
