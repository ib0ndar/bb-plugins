import {afterEach,expect,it,vi} from 'vitest';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {installVirtualClock,deferred} from './tool-concurrency/virtual-runtime';
import {registeredToolDriver} from './tool-concurrency/registered-tools';
import {TOOL_NAMES} from '../types';
vi.mock('node:fs/promises',async original=>{
 const actual=await original<typeof import('node:fs/promises')>(),sync=await import('node:fs');
 return {...actual,readFile:async(...args:Parameters<typeof actual.readFile>)=>sync.readFileSync(...args as Parameters<typeof sync.readFileSync>),
 stat:async(...args:Parameters<typeof actual.stat>)=>sync.statSync(...args as Parameters<typeof sync.statSync>),
 lstat:async(...args:Parameters<typeof actual.lstat>)=>sync.lstatSync(...args as Parameters<typeof sync.lstatSync>),
 readdir:async(...args:Parameters<typeof actual.readdir>)=>sync.readdirSync(...args as Parameters<typeof sync.readdirSync>)};
});

afterEach(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});
it.each(['spawn','send'] as const)('stale host read never owns project while foreground %s arrives',async name=>{
 const clock=installVirtualClock(),f=await admissionFixture(true),gate=deferred<void>(),entered=deferred<void>();
 f.a.forwardToChild=async()=>({delivery:'sent'});
 const get=f.a.getThread.bind(f.a);f.a.getThread=async id=>{if(id==='h'){entered.resolve();await gate.promise;}return get(id);};
 const tick=f.p.router.stale.tick('proj_queue',['h']);
 try{
  await clock.settle(entered.promise,1000);
  const call=registeredToolDriver(f.p).invoke(TOOL_NAMES[name],name==='spawn'?{role:'builder',prompt:'work'}:{threadId:'d2',text:'work'},f.ctx('c'));
  const result=await clock.settle(call,9000,10);
  expect(result).toMatchObject({ok:true});
  expect(f.p.scheduler.owners(['project:proj_queue']).filter(o=>o.label==='stale-page')).toEqual([]);
 }finally{gate.resolve();await clock.settle(tick,9000,10);await clock.settle(f.stop(),9000,10);clock.restore();}
});
