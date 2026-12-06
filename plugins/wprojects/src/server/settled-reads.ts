import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Settled reads: what a project-state display build reads for archived threads, kept between builds.
 *
 * KV: inside the running plugin, this server process is the only writer of the plugin's KV (bb.storage.kv is
 * server-only, and every access goes through `pluginKv` in the server adapter). A read inside `scope` is served from
 * memory; every write or delete drops the entries it can change (its key, and any listed prefix of it), before and
 * after the write. A read that overlaps a write is returned but not kept. Values are cloned on the way in and out, as
 * the host returns fresh JSON each call. Reads outside a scope always go to the host. The cache is thread-agnostic: a
 * value is right for whichever thread asks.
 *
 * Thread facts: what a display build derives from an archived thread (its native plan, list row and execution options),
 * kept per thread and kind under a fingerprint and dropped on any host event for that thread (row, turn, interaction or
 * queue events). A read that overlaps such an event is not kept.
 *
 * Membership: per project, the archived thread ids and the live ids the last display build saw. A build lists only live
 * threads and takes archived rows from the kept facts; an id without a kept row (an event dropped it) or a live id that
 * left the live listing is read by name. Without kept membership (cold, expired, or inside `refresh`) the build lists the
 * whole project and seeds it.
 *
 * Writers this process cannot see (bb-core's rollback restore, test harnesses) are bounded two ways: a build inside
 * `refresh` reads everything from the host and keeps the result, and every entry expires after `ttlMs`.
 *
 * Helper marks: the helper progress (`result`, `failure` or none) of an archived helper, kept under its row fingerprint,
 * so event-tick builds and the agents' board tool stop re-deriving ~1300 archived helpers from synchronous KV on every
 * read (daily, 2026-12-05: 5-18 s per read). A mark is dropped by any host event for its thread and by any KV write or
 * delete whose key names the thread (outcome records, pointers, receipts, reminders and the observed journal all do); a
 * read that overlaps either is not kept. Like every kept entry, a mark is not served inside `refresh` (which re-derives
 * and keeps it) and expires after `ttlMs`.
 */
export type HelperMark = 'result' | 'failure';
/** Per-thread facts a display build keeps for archived threads. */
export const SETTLED_FACTS = ['plan', 'row', 'options'] as const;
export type SettledFact = typeof SETTLED_FACTS[number];
const factKey = (kind: SettledFact, id: string) => kind + ':' + id;

/** One read whose result may become a project's membership; `base` is the kept entry it started from, if any. */
export interface MembershipRead { projectId: string; changed: Set<string>; base?: object }
type Members = { at: number; archived: Set<string>; live: Set<string> };

export class SettledReads {
  private readonly values = new Map<string, { at: number; value: unknown }>();
  private readonly lists = new Map<string, { at: number; value: string[] }>();
  private readonly writing = new Map<string, number>();
  private readonly writeSeq = new Map<string, number>();
  private readonly reading = new Set<{ match: (key: string) => boolean; dirty: boolean }>();
  private readonly facts = new Map<string, { at: number; fingerprint: string; value: unknown }>();
  private readonly epochs = new Map<string, number>();
  private readonly members = new Map<string, Members>();
  private memberIds = 0;
  private readonly memberReads = new Set<MembershipRead>();
  private readonly displays = new AsyncLocalStorage<{ open: boolean }>();
  private readonly helperMarks = new Map<string, { at: number; fingerprint: string; value: HelperMark | null }>();
  private readonly helperReading = new Map<string, number>();
  private readonly helperEpochs = new Map<string, number>();
  private helperSeq = 0;
  private helperFloor = 0;
  private epochSeq = 0;
  private epochFloor = 0;
  private readonly inScope = new AsyncLocalStorage<true>();
  private readonly refreshing = new AsyncLocalStorage<true>();
  /** Bounded memory and age; a full cache restarts cold rather than growing without limit. */
  constructor(private readonly limit = 100_000, private readonly ttlMs = 60 * 60_000, private readonly now: () => number = Date.now) {}

  /** Runs `job` with its KV reads served from the cache. */
  scope<T>(job: () => T): T { return this.inScope.run(true, job); }
  active(): boolean { return this.inScope.getStore() === true; }
  /** Runs `job` with every settled read going to the host; what it reads replaces the kept entries. */
  refresh<T>(job: () => T): T { return this.refreshing.run(true, job); }

  /** Runs one project display build: listing passes it opens may take archived rows from the kept facts. Work that
   * outlives the build (timers, background jobs) no longer counts as display. */
  async display<T>(job: () => Promise<T>): Promise<T> {
    const mark = { open: true };
    try { return await this.displays.run(mark, job); } finally { mark.open = false; }
  }
  /** The running display build, as a key for what the build shares across its listing passes; undefined outside one. */
  displayBuild(): object | undefined { const mark = this.displays.getStore(); return mark?.open ? mark : undefined; }
  outsideDisplay<T>(job: () => T): T { return this.displays.exit(job); }

  async get<T>(key: string, read: () => Promise<T | undefined>): Promise<T | undefined> {
    if (!this.active()) return read();
    const kept = this.values.get(key);
    if (kept && this.usable(kept.at)) return structuredClone(kept.value) as T | undefined;
    return this.observed(k => k === key, () => !this.writing.has(key), read, v => this.keep(this.values, key, v));
  }

  async list(prefix: string, read: () => Promise<string[]>): Promise<string[]> {
    if (!this.active()) return read();
    const kept = this.lists.get(prefix);
    if (kept && this.usable(kept.at)) return [...kept.value];
    return this.observed(k => k.startsWith(prefix), () => ![...this.writing.keys()].some(k => k.startsWith(prefix)), read, v => this.keep(this.lists, prefix, v));
  }

  /** Every KV write and delete runs through here. A kept key takes the written value (JSON, as the host stores it). */
  async write<T>(key: string, run: () => Promise<T>, value?: unknown): Promise<T> {
    const kept = this.values.has(key), seq = (this.writeSeq.get(key) ?? 0) + 1;
    this.writeSeq.set(key, seq);
    this.writing.set(key, (this.writing.get(key) ?? 0) + 1);
    this.drop(key);
    let wrote = false;
    try { const result = await run(); wrote = true; return result; }
    finally {
      const n = (this.writing.get(key) ?? 1) - 1;
      if (n > 0) this.writing.set(key, n); else this.writing.delete(key);
      this.drop(key);
      // Only a write no other write overlapped knows the stored value.
      const alone = n === 0 && this.writeSeq.get(key) === seq;
      if (n === 0) this.writeSeq.delete(key);
      if (wrote && kept && alone) this.keep(this.values, key, value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
    }
  }

  /** A kept fact of this kind for this fingerprint, or undefined. */
  fact(kind: SettledFact, id: string, fingerprint: string): { value: unknown } | undefined {
    const kept = this.facts.get(factKey(kind, id));
    return kept?.fingerprint === fingerprint && this.usable(kept.at) ? { value: structuredClone(kept.value) } : undefined;
  }
  /** The epoch to hand back to `keepFact` for a read that starts now. */
  epoch(id: string): number { return this.epochs.get(id) ?? this.epochFloor; }
  /** For a read whose ids are not known yet: a fact read after `mark()` is keepable if `epoch(id) <= mark`. */
  mark(): number { return this.epochSeq; }
  keepFact(kind: SettledFact, id: string, fingerprint: string, epoch: number, value: unknown): void {
    if (this.epoch(id) !== epoch) return;
    if (this.facts.size >= this.limit) this.facts.clear();
    this.facts.set(factKey(kind, id), { at: this.now(), fingerprint, value: structuredClone(value) });
  }
  /** The kept helper mark of an archived thread for this row fingerprint (`null`: kept as none), or undefined. */
  keptHelperMark(id: string, fingerprint: string): { value: HelperMark | null } | undefined {
    const kept = this.helperMarks.get(id);
    return kept?.fingerprint === fingerprint && this.usable(kept.at) ? { value: kept.value } : undefined;
  }
  /** The kept mark, or `read`'s, kept unless the thread was touched meanwhile. `read` returns undefined for unknown facts,
   * which are never kept. */
  async helperMark(id: string, fingerprint: string, read: () => Promise<HelperMark | null | undefined>): Promise<HelperMark | null | undefined> {
    const kept = this.keptHelperMark(id, fingerprint);
    if (kept) return kept.value;
    this.helperReading.set(id, (this.helperReading.get(id) ?? 0) + 1);
    const epoch = this.helperEpoch(id);
    try {
      const value = await read();
      if (value !== undefined && this.helperEpoch(id) === epoch) {
        if (this.helperMarks.size >= this.limit) this.helperMarks.clear();
        this.helperMarks.set(id, { at: this.now(), fingerprint, value });
      }
      return value;
    } finally {
      const n = (this.helperReading.get(id) ?? 1) - 1;
      if (n > 0) this.helperReading.set(id, n); else this.helperReading.delete(id);
    }
  }
  private helperEpoch(id: string): number { return this.helperEpochs.get(id) ?? this.helperFloor; }
  /** Drops the thread's mark and spoils its reads in flight. */
  private helperTouched(id: string): void {
    this.helperMarks.delete(id);
    if (!this.helperReading.has(id)) return;
    if (this.helperEpochs.size >= this.limit) { this.helperEpochs.clear(); this.helperFloor = ++this.helperSeq; }
    this.helperEpochs.set(id, ++this.helperSeq);
  }
  /** The project's archived and live thread ids as the last display build saw them; undefined when none is usable. */
  membership(projectId: string): { archived: ReadonlySet<string>; live: ReadonlySet<string> } | undefined {
    const kept = this.members.get(projectId);
    if (kept && this.now() - kept.at >= this.ttlMs) { this.dropMembership(projectId); return undefined; }
    return kept && this.usable(kept.at) ? kept : undefined;
  }
  /** Starts a read whose result will be kept as the project's membership: host events for the project's threads that
   * arrive before `keepMembership` are carried into it, since the read may have been answered before they happened. */
  membershipRead(projectId: string): MembershipRead {
    const read: MembershipRead = { projectId, changed: new Set<string>(), base: this.members.get(projectId) };
    this.memberReads.add(read);
    return read;
  }
  /** Ends a membership read without keeping it (the read failed). */
  abandonMembership(read: MembershipRead): void { this.memberReads.delete(read); }
  /** `seeded`: a whole-project listing produced it, which restarts the age bound. A partial read (live threads plus the
   * kept archived ids) only updates the entry it started from, keeping that entry's age; if the entry was evicted,
   * expired or replaced meanwhile, the read is not kept and the next build lists fully. A thread changed during the read
   * and not seen archived joins the live ids: the next build reads it by name when the live listing lacks it. An archived
   * one changed during the read lost its kept row, so the next build reads it too. All projects share one bound on kept
   * ids: past `limit`, the oldest memberships go and their next build lists fully. */
  keepMembership(read: MembershipRead, archived: Iterable<string>, live: Iterable<string>, seeded: boolean): void {
    if (!this.memberReads.delete(read)) return;
    const { projectId } = read, current = this.members.get(projectId);
    if (!seeded && (current === undefined || current !== read.base)) return;
    const kept: Members = { at: seeded ? this.now() : current!.at, archived: new Set(archived), live: new Set(live) };
    for (const id of read.changed) if (!kept.archived.has(id)) kept.live.add(id);
    this.dropMembership(projectId);
    const size = kept.archived.size + kept.live.size;
    if (!this.makeRoom(size)) return;
    this.members.set(projectId, kept);
    this.memberIds += size;
  }
  /** A host event for this thread: its kept facts are no longer known to be current. With its project, a thread the
   * kept membership does not know yet (created, moved in) joins the live ids, so the next build finds it even when it is
   * archived before that build lists live threads. */
  threadChanged(id: string, projectId?: string): void {
    for (const kind of SETTLED_FACTS) this.facts.delete(factKey(kind, id));
    this.helperTouched(id);
    const kept = projectId === undefined ? undefined : this.members.get(projectId);
    if (kept && !kept.archived.has(id) && !kept.live.has(id)) {
      // The shared bound holds here too: other projects go first; a project that alone outgrows it is dropped.
      this.members.delete(projectId!); this.memberIds -= kept.archived.size + kept.live.size;
      kept.live.add(id);
      const size = kept.archived.size + kept.live.size;
      if (this.makeRoom(size)) { this.members.set(projectId!, kept); this.memberIds += size; }
    }
    if (projectId !== undefined) for (const read of this.memberReads) if (read.projectId === projectId) read.changed.add(id);
    if (this.epochs.size >= this.limit) this.forgetEpochs();
    this.epochs.set(id, ++this.epochSeq);
  }
  /** A deleted thread: forget it. Raising the floor keeps every read that is in flight from being kept. */
  threadGone(id: string): void { for (const kind of SETTLED_FACTS) this.facts.delete(factKey(kind, id)); this.helperTouched(id); this.epochs.delete(id); this.epochFloor = ++this.epochSeq; }

  clear(): void { this.values.clear(); this.lists.clear(); this.facts.clear(); this.members.clear(); this.memberIds = 0; this.forgetEpochs(); this.helperMarks.clear(); this.helperFloor = ++this.helperSeq; }

  /** Evicts the oldest memberships until `size` more ids fit; false when they cannot fit at all. */
  private makeRoom(size: number): boolean {
    if (size > this.limit) return false;
    for (const [oldest] of this.members) { if (this.memberIds + size <= this.limit) break; this.dropMembership(oldest); }
    return true;
  }

  private dropMembership(projectId: string): void {
    const kept = this.members.get(projectId);
    if (!kept) return;
    this.members.delete(projectId);
    this.memberIds -= kept.archived.size + kept.live.size;
  }

  private forgetEpochs(): void { this.epochs.clear(); this.epochFloor = ++this.epochSeq; }

  private usable(at: number): boolean { return this.refreshing.getStore() !== true && this.now() - at < this.ttlMs; }

  private async observed<T>(match: (key: string) => boolean, quiet: () => boolean, read: () => Promise<T>, keep: (value: T) => void): Promise<T> {
    const token = { match, dirty: !quiet() };
    this.reading.add(token);
    try {
      const value = await read();
      if (!token.dirty && quiet()) keep(value);
      return value;
    } finally { this.reading.delete(token); }
  }

  private keep<V>(map: Map<string, { at: number; value: V }>, key: string, value: V): void {
    if (this.values.size + this.lists.size >= this.limit) { this.values.clear(); this.lists.clear(); }
    map.set(key, { at: this.now(), value: structuredClone(value) });
  }

  private drop(key: string): void {
    // Outcome keys name their thread as a `/`- or `:`-separated, URI-encoded segment.
    if (this.helperMarks.size || this.helperReading.size) for (const part of key.split(/[/:]/)) {
      let id = part; try { id = decodeURIComponent(part); } catch { /* Not encoded. */ }
      if (this.helperMarks.has(id) || this.helperReading.has(id)) this.helperTouched(id);
    }
    this.values.delete(key);
    for (const prefix of this.lists.keys()) if (key.startsWith(prefix)) this.lists.delete(prefix);
    for (const token of this.reading) if (token.match(key)) token.dirty = true;
  }
}
