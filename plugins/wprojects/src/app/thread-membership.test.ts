import { expect,it,vi } from 'vitest';
import { createMembershipRead,type Membership } from './thread-membership';

const row=(id:string,projectId='A')=>({id,projectId,parentThreadId:null,archivedAt:null,isArchived:false,isHidden:false});

it('coalesces named reads, bounds them to 200 IDs, and keeps unrelated projects out',async()=>{
  const selected=Array.from({length:403},(_,i)=>row(String(i)));
  const inventory=[...selected,row('other','B')];
  const read=vi.fn(async(ids:readonly string[])=>inventory.filter(item=>ids.includes(item.id)));
  const owner=createMembershipRead(read);
  owner.subscribe(()=>{},'A');
  owner.sync(inventory);
  await vi.waitFor(()=>expect(owner.status('A')).toBe('ready'));
  expect(read.mock.calls.map(([ids])=>ids.length)).toEqual([200,200,3]);
  expect(read.mock.calls.flatMap(([ids])=>ids)).toEqual(selected.map(item=>item.id));
  read.mockClear();
  owner.threadChanged('12','A',false);
  owner.threadChanged('other','B',true);
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  owner.threadChanged('12','A',true);
  await vi.waitFor(()=>expect(read.mock.calls).toEqual([[['12']]]));
});

it('discards a superseded membership result while retaining the last proven route',async()=>{
  const initial=row('target');
  const read=vi.fn<(ids:readonly string[])=>Promise<readonly Membership[]>>().mockResolvedValueOnce([initial]);
  const owner=createMembershipRead(read);
  owner.subscribe(()=>{});
  owner.sync([initial]);
  await vi.waitFor(()=>expect(owner.status()).toBe('ready'));
  let finish!:(rows:readonly Membership[])=>void;
  read.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  let next!:(rows:readonly Membership[])=>void;
  read.mockImplementationOnce(()=>new Promise(resolve=>{next=resolve;}));
  owner.threadChanged(initial.id,'B',true);
  await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));
  owner.threadChanged(initial.id,'C',true);
  finish([row(initial.id,'B')]);
  await vi.waitFor(()=>expect(next).toBeTypeOf('function'));
  expect(owner.status()).toBe('loading');
  expect(owner.rows()).toEqual([initial]);
  expect(owner.actionRow(initial.id,initial)).toBeUndefined();
  const latest=row(initial.id,'C');
  next([latest]);
  await vi.waitFor(()=>expect(owner.status()).toBe('ready'));
  expect(owner.actionRow(initial.id,initial)).toMatchObject(latest);
});

it('rechecks a native return to A while a named B read is in flight',async()=>{
  const a=row('target'), b=row('target','B');
  const read=vi.fn<(ids:readonly string[])=>Promise<readonly Membership[]>>().mockResolvedValueOnce([a]);
  const owner=createMembershipRead(read);
  owner.subscribe(()=>{});
  owner.sync([a]);
  await vi.waitFor(()=>expect(owner.status()).toBe('ready'));
  let finishB!:(rows:Membership[])=>void,finishA!:(rows:Membership[])=>void;
  read.mockImplementationOnce(()=>new Promise(resolve=>{finishB=resolve;}))
    .mockImplementationOnce(()=>new Promise(resolve=>{finishA=resolve;}));
  owner.sync([b]);
  await vi.waitFor(()=>expect(finishB).toBeTypeOf('function'));
  owner.sync([a]);finishB([b]);
  await vi.waitFor(()=>expect(finishA).toBeTypeOf('function'));
  expect(owner.rows()).toEqual([a]);
  expect(owner.actionRow(a.id,b)).toBeUndefined();
  finishA([a]);
  await vi.waitFor(()=>expect(owner.status()).toBe('ready'));
  expect(owner.actionRow(a.id,b)).toEqual(a);
});
