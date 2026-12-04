import { describe, expect, it } from 'vitest';
import { inQuietHours, localDay, nextSlot, readRhythm, RhythmStore, slotLabel, turnKind, type Rhythm } from './rhythm';

const on = (raw: unknown): Rhythm => { const r = readRhythm(raw); if (r.state !== 'on') throw new Error(JSON.stringify(r)); return r.rhythm; };
const iso = (ms: number) => new Date(ms).toISOString();
const moscow = on({ timezone: 'Europe/Moscow' });
function kv() {
  const map = new Map<string, unknown>();
  return { map, kvGet: async <T>(k: string) => structuredClone(map.get(k)) as T | undefined, kvSet: async (k: string, v: unknown) => { map.set(k, structuredClone(v)); }, kvDelete: async (k: string) => { map.delete(k); } };
}

describe('rhythm block', () => {
  it('is off without a block', () => expect(readRhythm(undefined)).toEqual({ state: 'off' }));
  it('fills the D5 defaults; the timezone has none', () => {
    expect(moscow).toEqual({ timezone: 'Europe/Moscow', slots: ['09:00', '13:00', '18:00', '22:00'], quietHours: { from: 120, to: 480 }, urgentCeiling: 6 });
    expect(readRhythm({})).toMatchObject({ state: 'invalid', error: expect.stringContaining('rhythm.timezone') });
  });
  it('names the invalid field and stays off', () => {
    expect(readRhythm({ timezone: 'Mars/Olympus' })).toEqual({ state: 'invalid', error: 'project.json: rhythm.timezone: Unknown IANA timezone; rhythm is off' });
    expect(readRhythm({ timezone: 'Europe/Moscow', slots: ['09:00', '24:00'] })).toMatchObject({ state: 'invalid', error: expect.stringContaining('rhythm.slots.1') });
    expect(readRhythm({ timezone: 'Europe/Moscow', slots: [] }).state).toBe('invalid');
    expect(readRhythm({ timezone: 'Europe/Moscow', slots: Array.from({ length: 9 }, (_, i) => `0${i}:00`) }).state).toBe('invalid');
    expect(readRhythm({ timezone: 'Europe/Moscow', slots: ['09:00', '09:00'] }).state).toBe('invalid');
    expect(readRhythm({ timezone: 'Europe/Moscow', urgentCeiling: 51 })).toMatchObject({ error: expect.stringContaining('rhythm.urgentCeiling') });
    expect(readRhythm({ timezone: 'Europe/Moscow', quietHours: '2-8' })).toMatchObject({ error: expect.stringContaining('rhythm.quietHours') });
    expect(readRhythm({ timezone: 'Europe/Moscow', urgentCeilling: 10 })).toMatchObject({ state: 'invalid', error: expect.stringContaining('urgentCeilling') });
    expect(readRhythm('on').state).toBe('invalid');
  });
  it('sorts slots, accepts no quiet hours and a zero ceiling', () => {
    expect(on({ timezone: 'UTC', slots: ['18:00', '09:00'], quietHours: null, urgentCeiling: 0 })).toEqual({ timezone: 'UTC', slots: ['09:00', '18:00'], quietHours: null, urgentCeiling: 0 });
  });
});

describe('slot clock', () => {
  it('picks the next slot in the project timezone, strictly after now', () => {
    // 09:00 MSK = 06:00Z.
    expect(iso(nextSlot(moscow, Date.parse('2026-11-29T05:59:59Z')))).toBe('2026-11-29T06:00:00.000Z');
    expect(iso(nextSlot(moscow, Date.parse('2026-11-29T06:00:00Z')))).toBe('2026-11-29T10:00:00.000Z');
    expect(iso(nextSlot(moscow, Date.parse('2026-11-29T19:00:00Z')))).toBe('2026-11-30T06:00:00.000Z');
    expect(slotLabel(moscow, Date.parse('2026-11-29T10:00:00Z'))).toBe('13:00 Europe/Moscow');
  });
  it('crosses a DST change at local wall time', () => {
    const berlin = on({ timezone: 'Europe/Berlin', slots: ['02:30', '09:00'] });
    // 2026-03-29: 02:00 CET → 03:00 CEST; 02:30 does not exist and maps to 03:30 CEST (01:30Z).
    expect(iso(nextSlot(berlin, Date.parse('2026-03-28T20:00:00Z')))).toBe('2026-03-29T01:30:00.000Z');
    expect(iso(nextSlot(berlin, Date.parse('2026-03-29T01:30:00Z')))).toBe('2026-03-29T07:00:00.000Z');
    expect(iso(nextSlot(berlin, Date.parse('2026-03-27T20:00:00Z')))).toBe('2026-03-28T01:30:00.000Z');
    // 2026-10-25: back to CET; 09:00 is 08:00Z again.
    expect(iso(nextSlot(berlin, Date.parse('2026-10-25T03:00:00Z')))).toBe('2026-10-25T08:00:00.000Z');
    expect(iso(nextSlot(berlin, Date.parse('2026-10-24T03:00:00Z')))).toBe('2026-10-24T07:00:00.000Z');
  });
  it('tells quiet hours, also wrapping midnight', () => {
    expect(inQuietHours(moscow, Date.parse('2026-11-28T22:59:00Z'))).toBe(false); // 01:59 MSK
    expect(inQuietHours(moscow, Date.parse('2026-11-28T23:00:00Z'))).toBe(true); // 02:00
    expect(inQuietHours(moscow, Date.parse('2026-11-29T04:59:00Z'))).toBe(true); // 07:59
    expect(inQuietHours(moscow, Date.parse('2026-11-29T05:00:00Z'))).toBe(false); // 08:00
    const night = on({ timezone: 'UTC', quietHours: '23:00-06:00' });
    expect([22, 23, 0, 5, 6].map(h => inQuietHours(night, Date.UTC(2026, 10, 29, h)))).toEqual([false, true, true, true, false]);
    expect(inQuietHours(on({ timezone: 'UTC', quietHours: null }), Date.UTC(2026, 10, 29, 3))).toBe(false);
  });
  it('names the local day', () => {
    expect(localDay(Date.parse('2026-11-29T20:59:59Z'), 'Europe/Moscow')).toBe('2026-11-29');
    expect(localDay(Date.parse('2026-11-29T21:00:00Z'), 'Europe/Moscow')).toBe('2026-11-30');
  });
});

