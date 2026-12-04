// Provider read cache (design D2): host-scoped providers once, workspace-scoped ones per project root. Each provider entry
// is written on its own, by the newest read that started for it, so no read ever replaces a whole part and an older read
// that finishes late cannot drop or overwrite a newer entry. This removes the class of WProjects review m7 (a cache reset
// during a retry of failing providers returned only the retried entries).
import {
  catalogEntry,
  type ModelsResult,
  type ProviderRow,
} from "./provider-entry";
import type { CatalogProvider } from "./types";

/** The provider reads the cache may make. `projectId` is passed only for workspace-scoped providers. */
export interface ProviderSource {
  list(): Promise<ProviderRow[]>;
  models(
    providerId: string,
    projectId: string | undefined,
  ): Promise<ModelsResult>;
}
/** `listFailed`: bb's provider list itself could not be read, so no provider of the read could be checked. */
type Value = CatalogProvider | "missing" | "list-failed";
interface Entry {
  value: Value;
  seq: number;
}
/** A scope's view of the cache. `listFailed`: provider ids that could not be read because bb's list failed. */
export interface ProviderView {
  providers: CatalogProvider[];
  listFailed: ReadonlySet<string>;
}
/** Scope key of the global catalog (no project). */
export const GLOBAL = "";

export class ProviderCache {
  private host = new Map<string, Entry>();
  private workspace = new Map<string, Map<string, Entry>>();
  private inflight = new Map<string, Promise<void>>();
  private seq = 0;
  constructor(
    private source: ProviderSource,
    private now: () => Date = () => new Date(),
  ) {}

