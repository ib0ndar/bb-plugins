import {expect,it} from 'vitest';
import {completedPlanOf,replay} from './cursor';
import stock from './fixtures/stock-echo-plan.json';
import type {EventRow} from './host';

const row=(seq:number,type:string,data:Record<string,unknown>,turnId='run'):EventRow=>
 ({seq,type,data,scope:{kind:'turn',turnId},createdAt:seq});
const start=row(10,'turn/started',{});
const plan=(seq:number,steps:readonly string[],extra:Record<string,unknown>={},turnId='run')=>
 row(seq,'item/completed',{item:{id:'plan',type:'planSteps',status:'completed',steps:steps.map(status=>({step:'Verify',status})),...extra}},turnId);
const report=(seq:number,turnId='run')=>row(seq,'item/completed',{item:{type:'agentMessage',id:'answer',text:'Done'}},turnId);
const finish=(seq:number,turnId='run')=>row(seq,'turn/completed',{status:'completed'},turnId);
const proof=(rows:EventRow[])=>completedPlanOf(replay(rows));

it('binds the newest all-completed native snapshot to the exact completed root report',()=>{
 const rows=[start,plan(11,['active']),plan(12,['completed','completed']),report(13)];
 expect(proof(rows)).toBeUndefined();
 expect(proof([...rows,finish(14)])).toEqual({runId:'run',messageId:'answer',messageRevision:13,planRevision:12,steps:['Verify','Verify']});
});

it.each([
 [plan(12,['completed','failed']),'failed step'],
 [plan(12,[]),'empty replacement'],
 [plan(12,['completed'],{status:'interrupted'}),'interrupted snapshot'],
])('rejects a replacement snapshot %j (%s)',(later)=>{
 expect(proof([start,plan(11,['completed']),later,report(13),finish(14)])).toBeUndefined();
});

it('rejects a snapshot owned by a nested tool, another run, or a later report revision',()=>{
 expect(proof([start,plan(11,['completed'],{parentToolCallId:'child'}),report(13),finish(14)])).toBeUndefined();
 expect(proof([start,plan(11,['completed'],{},'child-run'),report(13),finish(14)])).toBeUndefined();
 expect(proof([start,plan(11,['completed']),report(13),finish(14),report(15),finish(16)])).toBeUndefined();
 expect(proof([start,plan(11,['completed']),report(13),finish(14),row(15,'turn/started',{},'next'),report(16,'next'),finish(17,'next')])).toBeUndefined();
});

it('never certifies a later plan revision with an earlier completion',()=>{
 const rows=[start,plan(11,['completed']),report(13),finish(14)];
 expect(proof([...rows,plan(15,['completed'])])).toBeUndefined();
 expect(proof([...rows,row(15,'client/turn/requested',{initiator:'user',requestId:'owner'})])).toBeUndefined();
 expect(proof([...rows,row(15,'system/thread/interrupted',{reason:'manual-stop'})])).toBeUndefined();
 expect(proof([start,plan(11,['completed']),plan(12,['completed'],{steps:[{step:'Keep the newer step',status:'completed'}]}),report(13),finish(14)]))
   .toMatchObject({planRevision:12,steps:['Keep the newer step']});
});

it('restores manual plan proof only after every competing owner request was rejected',()=>{
 const history:EventRow[]=[...stock.rows];
 const after=(seq:number,type:string,data:Record<string,unknown>)=>row(seq,type,data,stock.rows[0]!.scope.turnId);
 const expected=proof(history);expect(expected).toMatchObject({messageRevision:30,planRevision:20});
 history.push(after(34,'client/turn/requested',{requestId:'a',initiator:'user'}),after(35,'client/turn/requested',{requestId:'b',initiator:'user'}));
 expect(proof(history)).toBeUndefined();
 history.push(after(36,'client/turn/rejected',{requestId:'a'}));
 expect(proof(history)).toBeUndefined();
 expect(proof([...history,after(37,'turn/input/accepted',{clientRequestId:'b'})])).toBeUndefined();
 history.push(after(37,'client/turn/rejected',{requestId:'b'}));
 expect(proof(history)).toEqual(expected);expect(replay(history).ownerReplied).toBe(true);
});
