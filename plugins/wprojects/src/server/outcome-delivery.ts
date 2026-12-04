import {OperationScheduler} from './operation-scheduler';
import {authorityFence,type Fence} from './authority-fence';
import type {OnceDeliveryResult} from './once-delivery-port';
import { z } from 'zod';
// Upward typed records: coordinator cadence, 60-second T1, frozen batches sent once.
import { randomUUID } from 'node:crypto';
import { deliverySpan, deliveryStep, type DeliveryTrace } from './delivery-timing';
import { readBatches } from './read-batches';
import { threadRow } from './thread-row';
import { projectOutcomeView, type ParentReader } from './outcome-projection';
import { UNPROVEN, WITHDRAWN, type OnceDeliveryService } from './once-delivery';
import type { OwnerActivity } from './owner-activity';
import type { ServerAdapter } from '../types';
import { inQuietHours, QUIET_REASON, type Rhythm, type RhythmPort, type SlotItem } from './rhythm';
import { canonical, isProgress, Outcomes, OUTCOME_PREFIXES as P, outcomeKey, type HostOutcomeTurn, type OutcomeHostState, type OutcomeRecord, type Reminder, type ReaderDiagnostic } from './outcomes';

/** What the coordinator reads of one record; a question also carries its consultation aliases. Version, project, parent, turn, request and provenance stay in KV (audit 3 #9). */
export type EnvelopeRecord = Pick<OutcomeRecord, 'outcomeId' | 'threadId' | 'kind' | 'createdAt' | 'summary'> &
    Partial<Pick<OutcomeRecord, 'question' | 'next' | 'evidence' | 'implications'>> & { note?: string; consultationId?: string; askingChildId?: string };
/** The one text telling the coordinator who sees its delivery turn: on stock bb the turn and its final reply are the owner's to read. Additive on the envelope; batches frozen without it stay valid. */
export const OWNER_VISIBILITY = 'The owner sees this turn: your final reply reaches him. Keep it short and useful, or end with an empty reply when there is nothing for him; never repeat a wprojects_post from this turn.';
/** Rhythm quiet turn (`direction-quiet`): `wprojects_post` refuses with `quiet-turn`, and the reply should stay empty. */
export const OWNER_VISIBILITY_QUIET = 'This turn is quiet: wprojects_post is refused and nothing in it is for the owner. Act on the records (route, close, start next work) and end with an empty reply; routine news goes into the next slot summary.';
/** Appended to a rhythm visible turn's line: one owner message per turn. */
export const RHYTHM_ONE_MESSAGE = 'One owner message in this turn: after a wprojects_post, end with an empty reply; a second post is refused.';
export interface OutcomeEnvelope {
    version: 1;
    batchId: string;
    /** Coordinator deliveries only; absent on helper deliveries and on batches frozen before this field existed. */
    ownerVisibility?: string;
    riders?: string[];
    /** Older frozen batches carry full records (and consultation annotations); every field below is in both forms. */
    records: EnvelopeRecord[];
}
export const HELPER_STILL_RUNNING = 'Held behind a helper of this direction for 30 minutes; sent while the helper is still running.';
export function envelopeRecord(r: OutcomeRecord, note?: string): EnvelopeRecord {
    return { outcomeId: r.outcomeId, threadId: r.threadId, kind: r.kind, createdAt: r.createdAt, summary: r.summary,
        ...(r.question ? { question: r.question } : {}), ...(r.next ? { next: r.next } : {}),
        // platform-routing: a question record names its consultation and trusted asking child (the parent replies with them).
        ...(r.kind === 'question' ? { consultationId: r.outcomeId, askingChildId: r.threadId } : {}),
        ...(r.evidence.length ? { evidence: r.evidence } : {}), ...(r.implications.length ? { implications: r.implications } : {}),
        ...(note ? { note } : {}) };
}
/** A frozen batch. Its payload is the serialized envelope; its once-delivery state shares the id. */
export interface OutcomeBatch {
    id: string;
    projectId: string;
    target: string;
    /** Record sources in order; the first live one sends. */
    senders: string[];
    reason: 'helper-result' | 'direction-result';
    records: string[];
    payload: string;
    createdAt: number;
    riderSnapshot?: Record<string, string>;
    /** Coordinator rhythm, chosen at freeze: quiet sends `direction-quiet`; absent (rhythm off or an older batch) sends `reason` as before. */
    attention?: 'visible' | 'quiet';
    /** An urgent batch frozen quiet, and why; its records are listed as held in the next slot. */
    held?: 'attention-ceiling' | 'quiet-hours';
}
const batchSchema = z.object({id:z.string().min(1), projectId:z.string().min(1), target:z.string().min(1),
    senders:z.array(z.string().min(1)).min(1), reason:z.enum(['helper-result','direction-result']), records:z.array(z.string().min(1)).min(1),
    payload:z.string(), createdAt:z.number().finite().nonnegative(), riderSnapshot:z.record(z.string(),z.string()).optional(),
    attention:z.enum(['visible','quiet']).optional(), held:z.enum(['attention-ceiling','quiet-hours']).optional()});

export type OutcomePorts = Pick<ServerAdapter, 'ownerActivity' | 'pendingOwnerPrompts' | 'usesNativeChildNotice' | 'getThread' | 'threadRow' | 'getMetadata' | 'idleSignals' | 'listingPass' | 'outsideListingPass' | 'commitScope' | 'ensureOutcomePolicy' | 'sendOutcomeReminder' | 'deliveryLog'>;
type Riders = (projectId: string, target: string, records: OutcomeRecord[], trace: DeliveryTrace) => Promise<{ lines: string[]; snapshot: Record<string, string> }>;

