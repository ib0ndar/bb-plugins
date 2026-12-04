import {describe,expect,it} from 'vitest';
import {BACKGROUND_QUIET_WINDOW_MS} from './background-activity';
import {boardEntries,boardCounts} from './tasks-board';
const row=(id:string,over:Record<string,unknown>={})=>({id,parentId:'coord',title:id,status:'idle' as const,isUnread:true,...over});
it('groups unread after attention/failure/running and before waiting; closed stays Resolved',()=>{
 const rows=[row('unread'),row('working',{status:'active'}),row('failed',{status:'error'}),row('waiting',{status:'pending'}),row('closed',{archivedAt:1}),row('read',{isUnread:false})];
 const entries=boardEntries('coord',rows,{plans:{},errors:{}},{});
 expect(entries.map(e=>e.group)).toEqual(['unread','working','failed','unread','resolved','idle']);
 expect(boardCounts(entries)).toMatchObject({unread:2,idle:1,working:1,resolved:1});
});

it('native input wins over unread while a helper unread alone does not reclassify its root',()=>{
 const plans={root:{threadId:'root',ownAttention:'needs_input',current:null}} as any;
 expect(boardEntries('coord',[row('root')],{plans,errors:{}},{}).map(e=>e.group)).toEqual(['needsYou']);
 expect(boardEntries('coord',[row('root',{isUnread:false}),row('helper',{parentId:'root'})],{plans:{},errors:{}},{}).map(e=>e.group)).toEqual(['idle']);
});

describe('fresh background work counts as Working on the Board',()=>{
 const now=Date.now(),fresh={backgroundCommands:1,backgroundAgents:0,updatedAt:now-60_000};
 const stale={backgroundCommands:1,backgroundAgents:0,updatedAt:now-BACKGROUND_QUIET_WINDOW_MS-60_000,backgroundActivityAt:now-BACKGROUND_QUIET_WINDOW_MS-1};
 const groups=(rows:ReturnType<typeof row>[],plans:any={},marks:Record<string,boolean>={})=>boardEntries('coord',rows,{plans,errors:{}},marks).map(e=>e.group);
 it('an idle root with fresh commands or an idle helper with fresh agents makes the task Working',()=>{
  expect(groups([row('root',{isUnread:false,...fresh})])).toEqual(['working']);
  expect(groups([row('root',{isUnread:false}),row('helper',{parentId:'root',backgroundCommands:0,backgroundAgents:2,updatedAt:now-1000})])).toEqual(['working']);
  // The tracker's activity time renews an old host timestamp, exactly as hasFreshBackgroundWork reads it.
  expect(groups([row('root',{isUnread:false,...stale,backgroundActivityAt:now-1000})])).toEqual(['working']);
 });
 it('stale, zero or absent background work is not Working; non-idle members follow their own status',()=>{
  expect(groups([row('root',{isUnread:false,...stale})])).toEqual(['idle']);
  expect(groups([row('root',{isUnread:false,...fresh,backgroundCommands:0})])).toEqual(['idle']);
  expect(groups([row('root',{isUnread:false})])).toEqual(['idle']);
  expect(groups([row('root',{isUnread:false,status:'pending',...fresh})])).toEqual(['waiting']);
  // A pending member beside an idle member with fresh background work: Working wins over Waiting.
  expect(groups([row('root',{isUnread:false,...fresh}),row('helper',{parentId:'root',status:'pending'})])).toEqual(['working']);
 });
 it('background work of a closed member is ignored',()=>{
  expect(groups([row('root',{isUnread:false}),row('helper',{parentId:'root',archivedAt:1,...fresh})])).toEqual(['idle']);
  expect(groups([row('root',{isUnread:false}),row('helper',{parentId:'root',...fresh})],{},{helper:true})).toEqual(['idle']);
  // An open member under a closed helper is part of the closed branch.
  expect(groups([row('root',{isUnread:false}),row('helper',{parentId:'root'}),row('deep',{parentId:'helper',...fresh})],{},{helper:true})).toEqual(['idle']);
  expect(groups([row('root',{isUnread:false,...fresh})],{},{root:true})).toEqual(['resolved']);
  expect(groups([row('root',{isUnread:false,archivedAt:1,...fresh})])).toEqual(['resolved']);
 });
 it('Needs you and Failed still win; Working wins over Unread exactly as a running status does; counts follow',()=>{
  expect(groups([row('root',fresh)],{root:{threadId:'root',ownAttention:'needs_input',current:null}})).toEqual(['needsYou']);
  expect(groups([row('root',{...fresh,status:'error'})])).toEqual(['failed']);
  expect(groups([row('root',fresh)],{root:{threadId:'root',ownAttention:'failed',current:null}})).toEqual(['failed']);
  expect(groups([row('root',fresh)])).toEqual(groups([row('root',{status:'active'})]));
  expect(groups([row('root',fresh)])).toEqual(['working']);
  const entries=boardEntries('coord',[row('a',fresh),row('b',stale),row('c',{isUnread:false,...fresh})],{plans:{},errors:{}},{});
  expect(boardCounts(entries)).toMatchObject({working:2,unread:1,idle:0});
 });
});
