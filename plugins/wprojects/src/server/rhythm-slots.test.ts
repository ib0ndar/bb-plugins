import { describe, expect, it } from 'vitest';
import { OnceDeliveryService, type OnceState } from './once-delivery';
import { readRhythm, RhythmStore, type Rhythm, type SlotItem } from './rhythm';
import { RhythmSlots, slotKey } from './rhythm-slots';

const P = 'proj_a', C = 'coord';
const at = (s: string) => Date.parse(s);
const on = (raw: unknown): Rhythm => { const r = readRhythm(raw); if (r.state !== 'on') throw Error('off'); return r.rhythm; };

/** One "process": its own services over a KV map and a send log that survive it, like plugin data and core across a reload. */
function world(start: string) {
  const kv = new Map<string, unknown>(), sent: OnceState[] = [];
  const w = {
    kv, sent, now: at(start), rhythm: on({ timezone: 'Europe/Moscow' }) as Rhythm | undefined, blocked: false, coordinator: C as string | undefined,
    closes: [] as SlotItem[], timers: [] as number[], crashAfterSend: false, readFails: false, closesFail: false,
  };
  const ports = { kvGet: async <T>(k: string) => structuredClone(kv.get(k)) as T | undefined, kvSet: async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }, kvDelete: async (k: string) => { kv.delete(k); } };
  const boot = () => {
    const now = () => w.now, store = new RhythmStore(ports, now);
    const once = new OnceDeliveryService({ ...ports, sequence: async () => sent.length,
      // Like the adapter's probe: only a send with a sender can be proven, by key, sender and payload.
      probe: async s => !s.sender ? { state: 'uncertain' } : sent.some(x => x.key === s.key && x.sender === s.sender && x.payload === s.payload) ? { state: 'accepted' } : { state: 'absent' },
      send: async (s, before) => { await before(); sent.push(s); if (w.crashAfterSend) { w.crashAfterSend = false; throw Error('socket closed'); } return {}; } }, now);
    const slots = new RhythmSlots({ rhythm: { read: async () => { if (w.readFails) throw Error('EIO'); return w.rhythm; }, store }, once, coordinator: async () => w.coordinator, blocked: async () => w.blocked,
      closes: async (_p, _c, since, until) => { if (w.closesFail) throw Error('journal'); return w.closes.filter(i => i.at > since && i.at <= until); }, schedule: (_p, ms) => { w.timers.push(ms); } }, now);
    return { store, slots };
  };
  return { w, boot };
}
const item = (summary: string, when: string, attention: SlotItem['attention'] = 'quiet'): SlotItem => ({ outcomeId: `o-${summary}`, threadId: `thr_${summary}`, kind: 'result', summary, at: at(when), attention });
const payload = (s: OnceState) => JSON.parse(s.payload!) as { schema: string; slot: string; since: string; label: string; items: { summary: string; held?: boolean; kind: string }[]; line: string };

