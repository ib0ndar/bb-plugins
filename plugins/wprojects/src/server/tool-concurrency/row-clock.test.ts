import {expect,it} from 'vitest';
import {touchRow} from './harness';
import type {ThreadInfo} from '../../types';
it('lab row clock changes on turn transitions and stays on queue-only events',()=>{
 const row={updatedAt:100} as ThreadInfo;
 for(const event of ['enqueue','cancel'] as const){touchRow(row,event,200);expect(row.updatedAt).toBe(100);}
 for(const event of ['start','complete','interrupt','dequeue'] as const){
  const before=row.updatedAt!;touchRow(row,event,200);expect(row.updatedAt).toBeGreaterThan(before);
 }
});
