import {threadHref} from '../thread-href';

export interface Membership {
  id: string;
  projectId: string;
  parentThreadId: string | null;
  archivedAt: number | null;
  isHidden: boolean;
}

type InventoryRow = Membership & { isArchived: boolean };
type Entry<T> = {
  sample: T;
  native: Membership | null;
  confirmed: Membership | null;
  generation: number;
  error: boolean;
  hint?: string;
};

function same(a: Membership | null, b: Membership): boolean {
  return a !== null && a.projectId === b.projectId && a.parentThreadId === b.parentThreadId &&
    a.archivedAt === b.archivedAt && a.isHidden === b.isHidden;
}

const MAX_BATCH = 200;

/** Native inventory supplies rows to paint. Only an independent named read can confirm a moved row. */
export function createMembershipRead<T extends InventoryRow>(read: (ids: readonly string[]) => Promise<readonly Membership[]>) {
  const entries = new Map<string, Entry<T>>();
  const listeners = new Map<() => void, string | undefined>();
  let revision = 0, generation = 0, scheduled = false, reading = false, initialized = false;
  const publish = () => {
    revision++;
    for (const listener of listeners.keys()) listener();
  };
  const inScope = (entry: Entry<T>, projectId?: string) => projectId === undefined ||
    entry.confirmed?.projectId === projectId || entry.native?.projectId === projectId || entry.hint === projectId;
  const demanded = (entry: Entry<T>) => [...listeners.values()].some(scope => inScope(entry, scope));
  const mark = (entry: Entry<T>) => { entry.generation = ++generation; entry.error = false; };
  const project = (entry: Entry<T>): T | undefined => {
    const { sample,confirmed }=entry;
    if(!confirmed)return undefined;
    return same(sample,confirmed)?sample:{...sample,...confirmed,isArchived:confirmed.archivedAt!==null,
      ...(sample.projectId===confirmed.projectId?{}:{href:threadHref(confirmed.projectId,confirmed.id)})};
  };

  function schedule() {
    if (scheduled || reading || listeners.size === 0) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const batch = [...entries].filter(([,entry]) => entry.generation && !entry.error && demanded(entry)).slice(0,MAX_BATCH);
      if (!batch.length) return;
      reading = true;
      const claims = batch.map(([id,entry]) => ({id, generation:entry.generation}));
      void (async()=>{
        try {
          const result = new Map((await read(claims.map(claim => claim.id))).map(row => [row.id,row]));
          for (const claim of claims) {
            const entry = entries.get(claim.id);
            if (!entry || entry.generation !== claim.generation) continue;
            entry.confirmed = result.get(claim.id) ?? null;
            entry.generation = 0;
            entry.hint = undefined;
            if (!entry.confirmed && !entry.native) entries.delete(claim.id);
          }
        } catch {
          for (const claim of claims) {
            const entry = entries.get(claim.id);
            if (entry?.generation === claim.generation) entry.error = true;
          }
        } finally {
          reading = false;
          publish();
          schedule();
        }
      })();
    });
  }

  function invalidate(test: (entry: Entry<T>) => boolean) {
    let dirty = false;
    for (const entry of entries.values()) if (test(entry)) { mark(entry); dirty = true; }
    if (dirty) { publish(); schedule(); }
  }

  return {
    snapshot: () => revision,
    subscribe(notify: () => void, projectId?: string) {
      listeners.set(notify,projectId);
      schedule();
      return () => { listeners.delete(notify); };
    },
    sync(rows: readonly T[]) {
      let changed = !initialized;
      initialized = true;
      const present = new Set<string>();
      for (const row of rows) {
        present.add(row.id);
        const entry = entries.get(row.id);
        if (!entry) {
          entries.set(row.id,{sample:row,native:row,confirmed:row,generation:++generation,error:false});
          changed = true;
        } else if (entry.native !== row) {
          if (!same(entry.native,row) && (entry.generation !== 0 || !same(entry.confirmed,row))) mark(entry);
          entry.sample = row;
          entry.native = row;
          changed = true;
        }
      }
      for (const [id,entry] of entries) {
        if (present.has(id) || !entry.native || entry.native.archivedAt !== null) continue;
        entry.native = null;
        if (!entry.confirmed && !entry.generation) entries.delete(id);
        else if (entry.confirmed?.archivedAt === null) mark(entry);
        changed = true;
      }
      if (changed) { publish(); schedule(); }
    },
    projectChanged(projectId?: string) { invalidate(entry => inScope(entry,projectId)); },
    threadChanged(id: string, projectId: string | undefined, membershipChanged: boolean) {
      const entry = entries.get(id);
      if (!entry || (!membershipChanged && (!projectId || entry.confirmed?.projectId === projectId ||
        (entry.generation !== 0 && entry.hint === projectId)))) return;
      entry.hint = projectId;
      mark(entry);
      publish();
      schedule();
    },
    retry(projectId?: string) { invalidate(entry => entry.error && inScope(entry,projectId)); },
    status(projectId?: string): "loading" | "ready" | "error" {
      let pending = !initialized;
      for (const entry of entries.values()) {
        if (!entry.generation || !inScope(entry,projectId)) continue;
        if (entry.error) return "error";
        pending = true;
      }
      return pending ? "loading" : "ready";
    },
    canUnarchive(id:string,projectId:string) {
      const entry=entries.get(id);
      return !!entry && !entry.generation && entry.confirmed?.projectId===projectId && entry.confirmed.archivedAt!==null && !entry.confirmed.isHidden;
    },
    actionRow(id:string, fallback:T|undefined):T|undefined {
      const entry=entries.get(id);
      // Sidebar/Board already subscribe to membership. Their menu must use
      // that same identity, and never act on its last-known display row.
      return !entry?fallback:entry.generation?undefined:project(entry);
    },
    actionRows(fallback: readonly T[]): T[] {
      const rows=new Map(fallback.map(row=>[row.id,row]));
      for(const [id,entry] of entries){
        const row=entry.generation?undefined:project(entry);
        if(row)rows.set(id,row);
        else rows.delete(id);
      }
      return [...rows.values()];
    },
    rows(archives: readonly T[] = [], includeArchived = false): T[] {
      const samples = new Map(archives.map(row => [row.id,row]));
      for (const [id,entry] of entries) {
        const row=project(entry);
        if(row)samples.set(id,row);
        else samples.delete(id);
      }
      return [...samples.values()].filter(row => includeArchived || !row.isArchived);
    },
  };
}
