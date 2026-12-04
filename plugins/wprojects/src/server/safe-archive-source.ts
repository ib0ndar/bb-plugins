// Read-only local Git observations. A clean snapshot does not fence external writers.
import {execFile} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {promisify} from 'node:util';
import type {ArchiveSource} from './safe-archive';
const exec=promisify(execFile);
/** A thread id as bb issues it; the only identity a preservation ref is written or read for. */
export const THREAD_ID=/^thr_[a-z0-9]+$/;
/** `refs/tags/preserve/<thread>` is the one form WProjects writes and reads to preserve unmerged work (disk-retention). */
export const preserveRefOf=(threadId:string)=>{if(!THREAD_ID.test(threadId))throw Error('Invalid preservation identity');return `refs/tags/preserve/${threadId}`;};

export async function readArchiveSource(path:string,threadId:string):Promise<ArchiveSource>{
 const preserveRef=preserveRefOf(threadId);
 const canonicalPath=await realpath(path);
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')));
 const git=async(...args:string[])=>(await exec('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',canonicalPath,...args],{timeout:5000,maxBuffer:1024*1024,env:{...env,GIT_OPTIONAL_LOCKS:'0'}})).stdout;
 const commonDir=await realpath((await git('rev-parse','--path-format=absolute','--git-common-dir')).trim());
 const head=(await git('rev-parse','--verify','HEAD^{commit}')).trim();
 const main=(await git('rev-parse','--verify','refs/heads/main^{commit}')).trim();
 let preserveTarget:string|null=null;
 // rev-parse's 1 is absence; an unreadable ref is not treated as absence.
 try{preserveTarget=(await git('rev-parse','--verify','--quiet',preserveRef)).trim();}
 catch(error){if((error as {code?:unknown}).code!==1)throw error;}
 const holds:string[]=[];
 if(await realpath((await git('rev-parse','--show-toplevel')).trim())!==canonicalPath)holds.push('workspace-is-not-repository-root');
 if((await git('status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=all')).length)holds.push('dirty-or-untracked-bytes');
 if((await git('ls-files','--others','--ignored','--exclude-standard','-z')).length)holds.push('ignored-bytes');
 if((await git('ls-files','--stage')).split('\n').some(line=>line.startsWith('160000 ')))holds.push('submodule-custody');
 const merged=(await git('rev-list','--count',`${main}..${head}`)).trim()==='0';
 if(preserveTarget&&preserveTarget!==head)holds.push('preserve-tag-conflict');
 if(!merged&&preserveTarget!==head)holds.push('unmerged-source-needs-approved-preservation');
 return {canonicalPath,commonDir,head,main,merged,preserveRef,preserveTarget,holds};
}