const WINDOW = 60_000, RETRY = 300_000, MAX_BATCH_BYTES = 28_000;
import { COORDINATOR_CADENCE, type CoordinatorCadence } from './outcome-cadence';
export { COORDINATOR_CADENCE } from './outcome-cadence';
/**
 * How long after filing a coordinator-bound record is due: `c.fast` for a question, a failure, a scope-change and any `next: owner`
 * record; `undefined` for a routine result (it follows age, count and the owner hold) and for progress (it is never due).
 * "Urgent" means a defined value: it ignores the owner hold and the helper hold.
 */
export function dueIn(r: Pick<OutcomeRecord, 'kind' | 'next'>, c: CoordinatorCadence = COORDINATOR_CADENCE): number | undefined {
    return !isProgress(r) && (r.next === 'owner' || r.kind !== 'result') ? c.fast : undefined;
}
/** Progress (`next` self or helper) never makes a send due; with nothing else, `wakeAt` is Infinity. */
export function cadence(records: readonly Pick<OutcomeRecord, 'kind' | 'createdAt' | 'next'>[], now: number, hold?: OwnerActivity, c: CoordinatorCadence = COORDINATOR_CADENCE) {
    const eligible = records.filter(r => !isProgress(r));
    const urgent = eligible.filter(r => dueIn(r, c) !== undefined);
    const routine = eligible.filter(r => dueIn(r, c) === undefined);
    const urgentAt = Math.min(...urgent.map(r => r.createdAt + dueIn(r, c)!));
    const routineAt = routine.length >= c.routineCount ? now : Math.min(...routine.map(r => r.createdAt + c.routineAge));
    const starveAt = Math.min(...eligible.map(r => r.createdAt + c.starvation));
    const quietAt = hold?.lastOwnerTerminalAt == null ? -Infinity : hold.lastOwnerTerminalAt + c.ownerQuiet;
    const held = !!hold && (hold.queuedOwner || hold.runningOwner || quietAt > now);
    const send = urgentAt <= now || starveAt <= now || routineAt <= now && !held;
    const wakeAt = send ? now : Math.min(...[urgentAt, starveAt,
        held ? (hold!.queuedOwner || hold!.runningOwner ? Infinity : Math.max(routineAt, quietAt)) : routineAt].filter(at => at > now));
    return {send, wakeAt};
}
type Commit = (projectId: string, coordinatorId: string, job: () => Promise<void>) => Promise<boolean>;
export interface OutcomeDeliveryOptions {
    groups?: Pick<OperationScheduler, 'group'>;
    /** The injectable cadence source (outcome-cadence.ts); defaults to the frozen daily values. */
    cadence?: CoordinatorCadence;
    /** Host reads naming why an ended work turn is a tracked wait (child, background, wake, owner question, plan), if it is. */
    trackedWait?: (projectId: string, threadId: string) => Promise<string | undefined>;
    /** Coordinator rhythm; absent or a project without the block keeps today's delivery. */
    rhythm?: RhythmPort;
}

/** Runs a KV-only decision under the caller's key; `undefined` when refused. */
export type ThreadCommit = <T>(job: () => Promise<T>) => Promise<T | undefined>;
export class OutcomeDelivery {
    private flushing = new Map<string, Promise<void>>();
    private again = new Set<string>();
    constructor(readonly outcomes: Outcomes, private a: OutcomePorts, private once: OnceDeliveryService, private now: () => number,
        private schedule: (projectId: string, ms: number) => void, private riders: Riders,
        private commit: Commit = async (_project, _coordinator, job) => { await job(); return true; },
        options: OutcomeDeliveryOptions = {}) {
        this.groups = options.groups ?? new OperationScheduler();
        this.c = options.cadence ?? COORDINATOR_CADENCE;
        this.trackedWait = options.trackedWait;
        this.rhythm = options.rhythm;
    }
    private rhythm?: RhythmPort;
    /** The block now; a read error throws after arming a retry, so no batch is prepared or frozen on a guess. */
    private async rhythmOf(projectId: string): Promise<Rhythm | undefined> {
        try { return await this.rhythm?.read(projectId); } catch (error) { this.schedule(projectId, RETRY); throw error; }
    }
    private groups: Pick<OperationScheduler,'group'>;
    private c: CoordinatorCadence;
    private trackedWait?: OutcomeDeliveryOptions['trackedWait'];

    /** Milliseconds until the earliest of these records is due to the coordinator (D4); Infinity when none is urgent. The caller caps it with its own first-timer window. */
    nextDueIn(records: readonly Pick<OutcomeRecord, 'kind' | 'next' | 'createdAt'>[]): number {
        return Math.min(...records.map(r => { const due = dueIn(r, this.c); return due === undefined ? Infinity : Math.max(0, r.createdAt + due - this.now()); }));
    }
    private batchKey(projectId: string, id: string) { return outcomeKey(P.intent, projectId, id); }
    private async batches(projectId: string, diagnostics?: ReaderDiagnostic[]) {
        const keys = await this.outcomes.a.kvList(outcomeKey(P.intent, projectId) + '/');
        return (await readBatches(keys, async key => {
            const batch = await this.outcomes.a.kvGet<OutcomeBatch>(key);
            if (diagnostics) {
                const issue = (code: ReaderDiagnostic['code']) => diagnostics.push({reader:'delivery',code,key});
                if (!batchSchema.safeParse(batch).success) { issue(batch === undefined ? 'missing' : 'malformed'); return undefined; }
                if (batch!.projectId !== projectId || key !== this.batchKey(projectId,batch!.id) || new Set(batch!.records).size !== batch!.records.length) { issue('mismatch'); return undefined; }
                const outcomes = this.outcomes.withDiagnostics(diagnostics);
                const bodies = await readBatches(batch!.records, id => outcomes.readOutcome(projectId,id));
                try {
                    const envelope = JSON.parse(batch!.payload) as OutcomeEnvelope;
                    if (envelope.version !== 1 || envelope.batchId !== batch!.id || !Array.isArray(envelope.records) ||
                        envelope.records.length !== bodies.length || bodies.some((body,i) => !body || envelope.records[i]?.outcomeId !== body.outcomeId ||
                            // Frozen payload must bind every field it carries of the immutable body; annotations are additive.
                            Object.entries(envelopeRecord(body)).some(([field,value]) => canonical((envelope.records[i] as unknown as Record<string,unknown>)[field]) !== canonical(value))) ||
                        bodies.some(body => body && !batch!.senders.includes(body.threadId))) issue('mismatch');
                } catch { issue('malformed'); }
                for (const id of batch!.records) await outcomes.receipt(id);
            }
            return batch;
        })).filter((b): b is OutcomeBatch => b?.projectId === projectId);
    }