describe('slot turns', () => {
  it('arms the next slot and lists the period at 13:00 in one hidden turn', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z'); // 09:00 MSK
    const { store, slots } = boot();
    await slots.rearm(P);
    expect(await store.armed(P)).toMatchObject({ at: at('2026-11-29T10:00:00Z'), since: w.now });
    expect(w.timers.at(-1)).toBe(4 * 3_600_000);
    await store.note(P, ['a', 'b', 'c', 'd'].map((s, i) => item(s, `2026-11-29T0${7 + i % 3}:00:00Z`)));
    w.closes = [{ threadId: 'thr_closed', kind: 'close', summary: 'Closed: report', at: at('2026-11-29T09:30:00Z') }];
    w.now = at('2026-11-29T10:00:00Z');
    await slots.run(P);
    expect(w.sent).toHaveLength(1);
    const s = w.sent[0]!, body = payload(s);
    expect(s.key).toBe(slotKey(P, at('2026-11-29T10:00:00Z')));
    expect(s.reason).toBe('coordinator-slot');
    expect(body).toMatchObject({ schema: 'wprojects.slot/1', slot: '2026-11-29T10:00:00.000Z', since: '2026-11-29T06:00:00.000Z', label: '13:00 Europe/Moscow' });
    expect(body.items.map(i => i.summary).sort()).toEqual(['Closed: report', 'a', 'b', 'c', 'd']);
    expect(body.line).toContain('at most one wprojects_post');
    expect(await store.items(P)).toEqual([]);
    expect(await store.armed(P)).toEqual({ version: 1, at: at('2026-11-29T15:00:00Z'), since: at('2026-11-29T10:00:00Z') });
  });

  it('sends nothing for an empty period and arms the next slot', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    w.now = at('2026-11-29T10:00:00Z');
    await slots.run(P);
    expect(w.sent).toEqual([]);
    expect(await store.armed(P)).toMatchObject({ at: at('2026-11-29T15:00:00Z'), since: w.now });
  });

  it('marks a held urgent failure', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    await store.note(P, [item('broke', '2026-11-29T07:00:00Z', 'held'), item('shown', '2026-11-29T07:10:00Z', 'visible')]);
    w.now = at('2026-11-29T10:00:00Z');
    await slots.run(P);
    expect(payload(w.sent[0]!).items).toEqual([expect.objectContaining({ summary: 'broke', held: true }), expect.objectContaining({ summary: 'shown', shown: true })]);
  });

  it('sends once across a reload, also when the process died before it recorded the acceptance', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const first = boot();
    await first.slots.rearm(P);
    await first.store.note(P, [item('a', '2026-11-29T07:00:00Z')]);
    w.now = at('2026-11-29T10:00:00Z');
    w.crashAfterSend = true;
    await first.slots.run(P); // sent, but the acceptance is unproven: the key stays uncertain
    expect(w.sent).toHaveLength(1);
    w.now += 600_000;
    const second = boot(); // reload: new services, same KV and core
    await second.slots.rearm(P);
    await second.slots.run(P);
    await second.slots.run(P);
    expect(w.sent).toHaveLength(1);
    expect(await second.store.armed(P)).toMatchObject({ at: at('2026-11-29T15:00:00Z'), since: at('2026-11-29T10:00:00Z') });
    expect(await second.store.items(P)).toEqual([]);
  });

  it('covers slots missed while down with one catch-up turn and arms 22:00', async () => {
    const { w, boot } = world('2026-11-29T09:50:00Z'); // 12:50 MSK
    const first = boot();
    await first.slots.rearm(P);
    await first.store.note(P, [item('a', '2026-11-29T09:55:00Z')]);
    w.now = at('2026-11-29T15:30:00Z'); // 18:30 MSK, 13:00 and 18:00 missed
    await first.store.note(P, [item('b', '2026-11-29T15:20:00Z')]);
    const second = boot();
    await second.slots.rearm(P);
    expect(w.timers.at(-1)).toBeLessThanOrEqual(0);
    await second.slots.run(P);
    expect(w.sent).toHaveLength(1);
    expect(payload(w.sent[0]!).items.map(i => i.summary)).toEqual(['a', 'b']);
    expect(await second.store.armed(P)).toMatchObject({ at: at('2026-11-29T19:00:00Z') });
  });

  it('drops the slot when the block is removed before it is due', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    await store.note(P, [item('a', '2026-11-29T07:00:00Z')]);
    w.rhythm = undefined;
    w.now = at('2026-11-29T10:00:00Z');
    await slots.run(P);
    expect(w.sent).toEqual([]);
    expect(await store.armed(P)).toBeUndefined();
    await slots.rearm(P);
    expect(await store.armed(P)).toBeUndefined();
  });

  it('keeps the armed slot and its period on a read error, and retries', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    const armed = await store.armed(P);
    await store.note(P, [item('a', '2026-11-29T07:00:00Z')]);
    w.readFails = true;
    await slots.rearm(P);
    w.now = at('2026-11-29T10:00:00Z');
    await slots.run(P);
    expect(await store.armed(P)).toEqual(armed);
    expect(w.sent).toEqual([]);
    expect(w.timers.at(-1)).toBe(60_000);
    w.readFails = false;
    await slots.run(P);
    expect(payload(w.sent[0]!).items.map(i => i.summary)).toEqual(['a']);
  });

  it('does not move the period past a close list it could not read', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    w.closes = [{ threadId: 'thr_closed', kind: 'close', summary: 'Closed: report', at: at('2026-11-29T09:30:00Z') }];
    w.now = at('2026-11-29T10:00:00Z');
    w.closesFail = true;
    await slots.run(P);
    expect(w.sent).toEqual([]);
    expect(await store.armed(P)).toMatchObject({ at: at('2026-11-29T10:00:00Z'), since: at('2026-11-29T06:00:00Z') });
    expect(w.timers.at(-1)).toBe(60_000);
    w.closesFail = false; w.now += 60_000;
    await slots.run(P);
    expect(payload(w.sent[0]!).items.map(i => i.summary)).toEqual(['Closed: report']);
  });

  it('waits behind a pending interaction and then sends once', async () => {
    const { w, boot } = world('2026-11-29T12:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    await store.note(P, [item('a', '2026-11-29T13:00:00Z')]);
    w.now = at('2026-11-29T15:00:00Z');
    w.blocked = true;
    await slots.run(P);
    expect(w.sent).toEqual([]);
    expect(w.timers.at(-1)).toBe(60_000);
    w.now += 60_000;
    w.blocked = false;
    await slots.run(P);
    await slots.run(P);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.key).toBe(slotKey(P, at('2026-11-29T15:00:00Z')));
  });

  it('moves a waiting slot when the slot list changes, and keeps the items when the coordinator changed after the freeze', async () => {
    const { w, boot } = world('2026-11-29T06:00:00Z');
    const { store, slots } = boot();
    await slots.rearm(P);
    w.rhythm = on({ timezone: 'Europe/Moscow', slots: ['11:00', '22:00'] });
    await slots.rearm(P);
    expect(await store.armed(P)).toMatchObject({ at: at('2026-11-29T08:00:00Z') });
    await store.note(P, [item('a', '2026-11-29T07:00:00Z')]);
    w.now = at('2026-11-29T08:00:00Z');
    w.blocked = true;
    await slots.run(P); // not frozen while blocked
    w.blocked = false;
    w.coordinator = 'coord-2';
    await slots.run(P);
    expect(w.sent.map(s => s.target)).toEqual(['coord-2']);
  });
});
