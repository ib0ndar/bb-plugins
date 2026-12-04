// Coordinator rhythm (openspec/changes/coordinator-rhythm): the optional `rhythm` block of project.json, the slot
// clock in the project's timezone, quiet hours, the daily attention account and the turn kind of a `wprojects_post`.
import { z } from 'zod';
import { KV_KEYS } from '../types';

export interface Rhythm {
  readonly timezone: string;
  /** Sorted, distinct `HH:MM` local times. */
  readonly slots: readonly string[];
  /** Local minutes `[from, to)`, wrapping past midnight when `from > to`; null means none. */
  readonly quietHours: { readonly from: number; readonly to: number } | null;
  readonly urgentCeiling: number;
}
export type RhythmRead = { state: 'off' } | { state: 'on'; rhythm: Rhythm } | { state: 'invalid'; error: string };

export const RHYTHM_DEFAULTS = Object.freeze({ slots: ['09:00', '13:00', '18:00', '22:00'], quietHours: '02:00-08:00', urgentCeiling: 6 });
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutes = (time: string) => { const m = HHMM.exec(time)!; return Number(m[1]) * 60 + Number(m[2]); };
const validZone = (zone: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return zone.length > 0; } catch { return false; } };
const time = z.string().regex(HHMM, 'Expected a local time HH:MM within 00:00–23:59');
const schema = z.strictObject({
  timezone: z.string().refine(validZone, 'Unknown IANA timezone'),
  slots: z.array(time).min(1).max(8).refine(s => new Set(s).size === s.length, 'Slots must be distinct').optional(),
  quietHours: z.union([z.string().regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM-HH:MM'), z.null()]).optional(),
  urgentCeiling: z.number().int().min(0).max(50).optional(),
});

/** The raw block as stored in project.json (configSchema keeps it unparsed so `save` preserves it). An invalid block turns rhythm off. */
export function readRhythm(raw: unknown): RhythmRead {
  if (raw === undefined) return { state: 'off' };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { state: 'invalid', error: `project.json: rhythm${issue.path.map(p => `.${String(p)}`).join('')}: ${issue.message}; rhythm is off` };
  }
  const block = parsed.data, quiet = block.quietHours === undefined ? RHYTHM_DEFAULTS.quietHours : block.quietHours;
  const [from, to] = quiet === null ? [] : quiet.split('-').map(minutes);
  return { state: 'on', rhythm: { timezone: block.timezone, slots: [...(block.slots ?? RHYTHM_DEFAULTS.slots)].sort(),
    quietHours: quiet === null || from === to ? null : { from: from!, to: to! }, urgentCeiling: block.urgentCeiling ?? RHYTHM_DEFAULTS.urgentCeiling } };
}

const formats = new Map<string, Intl.DateTimeFormat>();
function local(ms: number, zone: string) {
  let f = formats.get(zone);
  if (!f) formats.set(zone, f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  const p = Object.fromEntries(f.formatToParts(ms).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour!, minute: p.minute!, second: p.second! };
}
/** Offset of the zone at an instant, in ms (local wall time minus UTC). */
const offset = (ms: number, zone: string) => { const l = local(ms, zone); return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) - Math.floor(ms / 1000) * 1000; };
/** The instant of a local wall time; a time skipped by a DST change maps to the same wall time after the gap. */
function instant(year: number, month: number, day: number, minute: number, zone: string) {
  const wall = Date.UTC(year, month - 1, day, 0, minute), first = offset(wall, zone);
  let at = wall - first;
  const second = offset(at, zone);
  if (second !== first) at = wall - second;
  return at;
}
/** The project's local calendar day, `YYYY-MM-DD`. */
export function localDay(ms: number, zone: string) {
  const l = local(ms, zone);
  return `${l.year}-${String(l.month).padStart(2, '0')}-${String(l.day).padStart(2, '0')}`;
}
/** The first slot strictly after `after`. */
export function nextSlot(r: Rhythm, after: number) {
  const l = local(after, r.timezone);
  for (let k = 0; k < 3; k++) {
    const d = new Date(Date.UTC(l.year, l.month - 1, l.day + k));
    for (const slot of r.slots) {
      const at = instant(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), minutes(slot), r.timezone);
      if (at > after) return at;
    }
  }
  throw new Error('No slot within three days');
}
export function inQuietHours(r: Rhythm, ms: number) {
  if (!r.quietHours) return false;
  const l = local(ms, r.timezone), m = l.hour * 60 + l.minute, { from, to } = r.quietHours;
  return from < to ? m >= from && m < to : m >= from || m < to;
}
/** Owner-facing name of the next slot, e.g. `13:00 Europe/Moscow`. */
export function slotLabel(r: Rhythm, at: number) {
  const l = local(at, r.timezone);
  return `${String(l.hour).padStart(2, '0')}:${String(l.minute).padStart(2, '0')} ${r.timezone}`;
}

