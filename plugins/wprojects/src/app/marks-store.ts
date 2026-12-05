// Resolved marks of many threads, read in one batch and shared by every Overview row, pane and card.
// The plugin is the only writer of its metadata and publishes the state signal on each write; consumers refresh on that
// signal (useResolved), and one backstop timer re-reads the union of the retained ids.
// The SDK calls live behind `MarksBackend` (built in bb-adapter-app.ts); this file is SDK-free.
import type { RemoteStatus } from "../types";
import { BACKSTOP_POLL_MS, pollWhileVisible } from "./poll";

export type GateFamilies=Readonly<Record<string,readonly string[]>>;
export interface MarksBatch {marks:Record<string,boolean>;families?:GateFamilies;readErrors?:string[];rowErrors?:string[]}
export interface MarksBackend {
  /** Batch read: one entry per id that has metadata. Rejects when the batch is unavailable. */
  list(ids: readonly string[]): Promise<MarksBatch>;
  set(id: string, resolved: boolean, projectId?: string): Promise<boolean | void>;
}

export interface MarksSnapshot {
  status: RemoteStatus;
  marks: Readonly<Record<string, boolean>>;
  families?: GateFamilies;
  errors?: readonly string[];
  rowErrors?: readonly string[];
  pending?: readonly string[];
}

function withoutRowError(snapshot:MarksSnapshot,id:string) {
  const rowErrors=snapshot.rowErrors?.filter(row=>row!==id);
  return rowErrors?.length ? {rowErrors} : {};
}

/** The SDK takes 1 to 200 ids per batch. */
export const MARKS_BATCH_SIZE = 200;

