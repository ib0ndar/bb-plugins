import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWakeEnvelope, parseRestartEnvelope } from '../types';
import { restartEnvelope } from './service-events';
const dirs:string[]=[];
afterEach(async()=>{for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
it('parses bounded wake notes and rejects prose',()=>{
 expect(parseWakeEnvelope({schema:'wprojects.wake/1',note:'CI'})).toEqual({schema:'wprojects.wake/1',note:'CI'});
 expect(()=>parseWakeEnvelope({schema:'wprojects.wake/1',note:'x'.repeat(32001)})).toThrow();
 expect(()=>parseWakeEnvelope('[WProjects wake] CI')).toThrow();
});
it('hashes only a nonempty bounded regular file in the real handoff directory',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'events-'));dirs.push(dir);await mkdir(join(dir,'handoff'));
 const path=join(dir,'handoff','ok.md');await writeFile(path,'continue');
 const envelope=await restartEnvelope(dir,path,{language:'ru',usedTokens:150000,note:'manual'});
 expect(parseRestartEnvelope(envelope)).toMatchObject({schema:'wprojects.restart/1',handoff:{path,bytes:8,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)},language:'ru'});
 for(const name of ['empty','large'])await writeFile(join(dir,'handoff',name),name==='empty'?'':'x'.repeat(16001));
 await writeFile(join(dir,'outside'),'outside');await symlink(path,join(dir,'handoff','link'));
 for(const file of ['empty','large','missing','link','../outside'])await expect(restartEnvelope(dir,join(dir,'handoff',file))).rejects.toThrow();
 await rm(join(dir,'handoff'),{recursive:true});await mkdir(join(dir,'elsewhere'));await writeFile(join(dir,'elsewhere','ok'),'bad');await symlink(join(dir,'elsewhere'),join(dir,'handoff'));
 await expect(restartEnvelope(dir,join(dir,'handoff','ok'))).rejects.toThrow();
});
it('2g review L1 canonicalizes a brain alias while rejecting handoff symlinks',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'events-'));dirs.push(dir);const brain=join(dir,'deep','brain'),alias=join(dir,'alias');
 await mkdir(join(brain,'handoff'),{recursive:true});await writeFile(join(brain,'handoff','ok.md'),'continue');await symlink(brain,alias);
 for(const path of ['handoff/ok.md',join(alias,'handoff','ok.md'),join(brain,'handoff','ok.md')])expect((await restartEnvelope(alias,path)).handoff.path).toBe(join(brain,'handoff','ok.md'));
});
