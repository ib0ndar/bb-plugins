import {describe,it,expect} from 'vitest';
import {buildWaiting,nativeQuestion} from './waiting';
import {readWorkOutcome,finishedOutcome} from './work-outcome-view';
import type {WorkOutcomePort} from './work-outcome-port';
import {buildDirectionModel,type ModelNode} from './direction-model';
import {RUNNING_CHILD_STATUSES} from '../types';
const node=(id:string,extra:Partial<ModelNode>={}):ModelNode=>({id,parentId:'c',title:id,activityAt:1,managed:true,status:'idle',pending:false,queued:'none',backgroundWork:false,archived:false,resolved:false,...extra});
const roles={d:{role:'direction' as const,rootId:'d'},h:{role:'helper' as const,rootId:'d'},h2:{role:'helper' as const,rootId:'d'}};
const route={hold:false,loop:false,retrying:false,retried:false,failedTwice:true,deliveryFailed:false};
describe('waiting projection',()=>{
 it('D98 keeps question and failure revisions and order stable across unrelated activity',()=>{
  const failure={outcomeId:'failure-record',threadId:'d',kind:'failure' as const,createdAt:20,summary:'Failure'};
  const cases=[
   node('d',{pending:true,nativeQuestion:{kind:'user_question',text:'Question',createdAt:10}}),
   node('d',{route,turnOutcome:{latestWorkTurn:'t',running:false,state:'outcome',hasAnyOutcome:true,outcome:failure}}),
   node('d',{route:{...route,failureId:'request',failureAt:25}}),
   node('d',{route}),
  ];
  for(const [i,n] of cases.entries()){
   const before=buildWaiting([n],roles);
   expect(before.attention[0]?.at).toBe([10,20,25,0][i]);
   expect(buildWaiting([{...n,activityAt:999}],roles)).toEqual(before);
   if(i===1)expect(before.attention[0]?.id).toBe('failure:d:failure-record');
  }
  const first=node('d',{pending:true,nativeQuestion:{kind:'user_question',createdAt:10},activityAt:999});
  const second=node('h',{pending:true,nativeQuestion:{kind:'user_question',createdAt:20},activityAt:1});
  expect(buildWaiting([second,first],roles).attention.map(e=>e.threadId)).toEqual(['d','h']);
 });
 it('LOW2 orders mixed typed and retry failures by epoch at, with unknown time first',()=>{
  const at=1_700_000_000_000;
  const nodes=[
   node('typed',{activityAt:1,route,turnOutcome:{latestWorkTurn:'t',running:false,state:'outcome',hasAnyOutcome:true,outcome:{outcomeId:'f',threadId:'typed',kind:'failure',summary:'typed failure',createdAt:at+30}}}),
   node('legacy',{activityAt:999,route}),
   node('retry',{activityAt:50,route:{...route,failureId:'request',failureAt:at+20}}),
  ];
  const mixedRoles={typed:{role:'direction' as const,rootId:'typed'},legacy:{role:'direction' as const,rootId:'legacy'},retry:{role:'direction' as const,rootId:'retry'}};
  const coordinator=node('c',{activityAt:20});
  const result=buildWaiting(nodes,mixedRoles,coordinator);
  expect(result.attention.map(e=>[e.threadId,e.kind,e.at])).toEqual([
   ['legacy','failure',0],['retry','failure',at+20],['typed','failure',at+30],
  ]);
  expect(buildWaiting([...nodes].reverse().map(n=>({...n,activityAt:at+999})),mixedRoles,{...coordinator,activityAt:at+999})).toEqual(result);
 });
 it('counts asking threads and coordinator once, with direction title and priority',()=>{
  const nodes=[node('d',{pending:true,route}),node('h',{parentId:'d',pending:true}),node('h2',{parentId:'d',pending:true})];
  const projection=buildWaiting(nodes,roles,node('c',{pending:true}));
  expect(projection.attention).toHaveLength(4);expect(projection.attention.every(e=>e.kind==='question')).toBe(true);
  expect(projection.attention.find(e=>e.threadId==='h')).toMatchObject({title:'d',openId:'h'});
  expect(projection.attention.find(e=>e.threadId==='c')).toMatchObject({title:'Project chat',openId:'c'});
  expect(buildWaiting([...nodes].reverse(),roles,node('c',{pending:true}))).toEqual(projection);
 });
 it('ignores closed/unrepresented/prose, keeps Earlier, repairs an answer without an event',()=>{
  const n=node('d',{pending:true});const first=buildWaiting([n],{d:{role:'earlier',rootId:'d'}});
  expect(first.attention[0]?.earlier).toBe(true);
  for(const extra of [{resolved:true},{archived:true},{pending:false,question:'What?'}])expect(buildWaiting([{...n,...extra}],roles).attention).toEqual([]);
  expect(buildWaiting([n],{}).attention).toEqual([]);
  expect(buildWaiting([{...n,pending:false}],roles).revision).not.toBe(first.revision);
 });
 it('redacts approvals and bounds native text',()=>{
  expect(nativeQuestion({kind:'approval',title:'secret command'})).toEqual({kind:'approval',text:'Waiting for approval'});
  expect(nativeQuestion({kind:'user_question',questions:[{prompt:'First line\nsecret details'}]})).toEqual({kind:'user_question',text:'First line'});
  expect(nativeQuestion({kind:'plugin',title:'x'.repeat(200)})?.text).toHaveLength(120);
 });
 it('direction failure beats loop; helper own failure has no entry',()=>{
  const nodes=[node('d',{route:{...route,loop:true},turnOutcome:{latestWorkTurn:'t',running:false,state:'outcome',hasAnyOutcome:true,outcome:{outcomeId:'f',threadId:'d',kind:'failure',summary:'typed failure reason',createdAt:1}}}),node('h',{parentId:'d',status:'error',route})];
  expect(buildWaiting(nodes,roles).attention.map(e=>[e.threadId,e.kind])).toEqual([['d','failure']]);
  expect(buildWaiting(nodes,roles).attention[0]?.text).toBe('Failed twice: typed failure reason');
 });
 it('shares the projection and attention counts inside the direction model',()=>{
  const nodes=[node('d'),node('h',{parentId:'d',pending:true}),node('h2',{parentId:'d',pending:true})];
  const model=buildDirectionModel('c',nodes,{now:5,coordinator:node('c',{pending:true})});
  expect(model.projection).toEqual(buildWaiting(nodes,model.roles,node('c',{pending:true})));
  expect(model.attention).toBe(3);expect(model.agents.needsYou).toBe(3);
 });
 it('a failed-twice marker with native idle stays owner-held and never also becomes ready',()=>{
  const model=buildDirectionModel('c',[node('d',{status:'idle',route})],{now:5});
  expect(model.failed.map(r=>r.id)).toEqual(['d']);expect(model.ready).toEqual([]);
  expect(model.projection.attention.map(e=>e.kind)).toEqual(['failure']);expect(model.projection.ready).toEqual([]);
 });
 it('the same idle marker on a helper stays Failed with its chip and has no attention entry',()=>{
  for(const backgroundWork of [false,true]){
   const model=buildDirectionModel('c',[node('d'),node('h',{parentId:'d',status:'idle',backgroundWork,route})],{now:5});
   expect(model.projection.attention).toEqual([]);expect(model.agents.failed).toBe(1);
   expect(model.ready[0]?.helpers[0]?.state).toBe('failed');
   expect(model.ready[0]?.chips).toContainEqual({kind:'helperFailed',role:'helper'});
  }
 });
 it('a pre-cutover managed thread keeps Earlier failure state in its row and agent counts',()=>{
  const model=buildDirectionModel('c',[node('d',{createdAt:1,status:'idle',route})],{now:5,cutover:2});
  expect(model.roles.d?.role).toBe('earlier');expect(model.failed.map(r=>r.id)).toEqual(['d']);
  expect(model.agents.failed).toBe(1);expect(model.projection.attention).toEqual([]);
 });
 it('all native executing states supersede an own failed-twice marker in the row and projection',()=>{
  for(const status of RUNNING_CHILD_STATUSES.filter(status=>status!=="pending")){
   const model=buildDirectionModel('c',[node('d',{status,route})],{now:5});
   expect(model.working.map(r=>r.id)).toEqual(['d']);expect(model.projection.attention).toEqual([]);
  }
 });
 it('no direction, helper or Earlier loop flag creates owner input',()=>{
  for(const nodes of [[node('d',{createdAt:3,route:{...route,failedTwice:false,loop:true}})],[node('d',{createdAt:1,route:{...route,failedTwice:false,loop:true}})],[node('d',{createdAt:3}),node('h',{parentId:'d',route:{...route,failedTwice:false,loop:true}})]]){
   const model=buildDirectionModel('c',nodes,{now:5,cutover:2});
   expect(model.needsYou).toEqual([]);expect(model.ready.map(r=>r.id)).toEqual(['d']);expect(model.projection.attention).toEqual([]);
  }
 });
 it('uses only a finished matching turn and never question/scope-change/missing/running',()=>{
  const outcome={outcomeId:'o',threadId:'d',turnId:'t',summary:'written summary',kind:'result' as const,createdAt:2};
  const read={latestWorkTurn:'t',running:false,state:'outcome' as const,outcome,hasAnyOutcome:true};
  expect(finishedOutcome('d',read)).toEqual(outcome);
  for(const variant of [{...read,running:true},{...read,latestWorkTurn:undefined},{...read,outcome:{...outcome,kind:'question' as const}},{...read,outcome:{...outcome,kind:'scope-change' as const}},{...read,state:'ended-without-report' as const}])expect(finishedOutcome('d',variant)).toBeUndefined();
 });
 it('progress (next self or helper) is not a finished outcome; next parent or owner is',()=>{
  const outcome={outcomeId:'o',threadId:'d',summary:'tests running',kind:'result' as const,createdAt:2};
  const read=(next?:'parent'|'self'|'helper'|'owner')=>({latestWorkTurn:'t',running:false,state:'outcome' as const,outcome:{...outcome,...(next?{next}:{})},hasAnyOutcome:true});
  for(const next of ['self','helper'] as const)expect(finishedOutcome('d',read(next))).toBeUndefined();
  for(const next of [undefined,'parent','owner'] as const)expect(finishedOutcome('d',read(next))?.summary).toBe('tests running');
  expect(finishedOutcome('d',{...read('helper'),outcome:{...outcome,kind:'failure' as const,next:'helper' as const}})?.kind).toBe('failure');
 });
 it('D6 fake port distinguishes no history from an older record after a reportless turn',async()=>{
  for(const hasAnyOutcome of [false,true]){
   const port:WorkOutcomePort={latestWorkOutcome:async()=>({latestWorkTurn:'t2',running:false,state:'ended-without-report'}),latestTerminal:async()=>undefined,readOutcome:async()=>undefined,hasAnyOutcome:async()=>hasAnyOutcome};
   const n=node('d',{lastResult:'legacy',turnOutcome:await readWorkOutcome(port,'p','d')});
   const m=buildDirectionModel('c',[n],{now:5});
   expect(m.ready[0]?.resultLine).toBe(hasAnyOutcome?undefined:'legacy');expect(m.projection.ready).toEqual([]);
  }
 });
});
it('D77 reads matching record by project/id and refuses missing/foreign record bodies',async()=>{
 const {vi}=await import('vitest');
 const record={outcomeId:'o',kind:'failure' as const,createdAt:5,threadId:'d',summary:'exact summary'};
 const byId=vi.fn(async()=>record);
 const port:WorkOutcomePort={latestWorkOutcome:async()=>({latestWorkTurn:'t',running:false,state:'outcome',outcome:record}),hasAnyOutcome:async()=>true,latestTerminal:async()=>undefined,readOutcome:byId};
 const read=await readWorkOutcome(port,'p','d');expect(byId).toHaveBeenCalledWith('p','o');expect(finishedOutcome('d',read)?.summary).toBe('exact summary');
 port.readOutcome=async()=>({...record,threadId:'foreign'});expect((await readWorkOutcome(port,'p','d')).outcome).toBeUndefined();
 port.readOutcome=async()=>undefined;expect((await readWorkOutcome(port,'p','d')).outcome).toBeUndefined();
 // The stored body carries next; the read keeps it, so a progress record never reads as finished.
 const progress={...record,kind:'result' as const,next:'helper'};
 port.readOutcome=async()=>progress as never;port.latestWorkOutcome=async()=>({latestWorkTurn:'t',running:false,state:'outcome',outcome:progress});
 const held=await readWorkOutcome(port,'p','d');expect(held.outcome?.next).toBe('helper');expect(finishedOutcome('d',held)).toBeUndefined();
});
it.each(['result','failure'] as const)('terminal %s stays in ordinary rows without an owner projection',kind=>{
 const outcome={outcomeId:'o',threadId:'d',summary:'x'.repeat(220),kind,createdAt:2};
 const n=node('d',{turnOutcome:{latestWorkTurn:'t',running:false,state:'outcome',outcome,hasAnyOutcome:true}});
 const m=buildDirectionModel('c',[n],{now:100});
 expect(m.projection.ready).toEqual([]);expect(m.projection.attention).toEqual([]);
 expect(m.ready.map(r=>r.id)).toEqual(['d']);
 expect(m.ready[0]?.resultLine).toBe('x'.repeat(199)+'…');
 expect(outcome.summary).toHaveLength(220);
});

it('an ended failed direction has a failure target and one Failed agent without a question',()=>{
 const model=buildDirectionModel('c',[node('d',{status:'idle',route})],{now:5});
 expect(model.projection.attention.map(e=>e.kind)).toEqual(['failure']);
 expect(model.agents.needsYou).toBe(0);expect(model.agents.failed).toBe(1);
 expect(model.failed.map(r=>r.id)).toEqual(['d']);expect(model.needsYou).toEqual([]);
 expect(Object.values(model.agents).reduce((a,b)=>a+b,0)).toBe(1);
});
