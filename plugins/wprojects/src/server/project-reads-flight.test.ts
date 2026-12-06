import {expect,it,vi} from 'vitest';
import {rpcContract} from '../bb-adapter-server';
import {createProjectReads} from './project-reads';
import {projectRpc} from './rpc-project';
import {taskRpc} from './rpc-tasks';
import {registerCli} from './cli';
import type {ServerCtx} from './server-context';

const gate=()=>{let open!:()=>void;const wait=new Promise<void>(r=>{open=r;});return {wait,open};};
function fixture(){
 const gates=[gate(),gate(),gate()];let active=0,peak=0,builds=0;
 // Disabled projects still traverse the real read admission and listing pass, without unrelated host work.
 const adapter={deliveryLog:vi.fn(),listingPass:async<T,>(read:()=>Promise<T>)=>{const n=builds++;active++;peak=Math.max(peak,active);try{await gates[n]!.wait;return await read();}finally{active--;}},getThread:async()=>({projectId:'proj_test'}),getThreadIdentity:async()=>({projectId:'proj_test'}),registerCli:vi.fn()};
 const reads=createProjectReads({adapter,brain:{isEnabled:()=>false,read:async()=>({})},runtime:{},protocol:{},reconcile:()=>{},labelNotice:()=>undefined,recoverCoordinator:async()=>{}} as never);
 const projectState=vi.fn(reads.projectState),configRead=vi.fn(async()=>({}));
 const ctx={...reads,projectState,bb:{},adapter,brain:{isEnabled:()=>true,read:configRead},runtime:{projectExists:async()=>true},shell:{roster:async()=>({projects:[{id:'proj_test',enabled:true,coordinatorStatus:'ready',coordinatorId:'c'}]})},protocol:{invoke:async()=>({ok:true})}} as unknown as ServerCtx;
 const tasks=taskRpc(ctx),projects=projectRpc(ctx);registerCli(ctx);
 const cli=()=>adapter.registerCli.mock.calls[0]![0].run(['state','proj_test'],{});
 return {reads,tasks,projects,cli,gates,projectState,configRead,logs:adapter.deliveryLog,builds:()=>builds,peak:()=>peak};
}
it('N display RPC callers and roster counts join one build without a follow-up',async()=>{
 const f=fixture();const first=f.tasks.projectState({projectId:'proj_test',fresh:false});
 const others=Array.from({length:12},()=>f.tasks.state({threadId:'t',fresh:false}));
 const roster=f.projects.roster({});
 await vi.waitFor(()=>expect(f.builds()).toBe(1));f.gates.forEach(g=>g.open());
 await Promise.all([first,...others,roster]);expect(f.builds()).toBe(1);expect(f.peak()).toBe(1);
});
it('CLI shares one fresh follow-up with explicit thread reads and never bypasses a poll',async()=>{
 const f=fixture();const first=f.tasks.projectState({projectId:'proj_test',fresh:false});
 const cli=f.cli();const explicit=f.reads.state('t');
 await vi.waitFor(()=>expect(f.projectState).toHaveBeenCalledTimes(2));expect(f.builds()).toBe(1);
 f.gates[0]!.open();await first;await vi.waitFor(()=>expect(f.builds()).toBe(2));
 expect(f.peak()).toBe(1);f.gates.forEach(g=>g.open());const [result]=await Promise.all([cli,explicit]);expect(result.exitCode).toBe(0);expect(f.builds()).toBe(2);
});
it('Pause readback waits for a build started after the mutation',async()=>{
 const f=fixture();const first=f.tasks.state({threadId:'t',fresh:false});await vi.waitFor(()=>expect(f.builds()).toBe(1));
 let complete=false;const changed=f.tasks.setPaused({threadId:'t',paused:true}).then(()=>{complete=true;});
 await Promise.resolve();await Promise.resolve();await Promise.resolve();
 f.gates[0]!.open();await first;await vi.waitFor(()=>expect(f.builds()).toBe(2));expect(complete).toBe(false);
 f.gates[1]!.open();await changed;expect(f.peak()).toBe(1);
});

