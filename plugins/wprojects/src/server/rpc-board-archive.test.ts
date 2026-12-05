import {expect,it,vi} from 'vitest';
import {taskRpc} from './rpc-tasks';
import type {ServerCtx} from './server-context';
it('reads exactly the requested project archive window and no plans/metadata history',async()=>{
 const list=vi.fn(async()=>[]),plans=vi.fn();
 const ctx={bb:{sdk:{threads:{list}}},adapter:{getThreadIdentity:async()=>({projectId:'p'})},brain:{isEnabled:()=>true,read:async()=>({coordinatorThreadId:'c'})},protocol:{},runtime:{readThreadPlans:plans}} as unknown as ServerCtx;
 await expect(taskRpc(ctx).boardArchive({coordinatorId:'c',offset:4,limit:6})).resolves.toEqual({rows:[]});
 expect(list).toHaveBeenCalledExactlyOnceWith({projectId:'p',archived:true,includeHidden:true,offset:4,limit:6});expect(plans).not.toHaveBeenCalled();
});
it('keeps native pin placement for archived tasks',async()=>{
 const row={id:'task',title:'Task',parentThreadId:'c',archivedAt:1,pinnedAt:12,providerId:'codex',createdAt:1,updatedAt:1,hasPendingInteraction:false};
 const ctx={bb:{sdk:{threads:{list:async()=>[row]}}},adapter:{getThreadIdentity:async()=>({projectId:'p'})},brain:{isEnabled:()=>true,read:async()=>({coordinatorThreadId:'c'})},protocol:{}} as unknown as ServerCtx;
 const result=await taskRpc(ctx).boardArchive({coordinatorId:'c',offset:0,limit:5});expect(result.rows[0]).toMatchObject({id:'task',pinnedAt:12,href:'/projects/p/threads/task'});
});

it('includes archived standalones and moved members, but never rows from their former project',async()=>{
 const row=(id:string,projectId:string,parentThreadId:string|null)=>({id,title:id,projectId,parentThreadId,archivedAt:1,providerId:'codex',createdAt:1,updatedAt:1,hasPendingInteraction:false});
 const inventory=[row('standalone','p',null),row('moved','p','foreign-parent'),row('direction','p','c'),row('foreign-parent','q',null)];
 const list=vi.fn(async({projectId,parentThreadId,offset,limit}:{projectId:string;parentThreadId?:string;offset:number;limit:number})=>
  inventory.filter(row=>row.projectId===projectId&&(parentThreadId===undefined||row.parentThreadId===parentThreadId)).slice(offset,offset+limit));
 const ctx={bb:{sdk:{threads:{list}}},adapter:{getThreadIdentity:async()=>({projectId:'p'})},brain:{isEnabled:()=>true,read:async()=>({coordinatorThreadId:'c'})},protocol:{}} as unknown as ServerCtx;
 const first=await taskRpc(ctx).boardArchive({coordinatorId:'c',offset:0,limit:2});
 const more=await taskRpc(ctx).boardArchive({coordinatorId:'c',offset:2,limit:2});
 expect(first.rows.map(row=>[row.id,row.parentId])).toEqual([['standalone',null],['moved','foreign-parent']]);
 expect(more.rows.map(row=>row.id)).toEqual(['direction']);
});

it.each([{offset:-1,limit:5},{offset:2147483648,limit:5},{offset:0,limit:0},{offset:0,limit:2147483648}])('rejects invalid archive windows before a host read: %j',async window=>{
 const {readBoardArchive,rpcContract}=await import('../bb-adapter-server');const list=vi.fn();
 expect(rpcContract.boardArchive.input.safeParse({coordinatorId:'c',...window}).success).toBe(false);
 await expect(readBoardArchive({sdk:{threads:{list}}} as never,'p',window.offset,window.limit)).rejects.toThrow('Invalid Board archive window');expect(list).not.toHaveBeenCalled();
});
