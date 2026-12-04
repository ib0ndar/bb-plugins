// Resolved marks of many threads, read in one batch and shared by every Overview row, pane and card.
// The plugin is the only writer of its metadata and publishes the state signal on each write; consumers refresh on that
// signal (useResolved), and one backstop timer re-reads the union of the retained ids.
// The SDK calls live behind `MarksBackend` (built in bb-adapter-app.ts); this file is SDK-free.
import type { RemoteStatus } from "../types";
import { BACKSTOP_POLL_MS, pollWhileVisible } from "./poll";

export interface MarksBackend {
  /** Batch read: one entry per id that has metadata. Rejects when the batch is unavailable. */
  list(ids: readonly string[]): Promise<Record<string, boolean>>;
  set(id: string, resolved: boolean): Promise<boolean | void>;
}

/** Partial batch failure preserves verified rows while keeping failed ids closed. */
export class MarksReadError extends Error {
  constructor(readonly marks:Record<string,boolean>,readonly ids:readonly string[]){super('Some resolution marks are unavailable');}
}

export interface MarksSnapshot {
  status: RemoteStatus;
  marks: Readonly<Record<string, boolean>>;
  errors?: readonly string[];
  pending?: readonly string[];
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

  async function readAll(b: MarksBackend, ids: string[]): Promise<{marks:Record<string, boolean>;errors:string[]}> {
    const out: Record<string, boolean> = {}; const errors:string[]=[];
    for (let i = 0; i < ids.length; i += MARKS_BATCH_SIZE) {
      const chunk = ids.slice(i, i + MARKS_BATCH_SIZE).filter(id=>counts.has(id));
      if(!chunk.length)continue;
      try {
        Object.assign(out, await b.list(chunk));
      } catch (error) {
        if(error instanceof MarksReadError){
          Object.assign(out,error.marks);
          errors.push(...error.ids);
          continue;
        }
        // Preserve batching on failure too; retry through the next shared refresh.
        errors.push(...chunk);
      }
    }
    return {marks:out,errors};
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
        const errors=result.errors.filter(id=>!inflight.has(id) && versions.get(id)===writeVersions.get(id));
        const marks: Record<string, boolean> = { ...snapshot.marks };
        for (const id of ids) {
          if (inflight.has(id) || versions.get(id)!==writeVersions.get(id)) continue; // a write started or finished since this read
          if (errors.includes(id)) continue;
          if (id in read) marks[id] = read[id] === true;
          else delete marks[id];
        }
        publish({ status: errors.length===ids.length ? "error" : "ready", marks, ...(errors.length?{errors}:{}), ...(inflight.size?{pending:[...inflight]}:{}) });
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
    async setResolved(id: string, resolved: boolean): Promise<void> {
      const b = backend;
      if (!b) throw new Error("marks backend is not attached");
      const before = snapshot.marks[id];
      writeVersions.set(id,(writeVersions.get(id)??0)+1);
      inflight.add(id);
      publish({ ...snapshot, pending: [...inflight] });
      try {
        const acknowledged = await b.set(id, resolved);
        writeVersions.set(id,(writeVersions.get(id)??0)+1);
        inflight.delete(id);
        publish({ status: "ready", marks: { ...snapshot.marks, [id]: typeof acknowledged === "boolean" ? acknowledged : resolved }, ...(snapshot.errors?.filter(x=>x!==id).length?{errors:snapshot.errors.filter(x=>x!==id)}:{}), ...(inflight.size?{pending:[...inflight]}:{}) });
      } catch (error) {
        const marks = { ...snapshot.marks };
        if (before === undefined) delete marks[id];
        else marks[id] = before;
        inflight.delete(id);
        publish({ status: "error", marks, errors: [...new Set([...(snapshot.errors??[]),id])], ...(inflight.size?{pending:[...inflight]}:{}) });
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