    /** Arms the next flush from the pending set and the batches' own backoff. */
    async rearm(projectId: string, coordinatorId: string, blocked: () => Promise<boolean>, helperWork: (id:string) => Promise<boolean>, current: () => Promise<boolean> = async()=>true) {
        // Reuse route/hold selection and cadence without freezing or sending.
        await this.flush(projectId, coordinatorId, blocked, helperWork, 0, current);
    }

    /** One fresh presentation projection per read; it never authorizes a send. */
    async snapshot(projectId: string, diagnostics: ReaderDiagnostic[] = [], parents: ParentReader = id => this.a.getThread(id)) {
        const open = await this.outcomes.withDiagnostics(diagnostics).open(projectId);
        const uncertain = new Set<string>();
        for (const batch of await this.batches(projectId, diagnostics)) {
            const state = await this.once.inspect(projectId, batch.id, diagnostics, {target:batch.target,payload:batch.payload});
            if (state?.diagnostic && state.state !== 'accepted') for (const id of batch.records) uncertain.add(id);
        }
        return projectOutcomeView(open, uncertain, parents, diagnostics);
    }
    async counts(projectId: string, coordinatorId: string) { return (await this.snapshot(projectId)).counts(coordinatorId); }
    async view(threadId: string, projectId: string, deferredParent?: string) { return (await this.snapshot(projectId, undefined, id => threadRow(this.a, id))).view(threadId, deferredParent); }

    /**
     * Where an open record goes now, or why it is obsolete. A coordinator replacement reparents directions to the
     * new coordinator; their open records follow it there instead of going obsolete. Any other move is C3.
     */
    async route(r: OutcomeRecord): Promise<{ target: string } | { obsolete: string } | { held: 'incomplete' | 'unavailable' }> {
        const source = await this.a.getThread(r.threadId);
        if (!source || source.projectId !== r.projectId) return { obsolete: 'source-missing' };
        if (source.archivedAt != null) return { obsolete: 'source-archived' };
        // A resolved source's report is not obsolete: it was filed before the close and the coordinator still needs it (DP5).
        // A question is: its asker is closed, so no reply can reach it.
        if (r.kind === 'question' && (await this.a.getMetadata(source.id)).resolved) return { obsolete: 'source-resolved' };
        if (await this.a.usesNativeChildNotice?.(source.id)) return { obsolete: 'native-child-notice' };
        // Legacy agents can report an owner form again as a parent consultation.
        // Compare full prompts, never the truncated attention preview or mere pending state:
        // a distinct child-to-parent consultation must still be delivered.
        if (r.kind === 'question' && r.question && this.a.pendingOwnerPrompts) {
            const normalize = (text: string) => text.trim().replace(/\s+/gu, ' ');
            const read = await this.a.pendingOwnerPrompts(source.id);
            if(read.coverage!=='complete')this.a.deliveryLog?.(`owner-question-read thread=${source.id} coverage=${read.coverage}`);
            if (read.prompts.some(prompt => normalize(prompt) === normalize(r.question!)))
                return { obsolete: 'native-owner-question' };
            // An unreadable question list retains only this record's custody. Other
            // records can progress while the existing bounded retry re-observes it.
            if(read.coverage==='unavailable')
                return {held:read.coverage};
        }
        let target = r.parentId;
        if (source.parentThreadId !== r.parentId) {
            const old = await this.a.getThread(r.parentId), next = source.parentThreadId;
            const replaced = !!next && (!old || !(await this.a.getMetadata(old.id)).projectChild) && (await this.a.getMetadata(next)).coordinator === true;
            if (!replaced) return { obsolete: 'reparented' };
            target = next;
        }
        const parent = await this.a.getThread(target);
        if (!parent || parent.projectId !== r.projectId) return { obsolete: 'parent-missing' };
        if (parent.archivedAt != null) return { obsolete: 'parent-archived' };
        if ((await this.a.getMetadata(parent.id)).resolved) return { obsolete: 'parent-resolved' };
        return { target };
    }
    /** Renewed right before the send: every record still open, live and under the frozen target. */
    private async sendable(batch: OutcomeBatch) {
        for (const id of batch.records) {
            const record = await this.outcomes.readOutcome(batch.projectId, id);
            if (!record || await this.outcomes.a.kvGet(P.delivery + id)) return false;
            const route = await this.route(record);
            if (!('target' in route) || route.target !== batch.target) return false;
        }
        return true;
    }

