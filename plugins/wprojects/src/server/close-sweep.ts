// Read-only daily observation and counts-only wake. Quiet age is advisory, never resolve authority.
// so the whole schedule runs under a fake clock. No timer lives here: `register.ts` calls `dailyAll` from the existing hourly timer.
import { serializeSweepEnvelope, type CloseConfig, type CloseSweepState, type SweepCounts } from '../types';

export const DAY_MS = 86_400_000;
export const QUIET_ADVISORY_MS = 7 * DAY_MS;
export const QUIET_SOON_MS = 2 * DAY_MS;
export const DAILY_MS = DAY_MS;
export const MAX_DELIVERY_TRIES = 3;
export const PAGE_ROWS = 20;

const inBounds = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= max;
/** Lab-only knob (`close-config`): absent or out-of-bounds values fall back to the constants. */
export function closeTimings(raw: unknown): { quietMs: number; dailyMs: number } {
  const c = (raw && typeof raw === 'object' ? raw : {}) as CloseConfig;
  return { quietMs: inBounds(c.quietMinutes, 10080) ? c.quietMinutes * 60_000 : QUIET_ADVISORY_MS, dailyMs: inBounds(c.dailyMinutes, 1440) ? c.dailyMinutes * 60_000 : DAILY_MS };
}

/** Facts of one unresolved task, read once per pass from the persisted read model. */
export interface TaskSnapshot {
  id: string; title: string;
  /** Managed depth-1 task of the current model; false for a coordinator, plain Chat, helper or earlier thread. */
  direction: boolean;
  resolved: boolean; archived: boolean;
  /** Internal disposition of the row: only Idle (`ready`) and `failed` qualify for quiet-age advice. */
  state: string;
  pending: boolean; unansweredQuestion: boolean; queued: 'none' | 'waiting' | 'failed';
  backgroundWork: boolean; helperRunning: boolean; retrying: boolean;
  pinned: boolean; executorStarting: boolean;
  /** An undelivered 2a outcome of the task or a helper (pending, deferred or in the outbox). */
  undelivered: boolean;
  /** Current terminal work, independent of any owner UI projection. */
  pendingVerification: boolean; verificationSince?: number;
  binding?: import('./verified-close-proof').WorkBinding;
  lastActivityAt: number; reopenedAt?: number;
}
export type QuietBlocker = 'not-task' | 'resolved' | 'archived' | 'busy' | 'pending' | 'question' | 'queued' | 'background' | 'running' | 'retrying' | 'pinned' | 'starting' | 'undelivered' | 'pending-verification' | 'recent';

/** Why a task is not a quiet-age advisory candidate; empty grants no closure authority. `recent` is the only blocker that time removes. */
export function quietAdvisoryBlockers(f: TaskSnapshot, now: number, quietMs = QUIET_ADVISORY_MS): QuietBlocker[] {
  const out: QuietBlocker[] = [];
  if (!f.direction) out.push('not-task');
  if (f.resolved) out.push('resolved');
  if (f.archived) out.push('archived');
  if (f.state !== 'ready' && f.state !== 'failed') out.push('busy');
  if (f.pending) out.push('pending');
  if (f.unansweredQuestion) out.push('question');
  if (f.queued !== 'none') out.push('queued');
  if (f.backgroundWork) out.push('background');
  if (f.helperRunning) out.push('running');
  if (f.retrying) out.push('retrying');
  if (f.pinned) out.push('pinned');
  if (f.executorStarting) out.push('starting');
  if (f.undelivered) out.push('undelivered');
  if (f.pendingVerification) out.push('pending-verification');
  if (now - f.lastActivityAt < quietMs) out.push('recent');
  return out;
}

