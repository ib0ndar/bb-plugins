import {taskActivity} from '../task-activity';
import { randomUUID } from 'node:crypto';
import { KV_KEYS, RUNNING_CHILD_STATUSES, type ProjectConfig, type ProjectCounters, type ServerAdapter, type SpawnArgs, type ToolContext, type ThreadMetadata, type RefusalCode, type ToolResult } from '../types';
import type { ProfileChoice, ProfilesView } from '../profiles-types';
import { BrainStore, BrainValidationError } from './brain';
import { OperationScheduler } from './operation-scheduler';
import { authorityFence, whileLive, type Fence } from './authority-fence';
import { toolStage, waitForToolLock } from './tool-deadline';
import { effortReceipt } from './provider-checks';
import { choices, resolveChoice, selectionReasonKind, UnavailableProfileError, CapacityError, TransientProfileError } from './profiles-choice';
import { usableIds } from './profiles';
import { DEFAULT_SPAWNS_PER_WINDOW, nextWindowSlot } from './rate-window';
import { spawnFailureMessage } from './spawn-error';
import type { SpawnResult } from './direction-queue';
type Input = SpawnArgs & {
    direction?: string;
};
type Host = Awaited<ReturnType<NonNullable<ServerAdapter['prepareHostWrite']>>>;
type Fact = {
    id: string;
    providerId: string;
    metadata: ThreadMetadata;
    taskId?: string;
};
type Lease = {
    project: string;
    startSeq: number;
    ids: Set<string>;
    running: Fact[];
    tasks: Set<string>;
};
type Reservation = {
    project: string;
    taskId: string;
    state: 'pending' | 'unknown' | 'known';
    attemptIds: Set<string>;
    profiles: Set<string>;
    providers: Set<string>;
    childId?: string;
    settledSeq?: number;
};
type Claim = {
    config: ProjectConfig;
    profiles: ProfilesView;
    a: Input;
    ctx: ToolContext;
    record: Reservation;
    candidates: ProfileChoice[];
    spawnsUsed: number;
    timestamp: number;
    fence: Fence;
    created: boolean;
    rateReserved: boolean;
    transientFailure: boolean;
    unknown?: boolean;
    choice?: ProfileChoice;
    createdBy?: 'owner';
    queueMetadata?: ThreadMetadata['directionQueue'];
};
interface Deps {
    adapter: ServerAdapter;
    brain: BrainStore;
    scheduler: OperationScheduler;
    now: () => number;
    logError: (e: unknown) => void;
    windowCounters: (c: ProjectConfig) => Promise<ProjectCounters>;
    counters: (p: string) => Promise<ProjectCounters>;
    directionTarget: (c: ToolContext, id: string) => Promise<void>;
    refuse: (code: RefusalCode, message: string) => never;
    typedFailure: (e: unknown) => (ToolResult<object> & Record<string, unknown>) | undefined;
}
/** All entries share one registry. Leases protect only capacity observations;
 * authority still comes from the claim and the adapter's synchronous fence. */