    async flush(projectId: string, coordinatorId: string, coordinatorBlocked: () => Promise<boolean>, helperWork: (threadId: string) => Promise<boolean>,maxDeliveries=Infinity,current: () => Promise<boolean> = async () => true) {
        const active = this.flushing.get(projectId);
        if (active) { this.again.add(projectId); return active; }
        // A caller's presentation pass must neither authorize delivery nor
        // outlive the per-target activity snapshot below.
        const run=()=>this.flushTargets(projectId,coordinatorId,coordinatorBlocked,helperWork,maxDeliveries,current);
        const work = Promise.resolve().then(() => this.a.outsideListingPass ? this.a.outsideListingPass(run) : run());
        this.flushing.set(projectId,work);
        try { await work; } finally {
            this.flushing.delete(projectId);
            if (this.again.delete(projectId)) this.schedule(projectId,0);
        }
    }
    private async flushTargets(projectId: string, coordinatorId: string, coordinatorBlocked: () => Promise<boolean>, helperWork: (threadId: string) => Promise<boolean>,maxDeliveries:number,current: () => Promise<boolean>) {
        let dispatched=0;
        const began={at:Date.now(),mono:performance.now()},trace={projectId,target:coordinatorId,flushId:randomUUID(),log:this.a.deliveryLog};
        let end:ReturnType<typeof deliverySpan>|undefined,status:'ok'|'error'='error';
        try {
        const revisions = this.outcomes.pendingSnapshot(projectId);
        // Broad scans, body reads and routes are preparation. Commits never re-read
        // the host: they accept a planned route only while the fence captured
        // before it is unchanged for the source, its parent and the target.
        const snapshot = authorityFence(this.a).snapshot(projectId);
        const routeCurrent = (record: OutcomeRecord, route: Awaited<ReturnType<OutcomeDelivery['route']>> | undefined) =>
            !!route && snapshot([record.threadId, record.parentId, ...('target' in route ? [route.target] : [])])();
        const keys = await this.outcomes.pendingKeys(projectId);
        const open = await this.outcomes.open(projectId, false, keys);
        const batches = await this.batches(projectId);
        const routes = new Map(await readBatches(open, async ({record}) => [record.outcomeId, await this.route(record)] as const));
        const held = new Set([...routes].filter(([,route])=>'held' in route).map(([id])=>id));
        if(held.size)this.schedule(projectId,RETRY);
        const fresh = current;
        const unit = async (job: () => Promise<void>) => {
            let applied=false;
            const admitted=await this.commit(projectId,coordinatorId,async () => {
                if (!await fresh()) { this.schedule(projectId,0); return; }
                applied=true;await job();
            });
            return admitted&&applied;
        };
        // Send-bearing units use a draining group. The finalizer is the ungated
        // settlement port: never route it through commit/deliveryCurrent.
        const sendUnit = async (batch:OutcomeBatch,claim:()=>Promise<boolean>,eligible:()=>Promise<boolean>,newBatch=false) => {
            let applied=false;
            await this.groups.group({label:'delivery-unit',priority:'maintenance',
                claim:{keys:[`project:${projectId}`],run:()=>this.owned(async()=>{
                    const fence=authorityFence(this.a).capture(projectId,[batch.target,...batch.senders]);
                    if(!await fresh()){this.schedule(projectId,0);return;}
                    applied=true;
                    if(!await claim())return;
                    if(!fence()){
                        if(newBatch){await this.outcomes.a.kvDelete(this.batchKey(projectId,batch.id));await this.refund(batch);}
                        this.schedule(projectId,0);return;
                    }
                    dispatched++;return {fence};
                })},
                effect:({fence})=>this.dispatch(batch,fresh,eligible,fence),
                finalize:{keys:[`project:${projectId}`],run:(_claim,result)=>this.owned(async()=>{
                    if(result.status==='fulfilled')await this.settle(batch,undelivered,result.value);
                    else this.schedule(projectId,RETRY); // Unknown: retain intent for the once probe.
                })},
            });
            return applied;
        };
        if (!await fresh()) { this.schedule(projectId,0); return; }
        const inBatch = new Set(batches.flatMap(b => b.records));
        // Records not yet accepted by their parent; a direction with one below it holds T2.
        const undelivered = new Map(open.filter(o => !o.receipt).map(o => [o.record.outcomeId, o.record]));
        // Progress stays on the board until the same thread's next record supersedes it; it never sends alone.
        const newest = new Map<string, OutcomeRecord>();
        for (const {record} of open) {
            const n = newest.get(record.threadId);
            if (!n || record.createdAt > n.createdAt || record.createdAt === n.createdAt && record.outcomeId > n.outcomeId) newest.set(record.threadId, record);
        }
        const groups = new Map<string, OutcomeRecord[]>();
        for (const key of keys) {
            if (!await unit(async () => {
                // One fresh marker repair/route decision per owner; no backlog loop owns the project.
                for (const {record,receipt} of await this.outcomes.open(projectId,true,[key])) {
                    if (inBatch.has(record.outcomeId) || receipt && receipt.state !== 'delivery-failed') continue;
                    const route = routes.get(record.outcomeId);
                    if (route && 'held' in route) continue;
                    // A failed send stays failed and visible for the same target; a coordinator replacement is a new target, so the record is reported there.
                    if (receipt && route && (!('target' in route) || route.target === (receipt.target ?? record.parentId))) continue;
                    if (!route || !routeCurrent(record, route)) { this.schedule(projectId,0); continue; }
                    if (receipt) { await this.outcomes.reopen(record); undelivered.set(record.outcomeId,record); }
                    if ('obsolete' in route) {
                        await this.outcomes.settle(record,{state:'terminal-obsolete',reason:route.obsolete,at:this.now()});
                        undelivered.delete(record.outcomeId);
                    } else if (route.target === coordinatorId && isProgress(record) && newest.get(record.threadId)?.outcomeId !== record.outcomeId) {
                        await this.outcomes.settle(record,{state:'terminal-obsolete',reason:'superseded',at:this.now()});
                        undelivered.delete(record.outcomeId);
                    } else groups.set(route.target,[...groups.get(route.target) ?? [],record]);
                }
            })) return;
        }
        const targets = [...new Set([...groups.keys(), ...batches.map(b => b.target)])].sort((x, y) => Number(x === coordinatorId) - Number(y === coordinatorId));
        for (const target of targets) {
            const toCoordinator = target === coordinatorId;
            // A frozen payload cannot be split: retain that batch intact without
            // blocking independent batches or newly routed records for its target.
            const targetBatches = batches.filter(b => b.target === target && !b.records.some(id=>held.has(id))), records = groups.get(target) ?? [];
            if(!targetBatches.length&&!records.length)continue;
            // Nothing can be sent before the window. Do not scan native activity
            // on every journal notification while the entire target is immature.
            const due = toCoordinator ? cadence(records, this.now(), undefined, this.c).wakeAt : Math.min(...records.map(r => r.createdAt + WINDOW));
            // Only progress left: nothing is due until another record arrives (its insert arms the flush).
            if (!targetBatches.length && due > this.now()) { if (Number.isFinite(due)) this.schedule(projectId, due - this.now()); continue; }
            end??=deliverySpan('flush',trace,began);
            // One native activity snapshot for this target, shared with every
            // helper hold. End it before any send; T1 can change the next target's activity.
            const select = async (candidates: OutcomeRecord[], candidateBatches: OutcomeBatch[]) => {
                const holds = new Map<string,boolean>(), bounded = new Set<string>();
                const held = async (direction:string) => {
                    if (!holds.has(direction)) holds.set(direction,[...undelivered.values()].some(r=>r.parentId===direction) || await deliveryStep('helper-holds',{...trace,target:direction},()=>helperWork(direction)));
                    return holds.get(direction)!;
                };
                // Pending helper delivery holds only a routine result (not a `next: owner` one), and that for at most `helperHold`; urgent kinds pass.
                const heldRecord = async (r: OutcomeRecord) => {
                    if (dueIn(r, this.c) !== undefined || !await held(r.threadId)) return false;
                    if (r.createdAt + this.c.helperHold > this.now()) return true;
                    bounded.add(r.outcomeId); return false;
                };
                if (await deliveryStep('target-holds',{...trace,target},async()=>toCoordinator && await coordinatorBlocked() || (await this.a.idleSignals(target)).pending)) { this.schedule(projectId, WINDOW); return null; }
                const ready: OutcomeBatch[] = [], fresh: OutcomeRecord[] = [];
                for (const batch of candidateBatches) {
                    if (toCoordinator && await this.anyHeld(batch, heldRecord)) this.schedule(projectId, WINDOW);
                    else ready.push(batch);
                }
                for (const r of candidates) {
                    if (toCoordinator && await heldRecord(r)) this.schedule(projectId, WINDOW);
                    else fresh.push(r);
                }
                return {ready,fresh,bounded};
            };
            const selection = (records: OutcomeRecord[], batches: OutcomeBatch[]) => {
                const read = () => this.a.listingPass ? this.a.listingPass(()=>select(records,batches)) : select(records,batches);
                return this.a.outsideListingPass ? this.a.outsideListingPass(read) : read();
            };
            // The native target send-order wait can outlive the commit selection.
            // Renew only this batch's holds in a fresh pass inside beforeSend too.
            const directionCurrent = (id: string) => !toCoordinator ||
                (revisions.get(id) ?? 0) === this.outcomes.pendingRevision(projectId,id);
            const dependenciesCurrent = (batch: OutcomeBatch) => batch.senders.every(directionCurrent);
            const eligible = async (batch: OutcomeBatch) => {
                // A newly inserted helper only fences its own direction's T2.
                // Unrelated insertions must not cancel safe T1 or T2 progress.
                if (!dependenciesCurrent(batch)) { this.schedule(projectId,0); return false; }
                return !!(await selection([],[batch]))?.ready.length && dependenciesCurrent(batch);
            };
            const selected = await selection(records,targetBatches);
            if (!selected) continue;
            for (const batch of selected.ready){
                const next=(await this.once.inspect(projectId,batch.id))?.nextAt??0;
                if(next>this.now()){this.schedule(projectId,next-this.now());continue;}
                if(dispatched>=maxDeliveries){this.schedule(projectId,0);status='ok';return;}
                if (!await sendUnit(batch,async () => {
                    const live=await this.outcomes.a.kvGet<OutcomeBatch>(this.batchKey(projectId,batch.id));
                    if (canonical(live)!==canonical(batch)) { this.schedule(projectId,0); return false; }
                    if (!dependenciesCurrent(batch)) { this.schedule(projectId,0); return false; }
                    return true;
                },()=>eligible(batch))) return;
            }
            if (!selected.fresh.length) continue;
            const activity = async () => {
                // Urgent-triggered sends ignore owner activity entirely.
                if (selected.fresh.some(r=>{const due=dueIn(r,this.c);return due!==undefined&&r.createdAt+due<=this.now();})) return undefined;
                try { return await this.a.ownerActivity?.(target); } catch { return undefined; }
            };
            // Due progress records ride along with the records that made the send due.
            const decision = toCoordinator ? cadence(selected.fresh, this.now(), await activity(), this.c) : undefined;
            if (decision && !decision.send) {
                if (Number.isFinite(decision.wakeAt)) this.schedule(projectId, decision.wakeAt - this.now());
                continue;
            }
            const preparedChunks = chunks(selected.fresh);
            for (const chunk of preparedChunks) {
                const due = Math.max(...chunk.map(r => r.createdAt + WINDOW));
                if (!toCoordinator && due > this.now()) { this.schedule(projectId, due - this.now()); continue; }
                if(dispatched>=maxDeliveries){this.schedule(projectId,0);status='ok';return;}
                // Riders may read the whole presentation model; prepare them outside ownership.
                const prepared = await this.prepareBatch(projectId,target,chunk,toCoordinator,selected.bounded);
                // Fresh facts immediately before freeze preparation, outside KV ownership.
                if (toCoordinator) {
                    const liveDecision = cadence(selected.fresh, this.now(), await activity(), this.c);
                    if (!liveDecision.send) {
                        if (Number.isFinite(liveDecision.wakeAt)) this.schedule(projectId, liveDecision.wakeAt - this.now());
                        continue;
                    }
                }
                if (!await sendUnit(prepared,async () => {
                    if (!dependenciesCurrent(prepared)) {
                        // Retain progress for independent directions in this not-yet-frozen chunk.
                        // Each re-preparation strictly shrinks it (at most eight records).
                        const unaffected = chunk.filter(record => directionCurrent(record.threadId));
                        if (unaffected.length) preparedChunks.push(unaffected);
                        this.schedule(projectId,0); return false;
                    }
                    for (const record of chunk) {
                        const live=await this.outcomes.readOutcome(projectId,record.outcomeId);
                        if (canonical(live)!==canonical(record) || await this.outcomes.receipt(record.outcomeId) ||
                            !await this.outcomes.a.kvGet(this.outcomes.pendingKey(projectId,record.outcomeId)) ||
                            canonical(routes.get(record.outcomeId))!==canonical({target}) || !routeCurrent(record, {target})) { this.schedule(projectId,0); return false; }
                    }
                    // A visible batch takes its unit at the freeze; a lost race for the last unit re-prepares it.
                    if (!await this.admit(prepared)) { this.schedule(projectId,0); return false; }
                    // Freeze is reversible; Once-ready checks holds before any native send.
                    await deliveryStep('freeze',{projectId,target,batchId:prepared.id,log:this.a.deliveryLog},()=>this.outcomes.a.kvSet(this.batchKey(projectId,prepared.id),prepared));
                    return true;
                },()=>eligible(prepared),true)) return;
            }
        }
        status='ok';
        } finally { end?.(status); }
    }
    private async anyHeld(batch: OutcomeBatch, held: (record: OutcomeRecord) => Promise<boolean>) {
        for (const id of batch.records) {
            const record = await this.outcomes.record(id);
            if (record && await held(record)) return true;
        }
        return false;
    }

