import {expect,it} from 'vitest';
import {taskRpc} from './rpc-tasks';
import type {ServerCtx} from './server-context';

it('answers chatMarks while a mutation holds the serial queue',async()=>{
 let release!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;});
 const serial=<T,>(job:()=>Promise<T>)=>held.then(job);
 const handlers=taskRpc({bb:{},protocol:{serial,resolution:{chatMarks:async()=>({resolved:{thr_a:5}})}}} as unknown as ServerCtx);
 try {await expect(handlers.chatMarks({threadIds:['thr_a']})).resolves.toEqual({resolved:{thr_a:5}});}finally{release();}
});
