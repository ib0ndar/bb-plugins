import { deliveryDescriptor } from './delivery-descriptor';
import type { HostOutcomeTurn, OutcomeHostState } from './outcomes';
export interface OutcomeEvent {
    seq: number;
    createdAt: number | string;
    type: string;
    scope: {
        kind: string;
        turnId?: string;
    };
    data: Record<string, unknown>;
}
interface Request {
    kind: HostOutcomeTurn['kind'];
    seq: number;
    logicalTurn?: string;
    /** The request that started the work this retry continues. */
    originRequestId?: string;
}
export interface HostJournal extends OutcomeHostState {
    /** Display-only named row timestamp captured before replay. */
    rowAt?: number;
    requests: Record<string, Request>;
}
function request(data: Record<string, unknown>, seq: number): Request {
    // WProjects' own deliveries carry an agent-only descriptor (delivery-descriptor.ts); only its reminder binds a logical turn.
    const descriptor = deliveryDescriptor(data);
    if (descriptor)
        return descriptor.reason === 'self-reminder' && descriptor.deliveryId?.startsWith('reminder/') ? { kind: 'reminder', seq, logicalTurn: descriptor.deliveryId.slice(9) } : { kind: 'internal', seq };
    if (data.retryOfRequestId || data.initiator === 'system')
        return { kind: 'internal', seq };
    if (typeof data.senderThreadId === 'string')
        return { kind: data.senderThreadId === data.threadId ? 'wake' : 'work', seq };
    // A plugin's send or spawn (stock attributes every plugin spawn to its plugin) is work, never the owner's turn.
    if (typeof data.originPluginId === 'string' && data.originPluginId)
        return { kind: 'work', seq };
    return { kind: data.initiator === 'user' ? 'owner' : 'internal', seq };
}
/** A journal replay reached its per-call page bound at `seq`. Its progress is kept (KV or observation memory), so a later call continues. */
export class NativeReplayIncomplete extends Error {
    constructor(readonly seq: number) { super('Native turn replay incomplete; retry after recovery'); this.name = 'NativeReplayIncomplete'; }
}
/** Observation replay progress beyond the stored KV cursor (observations cannot write KV): a pure native reduction from KV seq `base`.
 * The newest KV seq seen per thread is a floor kept apart from that progress, so an observer still replaying from an older cursor
 * cannot re-take what KV holds, even after its entry is evicted; floors have their own bound. */
