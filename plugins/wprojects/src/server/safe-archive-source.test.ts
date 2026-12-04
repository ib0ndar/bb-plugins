import {afterEach,beforeEach,expect,it} from 'vitest';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {readArchiveSource} from './safe-archive-source';
const exec=promisify(execFile);
let dir:string;
const git=async(...args:string[])=>(await exec('git',['-C',dir,...args])).stdout.trim();
beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'p4-disposable-'));
 await git('init','-b','main');await git('config','user.name','P4 synthetic fixture');await git('config','user.email','fixture@example.invalid');
 await git('config','core.excludesFile','/dev/null'); // fixture must not inherit the owner's global ignore rules
 await writeFile(join(dir,'source.txt'),'committed fixture\n');await git('add','.');await git('commit','-m','synthetic base');
});
afterEach(async()=>{if(dir)await rm(dir,{recursive:true,force:true});});

it('strict source discovery binds canonical repository, exact HEAD/main and changes no refs or index',async()=>{
 const index=await readFile(join(dir,'.git/index')),refs=await git('show-ref');
 const f=await readArchiveSource(dir,'thr_fixture');
 expect(f).toMatchObject({canonicalPath:dir,commonDir:join(dir,'.git'),head:await git('rev-parse','HEAD'),main:await git('rev-parse','main'),merged:true,preserveTarget:null,holds:[]});
 expect(await readFile(join(dir,'.git/index'))).toEqual(index);expect(await git('show-ref')).toBe(refs);
});
it('identifies unmerged committed work without creating a preserve tag; moving main changes the bound source',async()=>{
 await git('checkout','-b','fixture');await writeFile(join(dir,'source.txt'),'unmerged\n');await git('commit','-am','fixture work');
 const before=await readArchiveSource(dir,'thr_fixture');expect(before.holds).toContain('unmerged-source-needs-approved-preservation');
 expect(await git('tag','--list')).toBe('');
 await git('update-ref','refs/heads/main','HEAD');
 const after=await readArchiveSource(dir,'thr_fixture');expect(after.main).not.toBe(before.main);expect(after.merged).toBe(true);
});
it('reports matching/conflicting disposable preserve refs without overwriting them or hiding dirty bytes',async()=>{
 await git('checkout','-b','fixture');const base=await git('rev-parse','HEAD');
 await writeFile(join(dir,'source.txt'),'unmerged\n');await git('commit','-am','fixture work');
 // Explicitly disposable fixture refs only. Production code never creates them.
 await git('update-ref','refs/tags/preserve/thr_fixture',base);
 expect((await readArchiveSource(dir,'thr_fixture')).holds).toContain('preserve-tag-conflict');
 expect(await git('rev-parse','refs/tags/preserve/thr_fixture')).toBe(base);
 await git('update-ref','refs/tags/preserve/thr_fixture','HEAD');
 expect((await readArchiveSource(dir,'thr_fixture')).holds).toEqual([]);
 await writeFile(join(dir,'source.txt'),'dirty after matching tag\n');
 expect((await readArchiveSource(dir,'thr_fixture')).holds).toContain('dirty-or-untracked-bytes');
});
it.each(['tracked','staged','untracked','ignored','rebuildable-ignored','redirect-file'])('retains every unaudited byte class: %s',async mode=>{
 if(mode==='tracked'||mode==='staged'){await writeFile(join(dir,'source.txt'),'local bytes\n');if(mode==='staged')await git('add','source.txt');}
 if(mode==='untracked')await writeFile(join(dir,'notes.txt'),'local bytes\n');
 if(mode==='ignored'||mode==='rebuildable-ignored'){
  await writeFile(join(dir,'.git/info/exclude'),mode==='ignored'?'secret.bin\n':'node_modules/\n');
  if(mode==='ignored')await writeFile(join(dir,'secret.bin'),'opaque fixture bytes\n');
  else{await mkdir(join(dir,'node_modules'));await writeFile(join(dir,'node_modules/local.bin'),'not audited rebuildable\n');}
 }
 if(mode==='redirect-file'){await mkdir(join(dir,'.claude'));await writeFile(join(dir,'.claude/settings.local.json'),'synthetic bytes\n');}
 const f=await readArchiveSource(dir,'thr_fixture');
 expect(f.holds).toContain(mode.includes('ignored')?'ignored-bytes':'dirty-or-untracked-bytes');
});
it('unknown paths or missing authoritative main fail closed',async()=>{
 await expect(readArchiveSource(join(dir,'missing'),'thr_fixture')).rejects.toThrow();
 await git('checkout','-b','fixture');await git('branch','-D','main');
 await expect(readArchiveSource(dir,'thr_fixture')).rejects.toThrow();
});
it('a gitlink and a repository subdirectory cannot be treated as a disposable clean worktree',async()=>{
 const head=await git('rev-parse','HEAD');
 await git('update-index','--add','--cacheinfo',`160000,${head},nested`);
 expect((await readArchiveSource(dir,'thr_fixture')).holds).toContain('submodule-custody');
 await mkdir(join(dir,'subdir'));
 expect((await readArchiveSource(join(dir,'subdir'),'thr_fixture')).holds).toContain('workspace-is-not-repository-root');
});
