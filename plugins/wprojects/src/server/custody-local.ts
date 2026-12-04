// close-custody local readers: read-only file reads of user systemd units and the project brain,
// and `git grep` through the adapter's git helper. No `systemctl`, no other subprocess.
// Contents are matched in memory (`close-custody.ts`); only names and matched tokens are returned.
import {open,readdir,realpath,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,join,relative} from 'node:path';
import {matchTokens,storagePaths,type RefMatch,type Tokens,type UnitMatch} from './close-custody';

const MAX_BYTES=1024*1024,MAX_FILES=2000,HOP_FILES=8;
export type Git=(args:string[],signal:AbortSignal)=>Promise<string>;

/** A regular file's text up to 1 MiB; null when missing, not a file or larger. */
export async function readBounded(path:string,signal?:AbortSignal):Promise<string|null>{
 signal?.throwIfAborted();
 let handle;
 try{
  const info=await stat(path);if(!info.isFile()||info.size>MAX_BYTES)return null;
  handle=await open(path,'r');return await handle.readFile({encoding:'utf8',signal});
 }catch(error){if(signal?.aborted)throw error;const code=(error as NodeJS.ErrnoException).code;if(code==='ENOENT'||code==='ENOTDIR'||code==='ELOOP')return null;throw error;}
 finally{await handle?.close();}
}
export const exists=async(path:string)=>{try{await stat(path);return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}};
/** The path with symlinks resolved; null when it does not exist. */
export const realPath=async(path:string)=>{try{return await realpath(path);}catch(error){const code=(error as NodeJS.ErrnoException).code;if(code==='ENOENT'||code==='ENOTDIR')return null;throw error;}};

/** Persistent and transient user-unit directories of the bb server's user. `WPROJECTS_CUSTODY_SYSTEMD_ROOT`
 * (labs and tests) replaces both with `<root>/user` and `<root>/transient`. */
export function unitDirs(env:NodeJS.ProcessEnv=process.env):{persistent:string;transient:string}{
 if(env.WPROJECTS_CUSTODY_SYSTEMD_ROOT)return {persistent:join(env.WPROJECTS_CUSTODY_SYSTEMD_ROOT,'user'),transient:join(env.WPROJECTS_CUSTODY_SYSTEMD_ROOT,'transient')};
 const runtime=env.XDG_RUNTIME_DIR||(typeof process.getuid==='function'?`/run/user/${process.getuid()}`:'');
 return {persistent:join(env.XDG_CONFIG_HOME||join(homedir(),'.config'),'systemd','user'),transient:runtime?join(runtime,'systemd','transient'):''};
}
const UNIT=/\.(service|timer|socket|path|target|mount)$/;
async function entries(dir:string){
 try{return await readdir(dir,{withFileTypes:true});}
 catch(error){const code=(error as NodeJS.ErrnoException).code;if(code==='ENOENT'||code==='ENOTDIR')return [];throw error;}
}
/** Absolute paths an `ExecStart*` line runs or passes, for the one-hop read. */
export function execPaths(unitText:string):string[]{
 const out=new Set<string>();
 for(const line of unitText.split('\n')){
  const m=/^\s*Exec(?:Start|StartPre|StartPost|Stop|Reload)\s*=\s*(.*)$/.exec(line);if(!m)continue;
  for(const p of m[1]!.match(/\/[^\s"';|&<>()`]+/g)??[])out.add(p);
 }
 return [...out].slice(0,HOP_FILES);
}
async function scanUnit(path:string,name:string,transient:boolean,tokens:Tokens,signal:AbortSignal):Promise<UnitMatch[]>{
 const body=await readBounded(path,signal);if(body===null)return [];
 const out:UnitMatch[]=[];const direct=matchTokens(body,tokens);
 if(direct.length)out.push({name,transient,tokens:direct});
 for(const hop of execPaths(body)){
  const script=await readBounded(hop,signal).catch(()=>null);if(script===null)continue;
  const named=matchTokens(script,tokens);if(named.length)out.push({name,transient,tokens:named,via:hop});
 }
 return out;
}
/** Units naming a subtree id or storage root, directly or one hop through a file their Exec lines run. */
export async function scanUnits(tokens:Tokens,signal:AbortSignal,dirs=unitDirs()):Promise<UnitMatch[]>{
 const out:UnitMatch[]=[];
 for(const [dir,transient] of [[dirs.persistent,false],[dirs.transient,true]] as const){
  if(!dir)continue;
  for(const entry of await entries(dir)){
   signal.throwIfAborted();
   const path=join(dir,entry.name);
   if(entry.isDirectory()&&entry.name.endsWith('.d')){for(const drop of await entries(path))if(drop.name.endsWith('.conf'))out.push(...await scanUnit(join(path,drop.name),entry.name.slice(0,-2),transient,tokens,signal));continue;}
   if(UNIT.test(entry.name)&&(entry.isFile()||entry.isSymbolicLink()))out.push(...await scanUnit(path,entry.name,transient,tokens,signal));
  }
 }
 return out;
}
/** Existing storage paths named in `body` for each root. */
async function existingRefs(body:string,file:string,roots:ReadonlyMap<string,string>):Promise<RefMatch[]>{
 const out:RefMatch[]=[];
 for(const [threadId,root] of roots)for(const p of storagePaths(body,root))if(await exists(p).catch(()=>false)){out.push({file,root,threadId});break;}
 return out;
}
const escape=(s:string)=>s.replace(/[.[\]()*+?{}|^$\\]/g,'\\$&');
/** Storage roots referenced from `refs/heads/main` of the repository, existing files only. Roots only, never ids. */
export async function repoRefs(git:Git,repo:string,roots:ReadonlyMap<string,string>,signal:AbortSignal):Promise<RefMatch[]>{
 if(!roots.size)return [];
 const args=['-C',repo,'grep','-z','-I','-o','-E',...[...roots.values()].flatMap(r=>['-e',`${escape(r)}[^[:space:]"'<>()\`{}|]*`]),'refs/heads/main','--'];
 let output:string;
 try{output=await git(args,signal);}catch(error){if((error as {code?:unknown}).code===1)return [];throw error;}
 const byFile=new Map<string,string[]>();
 for(const line of output.split('\n')){
  const nul=line.indexOf('\0');if(nul<0)continue;
  const file=line.slice(0,nul).replace(/^refs\/heads\/main:/,'');byFile.set(file,[...(byFile.get(file)??[]),line.slice(nul+1)]);
 }
 const out:RefMatch[]=[];
 for(const [file,matches] of byFile)out.push(...await existingRefs(matches.join('\n'),file,roots));
 return out;
}
/** Storage roots referenced from any text file of the project brain directory. */
export async function brainRefs(dir:string,roots:ReadonlyMap<string,string>,signal:AbortSignal):Promise<RefMatch[]>{
 if(!roots.size)return [];
 const out:RefMatch[]=[],queue=[dir];let files=0;
 while(queue.length){
  const current=queue.shift()!;
  for(const entry of await entries(current)){
   signal.throwIfAborted();
   const path=join(current,entry.name);
   if(entry.isDirectory()){if(!entry.name.startsWith('.'))queue.push(path);continue;}
   if(!entry.isFile()||++files>MAX_FILES)continue;
   const body=await readBounded(path,signal);if(body===null||body.includes('\0'))continue;
   out.push(...await existingRefs(body,relative(dir,path)||basename(path),roots));
  }
 }
 return out;
}
