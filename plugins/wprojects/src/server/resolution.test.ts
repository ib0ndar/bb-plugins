import { describe, expect, it, vi } from 'vitest';
import { ResolutionService, SharedReadError } from './resolution';
import { Protocol } from './protocol';
import { taskRpc } from './rpc-tasks';
import type { ServerCtx } from './server-context';
import type { ServerAdapter, ThreadInfo, ThreadMetadata } from '../types';
import type { BrainStore } from './brain';

function fixture(rootChat = false) {
  const row = (id: string, parentThreadId: string | null, projectId = 'p'): ThreadInfo => ({
    id, parentThreadId, projectId, title: id, status: 'idle', providerId: 'codex', model: null,
    permissionMode: null, environmentId: null, turn: null,
  });
  const rows = [row('parent', rootChat ? null : 'coord'), row('child', 'parent'), row('grandchild', 'child'),
    row('deep', 'grandchild'), row('sibling', 'coord'), row('unrelated', null), row('foreign', 'parent', 'other')];
  const metadata: Record<string, ThreadMetadata> = {};
  const adapter = {
    getThread: vi.fn(async (id: string) => rows.find(r => r.id === id) ?? null),
    threadGraph: vi.fn(async () => [...rows].reverse()), // traversal must not depend on list order
    getMetadata: vi.fn(async (id: string) => metadata[id] ?? {}),
    pendingRequests: vi.fn(async () => []),
    kvList: vi.fn(async () => []),
    isDescendant: vi.fn(async () => true), kvGet: vi.fn(async () => undefined),
    markResolved: vi.fn(async (id: string, resolved: boolean) => { metadata[id] = { ...metadata[id], resolved }; }),
    publishStateChanged: vi.fn(),
    worktreeState: vi.fn(async () => ({ safe: true })),
    archiveThread: vi.fn(async (id: string) => { rows.find(r => r.id === id)!.archivedAt = 9; }),
    prepareReopen: vi.fn(async (id: string) => { rows.find(r => r.id === id)!.archivedAt = null; }),
    patchMetadata: vi.fn(async (id: string, set: ThreadMetadata) => { metadata[id] = { ...metadata[id], ...set }; }),
  } as unknown as ServerAdapter;
  const brain = { isEnabled: () => true, read: async () => ({ coordinatorThreadId: 'coord' }) } as unknown as BrainStore;
  const logError=vi.fn();
  return { rows, metadata, adapter, brain, logError, service: new ResolutionService(adapter, brain, logError) };
}