it.each(['state','projectState'] as const)('%s defaults missing freshness to a fresh follow-up',async method=>{
 const f=fixture();const first=f.reads.projectState('proj_test','display');let complete=false;
 const requested=(method==='state'?f.tasks.state({threadId:'t'}):f.tasks.projectState({projectId:'proj_test'})).then(value=>{complete=true;return value;});
 await Promise.resolve();await Promise.resolve();f.gates[0]!.open();await first;
 await vi.waitFor(()=>expect(f.builds()).toBe(2));expect(complete).toBe(false);
 f.gates[1]!.open();await requested;expect(f.peak()).toBe(1);
});

it.each(['state','projectState'] as const)('%s RPC schema preserves freshness and rejects invalid intent',method=>{
 const input=method==='state'?{threadId:'t'}:{projectId:'proj_test'};
 const schema=rpcContract[method].input;
 expect(schema.parse({...input,fresh:false})).toEqual({...input,fresh:false});
 expect(schema.parse({...input,fresh:true})).toEqual({...input,fresh:true});
 expect(schema.parse(input)).toEqual(input);
 expect(schema.safeParse({...input,fresh:'false'}).success).toBe(false);
});

it('CLI reads printed config after its state snapshot settles',async()=>{
 const f=fixture();const pending=f.cli();await vi.waitFor(()=>expect(f.builds()).toBe(1));
 expect(f.configRead).not.toHaveBeenCalled();f.gates[0]!.open();
 expect((await pending).exitCode).toBe(0);expect(f.configRead).toHaveBeenCalledTimes(1);
});

it.each(['state','projectState'] as const)('%s RPC caller attribution uses the closed enum',method=>{
 const input=method==='state'?{threadId:'t'}:{projectId:'proj_test'};
 for(const caller of ['poll','event','mutation','explicit','roster','cli','other'])expect(rpcContract[method].input.parse({...input,caller})).toEqual({...input,caller});
 expect(rpcContract[method].input.safeParse({...input,caller:'private text'}).success).toBe(false);
});

it.each(['poll','event','mutation','explicit','roster','cli'] as const)('actual build attributes its initiating %s caller and project',async caller=>{
 const f=fixture();
 const read=caller==='cli'?f.cli():caller==='roster'?f.projects.roster({}):caller==='mutation'?f.tasks.setPaused({threadId:'t',paused:true}):f.tasks.projectState({projectId:'proj_test',fresh:caller!=='poll',caller});
 f.gates.forEach(g=>g.open());await read;expect(f.logs).toHaveBeenCalledTimes(1);
 const record=JSON.parse(f.logs.mock.calls[0]![0].slice('wprojects-tool-stage '.length));
 expect(record).toMatchObject({projectId:'proj_test',caller});
});

it('one settlement per build attributes initiators and counts joiners on the matching flight',async()=>{
 const f=fixture();
 const first=f.tasks.projectState({projectId:'proj_test',fresh:false,caller:'poll'});
 const poll=f.tasks.projectState({projectId:'proj_test',fresh:false,caller:'poll'});
 const roster=f.projects.roster({});
 const next=f.tasks.projectState({projectId:'proj_test',fresh:true,caller:'event'});
 const shared=f.tasks.projectState({projectId:'proj_test',fresh:true,caller:'mutation'});
 await Promise.resolve();await Promise.resolve();f.gates[0]!.open();await first;
 await vi.waitFor(()=>expect(f.builds()).toBe(2));f.gates[1]!.open();
 await Promise.all([poll,roster,next,shared]);
 const records=f.logs.mock.calls.map(([line])=>JSON.parse(line.slice('wprojects-tool-stage '.length)));
 expect(records).toHaveLength(2);
 // With no kept state yet every display caller, the event too, joins the running build; the mutation readback follows it.
 expect(records[0]).toMatchObject({projectId:'proj_test',caller:'poll',joiners:{poll:1,roster:1,event:1}});
 expect(records[1]).toMatchObject({projectId:'proj_test',caller:'mutation',joiners:{}});
});