export interface SweepRow { id: string; title: string; at: number; detail?: string; kind?: 'quiet' | 'verified'; outcomeId?: string; latestWorkTurn?: string; revision?: string; auditRef?: string }
export interface ClosedRow { id: string; title: string; closedAt: number; kind?: 'quiet' | 'verified'; auditRef?: string }
/** Everything the daily pass and `wprojects_sweep` read, from one fresh read of the project. */
export interface SweepFacts {
  /** Optional proof enrichment only; section rows remain complete. */
  bindingCoverage?: 'complete' | 'partial' | 'omitted';
  verificationCandidates?: string[];
  tasks: TaskSnapshot[];
  /** Every task carrying `closeReason`, whatever its age (the rollback list). */
  closed: ClosedRow[];
  failed: SweepRow[]; endedWithoutReport: SweepRow[]; openQuestions: SweepRow[];
  /** Blocked or unconfirmed 3a queue items; undefined when the queue module is not in the build. */
  queueItems?: SweepRow[];
  /** Upstream sections whose read function is not in this build. */
  omitted: string[];
}
export interface CloseSweepPorts {
  now(): number;
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, value: unknown): Promise<void>;
  /** Enabled projects that have a Project chat and no pending transition. */
  projects(): Promise<string[]>;
  facts(projectId: string): Promise<SweepFacts>;
  /** Recompute `closedAt` of 3a queues (both directions). */
  syncQueues(projectId: string): Promise<void>;
  /** Send the hidden counts-only turn to the project's coordinator; throws on refusal. */
  deliver(projectId: string, envelope: string): Promise<void>;
  logError(error: unknown): void;
  commit?<T>(projectId:string,run:()=>Promise<T>):Promise<T>;
}

export const closeSweepKey = (projectId: string, prefix: string) => prefix + projectId;

/** Reaches the advisory threshold within 48 hours: `recent` is its only blocker now and gone at `now + 48 h`. */
export const isQuietSoon = (t: TaskSnapshot, now: number, quietMs = QUIET_ADVISORY_MS): boolean => {
  const b = quietAdvisoryBlockers(t, now, quietMs);
  return b.length === 1 && b[0] === 'recent' && quietAdvisoryBlockers(t, now + QUIET_SOON_MS, quietMs).length === 0;
};
const since = <T extends { at: number }>(rows: readonly T[] | undefined, at: number) => (rows ?? []).filter(r => r.at > at).length;
/** Counts of the sections that wake the coordinator are items new since `lastDeliveredAt`; the two reference sections are totals and never wake alone. */
export function sweepCounts(facts: SweepFacts, lastDeliveredAt: number, now: number, quietMs: number): SweepCounts {
  const open = facts.tasks.filter(t => t.direction && !t.resolved && !t.archived);
  return {
    pendingVerification: open.filter(t => t.pendingVerification && (t.verificationSince ?? 0) > lastDeliveredAt).length,
    autoClosed: facts.closed.filter(c => c.closedAt > lastDeliveredAt).length,
    failed: since(facts.failed, lastDeliveredAt),
    endedWithoutReport: since(facts.endedWithoutReport, lastDeliveredAt),
    openQuestions: since(facts.openQuestions, lastDeliveredAt),
    queuesBlocked: since(facts.queueItems, lastDeliveredAt),
    quietSoon: open.filter(t => isQuietSoon(t, now, quietMs)).length,
    closedByPlugin: facts.closed.length,
  };
}
const WAKE: (keyof SweepCounts)[] = ['pendingVerification', 'autoClosed', 'failed', 'endedWithoutReport', 'openQuestions', 'queuesBlocked'];
export const wakeWorthy = (counts: SweepCounts) => WAKE.some(k => counts[k] > 0);

export type PassOutcome = 'started' | 'idle' | 'empty' | 'delivered' | 'retry' | 'gave-up' | 'error';

export class CloseSweep {
  constructor(private p: CloseSweepPorts, private prefix = 'close-sweep:', private configKey = 'close-config') {}
  private stateOf = async (projectId: string): Promise<CloseSweepState | undefined> => {
    const raw = await this.p.kvGet(closeSweepKey(projectId, this.prefix)) as CloseSweepState | undefined;
    return raw && typeof raw.lastAt === 'number' ? raw : undefined;
  };
  private save = (projectId: string, state: CloseSweepState) => this.p.kvSet(closeSweepKey(projectId, this.prefix), state);
  timings = async () => closeTimings(await this.p.kvGet(this.configKey));