/** What a coordinator turn is, from the requests core accepted into it (task 1.2c). */
export type TurnKind = 'owner' | 'quiet' | 'visible' | 'slot' | 'counted';
export interface TurnRequest { reason?: string; owner: boolean }
export const QUIET_REASON = 'direction-quiet', SLOT_REASON = 'coordinator-slot';
/** Unknown (no turn, unreadable or empty) is plugin-started and counted; only a known quiet request refuses with `quiet-turn`. */
export function turnKind(requests: readonly TurnRequest[] | undefined): TurnKind {
  if (!requests?.length) return 'counted';
  if (requests.some(r => r.owner)) return 'owner';
  if (requests.some(r => r.reason === QUIET_REASON)) return 'quiet';
  if (requests.every(r => r.reason === SLOT_REASON)) return 'slot';
  if (requests.every(r => r.reason === 'direction-result')) return 'visible';
  return 'counted';
}

/** One line of the next slot turn: a result delivered to the coordinator, or a thread it closed. */
export interface SlotItem { outcomeId?: string; threadId: string; kind: string; summary: string; at: number;
  /** visible: already shown to the owner; quiet: delivered in a quiet turn; held: urgent, frozen quiet by the ceiling or quiet hours. */
  attention?: 'visible' | 'quiet' | 'held' }
const SLOT_ITEMS_MAX = 60, ITEM_SUMMARY_MAX = 300;
const itemsSchema = z.object({ version: z.literal(1), items: z.array(z.object({ outcomeId: z.string().optional(), threadId: z.string(), kind: z.string(), summary: z.string(), at: z.number(), attention: z.enum(['visible', 'quiet', 'held']).optional() })) });
/** Ports a delivery path needs: the current block (re-read from project.json) and the durable state. */
export interface RhythmPort { read(projectId: string): Promise<Rhythm | undefined>; store: RhythmStore }

interface Kv { kvGet<T>(key: string): Promise<T | undefined>; kvSet(key: string, value: unknown): Promise<void>; kvDelete(key: string): Promise<void> }
/** One record per project and local day; `units` are counted unit ids. */
export interface RhythmCount { version: 1; day: string; units: string[] }
/** The visible or slot turns that used their one post, newest last; per project, not per day, so a turn across midnight still has one. */
interface RhythmPosted { version: 1; turns: string[] }
const POSTED_MAX = 200;
/** The one armed slot of a project: due instant and the start of the period it covers. */
/** `frozen`: the slot turn as first built, so a retry after a restart probes and resends the same payload under the same key. */
export interface ArmedSlot { version: 1; at: number; since: number; frozen?: { key: string; target: string; cutoff: number; payload: string } }
const countSchema = z.object({ version: z.literal(1), day: z.string(), units: z.array(z.string()).max(200) });
const postedSchema = z.object({ version: z.literal(1), turns: z.array(z.string()).max(POSTED_MAX) });
const slotSchema = z.object({ version: z.literal(1), at: z.number().finite(), since: z.number().finite(),
  frozen: z.object({ key: z.string().min(1), target: z.string().min(1), cutoff: z.number().finite(), payload: z.string() }).optional() });

