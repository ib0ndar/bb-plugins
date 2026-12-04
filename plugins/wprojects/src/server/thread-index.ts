import type { ThreadRow, ThreadStatus } from '../types';
import type { ChainHop } from './authority-fence';

/** A host row as the index stores it; a soft-deleted thread stays as a tombstone so a late event cannot revive it.
 * `hostStatus` keeps the raw host status where the plugin normalises it (a failed hidden service turn reads as idle). */
export type IndexedRow = ThreadRow & { deleted?: boolean; hostStatus?: ThreadStatus };
type Raw = Record<string, unknown>;
/** The only host reads the index makes. `get` answers null for an absent thread; `metadataBatch` may omit ids without metadata. */
export interface ThreadIndexHost {
  /** The project listing; `archived` lists only the archived threads. */
  list(projectId: string, archived?: true): Promise<IndexedRow[]>;
  get(id: string): Promise<IndexedRow | null>;
  metadata(id: string): Promise<Raw>;
  metadataBatch(ids: string[]): Promise<Record<string, Raw>>;
}

/**
 * Plugin-owned thread rows and WProjects plugin metadata, kept current by host thread events and the plugin's own writes.
 * A project is listed once (with one metadata batch); an unknown id costs one host read, which fills the index. No TTL:
 * a row changes only through a newer host row (updatedAt order), and metadata only through this plugin's writes.
 */
export class ThreadIndex {
  private rows = new Map<string, IndexedRow>();
  private absent = new Set<string>();
  private meta = new Map<string, Raw>();
  private projects = new Map<string, Promise<void>>();
  private archives = new Map<string, Promise<void>>();
  private rowReads = new Map<string, Promise<IndexedRow | null>>();
  private metaReads = new Map<string, Promise<Raw>>();
  // A metadata read that started before a plugin write cannot overwrite the result of that write.
  private writes = 0;
  private written = new Map<string, number>();
  /** Called when a known row changes parent, project or archive state, or is deleted: authority that relied on it is revoked. */
  changed?: (id: string) => void;
  constructor(private host: ThreadIndexHost) {}

  /** Applies a host row unless the index already holds a newer one. Only a strictly newer row replaces a tombstone. */
  apply(row: IndexedRow): void {
    const current = this.rows.get(row.id), at = current?.updatedAt ?? 0, next = row.updatedAt ?? 0;
    if (current && (at > next || current.deleted && at >= next)) return;
    this.rows.set(row.id, row);
    this.absent.delete(row.id);
    if (current && !current.deleted && (row.deleted || !sameHop(hop(current), row))) this.changed?.(row.id);
  }
  /** The indexed rows an authority decision over `ids` relied on: each listed thread and its ancestors within the project.
   * Synchronous, so a claim captures exactly what it decided on; the pre-SDK fence compares the host with this capture. */
  chain(projectId: string, ids: readonly string[]): ChainHop[] {
    const hops = new Map<string, ChainHop>();
    for (let id of ids) for (let row = this.rows.get(id); row && !row.deleted && row.projectId === projectId && !hops.has(id); row = this.rows.get(id)) {
      hops.set(id, hop(row));
      if (!row.parentThreadId) break;
      id = row.parentThreadId;
    }
    return [...hops.values()];
  }
  /** The host no longer has the thread. */
  drop(id: string): void { this.rows.delete(id); this.absent.add(id); }
  /** The indexed row without a host read; undefined when unknown, deleted or known absent. */
  peek(id: string): ThreadRow | undefined {
    const row = this.rows.get(id);
    return row && !row.deleted ? strip(row) : undefined;
  }
  async row(id: string): Promise<ThreadRow | null> {
    if (this.rows.has(id)) return this.peek(id) ?? null;
    if (this.absent.has(id)) return null;
    let read = this.rowReads.get(id);
    if (!read) {
      read = this.host.get(id);
      this.rowReads.set(id, read);
      void read.finally(() => { if (this.rowReads.get(id) === read) this.rowReads.delete(id); }).catch(() => {});
    }
    const row = await read;
    if (row) this.apply(row); else if (!this.rows.has(id)) this.absent.add(id);
    return this.peek(id) ?? null;
  }