  /** One pass per enabled project; a failure in one project never stops the others. */
  async dailyAll(): Promise<void> {
    for (const projectId of await this.p.projects()) {
      try { await this.dailyPass(projectId); } catch (error) { this.p.logError(error); }
    }
  }

  async dailyPass(projectId: string): Promise<PassOutcome> {
    const commit=<T>(run:()=>Promise<T>)=>this.p.commit?this.p.commit(projectId,run):run();
    const now=this.p.now(),{quietMs,dailyMs}=await this.timings();
    const begin=await commit(async()=>{
      let state=await this.stateOf(projectId);
      if(!state){await this.save(projectId,{startedAt:now,lastAt:now,lastDeliveredAt:now});return {outcome:'started' as const};}
      if(!state.cycle){
        if(now-state.lastAt<dailyMs)return {outcome:'idle' as const};
        state={...state,cycle:{at:now,tries:0}};await this.save(projectId,state);return {state,sync:true};
      }
      return {state,sync:false};
    });
    if('outcome' in begin)return begin.outcome!;
    const state=begin.state!;
    if(begin.sync)try{await this.p.syncQueues(projectId);}catch(error){
      await commit(async()=>{if(JSON.stringify(await this.stateOf(projectId))===JSON.stringify(state))await this.save(projectId,{...state,lastError:describe(error)});});throw error;
    }
    // Observation has no write owner. The cycle's earlier timestamp is the
    // acknowledgement cutoff, so events arriving during preparation are retained.
    let facts:SweepFacts|undefined,readError:unknown;try{facts=await this.p.facts(projectId);}catch(error){readError=error;}
    // Commit decides (KV only); the wake is the unkeyed effect; a fresh commit settles it.
    const unchanged=async()=>JSON.stringify(await this.stateOf(projectId))===JSON.stringify(state);
    const decided=await commit(async():Promise<PassOutcome|{envelope:string}>=>{
      if(!await unchanged())return 'idle';
      if(!facts)return this.failedTry(projectId,state,readError);
      return this.decide(projectId,state,now,quietMs,facts);
    });
    if(typeof decided==='string')return decided;
    let failure:{error:unknown}|undefined;
    try{await this.p.deliver(projectId,decided.envelope);}catch(error){failure={error};}
    return commit(async()=>{
      if(!await unchanged())return 'idle';
      if(failure)return this.failedTry(projectId,state,failure.error);
      return this.settled(projectId,state,'delivered');
    });
  }

  private async decide(projectId: string, state: CloseSweepState, now: number, quietMs: number, facts:SweepFacts): Promise<PassOutcome|{envelope:string}> {
    let counts: SweepCounts;
    try { counts = sweepCounts(facts, state.lastDeliveredAt, now, quietMs); }
    catch (error) { return this.failedTry(projectId, state, error); } // an unreadable project counts as a try, like a refused delivery
    if (!wakeWorthy(counts)) return this.settled(projectId, state, 'empty');
    return { envelope: serializeSweepEnvelope({ schema: 'wprojects.sweep/1', projectId, trigger: 'daily', counts }) };
  }
  private async settled<T extends PassOutcome>(projectId: string, state: CloseSweepState, outcome: T): Promise<T> {
    const { cycle, lastError: _error, ...rest } = state;
    await this.save(projectId, { ...rest, lastAt: cycle!.at, lastDeliveredAt: cycle!.at });
    return outcome;
  }

  /** One failed delivery phase (facts or send): retry on the next tick, give up after `MAX_DELIVERY_TRIES`; `lastDeliveredAt` stays. */
  private async failedTry(projectId: string, state: CloseSweepState, error: unknown): Promise<PassOutcome> {
    const cycle = state.cycle!, tries = cycle.tries + 1;
    if (tries >= MAX_DELIVERY_TRIES) {
      const { cycle: _done, ...rest } = state;
      await this.save(projectId, { ...rest, lastAt: cycle.at, lastError: describe(error) });
      return 'gave-up';
    }
    await this.save(projectId, { ...state, cycle: { ...cycle, tries }, lastError: describe(error) });
    return 'retry';
  }
}
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);