export class SpawnTool {
    private seq = 0;
    private leases = new Set<Lease>();
    private records = new Set<Reservation>();
    constructor(private d: Deps) { }
    private fresh<T>(run: () => Promise<T>): Promise<T> { const a = this.d.adapter; return a.commitScope ? a.commitScope(run) : a.outsideListingPass ? a.outsideListingPass(run) : run(); }
    private gc() {
        for (const k of this.records)
            if (k.state === 'known' && ![...this.leases].some(l => l.project === k.project && l.startSeq < k.settledSeq!))
                this.records.delete(k);
    }
    private close(l: Lease) { this.leases.delete(l); this.gc(); }
    private async inventory(config: ProjectConfig, ctx: ToolContext, visit: (lease: Lease) => Promise<SpawnResult>): Promise<SpawnResult> {
        return this.fresh(async () => {
            ctx.signal?.throwIfAborted();
            const l: Lease = { project: ctx.projectId, startSeq: ++this.seq, ids: new Set(), running: [], tasks:new Set() };
            this.leases.add(l);
            const close = () => this.close(l);
            ctx.signal?.addEventListener('abort', close, { once: true });
            try {
                await toolStage('spawn.capacity', async () => {
                    const rows = await toolStage('spawn.capacity.listing', () => this.d.adapter.listChildFacts?.(config.coordinatorThreadId!) ?? this.d.adapter.listChildren(config.coordinatorThreadId!));
                    ctx.signal?.throwIfAborted();
                    l.ids = new Set(rows.map(r => r.id));
                    const running = rows.filter(r => RUNNING_CHILD_STATUSES.includes(r.status));
                    const byId=new Map(rows.map(r=>[r.id,r]));
                    const needed=new Set<string>();
                    for(const row of running){let current:typeof row|undefined=row;const seen=new Set<string>();while(current&&!seen.has(current.id)){seen.add(current.id);needed.add(current.id);current=current.parentThreadId?byId.get(current.parentThreadId):undefined;}}
                    const metadata = await toolStage('spawn.capacity.metadataBatch', async () => this.d.adapter.metadataBatch([...needed]));
                    if([...needed].some(id=>metadata[id]===null))throw Error('Invalid capacity metadata');
                    ctx.signal?.throwIfAborted();
                    const activity=taskActivity(config.coordinatorThreadId!,rows.map(r=>({...r,parentId:r.parentThreadId})),Object.fromEntries(Object.entries(metadata).map(([id,m])=>[id,m?.resolved===true])));
                    l.tasks=new Set(activity.filter(t=>t.occupied).map(t=>t.thread.id));
                    const taskOf=new Map(activity.flatMap(t=>t.live.map(m=>[m.id,t.thread.id] as const)));
                    l.running = running.map(r => {
                        if (metadata[r.id] === null)
                            throw Error('Invalid running child metadata');
                        return { id: r.id, providerId: r.providerId, metadata: metadata[r.id] ?? {}, taskId:taskOf.get(r.id) };
                    });
                });
                return await visit(l);
            }
            finally {
                ctx.signal?.removeEventListener('abort', close);
                close();
            }
        });
    }
    /** One count definition for project, profile and provider, including correlated
     * in-effect rows. Union each record with its row, never add both separately. */
    private countOccupancy(l: Lease) {
        const profiles = new Map<string, number>(), providers = new Map<string, number>();
        const tasks=new Set(l.tasks);
        const add = (ps: Set<string>, vs: Set<string>) => {
            for (const p of ps)
                profiles.set(p, (profiles.get(p) ?? 0) + 1);
            for (const v of vs)
                providers.set(v, (providers.get(v) ?? 0) + 1);
        };
        const represented = new Set<Reservation>();
        for (const row of l.running) {
            const r = [...this.records].find(r => r.project === l.project && (r.childId === row.id || !!row.metadata.spawnAttemptId && r.attemptIds.has(row.metadata.spawnAttemptId)));
            const ps = new Set<string>(row.metadata.profileId ? [row.metadata.profileId] : []), vs = new Set([row.metadata.providerId ?? row.providerId]);
            if (r) {
                represented.add(r);
                r.childId = row.id;
                if(row.taskId)r.taskId=row.taskId;
                if (r.state === 'unknown') {
                    r.state = 'known';
                    r.settledSeq = ++this.seq;
                    r.profiles = new Set(ps);
                    r.providers = new Set(vs);
                }
                if (r.state === 'pending') {
                    for (const p of r.profiles)
                        ps.add(p);
                    for (const v of r.providers)
                        vs.add(v);
                }
            }
            add(ps, vs);
        }
        for (const r of this.records)
            if (r.project === l.project && !represented.has(r) && (r.state !== 'known' || r.settledSeq! > l.startSeq && !l.ids.has(r.childId!)))
                {tasks.add(r.taskId);add(r.profiles, r.providers);}
        return { project:tasks.size, tasks, profiles, providers };
    }
    private async claim(config: ProjectConfig, profiles: ProfilesView, a: Input, ctx: ToolContext, l: Lease, fence: Fence, createdBy?: 'owner', queueMetadata?: ThreadMetadata['directionQueue']): Promise<Claim> {
        const coordinatorId = config.coordinatorThreadId!;
        const fromDirection = ctx.threadId !== coordinatorId;
        if (config.paused)
            return this.d.refuse("paused", "Spawning is paused");
        if (profiles.implicit)
            return this.d.refuse("setup-required", "Choose a pack in Models before starting task threads.");
        // A direction starts helpers only under itself; the coordinator names the direction it wants.
        if (fromDirection && a.direction !== undefined && a.direction !== ctx.threadId)
            return this.d.refuse("not-descendant", "A direction starts helpers only under itself");
        // A direction picks a profile; raw provider, model and permission overrides would bypass the profile's review and permission bounds.
        // Naming the profile is required: a forgotten one would silently fall back to the project default (a reviewer on the builder profile, seen live).
        // Raw overrides, a service tier and an explicitOnly profile (the owner's own choice) stay with the coordinator.
        if (fromDirection && (a.providerId !== undefined || a.model !== undefined || a.permissionMode !== undefined || a.serviceTier !== undefined || a.profile === undefined))
            return this.d.refuse("invalid-args", "A direction starts helpers by profile only: name the profile from the routing table");
        if (fromDirection && profiles.profiles?.find(r => r.id === a.profile)?.explicitOnly)
            return this.d.refuse("invalid-args", "That profile is explicitOnly: only the Project chat, on the owner's request, may start it");
        try {
            await this.d.brain.role(ctx.projectId, a.role);
        }
        catch (e) {
            this.d.refuse('invalid-args', e instanceof Error ? e.message : 'Unknown role');
        }
        const occupied = this.countOccupancy(l), unresolved = [...this.records].filter(r => r.project === ctx.projectId && r.state === 'unknown').length;
        const taskId=fromDirection?ctx.threadId:a.direction;
        if (config.caps.maxChildren !== undefined && (!taskId||!occupied.tasks.has(taskId)) && occupied.project >= config.caps.maxChildren)
            return this.d.refuse('cap-reached', `Concurrent task cap reached; unresolvedSpawnReservations=${unresolved}`);
        // Translate current counts to remaining limits, so existing choices retains its
        // error/fallback semantics without manufacturing duplicate child rows.
        const capConfig = { ...config, limits: { ...config.limits, perProvider: Object.fromEntries(Object.entries(config.limits?.perProvider ?? {}).map(([id, cap]) => [id, Math.max(0, cap - (occupied.providers.get(id) ?? 0))])) } };
        const capView = { ...profiles, profiles: profiles.profiles.map(p => ({ ...p, ...(p.maxConcurrent === undefined ? {} : { maxConcurrent: Math.max(0, p.maxConcurrent - (occupied.profiles.get(p.id) ?? 0)) }) })) };
        let candidates: ProfileChoice[];
        try {
            candidates = choices(capConfig, a, capView, []);
        }
        catch (e) {
            if (e instanceof UnavailableProfileError || e instanceof CapacityError) {
                if (unresolved)
                    e.message += `; unresolvedSpawnReservations=${unresolved}`;
                if (e instanceof UnavailableProfileError)
                    e.result.message = e.message;
                throw e;
            }
            if (e instanceof TransientProfileError)
                throw e;
            return this.d.refuse('invalid-args', e instanceof Error ? e.message : String(e));
        }
        let counters: ProjectCounters;
        try {
            counters = await this.d.windowCounters(config);
        }
        catch {
            return this.d.refuse('failed', 'Could not read or persist project rate state; spawn refused.');
        }
        const times = counters.spawnTimes ?? [], limit = config.caps.spawnsPerWindow ?? DEFAULT_SPAWNS_PER_WINDOW;
        if (times.length >= limit) {
            const next = nextWindowSlot(times, limit, config.caps.windowMs ?? 3600000);
            return this.d.refuse('cap-reached', `Project spawn rate limit reached.${next === null ? ' No reset time is available.' : ` Next slot: ${new Date(next).toISOString()} (in ${Math.ceil(Math.max(0, next - this.d.now()) / 60000)} minutes).`} unresolvedSpawnReservations=${unresolved}`);
        }
        ctx.signal?.throwIfAborted();
        const timestamp = this.d.now();
        const record: Reservation = { project: ctx.projectId, taskId:taskId??randomUUID(), state: 'pending', attemptIds: new Set(), profiles: new Set(candidates.map(c => c.profile)), providers: new Set(candidates.map(c => c.providerId)) };
        const claim: Claim = { config, profiles, a, ctx, record, candidates, spawnsUsed: counters.spawnsUsed + 1, timestamp, fence, created: false, rateReserved: false, transientFailure: selectionReasonKind(capConfig, a, capView, []) !== 'unavailable', createdBy, queueMetadata };
        this.records.add(record);
        counters.spawnsUsed++;
        counters.spawnTimes = [...times, timestamp];
        try {
            await this.d.adapter.kvSet(KV_KEYS.countersPrefix + ctx.projectId, counters);
            this.d.adapter.publishStateChanged(ctx.projectId);
            claim.rateReserved = true;
            ctx.signal?.throwIfAborted();
            if (!fence())
                this.d.refuse('failed', 'Authority revoked before spawn');
            return claim;
        }
        catch (e) {
            // The writer may throw either before or after persistence. While this claim
            // owns project:, no other counter writer can produce our expected increment.
            if (!claim.rateReserved)
                try {
                    const saved = await this.d.counters(ctx.projectId);
                    claim.rateReserved = saved.spawnsUsed === claim.spawnsUsed && !!saved.spawnTimes?.includes(timestamp);
                }
                catch (readError) {
                    this.d.logError(readError);
                }
            await this.refund(claim);
            this.records.delete(record);
            throw e;
        }
    }
    private async refund(c: Claim) {
        if (!c.rateReserved)
            return;
        try {
            const counters = await this.d.counters(c.ctx.projectId);
            counters.spawnsUsed = Math.max(0, counters.spawnsUsed - 1);
            const index = counters.spawnTimes?.lastIndexOf(c.timestamp) ?? -1;
            if (index >= 0)
                counters.spawnTimes!.splice(index, 1);
            else
                this.d.logError(Error('Spawn refund timestamp absent (expired or clock changed)'));
            if (counters.spawnTimes?.length === 0)
                delete counters.spawnTimes;
            await this.d.adapter.kvSet(KV_KEYS.countersPrefix + c.ctx.projectId, counters);
            this.d.adapter.publishStateChanged(c.ctx.projectId);
        }
        catch (e) {
            this.d.logError(e);
        }
    }
    private async finalize(c: Claim) {
        try {
            if (!c.created)
                await this.refund(c);
        }
        finally {
            if (!c.created)
                this.records.delete(c.record);
            else {
                c.record.state = c.unknown && !c.record.childId ? 'unknown' : 'known';
                c.record.settledSeq = ++this.seq;
                if (c.record.state === 'known' && c.choice) {
                    c.record.profiles = new Set([c.choice.profile]);
                    c.record.providers = new Set([c.choice.providerId]);
                }
            }
            this.gc();
            this.d.adapter.publishStateChanged(c.ctx.projectId);
        }
    }
    private async effect(claim: Claim): Promise<SpawnResult> {
        const { config, profiles, a, ctx, createdBy, queueMetadata } = claim, coordinatorId = config.coordinatorThreadId!, fromDirection = ctx.threadId !== coordinatorId, parentId = fromDirection ? ctx.threadId : a.direction;
        let transientFailure = claim.transientFailure;
        const attempts: {
            profile: string;
            reason: string;
        }[] = [];
        for (const candidate of claim.candidates) {
            let choice;
            try {
                choice = resolveChoice(candidate, profiles, a.effort);
            }
            catch (error) {
                attempts.push({ profile: candidate.profile, reason: (error as Error).message });
                continue;
            }
            try {
                ctx.signal?.throwIfAborted();
                if (!claim.fence())
                    throw Object.assign(Error('Authority revoked before spawn'), { spawnPreflightRefusal: true, code: 'fenced' });
                const attemptId = randomUUID();
                claim.record.attemptIds.add(attemptId);
                claim.choice = choice;
                const child = await this.d.adapter.spawnChild({ spawnAttemptId: attemptId, projectId: ctx.projectId, coordinatorThreadId: coordinatorId, ...(parentId ? { directionThreadId: parentId } : {}),
                    ...(fromDirection ? { senderThreadId: ctx.threadId } : {}),
                    ...(createdBy === "owner" && !parentId ? { ownerPrompt: true } : {}), title: a.title ?? a.role, prompt: a.prompt,
                    providerId: choice.providerId, model: choice.model, effort: choice.effort, serviceTier: choice.serviceTier, permissionMode: choice.permissionMode,
                    baseBranch: a.baseBranch ?? config.baseBranch,
                    metadata: { ...(queueMetadata ? { directionQueue: queueMetadata } : {}), projectChild: true, coordinatorThreadId: coordinatorId, ...(parentId ? { parentRole: "direction" as const, directionThreadId: parentId } : {}), ...(createdBy ? { createdBy } : {}), role: a.role, profileId: choice.profile,
                        providerId: choice.providerId, model: choice.model, ...(choice.effort !== null ? { effort: choice.effort } : {}), ...(choice.serviceTier ? { serviceTier: choice.serviceTier } : {}), ...(choice.fallbackFrom ? { fallbackFrom: choice.fallbackFrom } : {}) } }, claim.fence);
                claim.created = true;
                claim.record.childId = child.id;
                // Owner episodes bind to native owner-started turns, never a legacy hold flag.
                return { kind: 'started', child: { id: child.id, title: child.title ?? undefined }, response: { ok: true, card: `\n\n::thread{id=${child.id}}\n\n`, threadId: child.id, title: child.title ?? a.role, spawnsUsed: claim.spawnsUsed,
                        ...choice, ...effortReceipt(profiles.providers.find(p => p.id === choice.providerId)?.models.find(m => m.model === choice.model), choice.effort, child.effort, a.effort),
                        permissionMode: choice.permissionMode ?? null, attempts, ...(profiles.warnings?.length ? { warnings: profiles.warnings } : {}) } };
            }
            catch (error) {
                if (typeof error === "object" && error !== null && "spawnPreflightRefusal" in error && error.spawnPreflightRefusal === true)
                    return { kind: 'refused', scope: 'item', code: 'failed', message: spawnFailureMessage(error) };
                if (typeof error === "object" && error !== null && "spawnOutcomeUnknown" in error) {
                    claim.created = true;
                    claim.unknown = true; // Keep capacity until an unknown outcome is reconciled.
                    return { kind: 'unknown-outcome', message: 'Spawn outcome is unknown; no retry. Inspect bb threads before trying again.' };
                }
                if (typeof error === "object" && error !== null && "createdThreadId" in error) {
                    claim.created = true;
                    claim.record.childId = String(error.createdThreadId); // Creation consumes lifetime use even when readback/stop fails.
                    return { kind: 'created-failed', threadId: String(error.createdThreadId), message: `Spawn created a thread but the attempt failed; the adapter attempted to stop it. No retry. ${spawnFailureMessage(error)}` };
                }
                if (ctx.signal?.aborted)
                    return { kind: "refused", scope: "project", code: "failed", message: "Spawn aborted before creation" };
                transientFailure = true;
                attempts.push({ profile: choice.profile, reason: "spawn failed before a thread was returned" });
            }
        }
        return { kind: 'refused', scope: transientFailure ? 'project' : 'item', code: 'failed', message: 'All spawn candidates were skipped or failed before creation', response: { ok: false, refusal: "failed", attempts, message: `All spawn candidates were skipped or failed before creation. Usable profiles: ${profiles.implicit ? "default" : usableIds(profiles).join(", ") || "none"}` } };
    }
    private failure(error: unknown, queue = false): SpawnResult {
        if (error instanceof UnavailableProfileError)
            return { kind: 'refused', scope: error.reasonKind === 'unavailable' ? 'item' : 'project', code: 'unavailable', message: error.message, response: { ...error.result } };
        if (error instanceof CapacityError || error instanceof TransientProfileError)
            return { kind: 'refused', scope: 'project', code: 'failed', message: error.message, response: { ok: false, refusal: 'invalid-args', message: error.message } };
        const typed = this.d.typedFailure(error);
        if (typed && !typed.ok)
            return { kind: 'refused', scope: typed.refusal === 'invalid-args' || queue && error instanceof BrainValidationError ? 'item' : 'project', code: typed.refusal, message: typed.message, response: typed };
        return { kind: 'refused', scope: 'project', code: 'failed', message: 'WProjects operation failed; inspect the project configuration and bb plugin logs' };
    }
    /** The named direction is a host read: preparation, before any key. The
     * fence covers it, and nothing is reserved before the claim. */
    private async direction(config: ProjectConfig, a: Input, ctx: ToolContext) {
        if (a.direction && ctx.threadId === config.coordinatorThreadId)
            await toolStage('spawn.prepare.directionTarget', () => this.d.directionTarget(ctx, a.direction!));
    }
    /** `validate` is the in-commit authority comparison (KV, brain, catalog
     * version); `snapshot` is the fence captured before the preparation reads. */
    async native(config: ProjectConfig, profiles: ProfilesView, a: Input, ctx: ToolContext, validate: () => Promise<ProjectConfig>, host?: Host, createdBy?: 'owner', snapshot?: (threads: readonly string[]) => () => boolean): Promise<SpawnResult> {
        try {
            const select = snapshot ?? authorityFence(this.d.adapter).snapshot(ctx.projectId);
            await this.direction(config, a, ctx);
            return await this.inventory(config, ctx, async (l) => {
                const result = await waitForToolLock((signal, admitted) => this.d.scheduler.group({ label: 'wprojects_spawn', priority: 'foreground', signal,
                    claim: { keys: [`project:${ctx.projectId}`], run: async () => {
                            admitted();
                            return this.fresh(async () => {
                                const current = await validate();
                                if (current.coordinatorThreadId !== config.coordinatorThreadId)
                                    this.d.refuse('failed', 'Project chat changed during preparation');
                                const authority = select([current.coordinatorThreadId!, ctx.threadId, ...(a.direction ? [a.direction] : [])]);
                                const fence = whileLive(authority, ctx.signal);
                                try {
                                    return await toolStage('spawn.claim', () => this.claim(current, profiles, a, ctx, l, fence, createdBy));
                                }
                                finally {
                                    this.close(l);
                                }
                            });
                        } }, effect: async c => {
                            // The host gate is a read after the commit; a refusal here refunds in finalize.
                            if (host) await toolStage('spawn.hostValidate', () => this.fresh(() => host.validate()));
                            return host ? host.run(() => this.effect(c)) : this.effect(c);
                        }, finalize: { keys: [`project:${ctx.projectId}`], run: c => this.fresh(() => this.finalize(c)) } }));
                return result!;
            });
        }
        catch (e) {
            return this.failure(e);
        }
    }
    /** Queue already owns project/global: no nested group. Shared claims and known
     * identity bookkeeping still protect native effects that are outside the key. */
    async legacy(config: ProjectConfig, profiles: ProfilesView, a: Input, ctx: ToolContext, createdBy?: 'owner', queueMetadata?: ThreadMetadata['directionQueue']): Promise<SpawnResult> {
        try {
            await this.direction(config, a, ctx);
            return await this.inventory(config, ctx, async (l) => {
                const select = authorityFence(this.d.adapter).capture(ctx.projectId, [config.coordinatorThreadId!, ctx.threadId, ...(a.direction ? [a.direction] : [])]);
                const c = await this.claim(config, profiles, a, ctx, l, whileLive(select, ctx.signal), createdBy, queueMetadata);
                this.close(l);
                try {
                    return await this.effect(c);
                }
                finally {
                    await this.finalize(c);
                }
            });
        }
        catch (e) {
            return this.failure(e, !!queueMetadata);
        }
    }
}
