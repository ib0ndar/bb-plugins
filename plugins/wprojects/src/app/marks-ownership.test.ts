import {expect,it,vi} from 'vitest';
import {createMarksStore} from './marks-store';
it('does not admit another batch for released readers while preserving a live overlapping consumer',async()=>{
  let finish!:(value:Record<string,boolean>)=>void;
  const first=new Promise<Record<string,boolean>>(resolve=>{finish=resolve;});
  const list=vi.fn<(ids:string[])=>Promise<Record<string,boolean>>>().mockReturnValueOnce(first).mockResolvedValue({live:false});
  const store=createMarksStore();store.attach({list,set:async()=>{}});
  const ids=Array.from({length:450},(_,index)=>`board-${index}`);
  const releaseBoard=store.retain([...ids,"live"]),releaseLive=store.retain(['live']);
  const read=store.refresh();
  releaseBoard();finish({});await read;
  expect(list.mock.calls.map(([ids])=>ids)).toEqual([ids.slice(0,200),['live']]);
  expect(store.getSnapshot().marks.live).toBe(false);
  releaseLive();store.reset();
});
