import { describe, expect, it, vi } from 'vitest';
import { SourceFiles } from './context-files';

it('opens only a listed file in the selected project source', async () => {
  const runtime = {
    projects: async () => [{ id: 'proj_test', name: 'Test', sources: [{ hostId: 'host_test', path: '/project' }] }],
    listSourceFiles: vi.fn(async () => ({files:['safe.txt', '../outside', '/absolute', 'dir/note.md'],truncated:true})),
    readSourceFile: vi.fn(async () => ({ text: 'safe', size: 4 })),
  };
  const files = new SourceFiles(runtime, () => true);
  expect(await files.list('proj_test', 0)).toMatchObject({files:['safe.txt', 'dir/note.md'],truncated:true});
  await expect(files.read('proj_test', 0, '../outside')).rejects.toThrow();
  await expect(files.read('proj_test', 0, 'unlisted.txt')).rejects.toThrow();
  expect(await files.read('proj_test', 0, 'safe.txt')).toMatchObject({ text: 'safe', hostId: 'host_test', path: '/project/safe.txt' });
  expect(runtime.readSourceFile).toHaveBeenCalledOnce();
});


it('returns not_found for a removed enabled project', async () => {
  const runtime={projects:async()=>[],listSourceFiles:vi.fn(),readSourceFile:vi.fn()};
  await expect(new SourceFiles(runtime,()=>true).sources('proj_deleted')).rejects.toMatchObject({code:'not_found'});
});

it('classifies sources independently and reads the current branch', async () => {
  const runtime={projects:async()=>[{id:'p',name:'P',sources:[{hostId:'h',path:'/repo'},{hostId:'h',path:'/other'},{hostId:'h',path:'/worktree'}]}],listSourceFiles:vi.fn(),readSourceFile:vi.fn(async (_host:string,_root:string,path:string)=>{
    if(path==='/repo/.git/HEAD')return {text:'ref: refs/heads/feature/test\n',size:29};
    if(path==='/worktree/.git')return {text:'gitdir: /elsewhere',size:18};
    throw Error('unavailable');
  })};
  expect(await new SourceFiles(runtime,()=>true).sources('p')).toEqual([
    {hostId:'h',path:'/repo',index:0,isGit:true,branch:'feature/test'},
    {hostId:'h',path:'/other',index:1,isGit:false},
    {hostId:'h',path:'/worktree',index:2,isGit:true},
  ]);
});