export function createMarksStore(options: { pollMs?: number } = {}) {
  const pollMs = options.pollMs ?? BACKSTOP_POLL_MS;
  let backend: MarksBackend | null = null;
  let snapshot: MarksSnapshot = { status: "loading", marks: {} };
  let stopPolling: (() => void) | null = null;
  let refreshing: Promise<void> | null = null;
  const counts = new Map<string, number>();
  const inflight = new Set<string>();
  const writeVersions = new Map<string,number>();
  let epoch=0;
  const listeners = new Set<() => void>();

  const publish = (next: MarksSnapshot) => {
    if (JSON.stringify(snapshot) === JSON.stringify(next)) return;
    snapshot = next;
    listeners.forEach((fn) => fn());
  };

  async function readAll(b: MarksBackend, ids: string[]): Promise<{marks:Record<string, boolean>;errors:string[];rowErrors:string[];families:GateFamilies}> {
    const out: Record<string, boolean> = {}; const errors:string[]=[],rowErrors:string[]=[];
    const families:Record<string,readonly string[]>={};
    for (let i = 0; i < ids.length; i += MARKS_BATCH_SIZE) {
      const chunk = ids.slice(i, i + MARKS_BATCH_SIZE).filter(id=>counts.has(id));
      if(!chunk.length)continue;
      try {
        const batch=await b.list(chunk);
        Object.assign(out,batch.marks);
        Object.assign(families,batch.families);
        errors.push(...batch.readErrors??[]);
        rowErrors.push(...batch.rowErrors??[]);
      } catch {
        // Preserve batching on failure too; retry through the next shared refresh.
        errors.push(...chunk);
      }
    }
    return {marks:out,errors,rowErrors,families};
  }

  function refresh(): Promise<void> {
    if (refreshing) return refreshing;
    const b = backend;
    const ids = [...counts.keys()];
    if (!b || ids.length === 0) {
      if (snapshot.status === "loading" && ids.length === 0) publish({ ...snapshot, status: "ready" });
      return Promise.resolve();
    }
    const mine=epoch;
    const versions=new Map(ids.map(id=>[id,writeVersions.get(id)]));
    refreshing = (async () => {
      try {
        const result = await readAll(b, ids); const read=result.marks;
        if(mine!==epoch)return;
        const current=(id:string)=>!inflight.has(id) && versions.get(id)===writeVersions.get(id);
        const errors=result.errors.filter(current), rowErrors=result.rowErrors.filter(current);
        const marks: Record<string, boolean> = { ...snapshot.marks };
        // A transport error carries no topology. Retain the last server family
        // for those rows until a fresh graph confirms their placement.
        const families={...result.families};
        if(errors.length){
          const failed=new Set(errors);
          const confirmed=new Set(Object.values(families).flat());
          for(const [root,members] of Object.entries(snapshot.families??{})){
            if(!confirmed.has(root) && members.some(id=>failed.has(id))){
              families[root]=members.filter(id=>!confirmed.has(id));
            }
          }
        }
        for (const id of ids) {
          if (inflight.has(id) || versions.get(id)!==writeVersions.get(id)) continue; // a write started or finished since this read
          if (errors.includes(id)||rowErrors.includes(id)) continue;
          if (id in read) marks[id] = read[id] === true;
          else delete marks[id];
        }
        publish({ ...(Object.keys(families).length?{families}:{}), ...(rowErrors.length?{rowErrors}:{}), status: errors.length+rowErrors.length===ids.length ? "error" : "ready", marks, ...(errors.length?{errors}:{}), ...(inflight.size?{pending:[...inflight]}:{}) });
      } catch {
        if(mine===epoch)publish({ ...snapshot, status: "error" });
      } finally {
        if(mine===epoch)refreshing = null;
      }
    })();
    return refreshing;
  }

  function startTimer() {
    if (stopPolling === null) stopPolling = pollWhileVisible(() => void refresh(), pollMs);
  }
  function stopTimer() {
    stopPolling?.();
    stopPolling = null;
  }

  return {
    attach(next: MarksBackend) {
      backend = next;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    /** Keep these ids read (signal and backstop); the returned function releases them. Ids are counted, so overlap is fine. */
    retain(ids: readonly string[]): () => void {
      const unique = [...new Set(ids)];
      let fresh = false;
      for (const id of unique) {
        const n = counts.get(id) ?? 0;
        if (n === 0 && !(id in snapshot.marks)) fresh = true;
        counts.set(id, n + 1);
      }
      if (counts.size > 0) startTimer();
      if (fresh || snapshot.status === "loading") void refresh();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const id of unique) {
          const n = (counts.get(id) ?? 1) - 1;
          if (n <= 0) counts.delete(id);
          else counts.set(id, n);
        }
        if (counts.size === 0) stopTimer();
      };
    },
    refresh,
    /** Optimistic write; rolls back and rejects on failure. */
    async setResolved(id: string, resolved: boolean, projectId?: string): Promise<void> {
      const b = backend;
      if (!b) throw new Error("marks backend is not attached");
      const before = snapshot.marks[id];
      writeVersions.set(id,(writeVersions.get(id)??0)+1);
      inflight.add(id);
      publish({ ...snapshot, pending: [...inflight] });
      try {
        const acknowledged = await b.set(id, resolved, projectId);
        writeVersions.set(id,(writeVersions.get(id)??0)+1);
        inflight.delete(id);
        publish({ ...(snapshot.families?{families:snapshot.families}:{}), ...withoutRowError(snapshot,id), status: "ready", marks: { ...snapshot.marks, [id]: typeof acknowledged === "boolean" ? acknowledged : resolved }, ...(snapshot.errors?.filter(x=>x!==id).length?{errors:snapshot.errors.filter(x=>x!==id)}:{}), ...(inflight.size?{pending:[...inflight]}:{}) });
      } catch (error) {
        const marks = { ...snapshot.marks };
        if (before === undefined) delete marks[id];
        else marks[id] = before;
        inflight.delete(id);
        publish({ ...(snapshot.families?{families:snapshot.families}:{}), ...withoutRowError(snapshot,id), status: "error", marks, errors: [...new Set([...(snapshot.errors??[]),id])], ...(inflight.size?{pending:[...inflight]}:{}) });
        throw error;
      } finally {
        inflight.delete(id);
      }
    },
    /** Test and teardown helper. */
    reset() {
      stopTimer();
      epoch++;writeVersions.clear();
      counts.clear();
      inflight.clear();
      refreshing = null;
      snapshot = { status: "loading", marks: {} };
      listeners.forEach((fn) => fn());
    },
  };
}

export type MarksStore = ReturnType<typeof createMarksStore>;
