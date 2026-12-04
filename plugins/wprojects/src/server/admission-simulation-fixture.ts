import { vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrainStore } from './brain';
import { modelsProtocol, type FakeModels } from './catalog-contract-fixture';
import {OnceDeliveryService} from './once-delivery';
import {cleanCustody} from './close-custody-fixture';
import type { SchedulingEvent } from './operation-scheduler';
import { type ServerAdapter, type ThreadInfo } from '../types';

export const cleanup: (() => Promise<void>)[] = [];




/** Real Protocol/Router/OperationScheduler; all host effects remain in memory. */
export async function admissionFixture(inMemory = false) {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-admission-'));
  const kv = new Map<string, unknown>(), metadata = new Map<string, Record<string, unknown>>();
  const row = (id: string, parentThreadId: string | null): ThreadInfo => ({ id, parentThreadId, projectId: 'proj_queue', title: id,
    providerId: 'codex', model: 'gpt-6.1-sol', permissionMode: 'full', status: 'idle', environmentId: null, turn: 1 });
  const rows = new Map([['c', row('c', null)], ['d', row('d', 'c')], ['h', row('h', 'd')], ['d2', row('d2', 'c')]]);
  const sent: string[] = [], holds: string[] = [];
  let created = 0;
  const a = {
    kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(key => key.startsWith(prefix))),
    kvGet: vi.fn(async (key: string) => structuredClone(kv.get(key))),
    kvSet: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
    kvDelete: vi.fn(async (key: string) => { kv.delete(key); }),
    getThread: vi.fn(async (id: string) => rows.has(id) ? { ...rows.get(id)! } : null),
    getMetadata: vi.fn(async (id: string) => ({ projectChild: id !== 'c', coordinatorThreadId: 'c',
      ...(id === 'h' ? { directionThreadId: 'd', parentRole: 'direction' } : {}), ...metadata.get(id) })),
    isDescendant: vi.fn(async (id: string, parent: string) => { for (let p = rows.get(id)?.parentThreadId; p; p = rows.get(p)?.parentThreadId) if (p === parent) return true; return false; }),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await a.getMetadata(id)])))),
    listChildren: vi.fn(async () => []), threadGraph: vi.fn(async () => [...rows.values()]), custodyFacts: vi.fn(cleanCustody),
    idleSignals: vi.fn(async () => ({ pending: false, busy: false })), pendingRequests: vi.fn(async () => []), recentInputs: vi.fn(async () => []),
    outcomeHost: vi.fn(async () => ({ seq: 1, active: { id: 't', kind: 'work', seq: 1, running: true }, latestWork: { id: 't', kind: 'work', seq: 1, running: true } })),
    ensureOutcomePolicy: vi.fn(async () => true), usesNativeChildNotice: vi.fn(async () => false),
    providerCatalog: vi.fn(async () => [{ id: 'codex', available: true, state: "ready", permissionModes: ['full'], serviceTiers: [{id:'fast',label:'Fast'}], models: [{ model: 'gpt-6.1-sol', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }]),
    spawnChild: vi.fn(async () => { const child = row(`spawn-${++created}`, 'c'); rows.set(child.id, child); return child; }),
    patchMetadata: vi.fn(async () => {}), publishStateChanged: vi.fn(),
    sendOutcomeReminder: vi.fn(async () => ({ delivery: 'sent' as const })),
    sendUserMessage: vi.fn(async (_to: string, text: string) => { sent.push(text); return { delivery: 'sent' as const }; }),
    onceDelivery: { sequence: vi.fn(async () => 0), probe: vi.fn(async () => ({ state: 'absent' as const })),
      send: vi.fn(async (state: {payload?: string}, before: () => Promise<void>) => { await before(); sent.push(state.payload!); return {}; }) },
    deliveryLog: vi.fn(),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, a); await brain.init(); await brain.enable('proj_queue', { providerId: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
  const config = await brain.read('proj_queue'); config.coordinatorThreadId = 'c'; config.caps = { maxSpawns: 10 }; await brain.save(config);
  const once = new OnceDeliveryService({kvGet: key=>a.kvGet(key), kvSet: (key,value)=>a.kvSet(key,value), sequence: id=>a.onceDelivery!.sequence(id), probe: state=>a.onceDelivery!.probe(state), send: (state,before,fence)=>a.onceDelivery!.send(state,before,fence),log:a.deliveryLog},()=>Date.now());
  const p = modelsProtocol(a, brain, async () => null, () => Date.now(), error => holds.push(String(error)),once);
  a.workOutcomes = p.router.outcomes;
  await writeFile(p.profiles.file('proj_queue'), JSON.stringify({ version: 1, default: 'general', presets: [], minted: {}, profiles: [{ id: 'general', name: 'General', recommendedUse: 'Tests', providerId: 'codex', model: 'gpt-6.1-sol', serviceTier:'fast', permissionMode: 'full', effort: {min:'high',default:'high',max:'high'}, enabled:true,fallback:[],autoFallback:false,explicitOnly:false }] }));
  // Snapshot the file-backed ports before the simulated clock starts. Keep the
  // real profile merge/validation code; only its storage reads become in-memory.
  if(inMemory){
    let saved=structuredClone(await brain.read('proj_queue'));
    const content=await p.profiles.content('proj_queue');
    const global=await p.profiles.storage.readGlobal();
    const layer=await p.profiles.storage.readLayer(brain.path('proj_queue'));
    const layerVersion=await p.profiles.storage.layerVersion(brain.path('proj_queue'));
    vi.spyOn(brain,'read').mockImplementation(async()=>structuredClone(saved));
    vi.spyOn(brain,'save').mockImplementation(async config=>{saved=structuredClone(config);});
    vi.spyOn(brain,'role').mockResolvedValue(null);
    // The same snapshot for the fake Models' own store, which reads the same files.
    for(const store of [p.profiles,(a.models as FakeModels).store]){
      vi.spyOn(store,'content').mockImplementation(async()=>structuredClone(content));
      vi.spyOn(store.storage,'assertNoPending').mockResolvedValue();
      vi.spyOn(store.storage,'readGlobal').mockImplementation(async()=>structuredClone(global));
      vi.spyOn(store.storage,'readLayer').mockImplementation(async()=>structuredClone(layer));
      vi.spyOn(store.storage,'layerVersion').mockResolvedValue(layerVersion);
    }
  }
  const events: (SchedulingEvent & {at:number})[] = [];
  const scheduler = (p as unknown as {scheduler:{observe:(event:SchedulingEvent)=>void}}).scheduler, observe = scheduler.observe;
  scheduler.observe = event => { events.push({...event,at:Date.now()}); observe(event); };
  const ctx = (threadId: string) => ({ projectId: 'proj_queue', threadId, turnId: 't' });
  let stopped:Promise<void>|undefined;
  const stop=()=>stopped??=(async()=>{await p.dispose();brain.dispose();})();
  cleanup.push(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  return { a, p, brain, kv, rows, metadata, sent, holds, events, ctx, row,stop };
}

