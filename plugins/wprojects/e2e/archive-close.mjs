// disk-retention 3.3: installed isolated-lab close path. One merged and one unmerged WProjects task (spawned by the
// coordinator through wprojects_spawn, in native managed worktrees) and one plain thread are archived; after the
// git-worktree provider removes each worktree (its retire grace), the plugin deletes the merged branch, tags the unmerged
// tip preserve/<thread> and keeps that branch (tag-keep), and leaves the plain thread's branch alone.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {upgradeLab} from './upgrade-lab.ts';
const lab=upgradeLab(),out=process.argv[2];assert(out,'Evidence directory required');mkdirSync(out,{recursive:true});
const project=lab.project(process.env.WPROJECTS_E2E_PROJECT);
const coordinator=lab.json(['wprojects','state',project,'--json'],project).config.coordinatorThreadId;assert(coordinator,'fixture coordinator required');
const source=lab.json(['project','show',project,'--json']).sources[0].path;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_')));
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8',env:gitEnv}).trim();
const tryGit=(cwd,...args)=>{try{return git(cwd,...args);}catch{return null;}};
const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
const kv=key=>db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key);
const meta=id=>{const r=db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE thread_id=? AND plugin_id='wprojects'").get(id);return r?JSON.parse(r.metadata_json):{};};
const thread=id=>lab.json(['thread','show',id,'--json'],project).thread;
const environment=id=>{try{return lab.json(['environment','show',id,'--json'],project);}catch{return null;}};
const until=async(what,ms,probe)=>{for(const end=Date.now()+ms;Date.now()<end;await sleep(2000)){const v=probe();if(v)return v;}throw Error(`Timed out: ${what}`);};

const prompt='Reply with the single word ok. Use no tools, edits, messages or spawning.';
const spawnTask=title=>{const r=lab.json(['wprojects','invoke','wprojects_spawn',JSON.stringify({providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',role:'echo',title,prompt})],project,coordinator);assert(r.ok&&r.threadId,JSON.stringify(r));return r.threadId;};
const spawnPlain=title=>lab.json(['thread','spawn','--project',project,'--new-environment','worktree','--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','full','--title',title,'--prompt',prompt,'--json'],project).id;
const tasks={merged:spawnTask('Archive close: merged task'),unmerged:spawnTask('Archive close: unmerged task'),plain:spawnPlain('Archive close: plain thread')};
assert.equal(meta(tasks.merged).projectChild,true,'tasks must be WProjects project children');assert.equal(meta(tasks.plain).projectChild,undefined,'the plain thread has no WProjects metadata');
const fixture={};
for(const [kind,id] of Object.entries(tasks)){
 const env=await until(`${kind} worktree`,180000,()=>{const t=thread(id),e=t.environmentId&&environment(t.environmentId);return e?.path&&e.branchName&&existsSync(e.path)&&tryGit(e.path,'rev-parse','HEAD')?e:null;});
 await until(`${kind} turn`,180000,()=>['idle','error'].includes(thread(id).status)&&thread(id).status);
 try{lab.cli(['thread','stop',id],project);}catch{} // an idle thread may refuse a stop
 assert.equal(git(env.path,'status','--porcelain'),'',`${kind} worktree must start clean`);
 writeFileSync(`${env.path}/${kind}.txt`,`${kind} work\n`);git(env.path,'add','-A');git(env.path,'commit','-q','-m',`${kind} work`);
 fixture[kind]={id,environmentId:env.id,path:env.path,branch:env.branchName,tip:git(env.path,'rev-parse','HEAD')};
}
assert.notEqual(fixture.merged.branch,fixture.unmerged.branch);
assert.equal(git(source,'symbolic-ref','--short','HEAD'),'main','fixture source must have main checked out');
git(source,'merge','-q','--ff-only',fixture.merged.tip);
const mainTip=git(source,'rev-parse','refs/heads/main');
assert.equal(tryGit(source,'merge-base','--is-ancestor',fixture.unmerged.tip,'main'),null,'unmerged tip must stay off main');

const plainMeta=meta(tasks.plain),record=f=>kv(`archive-close:${f.environmentId}:${f.id}`),closing=[fixture.merged,fixture.unmerged];
const archivedAt=Date.now();
for(const f of Object.values(fixture))lab.cli(['thread','archive',f.id],project);
for(const f of closing)await until(`archive record ${f.id}`,60000,()=>record(f));
// The provider's retire grace (300 s by default) runs before teardown; the record settles after the removal event.
for(const f of Object.values(fixture))await until(`worktree removed ${f.id}`,720000,()=>!existsSync(f.path));
for(const f of closing)await until(`settled ${f.id}`,120000,()=>!record(f));
const settledAfterMs=Date.now()-archivedAt;
assert.equal(record(fixture.plain),undefined,'a plain thread is never recorded');

const ref=r=>tryGit(source,'rev-parse','--verify','--quiet',r);
assert.equal(ref(`refs/heads/${fixture.merged.branch}`),null,'merged branch must be deleted');
assert.equal(ref(`refs/tags/preserve/${fixture.merged.id}`),null,'merged task must not be tagged');
assert.equal(ref(`refs/heads/${fixture.unmerged.branch}`),fixture.unmerged.tip,'tag-keep: the unmerged branch stays at its tip for an unarchive');
assert.equal(ref(`refs/tags/preserve/${fixture.unmerged.id}`),fixture.unmerged.tip,'preserve tag must name the unmerged tip');
assert.equal(ref(`refs/heads/${fixture.plain.branch}`),fixture.plain.tip,'the plain thread branch is untouched');
assert.equal(ref(`refs/tags/preserve/${fixture.plain.id}`),null,'the plain thread is never tagged');
assert.deepEqual(meta(tasks.plain),plainMeta,'no WProjects metadata is written on a plain thread');
assert.equal(git(source,'cat-file','-t',`refs/tags/preserve/${fixture.unmerged.id}`),'commit','preserve tag must be lightweight');
assert.equal(git(source,'rev-parse','refs/heads/main'),mainTip,'main must be untouched');
assert.equal(git(source,'status','--porcelain'),'','main checkout must stay clean');
for(const f of Object.values(fixture)){assert.equal(thread(f.id).archivedAt!=null,true);assert.equal(meta(f.id).archiveBlockedReason,undefined,'no kept notice expected');}
db.close();
const receipt={project,source,fixture,mainTip,settledAfterMs,checks:['two project-child tasks from wprojects_spawn and one plain thread, native managed worktrees','merged task: branch deleted, no preserve tag','unmerged task: lightweight preserve/<thread> at the tip, branch kept at the tip','plain thread: never recorded, branch and metadata unchanged, no tag','main and the main checkout unchanged','no kept notice on any thread']};
writeFileSync(out+'/receipt.json',JSON.stringify(receipt,null,2));
console.log(`PASS archive close: merged branch deleted; unmerged tip tagged preserve/${fixture.unmerged.id} and its branch kept; plain thread untouched; settled ${Math.round(settledAfterMs/1000)} s after archive`);
