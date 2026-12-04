// coordinator-rhythm task 3.3: `wprojects_post` refusals by the kind of the running coordinator turn.
import { describe, expect, it } from 'vitest';
import { rhythmPost } from './rhythm-post';
import { readRhythm, RhythmStore, type Rhythm, type TurnRequest } from './rhythm';
import type { ProjectConfig } from '../types';

const DAY = Date.parse('2026-11-29T11:10:00Z'), NIGHT = Date.parse('2026-11-29T00:00:00Z'); // 14:10 and 03:00 Europe/Moscow
const base = { projectId: 'p', coordinatorThreadId: 'c' } as ProjectConfig;
/** The raw `project.json` block a parsed rhythm came from: the post check reads the config it is given. */
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const raw = (r: Rhythm) => ({ timezone: r.timezone, slots: r.slots, quietHours: r.quietHours ? `${hm(r.quietHours.from)}-${hm(r.quietHours.to)}` : null, urgentCeiling: r.urgentCeiling });
const rhythm = (raw: Record<string, unknown> = {}): Rhythm => { const r = readRhythm({ timezone: 'Europe/Moscow', ...raw }); if (r.state !== 'on') throw new Error('invalid'); return r.rhythm; };
function setup(given: Rhythm | 'off' = rhythm(), requests: Record<string, TurnRequest[] | Error> = {}) {
  const block = given === 'off' ? undefined : given;
  const kv = new Map<string, unknown>(); let now = DAY;
  const store = new RhythmStore({ kvGet: async <T>(k: string) => structuredClone(kv.get(k)) as T, kvSet: async (k, v) => { kv.set(k, structuredClone(v)); }, kvDelete: async k => { kv.delete(k); } }, () => now);
  const port = { store, read: async () => { throw Error('the post check reads the given config only'); } };
  const config: ProjectConfig = { ...base, ...(block ? { rhythm: raw(block) } : {}) };
  const a = { turnRequests: async (_thread: string, turn: string) => { const r = requests[turn]; if (r instanceof Error) throw r; return r; } };
  const post = (turnId?: string, threadId = 'c') => rhythmPost(port, a, { threadId, projectId: 'p', ...(turnId ? { turnId } : {}) }, config, now);
  return { post, kv, used: () => store.used('p', block ?? rhythm()), fill: async (n: number) => { for (let i = 0; i < n; i++) await store.admit('p', block!, `f${i}`); }, at: (t: number) => { now = t; } };
}
const quiet: TurnRequest[] = [{ reason: 'direction-quiet', owner: false }], visible: TurnRequest[] = [{ reason: 'direction-result', owner: false }];
const slot: TurnRequest[] = [{ reason: 'coordinator-slot', owner: false }], reminder: TurnRequest[] = [{ reason: 'self-reminder', owner: false }];

describe('rhythm off', () => {
  it('admits every post and writes nothing', async () => {
    const s = setup('off', { t: quiet });
    expect(await s.post('t')).toBeUndefined();
    expect(s.kv.size).toBe(0);
  });
});

describe('by turn kind', () => {
  it('a quiet turn refuses with quiet-turn and names the next slot', async () => {
    const s = setup(rhythm(), { t: quiet });
    expect(await s.post('t')).toEqual({ code: 'quiet-turn', message: expect.stringContaining('next slot summary at 18:00 Europe/Moscow') });
    expect(await s.used()).toBe(0);
  });
  it('a visible turn has one post, uncounted, also after quiet hours begin', async () => {
    const s = setup(rhythm(), { v: visible, n: visible });
    expect(await s.post('v')).toBeUndefined();
    expect(await s.post('v')).toMatchObject({ code: 'turn-posted' });
    s.at(NIGHT);
    expect(await s.post('n')).toBeUndefined();
    expect(await s.used()).toBe(0);
  });
  it('a slot turn has one summary post, uncounted', async () => {
    const s = setup(rhythm({ urgentCeiling: 0 }), { s: slot });
    expect(await s.post('s')).toBeUndefined();
    expect(await s.post('s')).toMatchObject({ code: 'turn-posted', message: expect.stringContaining('next slot summary') });
  });
  it('a self-reminder post counts one unit each and refuses at the ceiling', async () => {
    const s = setup(rhythm({ urgentCeiling: 6 }), { r: reminder });
    await s.fill(5);
    expect(await s.post('r')).toBeUndefined();
    expect(await s.used()).toBe(6);
    expect(await s.post('r')).toEqual({ code: 'attention-ceiling', message: expect.stringContaining('next slot summary at 18:00 Europe/Moscow') });
  });
  it('a background or unknown turn in quiet hours refuses with quiet-hours and counts nothing', async () => {
    const s = setup(rhythm(), { b: [{ reason: 'coordinator-background', owner: false }] });
    s.at(NIGHT);
    expect(await s.post('b')).toMatchObject({ code: 'quiet-hours', message: expect.stringContaining('09:00 Europe/Moscow') });
    expect(await s.post()).toMatchObject({ code: 'quiet-hours' });
    expect(await s.used()).toBe(0);
  });
  it('an unknown turn is plugin-started: counted, never refused with quiet-turn', async () => {
    const s = setup(rhythm(), { gone: undefined as never, broken: new Error('events unavailable') });
    expect(await s.post()).toBeUndefined();
    expect(await s.post('gone')).toBeUndefined();
    expect(await s.post('broken')).toBeUndefined();
    expect(await s.used()).toBe(3);
  });
  it('the owner\'s own turn is never counted or refused, also at night at the ceiling', async () => {
    const s = setup(rhythm({ urgentCeiling: 0 }), { o: [{ owner: true }, ...quiet] });
    s.at(NIGHT);
    expect(await s.post('o')).toBeUndefined();
    expect(await s.post('o')).toBeUndefined();
    expect(await s.used()).toBe(0);
  });
  it('a thread other than the coordinator is not judged', async () => {
    const s = setup(rhythm(), { t: quiet });
    expect(await s.post('t', 'd')).toBeUndefined();
  });
});