describe('recursive resolution', () => {
  it.each([false, true])('owner resolve cascades for rootChat=%s and reopen affects only the parent', async rootChat => {
    const f = fixture(rootChat);
    const protocol = new Protocol(f.adapter, f.brain, async () => null);
    await protocol.mutate('proj_test',() => protocol.resolution.set('parent', true)); // same path as owner RPC
    for (const id of ['parent', 'child', 'grandchild', 'deep']) expect(f.metadata[id]?.resolved).toBe(true);
    for (const id of ['sibling', 'unrelated', 'foreign']) expect(f.metadata[id]).toBeUndefined();
    await protocol.mutate('proj_test',() => protocol.resolution.set('parent', false));
    expect(f.metadata.parent!.resolved).toBe(false);
    for (const id of ['child', 'grandchild', 'deep']) expect(f.metadata[id]!.resolved).toBe(true);
  });
  it('traverses resolved and archived intermediates without changing their marks', async () => {
    const f = fixture(true);
    f.metadata.parent = { resolved: true, resolvedAt: 1 };
    f.metadata.child = { resolved: true, resolvedAt: 2 };
    f.rows.find(r => r.id === 'grandchild')!.archivedAt = 3;
    await f.service.set('parent', true);
    expect(f.metadata.deep?.resolved).toBe(true);
    expect(f.metadata.parent.resolvedAt).toBe(1);
    expect(f.metadata.child.resolvedAt).toBe(2);
    expect(f.metadata.grandchild).toBeUndefined();
    expect(f.rows.find(r => r.id === 'grandchild')!.archivedAt).toBe(3);
  });
  it.each(['busy', 'pending', 'metadata', 'reopening'])('preflights the whole subtree before writes: %s', async kind => {
    const f = fixture();
    if (kind === 'busy') f.rows.find(r => r.id === 'deep')!.status = 'active';
    if (kind === 'pending') vi.mocked(f.adapter.pendingRequests).mockImplementation(async id => id === 'deep' ? [{ id: 'request', kind: 'input' }] : []);
    if (kind === 'metadata') vi.mocked(f.adapter.getMetadata).mockImplementation(async id => { if (id === 'deep') throw Error('read failed'); return {}; });
    if (kind === 'reopening') f.metadata.deep = { reopenPending: true };
    await expect(f.service.set('parent', true)).rejects.toThrow();
    expect(f.adapter.markResolved).not.toHaveBeenCalled();
  });
  it('approval reopening clears the complete active binding in its one acknowledgement patch', async () => {
    const f=fixture();f.metadata.parent={resolved:true,closeReason:'quiet',closedAt:7,verifiedCloseId:'op'};
    vi.mocked(f.adapter.pendingRequests).mockResolvedValue([{id:'approval',kind:'approval'}]);
    expect(await f.service.read('parent','p','coord')).toMatchObject({resolved:false,pending:true});
    expect(f.adapter.patchMetadata).toHaveBeenCalledWith('parent',expect.objectContaining({resolved:false,reopenedAt:expect.any(Number)}),expect.arrayContaining(['closeReason','closedAt','verifiedCloseId']),{rootId:'parent',projectId:'p'});
  });
  it('an archived reopen restores the environment before clearing its verified binding', async () => {
    const f=fixture();f.rows[0]!.archivedAt=9;f.metadata.parent={resolved:true,closeReason:'quiet',closedAt:7,verifiedCloseId:'op'};
    await f.service.set('parent',false,'p','coord','tool');
    expect(f.adapter.prepareReopen).toHaveBeenCalledWith('parent');
    expect(f.adapter.markResolved).toHaveBeenCalledWith('parent',false,'tool');
    expect(vi.mocked(f.adapter.prepareReopen).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.adapter.markResolved).mock.invocationCallOrder[0]!);
  });
  it('leaves the parent open after a write failure and retries remaining descendants', async () => {
    const f = fixture();
    vi.mocked(f.adapter.markResolved)
      .mockImplementationOnce(async (id, resolved) => { f.metadata[id] = { resolved }; })
      .mockImplementationOnce(async () => { throw Error('write failed'); });
    await expect(f.service.set('parent', true)).rejects.toThrow('write failed');
    expect(f.metadata.parent).toBeUndefined();
    expect(Object.values(f.metadata).filter(m => m.resolved)).toHaveLength(1);
    expect(f.adapter.publishStateChanged).toHaveBeenCalledWith('p');
    await f.service.set('parent', true);
    expect(f.metadata.parent!.resolved).toBe(true);
    expect(f.metadata.deep!.resolved).toBe(true);
  });
});

describe('deferred archive on resolve', () => {
  it.each([false, true])('marks the subtree without archive for rootChat=%s', async root => {
    const f = fixture(root);
    await f.service.set('parent', true);
    expect(f.adapter.archiveThread).not.toHaveBeenCalled();
    expect(f.adapter.worktreeState).not.toHaveBeenCalled();
    for (const id of ['parent', 'child', 'grandchild', 'deep']) expect(f.metadata[id]?.resolved).toBe(true);
    await f.service.set('parent', true);
    expect(f.adapter.markResolved).toHaveBeenCalledTimes(4);
  });
  it('explicit archived reopen still restores the environment', async () => {
    const f = fixture();
    f.rows[0]!.archivedAt = 9;
    f.metadata.parent = { resolved: true, resolvedAt: 1 };
    await f.service.set('parent', false);
    expect(f.adapter.prepareReopen).toHaveBeenCalledWith('parent');
    expect(f.metadata.parent!.resolved).toBe(false);
  });
});

it('C6 runs the hook after each metadata write, descendants first, inside the resolve owner',async()=>{
  const f=fixture(),seen:string[]=[];
  f.service.onResolved=async(_project,id)=>{expect(f.metadata[id]?.resolved).toBe(true);seen.push(id);};
  await f.service.set('parent',true);
  expect(seen).toEqual(['deep','grandchild','child','parent']);
});
it('C6 hook failure is logged and the whole descendants-first cascade continues',async()=>{
  const f=fixture();f.service.onResolved=async()=>{throw Error('decision storage failure');};
  await f.service.set('parent',true);
  for(const id of ['deep','grandchild','child','parent'])expect(f.metadata[id]?.resolved).toBe(true);
  expect(f.logError).toHaveBeenCalledTimes(4);
  expect(f.logError).toHaveBeenCalledWith(expect.objectContaining({message:'decision storage failure'}));
  await f.service.set('deep',false);expect(f.metadata.deep?.resolved).toBe(false);
});