describe('attention account', () => {
  it('counts to the ceiling, once per unit, and resets at local midnight', async () => {
    let now = Date.parse('2026-11-29T20:00:00Z'); // 23:00 MSK
    const store = new RhythmStore(kv(), () => now), r = on({ timezone: 'Europe/Moscow', urgentCeiling: 2 });
    expect(await store.admit('proj_a', r, 'b1')).toBe(true);
    expect(await store.admit('proj_a', r, 'b1')).toBe(true);
    expect(await store.admit('proj_a', r, 'b2')).toBe(true);
    expect(await store.admit('proj_a', r, 'b3')).toBe(false);
    expect(await store.used('proj_a', r)).toBe(2);
    expect(await store.used('proj_b', r)).toBe(0);
    await store.refund('proj_a', r, 'b2');
    expect(await store.admit('proj_a', r, 'b3')).toBe(true);
    now = Date.parse('2026-11-29T21:00:00Z'); // 00:00 MSK
    expect(await store.used('proj_a', r)).toBe(0);
    expect(await store.admit('proj_a', r, 'b4')).toBe(true);
  });
  it('survives a reload and admits again after the ceiling is raised', async () => {
    const store = kv(), now = () => Date.parse('2026-11-29T12:00:00Z'), r = on({ timezone: 'Europe/Moscow', urgentCeiling: 1 });
    await new RhythmStore(store, now).admit('proj_a', r, 'b1');
    const reloaded = new RhythmStore(store, now);
    expect(await reloaded.used('proj_a', r)).toBe(1);
    expect(await reloaded.admit('proj_a', r, 'b2')).toBe(false);
    expect(await reloaded.admit('proj_a', on({ timezone: 'Europe/Moscow', urgentCeiling: 10 }), 'b2')).toBe(true);
  });
  it('serializes concurrent admissions', async () => {
    const store = new RhythmStore(kv(), () => 0), r = on({ timezone: 'UTC', urgentCeiling: 3 });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => store.admit('proj_a', r, `u${i}`)));
    expect(results.filter(Boolean)).toHaveLength(3);
  });
  it('lets a turn post once, also across local midnight', async () => {
    let now = Date.parse('2026-11-29T20:59:00Z'); // 23:59 Moscow
    const store = new RhythmStore(kv(), () => now);
    expect(await store.firstPost('proj_a', 'turn-1')).toBe(true);
    now += 120_000; // 00:01, a new day record
    expect(await store.used('proj_a', moscow)).toBe(0);
    expect(await store.firstPost('proj_a', 'turn-1')).toBe(false);
    expect(await store.firstPost('proj_a', 'turn-2')).toBe(true);
  });
  it('keeps one armed slot per project', async () => {
    const store = new RhythmStore(kv(), () => 0);
    await store.arm('proj_a', { at: 2, since: 1 });
    await store.arm('proj_a', { at: 3, since: 2 });
    expect(await store.armed('proj_a')).toEqual({ version: 1, at: 3, since: 2 });
    await store.disarm('proj_a');
    expect(await store.armed('proj_a')).toBeUndefined();
  });
});

describe('turn kind', () => {
  it('reads the accepted requests of a turn', () => {
    expect(turnKind(undefined)).toBe('counted');
    expect(turnKind([])).toBe('counted');
    expect(turnKind([{ owner: true }, { reason: 'direction-quiet', owner: false }])).toBe('owner');
    expect(turnKind([{ reason: 'direction-quiet', owner: false }])).toBe('quiet');
    expect(turnKind([{ reason: 'direction-result', owner: false }, { reason: 'direction-quiet', owner: false }])).toBe('quiet');
    expect(turnKind([{ reason: 'direction-result', owner: false }])).toBe('visible');
    expect(turnKind([{ reason: 'coordinator-slot', owner: false }])).toBe('slot');
    expect(turnKind([{ reason: 'self-reminder', owner: false }])).toBe('counted');
    expect(turnKind([{ reason: 'coordinator-background', owner: false }])).toBe('counted');
    expect(turnKind([{ reason: 'direction-result', owner: false }, { reason: 'self-reminder', owner: false }])).toBe('counted');
    expect(turnKind([{ owner: false }])).toBe('counted');
  });
});
