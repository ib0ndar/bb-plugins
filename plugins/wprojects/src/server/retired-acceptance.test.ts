import {it,expect,vi} from 'vitest';
import {taskRpc} from './rpc-tasks';
it.each(['acceptResult','returnResult'] as const)('refuses stale %s without touching any service',async name=>{
 const effect=vi.fn(()=>{throw Error('unexpected effect')});
 const dependencies=new Proxy({}, {get:()=>effect});
 const handlers=taskRpc({bb:dependencies,adapter:dependencies,runtime:dependencies,brain:dependencies,protocol:dependencies} as never);
 await expect(handlers[name]({threadId:'thr_old',outcomeId:'old',remark:'fix'})).rejects.toThrow('unsupported-action');
 expect(effect).not.toHaveBeenCalled();
});
