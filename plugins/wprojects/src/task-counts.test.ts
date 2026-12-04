import {expect,it} from 'vitest';
import {taskActivity} from './task-activity';
import {boardEntries,boardCounts} from './tasks-board';
import {projectLimits,reachedCaps} from './server/project-state';
import type {ProjectConfig,ThreadInfo,ThreadStatus} from './types';
it('one task slot per live root: helpers, idle and resolved threads never add slots',()=>{
 const row=(id:string,parentId:string,status:ThreadStatus)=>({id,parentId,title:id,status});
 const threads=[row('d1','c','active'),row('review','d1','active'),row('probe','d1','active'),row('d2','c','idle'),row('helper','d2','active'),row('queued','c','pending'),row('idle','c','idle'),row('closed','c','active'),row('late','closed','active'),row('old-helper','idle','active')];
 const marks={closed:true,'old-helper':true};
 const activity=taskActivity('c',threads,marks);
 expect(activity.filter(t=>t.occupied).map(t=>t.thread.id)).toEqual(['d1','d2','queued']);
 const entries=boardEntries('c',threads,{plans:{},errors:{}},marks);
 expect(boardCounts(entries)).toEqual({needsYou:0,failed:0,unread:0,working:2,waiting:1,idle:1,resolved:1});
 const config={coordinatorThreadId:'c',caps:{maxChildren:3}} as ProjectConfig;
 const facts=threads.map(t=>({...t,parentThreadId:t.parentId,providerId:'codex'})) as unknown as ThreadInfo[];
 expect(projectLimits(config,{spawnsUsed:0},facts,marks).children).toEqual({used:3,cap:3});
 expect(reachedCaps(config,{spawnsUsed:0},facts,marks)).toContainEqual({counter:'running children',used:3,cap:3,path:'caps.maxChildren'});
});

it('fresh background work makes a task Working on the Board without changing its task slot',()=>{
 const row=(id:string,parentId:string,status:ThreadStatus,over:Record<string,unknown>={})=>({id,parentId,title:id,status,...over});
 const bg={backgroundCommands:1,backgroundAgents:1,updatedAt:Date.now()};
 const threads=[row('d1','c','active'),row('bg','c','idle',bg),row('helper-bg','c','idle'),row('h','helper-bg','idle',bg),row('idle','c','idle')];
 const without=threads.map(({id,parentId,title,status})=>({id,parentId,title,status}));
 const occupied=(rows:typeof threads)=>taskActivity('c',rows).map(t=>[t.thread.id,t.running,t.occupied]);
 expect(occupied(threads)).toEqual(occupied(without));
 expect(occupied(threads)).toEqual([['d1',true,true],['bg',false,false],['helper-bg',false,false],['idle',false,false]]);
 expect(boardCounts(boardEntries('c',threads,{plans:{},errors:{}},{}))).toMatchObject({working:3,idle:1});
 const config={coordinatorThreadId:'c',caps:{maxChildren:1}} as ProjectConfig;
 const facts=threads.map(t=>({...t,parentThreadId:t.parentId,providerId:'codex'})) as unknown as ThreadInfo[];
 expect(projectLimits(config,{spawnsUsed:0},facts,{}).children).toEqual({used:1,cap:1});
});