/** Durable per-project rhythm state; every read-modify-write runs in one per-project chain of this process (the KV's only writer). */
export class RhythmStore {
  private chains = new Map<string, Promise<unknown>>();
  constructor(private kv: Kv, private now: () => number) {}
  private serial<T>(projectId: string, job: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(projectId) ?? Promise.resolve()).catch(() => {}).then(job);
    this.chains.set(projectId, run);
    return run;
  }
  private async count(projectId: string, r: Rhythm): Promise<RhythmCount> {
    const day = localDay(this.now(), r.timezone), stored = countSchema.safeParse(await this.kv.kvGet(KV_KEYS.rhythmCountPrefix + projectId));
    return stored.success && stored.data.day === day ? stored.data : { version: 1, day, units: [] };
  }
  async used(projectId: string, r: Rhythm) { return (await this.count(projectId, r)).units.length; }
  /** Counts one unit unless the ceiling is reached; the same id is counted once. */
  admit(projectId: string, r: Rhythm, unit: string) {
    return this.serial(projectId, async () => {
      const c = await this.count(projectId, r);
      if (c.units.includes(unit)) return true;
      if (c.units.length >= r.urgentCeiling) return false;
      await this.kv.kvSet(KV_KEYS.rhythmCountPrefix + projectId, { ...c, units: [...c.units, unit] });
      return true;
    });
  }
  /** Returns a unit whose batch was never frozen. */
  refund(projectId: string, r: Rhythm, unit: string) {
    return this.serial(projectId, async () => {
      const c = await this.count(projectId, r);
      if (c.units.includes(unit)) await this.kv.kvSet(KV_KEYS.rhythmCountPrefix + projectId, { ...c, units: c.units.filter(u => u !== unit) });
    });
  }
  /** The one post of a visible or slot turn: true the first time for this turn, false after. */
  firstPost(projectId: string, turnId: string) {
    return this.serial(projectId, async () => {
      const key = KV_KEYS.rhythmPostedPrefix + projectId, stored = postedSchema.safeParse(await this.kv.kvGet(key));
      const turns = stored.success ? stored.data.turns : [];
      if (turns.includes(turnId)) return false;
      await this.kv.kvSet(key, { version: 1, turns: [...turns.slice(-(POSTED_MAX - 1)), turnId] } satisfies RhythmPosted);
      return true;
    });
  }
  /** Appends slot items, newest last, bounded; an item already listed (same outcome or close) is kept once. */
  note(projectId: string, items: readonly SlotItem[]) {
    return this.serial(projectId, async () => {
      const key = KV_KEYS.rhythmItemsPrefix + projectId, stored = itemsSchema.safeParse(await this.kv.kvGet(key));
      const old = stored.success ? stored.data.items : [], id = (i: SlotItem) => i.outcomeId ?? `close/${i.threadId}/${i.at}`;
      const seen = new Set(old.map(id)), added = items.filter(i => !seen.has(id(i))).map(i => ({ ...i, summary: i.summary.length > ITEM_SUMMARY_MAX ? `${i.summary.slice(0, ITEM_SUMMARY_MAX - 1)}…` : i.summary }));
      if (added.length) await this.kv.kvSet(key, { version: 1, items: [...old, ...added].slice(-SLOT_ITEMS_MAX) });
    });
  }
  async items(projectId: string): Promise<SlotItem[]> {
    const stored = itemsSchema.safeParse(await this.kv.kvGet(KV_KEYS.rhythmItemsPrefix + projectId));
    return stored.success ? stored.data.items : [];
  }
  /** Drops the items a slot turn listed (everything at or before `until`). */
  prune(projectId: string, until: number) {
    return this.serial(projectId, async () => {
      const key = KV_KEYS.rhythmItemsPrefix + projectId, items = await this.items(projectId), kept = items.filter(i => i.at > until);
      if (kept.length !== items.length) await (kept.length ? this.kv.kvSet(key, { version: 1, items: kept }) : this.kv.kvDelete(key));
    });
  }
  async armed(projectId: string): Promise<ArmedSlot | undefined> {
    const stored = slotSchema.safeParse(await this.kv.kvGet(KV_KEYS.rhythmSlotPrefix + projectId));
    return stored.success ? stored.data : undefined;
  }
  arm(projectId: string, slot: Omit<ArmedSlot, 'version'>) { return this.serial(projectId, () => this.kv.kvSet(KV_KEYS.rhythmSlotPrefix + projectId, { version: 1, ...slot })); }
  disarm(projectId: string) { return this.serial(projectId, () => this.kv.kvDelete(KV_KEYS.rhythmSlotPrefix + projectId)); }
}