export class ReplayAhead {
    private readonly ahead = new Map<string, { base: number; journal: HostJournal }>();
    private readonly floors = new Map<string, number>();
    private closed = false;
    constructor(private readonly max = 256, private readonly floorMax = 4096) {}
    /** KV holds `stored`: raise the floor and retire progress it reached. */
    retire(threadId: string, stored: number): void {
        if (this.closed) return;
        const floor = Math.max(stored, this.floors.get(threadId) ?? 0);
        this.floors.delete(threadId); this.floors.set(threadId, floor);
        for (const old of this.floors.keys()) { if (this.floors.size <= this.floorMax) break; this.floors.delete(old); }
        if ((this.ahead.get(threadId)?.journal.seq ?? Infinity) <= floor) this.ahead.delete(threadId);
    }
    /** A reader loaded KV at `stored`: a copy of retained progress that continues it. */
    start(threadId: string, stored: number): HostJournal | undefined {
        if (this.closed) return undefined;
        this.retire(threadId, stored);
        const ahead = this.ahead.get(threadId);
        return ahead && stored >= ahead.base ? structuredClone(ahead.journal) : undefined;
    }
    /** An observation that loaded KV at `base` reduced `journal`; ignored once closed. */
    keep(threadId: string, base: number, journal: HostJournal): void {
        if (this.closed || journal.seq <= Math.max(base, this.floors.get(threadId) ?? 0, this.ahead.get(threadId)?.journal.seq ?? 0)) return;
        this.ahead.delete(threadId); this.ahead.set(threadId, { base, journal: structuredClone(journal) });
        for (const old of this.ahead.keys()) { if (this.ahead.size <= this.max) break; this.ahead.delete(old); }
    }
    /** Retained journals and floors, within their bounds. */
    get size(): number { return this.ahead.size + this.floors.size; }
    /** Plugin dispose: drop everything; a read still in flight neither reads nor keeps anything. */
    close(): void { this.closed = true; this.ahead.clear(); this.floors.clear(); }
}
/** Canonical native request classifier shared by journal replay and bounded activity reads. */
export function isOwnerRequest(data: Record<string, unknown>): boolean {
    return request(data, 0).kind === 'owner';
}
/** A persistent cursor joins native requests/acceptance to provider turns. No chat text, plugin clock stamps or wall-time inference. */
export function reduceOutcomeEvents(previous: HostJournal | undefined, events: readonly OutcomeEvent[]): HostJournal {
    const state: HostJournal = structuredClone(previous ?? { seq: 0, requests: {}, turns: [] });
    const turns = state.turns ??= [];
    // KV persistence is JSON: reconnect projections before mutating a retained turn.
    for (const key of ['active', 'latest', 'latestWork'] as const) {
        const projection = state[key];
        if (projection)
            state[key] = turns.find(t => t.id === projection.id) ?? projection;
    }
    for (const event of events) {
        if (event.seq <= state.seq)
            continue;
        const { data } = event, id = event.scope.kind === 'turn' ? event.scope.turnId : undefined;
        if (event.type === 'client/turn/requested' && typeof data.requestId === 'string') {
            let r = request(data, event.seq), continued = false;
            // A host retry (`Please continue.`) continues the request it retries: its work is that request's work,
            // so its turn must become the latest work turn and be observed, reminded and reported like it. Unknown or
            // service lineage stays internal. Only the first owner request opens an owner episode, never its retry.
            const original = typeof data.retryOfRequestId === 'string' && !deliveryDescriptor(data) ? state.requests[data.retryOfRequestId] : undefined;
            if (r.kind === 'internal' && original && (original.kind === 'work' || original.kind === 'owner'))
                r = { kind: original.kind, seq: event.seq, originRequestId: original.originRequestId ?? data.retryOfRequestId as string }, continued = true;
            state.requests[data.requestId] = r;
            if (r.kind === 'owner' && !continued)
                state.ownerEpisode = { requestId: data.requestId, seq: event.seq, closed: false };
        }
        if (event.type === 'client/turn/rejected' && state.ownerEpisode && state.ownerEpisode.requestId === data.requestId)
            state.ownerEpisode.closed = true;
        if (id) {
            let current = turns.find(t => t.id === id);
            if (event.type === 'turn/started' && !current) {
                current = { id, kind: 'internal', seq: event.seq, running: true };
                turns.push(current);
                state.active = current;
            }
            if (event.type === 'turn/input/accepted' && typeof data.clientRequestId === 'string') {
                const r = state.requests[data.clientRequestId];
                if (state.ownerEpisode?.requestId === data.clientRequestId)
                    state.ownerEpisode.turnId = id;
                if (current && r) {
                    Object.assign(current, r, { id, requestId: data.clientRequestId });
                    if (current.kind === 'owner' || current.kind === 'work')
                        state.latestWork = current;
                }
            }
            if (current && event.type === 'turn/completed') {
                current.running = false;
                current.endedAt = typeof event.createdAt === 'number' ? event.createdAt : Date.parse(event.createdAt);
                // A turn the provider started itself (background-task wake) never has an accepted request. It continues
                // the thread's latest work, so what it does is observed, reminded and reported like that work.
                const line = state.latestWork;
                if (current.kind === 'internal' && !current.requestId && line && line.id !== id)
                    current.kind = line.kind, current.originRequestId = line.originRequestId ?? line.requestId, state.latestWork = current;
                if (state.ownerEpisode?.turnId === id)
                    state.ownerEpisode.closed = true;
                if (state.active?.id === id)
                    state.active = undefined;
            }
            if (current)
                state.latest = current;
        }
        // Stop can lack a turn-scoped provider completion; it terminates only the active turn at this sequence.
        if (event.type === 'system/thread/interrupted' && state.active) {
            if (state.ownerEpisode?.turnId === state.active.id)
                state.ownerEpisode.closed = true;
            state.active.running = false;
            state.active.endedAt = typeof event.createdAt === 'number' ? event.createdAt : Date.parse(event.createdAt);
            state.latest = state.active;
            state.active = undefined;
        }
        state.seq = event.seq;
    }
    // Preserve objects referenced by latestWork across compaction of the bounded turn list.
    state.turns = turns.slice(-40);
    const retained = new Set(state.turns.map(t => t.requestId));
    for (const [id, r] of Object.entries(state.requests))
        if (!retained.has(id) && r.seq < state.seq - 500)
            delete state.requests[id];
    return state;
}
