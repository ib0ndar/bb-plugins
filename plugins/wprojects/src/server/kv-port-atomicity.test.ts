import { setImmediate } from 'node:timers';
import { describe, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter } from '../bb-adapter-server';
import { DirectionQueueService } from './direction-queue';
import { recoveryCheckpoint } from './maintenance';
import { Outcomes, type OutcomeStore } from './outcomes';

// The KV port keeps the host's settlement: a read-modify-write over plugin KV runs without an event-loop turn inside it,
// so no other handler, timer or dispose can land between its steps. Long walks turn the loop only between units
// (recoveryCheckpoint), never inside the port (review of 9dc50ab8, H1-H3).
function fixture() {
 const events: any[] = [];
 const host = createFakePluginHost({ pluginId: 'wprojects', sdk: { threads: {
  events: { list: async (args: any) => {
   const rows = events.filter(e => (!args.types || args.types.includes(e.type)) && e.seq > Number(args.afterSeq ?? 0));
   return (args.order === 'desc' ? [...rows].reverse() : rows).slice(0, Number(args.limit ?? 100));
  } },
  getPluginMetadata: async () => ({ projectChild: true, coordinatorThreadId: 'coord' }),
  stop: async () => ({ ok: true }),
 } } as any });
 // Each KV call holds the thread 9 ms, like a heavy synchronous SQLite row in the bb server: past any 8 ms slice.
 const kv = host.bb.storage.kv as any;
 for (const m of ['get', 'set', 'delete', 'list']) { const op = kv[m].bind(kv); kv[m] = (...args: unknown[]) => { const t = performance.now(); while (performance.now() - t < 9); return op(...args); }; }
 return { host, events };
}
const macrotask = () => { let ran = false; setImmediate(() => { ran = true; }); return () => ran; };

describe('KV port atomicity', () => {
 it('settles every KV method through the server adapter before the next event-loop turn', async () => {
  const { host } = fixture();
  const a = createServerAdapter(host.bb);
  const ran = macrotask();
  await a.kvSet('k', 1); await a.kvGet('k'); await a.kvList('k'); await a.kvDelete('k');
  expect(ran()).toBe(false);
 });
});

// Long walks turn the loop between units, with a controlled clock and synchronous reads (as SQLite is):
// each KV read spends 3 ms of the 8 ms slice and settles without leaving the microtask queue.
describe('long KV walks', () => {
 function turns() {
  let n = 0, running = true;
  const tick = () => { n++; if (running) setImmediate(tick); };
  setImmediate(tick);
  return { get: () => n, stop: () => { running = false; } };
 }
 function clocked() {
  let clock = 0; const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  return { spend: (ms: number) => { clock += ms; }, restore: () => now.mockRestore() };
 }
 it('a queue listing reads bounded batches of eight and turns the event loop only between them', async () => {
  const clock = clocked(), loop = turns(), at: number[] = [];
  const keys = Array.from({ length: 40 }, (_, i) => 'dq:p:q' + String(i).padStart(2, '0'));
  const service = new DirectionQueueService({ adapter: {
   kvList: async () => keys,
   kvGet: async (k: string) => { clock.spend(3); at.push(loop.get()); return { schema: 1, id: k.slice(5), projectId: 'p', name: k, createdAt: Number(k.slice(6)), version: 0, items: [], closedAt: 1 }; },
  } } as any);
  try {
   expect((await service.queues('p')).map(q => q.id)).toEqual(keys.map(k => k.slice(5)));
   // A timer fires mid-walk: the last batch reads after more turns than the first.
   expect(at.at(-1)!).toBeGreaterThan(at[0]!);
   for (let b = 0; b < keys.length; b += 8) expect(new Set(at.slice(b, b + 8)).size).toBe(1);
  } finally { loop.stop(); clock.restore(); }
 });
 it('one parent\'s open questions are read in batches that turn the event loop between them', async () => {
  const clock = clocked(), loop = turns(), at: number[] = [];
  const keys = Array.from({ length: 40 }, (_, i) => 'q' + i);
  const outcomes = new Outcomes({ kvList: async () => keys, kvGet: async () => { clock.spend(3); at.push(loop.get()); return undefined; }, kvSet: async () => {}, kvDelete: async () => {} } as unknown as OutcomeStore, () => 0);
  try {
   expect((await outcomes.consultations('p', 'parent')).total).toBe(0);
   expect(at.at(-1)!).toBeGreaterThan(at[0]!);
  } finally { loop.stop(); clock.restore(); }
 });
});
