// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,render,screen} from '@testing-library/react';
import {Overview} from './Overview';
import {ThreadCard} from './ThreadCard';
import {makeAdapter,makeThread,makeWorld,withAdapter} from './test-utils';
afterEach(cleanup);
it.each(['populated','absent','error'] as const)('leaves %s usage to the host',state=>{
 const world=makeWorld({threads:[makeThread({id:'t1',title:'Native task'})]});
 const {adapter}=makeAdapter(world);const read=vi.fn(()=>({status:state==='populated'?'ready':state,data:{label:'$4.20',usedTokens:60,modelContextWindow:100}}));
 Object.assign(adapter,{useThreadUsage:read,useBurnUsage:read,useBurnCosts:read,usePoolUsage:read,useAccountUsage:read});
 const view=render(withAdapter(adapter,<><Overview coordinatorId="coord"/><ThreadCard attributes={{id:'t1'}} coordinatorId="coord"/></>));
 expect(screen.getByTestId('card-title').textContent).toBe('Native task');
 expect(view.container.textContent).not.toMatch(/\$4\.20|60%|Usage unavailable|Could not load usage/i);
 expect(read).not.toHaveBeenCalled();
});
it('does not poll retired hooks during a minute on a populated overview', async()=>{
 vi.useFakeTimers();
 try {
  const {act}=await import('@testing-library/react');
  const world=makeWorld({threads:[makeThread({id:'t1',title:'Active task'})]});
  const {adapter}=makeAdapter(world);const read=vi.fn();
  Object.assign(adapter,{useThreadUsage:read,useBurnUsage:read,useBurnCosts:read,usePoolUsage:read,useAccountUsage:read});
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  await act(async()=>{vi.advanceTimersByTime(60_000)});
  expect(read).not.toHaveBeenCalled();
 } finally {cleanup();vi.useRealTimers();}
});