    private async prepareBatch(projectId: string, target: string, records: OutcomeRecord[], toCoordinator: boolean, bounded: ReadonlySet<string> = new Set()): Promise<OutcomeBatch> {
        const id = randomUUID();
        const envelope: OutcomeEnvelope = { version: 1, batchId: id, records: records.map(r => envelopeRecord(r, bounded.has(r.outcomeId) ? HELPER_STILL_RUNNING : undefined)) };
        let riderSnapshot: Record<string, string> | undefined, choice: Pick<OutcomeBatch, 'attention' | 'held'> | undefined;
        const reason = (await this.a.getMetadata(target)).projectChild ? 'helper-result' : 'direction-result';
        if (toCoordinator) {
            // Frozen with the batch: who sees the turn, and the rhythm's choice for a `direction-result`.
            envelope.ownerVisibility = OWNER_VISIBILITY;
            choice = reason === 'direction-result' ? await this.attention(projectId, records) : undefined;
            if (choice) envelope.ownerVisibility = choice.attention === 'quiet' ? OWNER_VISIBILITY_QUIET : `${envelope.ownerVisibility} ${RHYTHM_ONE_MESSAGE}`;
            const trace={projectId,target,batchId:id,log:this.a.deliveryLog};
            const rider = await deliveryStep('riders',trace,()=>this.riders(projectId, target, records, trace));
            envelope.riders = rider.lines;
            riderSnapshot = rider.snapshot;
        }
        const batch: OutcomeBatch = {
            id, projectId, target, senders: [...new Set(records.map(r => r.threadId))], reason,
            records: records.map(r => r.outcomeId), payload: JSON.stringify(envelope), createdAt: this.now(), ...(riderSnapshot ? { riderSnapshot } : {}), ...choice,
        };
        return batch;
    }