  private store(id: string, raw: Raw, since: number) { if ((this.written.get(id) ?? 0) <= since) this.meta.set(id, raw); }
  async metadata(id: string): Promise<Raw> {
    const known = this.meta.get(id);
    if (known) return known;
    let read = this.metaReads.get(id);
    if (!read) {
      const since = this.writes;
      read = this.host.metadata(id).then(raw => { this.store(id, raw, since); return this.meta.get(id) ?? raw; });
      this.metaReads.set(id, read);
      void read.finally(() => { if (this.metaReads.get(id) === read) this.metaReads.delete(id); }).catch(() => {});
    }
    return read;
  }
  /** Raw metadata for every id; unknown ids are read in one host batch. */
  async metadataBatch(ids: readonly string[]): Promise<Record<string, Raw>> {
    const missing = [...new Set(ids.filter(id => !this.meta.has(id)))];
    if (missing.length) {
      const since = this.writes, read = await this.host.metadataBatch(missing);
      for (const id of missing) this.store(id, read[id] ?? {}, since);
    }
    return Object.fromEntries(ids.flatMap(id => { const raw = this.meta.get(id); return raw ? [[id, raw]] : []; }));
  }
  /** Marks a plugin metadata write as started: in-flight reads can no longer fill this id. */
  writing(id: string): void { this.written.set(id, ++this.writes); this.metaReads.delete(id); }
  /** Applies a successful plugin write; `result` is the host's full metadata after it. */
  patched(id: string, set: Raw, remove: readonly string[] = [], result?: Raw): void {
    this.writing(id);
    const current = this.meta.get(id);
    if (!current) { if (result) this.meta.set(id, result); return; }
    // Deltas commute with a concurrent write to other keys, whatever order the replies arrive in.
    const next = { ...current, ...set };
    for (const key of remove) delete next[key];
    this.meta.set(id, next);
  }
  /** A failed or uncertain write: the next read asks the host. */
  forget(id: string): void { this.writing(id); this.meta.delete(id); }

  /** Lists the project once; concurrent and later callers share the build. A failed build is retried by the next caller. */
  project(projectId: string): Promise<void> {
    return once(this.projects, projectId, async () => {
      const rows = await this.host.list(projectId);
      for (const row of rows) this.apply(row);
      await this.metadataBatch(rows.map(row => row.id));
    });
  }
  /** Activation: both listings, so the first tool call or project graph finds them built. */
  async warm(projectId: string): Promise<void> { await Promise.all([this.project(projectId), this.archived(projectId)]); }
  /** Lists the archived threads of the project once, for the full project graph only. */
  private archived(projectId: string): Promise<void> {
    return once(this.archives, projectId, async () => { for (const row of await this.host.list(projectId, true)) this.apply(row); });
  }
  /** Same project, any depth; every hop is an indexed row. */
  async isDescendant(id: string, ancestor: string): Promise<boolean> {
    const seen = new Set<string>([id]);
    let thread = await this.row(id);
    const projectId = thread?.projectId;
    while (thread?.parentThreadId) {
      if (seen.has(thread.parentThreadId)) return false;
      seen.add(thread.parentThreadId);
      thread = await this.row(thread.parentThreadId);
      if (!thread || thread.projectId !== projectId) return false;
      if (thread.id === ancestor) return true;
    }
    return false;
  }
  /** Every indexed thread of the project, archived and hidden included, as the project listing shows them, with the raw host status. */
  async graph(projectId: string): Promise<(ThreadRow & { hostStatus?: ThreadStatus })[]> {
    await this.warm(projectId);
    return [...this.rows.values()].filter(t => !t.deleted && t.projectId === projectId).map(t => t.hostStatus ? { ...strip(t), hostStatus: t.hostStatus } : strip(t));
  }
  /** Unarchived descendants of `id` within its project, as the project listing would show them. A missing root
   * falls back to children that name it as their coordinator in plugin metadata. */
  async children(id: string, projectId?: string): Promise<ThreadRow[]> {
    const parent = await this.row(id);
    const project = parent?.projectId ?? projectId;
    if (!project) return [];
    await this.project(project);
    const all = [...this.rows.values()].filter(t => !t.deleted && t.projectId === project && !t.archivedAt);
    const ids = new Set([id]);
    if (!parent) {
      const meta = await this.metadataBatch(all.map(t => t.id));
      for (const t of all) if (meta[t.id]?.projectChild === true && meta[t.id]?.coordinatorThreadId === id) ids.add(t.id);
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const t of all) if (t.parentThreadId && ids.has(t.parentThreadId) && !ids.has(t.id)) { ids.add(t.id); changed = true; }
    }
    return all.filter(t => t.id !== id && ids.has(t.id)).map(strip);
  }
  clear(): void { this.rows.clear(); this.absent.clear(); this.meta.clear(); this.projects.clear(); this.archives.clear(); }
}
function once(builds: Map<string, Promise<void>>, key: string, build: () => Promise<void>): Promise<void> {
  let work = builds.get(key);
  if (!work) {
    const own = work = build();
    builds.set(key, own);
    own.catch(() => { if (builds.get(key) === own) builds.delete(key); });
  }
  return work;
}
const strip = ({ deleted: _deleted, hostStatus: _host, ...row }: IndexedRow): ThreadRow => row;
/** The host row still matches the captured hop. */
export const sameHop = (h: ChainHop, row: ThreadRow): boolean => h.projectId === row.projectId && h.parentThreadId === (row.parentThreadId ?? null) && h.archived === (row.archivedAt != null);
const hop = (row: ThreadRow): ChainHop => ({ id: row.id, projectId: row.projectId, parentThreadId: row.parentThreadId ?? null, archived: row.archivedAt != null });
