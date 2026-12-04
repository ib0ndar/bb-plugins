import {expect,it,vi} from 'vitest';
import {taskRpc} from './rpc-tasks';
import type {ServerCtx} from './server-context';
it('reads exactly the requested direct archive window and no plans/metadata history',async()=>{
 const list=vi.fn(async()=>[]),plans=vi.fn();
 const ctx={bb:{sdk:{threads:{list}}},adapter:{getThreadIdentity:async()=>({projectId:'p'})},brain:{isEnabled:()=>true,read:async()=>({coordinatorThreadId:'c'})},protocol:{},runtime:{readThreadPlans:plans}} as unknown as ServerCtx;
 await expect(taskRpc(ctx).boardArchive({coordinatorId:'c',offset:4,limit:6})).resolves.toEqual({rows:[]});
 expect(list).toHaveBeenCalledExactlyOnceWith({projectId:'p',archived:true,parentThreadId:'c',includeHidden:true,offset:4,limit:6});expect(plans).not.toHaveBeenCalled();
});
it('keeps native pin placement for archived tasks',async()=>{
 const row={id:'task',title:'Task',parentThreadId:'c',archivedAt:1,pinnedAt:12,providerId:'codex',createdAt:1,updatedAt:1,hasPendingInteraction:false};
 const ctx={bb:{sdk:{threads:{list:async()=>[row]}}},adapter:{getThreadIdentity:async()=>({projectId:'p'})},brain:{isEnabled:()=>true,read:async()=>({coordinatorThreadId:'c'})},protocol:{}} as unknown as ServerCtx;
 const result=await taskRpc(ctx).boardArchive({coordinatorId:'c',offset:0,limit:5});expect(result.rows[0]).toMatchObject({id:'task',pinnedAt:12,href:'/projects/p/threads/task'});
});

it.each([{offset:-1,limit:5},{offset:2147483648,limit:5},{offset:0,limit:0},{offset:0,limit:2147483648}])('rejects invalid archive windows before a host read: %j',async window=>{
 const {readBoardArchive,rpcContract}=await import('../bb-adapter-server');const list=vi.fn();
 expect(rpcContract.boardArchive.input.safeParse({coordinatorId:'c',...window}).success).toBe(false);
 await expect(readBoardArchive({sdk:{threads:{list}}} as never,'p','c',window.offset,window.limit)).rejects.toThrow('Invalid Board archive window');expect(list).not.toHaveBeenCalled();
});