it.each([false,true])('C6 resolve hook closes real markers across reopen, fail-visible=%s',async fail=>{
  const f=fixture();
  const {Outcomes,outcomeKey,OUTCOME_PREFIXES:P}=await import('./outcomes');
  const kv=new Map<string,unknown>();
  const a={kvGet:async<T,>(k:string)=>kv.get(k) as T|undefined,kvSet:async(k:string,v:unknown)=>{kv.set(k,v);},kvDelete:async(k:string)=>{kv.delete(k);},kvList:async(prefix:string)=>[...kv.keys()].filter(k=>k.startsWith(prefix)),outcomeHost:async()=>({seq:1})};
  const o=new Outcomes(a,()=>10);
  o.undecidedFacts=async id=>({parentId:f.rows.find(r=>r.id===id)?.parentThreadId,resolved:f.metadata[id]?.resolved===true,archived:false});
  const outcomeId=outcomeKey(P.record,'p','deep','t','hash');
  const record={version:1 as const,outcomeId,projectId:'p',threadId:'deep',parentId:'grandchild',turnId:'t',createdAt:1,kind:'result' as const,summary:'done',evidence:[],implications:[]};
  await o.insert(record);await o.settle(record,{state:'accepted',at:2});
  f.service.onResolved=async(project,id,by)=>{if(fail)throw Error('crash before decisions');await o.closeUndecided(project,id,by);};
  await f.service.set('parent',true);
  expect((await o.undecided('p','grandchild')).total).toBe(0);
  await f.service.set('deep',false);
  expect((await o.undecided('p','grandchild')).total).toBe(fail?1:0);
});

it.each([true,false])('checks the clicked project against stock directly before the owner write (resolve=%s)', async resolved=>{
  const f=fixture(true);
  // The plugin index still contains A's standalone. Stock moved it to B after
  // the click. Reading only the index in the resolution lane would accept A.
  f.rows.splice(1);
  f.metadata.parent={resolved:!resolved};
  const get=vi.fn(async()=>({id:'parent',projectId:'other'}));
  const protocol=new Protocol(f.adapter,f.brain,async()=>null);
  const ctx={bb:{sdk:{threads:{get}}},adapter:f.adapter,brain:f.brain,protocol} as unknown as ServerCtx;
  await expect(taskRpc(ctx).setResolved({threadId:'parent',resolved,projectId:'p'}))
    .rejects.toThrow('Thread project changed');
  expect(get).toHaveBeenCalledWith({threadId:'parent'});
  expect(f.adapter.markResolved).not.toHaveBeenCalled();
  expect(f.adapter.prepareReopen).not.toHaveBeenCalled();
});

it.each(['metadataBatch','transitionKey'] as const)('preserves the source of a shared %s failure',async source=>{
  const {adapter,service}=fixture();
  const cause=Error('read unavailable');
  adapter.metadataBatch=async()=>({});
  if(source==='metadataBatch')adapter.metadataBatch=async()=>{throw cause;};
  else adapter.kvGet=async()=>{throw cause;};
  const result=service.batch(['child','unrelated']);
  await expect(result).rejects.toBeInstanceOf(SharedReadError);
  await expect(result).rejects.toMatchObject({message:source+' failed: read unavailable',cause});
});

it('locates a gate batch from the thread index, with no full host thread read per thread',async()=>{
  const {adapter,service,rows}=fixture();
  adapter.metadataBatch=vi.fn(async(ids:readonly string[])=>Object.fromEntries(ids.map(id=>[id,id==='child'?{coordinatorThreadId:'coord'}:{}])));
  adapter.threadRow=vi.fn(async(id:string)=>rows.find(r=>r.id===id)??null);
  const result=await service.batch(['child','sibling','unrelated']);
  expect(adapter.getThread).not.toHaveBeenCalled();
  expect([...Object.keys(result.gates),...result.errors].sort()).toEqual(['child','sibling','unrelated']);
  expect(result.gates.unrelated).toMatchObject({projectId:'p',threadId:'unrelated',resolved:false,pending:false});
  expect(adapter.threadRow).toHaveBeenCalledWith('coord');
});