  /** Cached entries for `scope` (a project id, or GLOBAL). Ids in `need` never read for this scope in this load are read
   * once, joining a read in flight; cached entries, failed ones included, are never read again here. */
  async view(scope: string, need: ReadonlySet<string>): Promise<ProviderView> {
    const cold = [...need].filter((id) => !this.cached(scope, id));
    if (cold.length) await this.read(scope, cold, true, cold);
    return this.snapshot(scope, need);
  }
  /** Cached entries only: never reads (the revision basis). */
  peek(scope: string, need: ReadonlySet<string>): ProviderView {
    return this.snapshot(scope, need);
  }
  /** Every provider bb lists, read now for `scope` (explicit fresh reads and validation). When bb's list fails, the ids
   * in `need` are marked `list-failed`, so the cards that name them report the failure. */
  async fresh(scope: string, need: ReadonlySet<string>): Promise<ProviderView> {
    await this.read(scope, "all", false, [...need]);
    return this.snapshot(scope, "all");
  }
  /** One provider read now for `scope` (a custom resolution). */
  async one(scope: string, id: string): Promise<ProviderView> {
    await this.read(scope, [id], false, [id]);
    return this.snapshot(scope, new Set([id]));
  }
  /** The pass and host signals: re-read the named providers of each scope; host-scoped ones once for all scopes. Entries
   * stay in place until each read replaces its own. */
  async refresh(
    needs: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<void> {
    let rows: ProviderRow[];
    try {
      rows = await this.source.list();
    } catch {
      return; // A failed list keeps the cached entries; the next signal or pass retries.
    }
    const done = new Set<string>(),
      reads: Promise<void>[] = [];
    for (const [scope, ids] of needs)
      for (const id of ids) {
        const row = rows.find((r) => r.id === id),
          key = this.key(scope, id, row);
        if (done.has(key)) continue;
        done.add(key);
        reads.push(this.readOne(scope, id, row, false));
      }
    await Promise.all(reads);
  }

  private snapshot(
    scope: string,
    need: ReadonlySet<string> | "all",
  ): ProviderView {
    const providers: CatalogProvider[] = [],
      listFailed = new Set<string>();
    for (const entries of [
      this.host,
      this.workspace.get(scope) ?? new Map<string, Entry>(),
    ])
      for (const [id, entry] of entries) {
        if (entry.value === "list-failed") {
          if (need === "all" || need.has(id)) listFailed.add(id);
        } else if (entry.value !== "missing") providers.push(entry.value);
      }
    return {
      providers: providers.sort((a, b) => a.id.localeCompare(b.id)),
      listFailed,
    };
  }
  /** Whether every id in `need` has an entry for `scope` (read in this load, failed or missing included). */
  complete(scope: string, need: ReadonlySet<string>): boolean {
    return [...need].every((id) => this.cached(scope, id));
  }
  private ids(scope: string): string[] {
    return [...this.host.keys(), ...(this.workspace.get(scope)?.keys() ?? [])];
  }
  private cached(scope: string, id: string): Entry | undefined {
    return this.host.get(id) ?? this.workspace.get(scope)?.get(id);
  }
  /** One list, then each provider's own read. `join`: reuse a read of the same entry already in flight. `failed`: the ids
   * marked `list-failed` when the list itself fails. */
  private async read(
    scope: string,
    ids: string[] | "all",
    join: boolean,
    failed: string[],
  ): Promise<void> {
    const seq = ++this.seq;
    let rows: ProviderRow[];
    try {
      rows = await this.source.list();
    } catch {
      for (const id of failed) this.write(this.host, id, "list-failed", seq);
      return;
    }
    // A fresh read of every provider also re-reads every cached id, so one bb no longer lists becomes `missing`.
    const wanted =
      ids === "all"
        ? [...new Set([...rows.map((r) => r.id), ...this.ids(scope)])]
        : ids;
    await Promise.all(
      wanted.map((id) =>
        this.readOne(
          scope,
          id,
          rows.find((r) => r.id === id),
          join,
        ),
      ),
    );
  }
  /** In-flight key: a host-scoped (or unlisted) provider is one entry for every scope. */
  private key(scope: string, id: string, row: ProviderRow | undefined): string {
    return row?.capabilities.modelCatalogScope === "workspace"
      ? `${scope}\0${id}`
      : `\0host\0${id}`;
  }
  private readOne(
    scope: string,
    id: string,
    row: ProviderRow | undefined,
    join: boolean,
  ): Promise<void> {
    const key = this.key(scope, id, row);
    const running = this.inflight.get(key);
    if (join && running) return running;
    const seq = ++this.seq;
    const task = (async () => {
      if (!row) {
        this.write(this.host, id, "missing", seq);
        for (const map of this.workspace.values()) this.drop(map, id, seq);
        return;
      }
      const workspace = row.capabilities.modelCatalogScope === "workspace";
      const projectId = workspace && scope !== GLOBAL ? scope : undefined;
      const read = row.available
        ? () => this.source.models(id, projectId)
        : undefined;
      const entry = await catalogEntry(row, read, this.now);
      this.write(workspace ? this.scopeMap(scope) : this.host, id, entry, seq);
      // A provider that changed scope leaves no stale entry in the other map.
      if (workspace) this.drop(this.host, id, seq);
      else for (const map of this.workspace.values()) this.drop(map, id, seq);
    })().finally(() => {
      if (this.inflight.get(key) === task) this.inflight.delete(key);
    });
    this.inflight.set(key, task);
    return task;
  }
  private scopeMap(scope: string): Map<string, Entry> {
    let map = this.workspace.get(scope);
    if (!map) this.workspace.set(scope, (map = new Map()));
    return map;
  }
  /** The single write point: an entry is replaced only by a read that started later than the one that wrote it. */
  private write(
    map: Map<string, Entry>,
    id: string,
    value: Value,
    seq: number,
  ): void {
    const current = map.get(id);
    if (current && current.seq > seq) return;
    map.set(id, { value, seq });
  }
  private drop(map: Map<string, Entry>, id: string, seq: number): void {
    const current = map.get(id);
    if (current && current.seq < seq) map.delete(id);
  }
}
