import type { CatalogSignal } from "../types";
import type { CatalogSnapshot } from "./profiles";

/** Period of the recovery tick: the bound on a lost catalog push and on a queue item left retryable.
 * 5 minutes: the P4 hour driver (warm hour with an outage and its recovery) measured 154 catalog SDK calls/h at 5 and
 * 122 at 15, against 1605 on main (d21d7104); reads during the outage are about 84 of them at either period. Queue
 * listings, display builds included: 439 at 5, 415 at 15, 507 on main. */
export const CATALOG_TICK_MS = 5 * 60_000;

export interface CatalogLoopDeps {
  /** Enabled projects, in a stable order. */
  enabled: () => string[];
  /** Effective Models views for all enabled projects; WProjects does no provider discovery. */
  read: (id: string) => Promise<CatalogSnapshot>;
  publish: (id: string) => void;
  /** The projects whose queues hold work a fill could advance, from one queue listing (`DirectionQueueService.pendingWork`). */
  pending: (ids: string[]) => Promise<string[]>;
  /** Main's queue kick, handed the pass snapshot for its next preparation. */
  kick: (id: string, snapshot: CatalogSnapshot) => void;
  /** Lifecycle owner: `Maintenance.run` (neutral scope, refused after close, drained on dispose). */
  run: (key: string, job: () => Promise<void>) => Promise<void>;
  isUnload: (error: unknown) => boolean;
  logError: (error: unknown) => void;
  periodMs?: number;
  /** One adopt attempt while Models is not adopted (model-catalog-plugin D4); its failure waits for the next trigger. */
  adopt?: () => Promise<void>;
  /** The Models catalog token (`mode:revision`): a change publishes every project and kicks pending queues. */
  revision?: () => Promise<string>;
}

type Reasons = { tick: boolean; config: boolean; catalog: boolean; };
const none = (): Reasons => ({ tick: false, config: false, catalog: false });

/** Models signals and the recovery tick share one pass; changed effective views refresh their projects. */
export class CatalogLoop {
  /** The previous pass result: only the kick rule reads it. */
  private last?: CatalogSnapshot;
  /** The Models token the previous pass saw; unset until one answered. */
  private revision?: string;
  private reasons = none();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  constructor(private d: CatalogLoopDeps) {}
  /** Arm the first tick. Called once, by the `Protocol` constructor. */
  start(): void { this.arm(); }
  signal(kind: CatalogSignal): Promise<void> { return this.request(kind); }
  dispose(): void { this.closed = true; clearTimeout(this.timer); this.timer = undefined; }
  /** Each tick arms the next one when it fires: the period never waits on a pass, so a pass kept running by
   * signals (Maintenance repeats a coalesced key until no signal is left) cannot delay a later tick. */
  private arm(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.arm(); void this.request("tick"); }, this.d.periodMs ?? CATALOG_TICK_MS);
    this.timer.unref?.();
  }
  /** Reasons accumulate until the next pass starts; Maintenance coalesces the `catalog` key into one more run. */
  private request(reason: keyof Reasons): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.reasons[reason] = true;
    return this.d.run("catalog", () => this.pass()).catch(error => { if (!this.d.isUnload(error)) this.d.logError(error); });
  }
  private async pass(): Promise<void> {
    const r = this.reasons; this.reasons = none();
    if (this.closed || (!r.tick && !r.config && !r.catalog)) return;
    try {
      const ids = this.d.enabled(); if (!ids.length) return;
      let s: CatalogSnapshot | undefined, moved = false;
      if (r.tick || r.config || r.catalog) {
        // Models first: adopt while not adopted, then its revision; a refused or failed call waits for the next trigger.
        await this.d.adopt?.().catch(error => this.d.logError(error));
        const revision = this.d.revision ? await this.d.revision().catch(() => undefined) : undefined;
        if (this.closed) return;
        moved = revision !== undefined && this.revision !== undefined && revision !== this.revision;
        if (revision !== undefined) this.revision = revision;
        s = await this.d.read(ids[0]!); if (this.closed) return;
      }
      if(s&&this.last&&s.key!==this.last.key)moved=true;
      if (r.config || moved) { for (const id of this.d.enabled()) {
        if(r.config || !s?.views || !this.last?.views || s.views[id]!==this.last.views[id])this.d.publish(id);
      }}
      if (s && (r.tick || r.config || moved || !this.last || s.key !== this.last.key)) {
        const pending = await this.d.pending(this.d.enabled()).catch(error => { this.d.logError(error); return [] as string[]; });
        if (this.closed) return;
        // A project's queue prepares with its own catalog: the host part plus its workspace part.
        for (const id of pending) this.d.kick(id, s.projects?.[id] ? { ...s, providers: s.projects[id]! } : s);
      }
      if (s) this.last = s;
    } catch (error) { if (!this.d.isUnload(error)) this.d.logError(error); }
  }
}