    /** Rhythm on: visible only for an urgent record outside quiet hours and below the ceiling (read now; the unit is taken at freeze). */
    private async attention(projectId: string, records: readonly OutcomeRecord[]): Promise<Pick<OutcomeBatch, 'attention' | 'held'> | undefined> {
        const rhythm = await this.rhythmOf(projectId);
        if (!rhythm) return undefined;
        if (!records.some(r => dueIn(r, this.c) !== undefined)) return { attention: 'quiet' };
        if (inQuietHours(rhythm, this.now())) return { attention: 'quiet', held: 'quiet-hours' };
        if (await this.rhythm!.store.used(projectId, rhythm) >= rhythm.urgentCeiling) return { attention: 'quiet', held: 'attention-ceiling' };
        return { attention: 'visible' };
    }
    private async admit(batch: OutcomeBatch) {
        if (batch.attention !== 'visible') return true;
        const rhythm = await this.rhythmOf(batch.projectId);
        // Rhythm turned off since preparation: the frozen choice stands and counts nothing.
        return !rhythm || await this.rhythm!.store.admit(batch.projectId, rhythm, `batch/${batch.id}`);
    }
    private async refund(batch: OutcomeBatch) {
        if (batch.attention !== 'visible') return;
        // Unreadable block: the unit stays counted, which only lowers what is left today.
        try { const rhythm = await this.rhythmOf(batch.projectId); if (rhythm) await this.rhythm!.store.refund(batch.projectId, rhythm, `batch/${batch.id}`); }
        catch { this.a.deliveryLog?.(`rhythm-refund-skipped batch=${batch.id}`); }
    }
    private owned<T>(job:()=>Promise<T>):Promise<T>{
        return this.a.commitScope?this.a.commitScope(job):this.a.outsideListingPass?this.a.outsideListingPass(job):job();
    }
    private async dispatch(batch: OutcomeBatch, current: () => Promise<boolean>, eligible: () => Promise<boolean>,fence:()=>boolean) {
        return deliveryStep('dispatch',{projectId:batch.projectId,target:batch.target,batchId:batch.id,log:this.a.deliveryLog},()=>this.once.deliver({
            key: batch.id, projectId: batch.projectId, targetThreadId: batch.target, payload: batch.payload, channel: 'service',
            senderThreadIds: batch.senders, reason: batch.attention === 'quiet' ? QUIET_REASON : batch.reason, fence, ready: async () => await current() && await this.sendable(batch) && await eligible() && await current(),
        }));
    }
    private async settle(batch:OutcomeBatch,undelivered:Map<string,OutcomeRecord>,result:OnceDeliveryResult){
        if (result === 'deferred') { this.schedule(batch.projectId, RETRY); return; }
        // A crash after a withdrawal leaves only the terminal state to say so.
        const state = await this.once.inspect(batch.projectId, batch.id);
        const withdrawn=result==='failed'&&state?.diagnostic===WITHDRAWN;
        for (const id of batch.records) {
            const record = await this.outcomes.readOutcome(batch.projectId, id);
            if (!record) continue;
            if (result === 'accepted') {
                if (!await this.outcomes.a.kvGet(P.delivery + id)) await this.outcomes.settle(record, { state: 'accepted', at: this.now(), batchId: batch.id, ...(state?.queuedId ? { queuedId: state.queuedId } : {}) });
                await this.noteRoutine(record);
                // The resolve already closed this thread's results; a report accepted after it is closed on delivery.
                if (record.kind !== 'question' && (await this.a.getMetadata(record.threadId)).resolved) await this.outcomes.decide(id, 'closed', 'plugin');
                undelivered.delete(id);
            } else if (!withdrawn && !await this.outcomes.a.kvGet(P.delivery + id)) {
                await this.outcomes.settle(record, { state: 'delivery-failed', reason: state?.diagnostic === UNPROVEN ? 'acceptance-unproven' : 'transport-exhausted', at: this.now(), batchId: batch.id, target: batch.target });
                undelivered.delete(id);
            }
        }
        if (result === 'accepted' && batch.attention && this.rhythm) {
            const items: SlotItem[] = [];
            for (const id of batch.records) {
                const r = await this.outcomes.readOutcome(batch.projectId, id);
                if (r && !isProgress(r)) items.push({ outcomeId: r.outcomeId, threadId: r.threadId, kind: r.kind, summary: r.summary, at: this.now(),
                    attention: batch.attention === 'visible' ? 'visible' : batch.held && dueIn(r, this.c) !== undefined ? 'held' : 'quiet' });
            }
            try { await this.rhythm.store.note(batch.projectId, items); } catch { this.a.deliveryLog?.(`rhythm-note-failed batch=${batch.id}`); }
        }
        if (result === 'accepted' && batch.riderSnapshot) {
            const key = outcomeKey(P.pointer, 'riders', batch.target), old = await this.outcomes.a.kvGet<{ at?: number }>(key);
            if ((old?.at ?? -1) <= batch.createdAt) await this.outcomes.a.kvSet(key, { at: batch.createdAt, snapshot: batch.riderSnapshot });
        }
        // A withdrawn batch was never sent: its live records return to the pool.
        await this.outcomes.a.kvDelete(this.batchKey(batch.projectId, batch.id));
        // Its unit returns too, like a fenced new batch: the next freeze of these records counts once.
        if (withdrawn) { await this.refund(batch); this.schedule(batch.projectId, 0); }
    }
    /** The routine-work epoch LOOP_CAP counts against; scope changes and questions never set it. */
    private async noteRoutine(record: OutcomeRecord) {
        if (record.kind !== 'result' && record.kind !== 'failure') return;
        const key = outcomeKey(P.pointer, 'routine', record.threadId), epoch = await this.outcomes.a.kvGet<{ outcomeId: string; at: number }>(key);
        if (!epoch || epoch.at < record.createdAt || epoch.at === record.createdAt && epoch.outcomeId < record.outcomeId) await this.outcomes.a.kvSet(key, { outcomeId: record.outcomeId, at: record.createdAt });
    }

