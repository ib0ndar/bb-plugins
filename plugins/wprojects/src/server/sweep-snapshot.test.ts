import {afterEach,expect,it,vi} from 'vitest';
import {writeFile} from 'node:fs/promises';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import type {OpenRecord} from './outcomes';

afterEach(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});

// Supplementary workload only: ten open records remain open throughout readState.
// No delivery flush or additions to the frozen A1 arrivals.
it('S4 readState depth-2 chips equal fresh reference with zero getThread calls',async()=>{
 const f=await admissionFixture();
 for(let i=0;i<10;i++)f.rows.set('h'+i,f.row('h'+i,'d'));
 const open=Array.from({length:10},(_,i)=>({record:{outcomeId:'o'+i,projectId:'proj_queue',threadId:'h'+i,parentId:'d',kind:'result',createdAt:1}})) as OpenRecord[];
 vi.spyOn(f.p.router.outcomes,'open').mockResolvedValue(open);
 vi.spyOn(f.p.router.outcomes,'withDiagnostics').mockReturnValue(f.p.router.outcomes);
 f.a.waitingCoordinator=async id=>f.rows.get(id)??null;
 f.a.threadRow=async id=>f.rows.get(id)??null;
 const get=vi.mocked(f.a.getThread);
 get.mockImplementation(async id=>{await new Promise(r=>setTimeout(r,300));return f.rows.get(id)??null;});
 vi.useFakeTimers();
 const started=Date.now(),referenceJob=f.p.router.outcomeDelivery.snapshot('proj_queue');
 await vi.runAllTimersAsync();
 const reference=await referenceJob,referenceMs=Date.now()-started;
 get.mockClear();
 const start=Date.now(),job=f.p.router.readState(await f.brain.read('proj_queue',false),[...f.rows.values()].filter(t=>t.parentThreadId!==null),undefined,undefined,{helperProgress:false,display:true});
 await vi.runAllTimersAsync();
 const state=await job,displayMs=Date.now()-start,gets=get.mock.calls.length;
 for(const id of f.rows.keys())expect(state.projection.view(id)).toEqual(reference.view(id));
 expect(state.projection.counts('c')).toEqual(reference.counts('c'));
 if(process.env.SWEEP_SCENARIO)await writeFile(process.env.SWEEP_SCENARIO,JSON.stringify({records:10,depth:2,getThreadSerialReads:2,readMs:150,referenceMs,displayMs,gets})+'\n');
 expect(gets).toBe(0);
},10000);

it('rotation readState uses host parents and canonical work reads',async()=>{
 const f=await admissionFixture(),outcomes=f.p.router.outcomes;
 vi.mocked(f.a.listChildren).mockResolvedValue([...f.rows.values()].filter(t=>t.parentThreadId!==null));
 vi.spyOn(outcomes,'open').mockResolvedValue([{record:{outcomeId:'o',projectId:'proj_queue',threadId:'h',parentId:'d',kind:'result',createdAt:1}}] as OpenRecord[]);
 vi.spyOn(outcomes,'withDiagnostics').mockReturnValue(outcomes);
 f.a.threadRow=async id=>f.rows.get(id)??null;
 const display=vi.fn(async()=>({latestWork:undefined}));f.a.displayOutcomeHost=display;
 f.a.workOutcomes=outcomes;
 const canonical=vi.spyOn(outcomes,'latestWorkOutcome');
 const read=f.p.router.readState.bind(f.p.router),stop=Error('captured rotation state');
 vi.spyOn(f.p.router,'readState').mockImplementation(async(...args)=>{await read(...args);throw stop;});
 await expect((f.p.rotation as any).facts(await f.brain.read('proj_queue',false),f.rows.get('c'),100,null,[],new Date())).rejects.toBe(stop);
 expect(f.a.getThread).toHaveBeenCalledWith('h');
 expect(canonical).toHaveBeenCalled();
 expect(canonical.mock.calls.every(args=>args[2]===undefined)).toBe(true);
 expect(display).not.toHaveBeenCalled();
});
