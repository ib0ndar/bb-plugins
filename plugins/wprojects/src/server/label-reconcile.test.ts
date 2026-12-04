import {expect,it,vi} from 'vitest';
import {maintainCoordinatorLabel} from './coordinator';
import {createLabelReconciler} from './label-reconcile';
vi.mock('./coordinator',()=>({maintainCoordinatorLabel:vi.fn()}));
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
it('publishes failure and later eligible recovery once, after renewing the existing throttle',async()=>{
 vi.useFakeTimers();vi.setSystemTime(100000);
 const publish=vi.fn(),maintain=vi.mocked(maintainCoordinatorLabel);
 maintain.mockRejectedValueOnce(Error('unavailable')).mockResolvedValue(undefined);
 const r=createLabelReconciler({publishStateChanged:publish} as never,{isEnabled:()=>true} as never,
  {maintenance:{run:(_key:string,job:()=>unknown)=>Promise.resolve().then(job)},mutate:(_id:string,job:()=>unknown)=>job()} as never,{logError:()=>{}} as never);
 try{
  r.reconcile('p','coordinator');await settle();expect(r.notice('p')).toBeDefined();expect(publish).toHaveBeenCalledTimes(1);
  r.reconcile('p','coordinator');await settle();expect(maintain).toHaveBeenCalledTimes(1);
  vi.setSystemTime(131000);r.reconcile('p','coordinator');await settle();expect(r.notice('p')).toBeUndefined();expect(publish).toHaveBeenCalledTimes(2);
  // The publish-triggered read cannot immediately retry and create a notice loop.
  r.reconcile('p','coordinator');await settle();expect(maintain).toHaveBeenCalledTimes(2);
  vi.setSystemTime(162000);r.reconcile('p','coordinator');await settle();expect(publish).toHaveBeenCalledTimes(2);expect(vi.getTimerCount()).toBe(0);
 }finally{vi.useRealTimers();}
});