    /** Activation adoption of an existing child, once: native parent notifications off, then the reminder watermark. */
    /** The policy write and the watermark read are unkeyed; only the first-wins marker runs in `commit`. */
    async seed(threadId: string, guard: () => void = () => {}, commit: ThreadCommit = job => job()) {
        const key = outcomeKey(P.migration, 'cutover', threadId);
        if (await this.outcomes.a.kvGet(key)) return;
        guard();
        try { if (!await this.a.ensureOutcomePolicy(threadId)) return; } catch { return; }
        const host = await this.outcomes.a.outcomeHost(threadId);
        await commit(async () => {
            if (await this.outcomes.a.kvGet(key)) return;
            guard();
            await this.outcomes.a.kvSet(key, { seq: host.seq, runningTurn: host.latestWork?.running ? host.latestWork.id : null });
        });
    }
    /** At most one hidden self-reminder per ended work turn without an outcome or pause. */
    /** Prepare (host reads) → commit (KV decision and intent) → effect (one
     * reminder send) → finalize (KV settlement). `commit` owns the thread key;
     * the default runs inline for a caller that is already inside its commit.
     * `fence` is the authority snapshot captured before the reads (default: the
     * guard). `commit` compares it at the intent; the adapter compares it again
     * right before the SDK call, so a resolve or disable after the intent refuses the send.
     * `settle` replaces only this attempt's own intent and never compares the
     * fence: a refused send must still settle `failed`. `native` is the
     * caller's prepared notice-policy read, if it already made one. */
    async observe(projectId: string, threadId: string, last?: string | null, guard: () => void = () => {}, commit: ThreadCommit = job => job(), fence: Fence = () => { try { guard(); return true; } catch { return false; } }, settleCommit: ThreadCommit = commit, native?: boolean) {
        if (native ?? await this.a.usesNativeChildNotice?.(threadId)) return;
        const host = await this.outcomes.a.outcomeHost(threadId), work = host.latestWork;
        if (!work || work.running || !['work', 'owner'].includes(work.kind)) return;
        const lastText = last?.trim() ? (last.length > 1800 ? last.slice(0, 1793) + '… [cut]' : last) : undefined;
        const key = this.outcomes.reminderKey(threadId, work.id);
        // Preparation: a tracked wait ends in a turn or notice of its own, which observes this turn again.
        const wait = this.trackedWait && !await this.outcomes.a.kvGet<Reminder>(key) && !(await this.outcomes.latestWorkOutcome(projectId, threadId, host)).outcome
            ? await this.trackedWait(projectId, threadId) : undefined;
        if (wait) this.a.deliveryLog?.(`reminder-held thread=${threadId} wait=${wait}`);
        const decided = await commit(async (): Promise<{ send?: Reminder; fallback?: Reminder } | undefined> => {
            const cutover = await this.outcomes.a.kvGet<{ seq: number; runningTurn: string | null }>(outcomeKey(P.migration, 'cutover', threadId));
            if (cutover && work.seq <= cutover.seq && cutover.runningTurn !== work.id) return;
            const old = await this.outcomes.a.kvGet<Reminder>(key);
            if ((await this.outcomes.latestWorkOutcome(projectId, threadId, host)).outcome) {
                if (old && old.state !== 'reported') { guard(); await this.outcomes.saveReminder(projectId, { ...old, state: 'reported' }); }
                return;
            }
            if (old) {
                let reminder = old;
                if (!reminder.lastText && reminder.state !== 'reported' && reminder.state !== 'paused' && lastText) {
                    guard(); await this.outcomes.saveReminder(projectId, reminder = { ...reminder, lastText });
                }
                if (reminderEnded(host, work.id) && old.state !== 'paused' && old.state !== 'reported') {
                    guard(); await this.outcomes.saveReminder(projectId, reminder = { ...reminder, state: 'ignored' });
                }
                return reminder.state === 'ignored' ? { fallback: reminder } : undefined;
            }
            if (wait || await this.reportedLater(projectId, threadId, host, work)) return;
            // One intent means at most one attempt, even under crash or transport ambiguity.
            const reminder: Reminder = { ...(lastText ? { lastText } : {}), threadId, turnId: work.id, endedAt: work.endedAt ?? this.now(), state: 'uncertain', intentId: 'reminder/' + work.id };
            guard(); // Intent and dispatch are one started attempt; settlement below is unconditional.
            await this.outcomes.saveReminder(projectId, reminder);
            return { send: reminder };
        });
        if (decided?.fallback) return this.fallback(projectId, decided.fallback, guard, commit);
        const reminder = decided?.send;if (!reminder) return;
        // Settlement replaces only this attempt's own intent.
        const settle = (state: Reminder['state']) => settleCommit(async () => {
            const current = await this.outcomes.a.kvGet<Reminder>(key);
            if (current && current.intentId === reminder.intentId && current.state === 'uncertain') await this.outcomes.saveReminder(projectId, { ...reminder, state });
        });
        // A hidden input would resume a native error; recovery belongs to the owner/retry path.
        if ((await this.a.getThread(threadId))?.status === 'error') { await settle('failed'); return; }
        try {
            await this.a.sendOutcomeReminder(threadId, work.id, fence);
            await settle('accepted');
        } catch (error) {
            // A fenced refusal provably sent nothing; any other failure stays uncertain.
            if ((error as { code?: unknown } | null)?.code === 'fenced') await settle('failed');
        }
    }
    /** A held reminder: a later turn of the same episode (wake, helper result, provider turn) may have reported or paused. */
    private async reportedLater(projectId: string, threadId: string, host: OutcomeHostState, work: HostOutcomeTurn) {
        for (const turn of host.turns ?? []) {
            if (turn.seq <= work.seq || turn.id === work.id || turn.kind === 'reminder') continue;
            const logical = turn.logicalTurn ?? turn.id;
            if ((await this.outcomes.turnRecords(projectId, threadId, logical)).length) return true;
            if ((await this.outcomes.a.kvGet<Reminder>(this.outcomes.reminderKey(threadId, logical)))?.state === 'paused') return true;
        }
        return false;
    }
    /** An ignored reminder can report only its captured work text, through the ordinary outbox. */
    private async fallback(projectId: string, reminder: Reminder, guard: () => void, commit: ThreadCommit) {
        if (reminder.state !== 'ignored' || !reminder.lastText) return;
        const thread = await this.a.getThread(reminder.threadId);
        if (!thread || thread.projectId !== projectId || thread.archivedAt != null || thread.status === 'error' ||
            !thread.parentThreadId || (await this.a.getMetadata(thread.id)).resolved) return;
        const signals = await this.a.idleSignals(thread.id);
        if (signals.pending || signals.queuedWork !== 'none' || signals.backgroundRunning) return;
        const host = await this.outcomes.a.outcomeHost(thread.id);
        if (host.active?.running || !reminderEnded(host, reminder.turnId)) return;
        const parentId = thread.parentThreadId;
        await commit(async () => {
            // Explicit reports and pauses may arrive while the idle facts are being read.
            const state = await this.outcomes.latestWorkOutcome(projectId, thread.id, host);
            if (state.latestWorkTurn !== reminder.turnId || state.running || state.outcome || state.reminder?.state !== 'ignored') return;
            const text = "Automatic report from the thread's last message (unverified, not a checked result, may not be this turn's output): " + reminder.lastText;
            await this.outcomes.insert({ version: 1, projectId, threadId: thread.id, parentId,
                turnId: reminder.turnId, outcomeId: outcomeKey(P.record, projectId, thread.id, reminder.turnId, 'final-message'),
                kind: 'result', summary: text,
                evidence: [], implications: [], createdAt: this.now() }, guard);
            await this.outcomes.saveReminder(projectId, { ...reminder, state: 'reported' });
        });
    }

}

/** The reminder turn for this work ended. A later hidden turn (helper result, wake) may already be `latest`; the bounded turn list still names it. */
function reminderEnded(host: { latest?: HostOutcomeTurn; turns?: HostOutcomeTurn[] }, workTurn: string) {
    return [host.latest, ...host.turns ?? []].some(t => t?.kind === 'reminder' && t.logicalTurn === workTurn && !t.running);
}
function chunks(records: OutcomeRecord[]) {
    const out: OutcomeRecord[][] = [];
    for (const r of records) {
        const last = out[out.length - 1];
        if (last && last.length < 8 && Buffer.byteLength(JSON.stringify([...last, r])) <= MAX_BATCH_BYTES) last.push(r);
        else out.push([r]);
    }
    return out;
}
