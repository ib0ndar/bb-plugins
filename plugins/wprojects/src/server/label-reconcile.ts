// Per-project reconciliation of the coordinator label, debounced and yielding between fresh project commits.
import type { createServerAdapter, serverRuntime } from "../bb-adapter-server";
import type { BrainStore } from "./brain";
import { maintainCoordinatorLabel } from "./coordinator";
import type { Protocol } from "./protocol";

export function createLabelReconciler(adapter: ReturnType<typeof createServerAdapter>, brain: BrainStore, protocol: Protocol, runtime: ReturnType<typeof serverRuntime>) {
  type LabelCheck = { id: string | null; time: number; notice?: string; inFlight?: Promise<void>; pending?: { id: string | null; force: boolean } };
  const labelChecks = new Map<string, LabelCheck>();
  function reconcile(id: string, configured: string | null, force = false): void {
    if (!brain.isEnabled(id)) return;
    const entry = labelChecks.get(id) ?? { id: configured, time: 0 };
    labelChecks.set(id, entry);
    if (entry.inFlight) {
      if (force || configured !== entry.id) entry.pending = { id: configured, force };
      return;
    }
    if (!force && entry.id === configured && Date.now() - entry.time < 30000) return;
    const previousNotice=entry.notice;
    entry.id = configured;
    entry.inFlight = protocol.maintenance.run('labels:'+id,() => maintainCoordinatorLabel(adapter, brain, id, job=>protocol.mutate(id,job,'coordinator-label','maintenance'))).then(() => {
      entry.notice = undefined;
    }, error => {
      runtime.logError(error);
      entry.notice = "Coordinator label reconciliation unavailable";
    }).finally(() => {
      entry.time = Date.now();
      entry.inFlight = undefined;
      if(previousNotice!==entry.notice)adapter.publishStateChanged(id);
      const pending = entry.pending; entry.pending = undefined;
      if (pending) reconcile(id, pending.id, pending.force);
    });
  }
  return { reconcile, notice: (id: string) => labelChecks.get(id)?.notice };
}
