import { toolStage } from './tool-deadline';
// Typed, immutable task evidence and the pending set. Host turns are the only turn identity source.
// Every lookup is by key or by a project/thread/turn prefix; nothing walks the project's history.
import { KeyedChain } from './keyed-chain';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readBatches } from './read-batches';
import { recoveryCheckpoint } from './maintenance';
import type { ToolContext } from '../types';
import type { LatestWorkOutcome, OutcomeRef, WorkOutcomePort } from './work-outcome-port';
import { OUTCOME_NEXT, type OutcomeNext } from './outcome-next';

export const OUTCOME_PREFIXES = {
    record: 'route-outcome:',
    undecided: 'route-outcome-undecided:',
    decision: 'route-outcome-decision:',
    delivery: 'route-outcome-delivery:',
    pending: 'route-outcome-pending:',
    question: 'route-outcome-open-q:',
    intent: 'route-outcome-intent:',
    pointer: 'route-outcome-pointer:',
    reminder: 'route-outcome-reminder:',
    reply: 'route-outcome-reply:',
    observed: 'route-outcome-observed:',
    migration: 'route-outcome-migration:',
} as const;
const P = OUTCOME_PREFIXES;

const reference = z.string().max(2048).refine(v => {
    if (v.startsWith('/') && !v.includes('\0')) return true;
    try {
        const u = new URL(v);
        return u.protocol === 'https:' && !u.username && !u.password || u.protocol === 'file:' && u.hostname === '' && u.pathname.startsWith('/');
    } catch { return false; }
}, 'Use a local absolute/file reference or HTTPS URL');
const shorteningHint = (field: 'summary' | 'question') => field + ' is longer than 2000 characters: rewrite it more concisely (at most 2000 characters), keep the meaning, and call wprojects_outcome again';
/** Who holds the next step. Omitted means `parent`, so older callers route as before. */
export { OUTCOME_NEXT, isProgress, type OutcomeNext } from './outcome-next';
export interface EvidenceItem { label: string; href: string }
/** A plain reference string or a `{label, href}` object; strings are stored as objects (see normalizeOutcome). */
const evidenceItem = z.union([reference, z.object({ label: z.string().trim().min(1).max(120), href: reference }).strict()]);
const kind = z.enum(['result', 'failure', 'question', 'scope-change']);
const evidence = z.array(evidenceItem).max(10);
const implications = z.array(z.object({ taskId: z.string().min(1).optional(), text: z.string().trim().min(1).max(500) }).strict()).max(10);
type Report = { action: 'report'; kind: z.infer<typeof kind>; summary: string; next?: OutcomeNext; evidence: z.infer<typeof evidence>; implications: z.infer<typeof implications>; question?: string };
type Pause = { action: 'pause'; summary: string };
const REPORT_ONLY = ['kind', 'next', 'evidence', 'implications', 'question'] as const;
/** One root object: hosts publish a tool's JSON schema only with a root `type: object`, and a root union reached
 * agents as a bare `{type:'object'}` with untyped fields (evidence refused in production, 2026-11-22). The
 * report/pause split is enforced here and the output keeps the former union's shape, so record digests are unchanged. */
export const outcomeSchema = z.object({
    action: z.enum(['report', 'pause']).default('report'),
    kind: kind.optional(),
    summary: z.string().trim().min(1).max(2000, shorteningHint('summary')),
    next: z.enum(OUTCOME_NEXT).optional(),
    evidence: evidence.optional(),
    implications: implications.optional(),
    question: z.string().trim().min(1).max(2000, shorteningHint('question')).optional(),
}).strict().superRefine((v, ctx) => {
    if (v.action === 'pause') {
        // Own keys, as the former strict pause object refused any report key, even one set to undefined.
        for (const key of REPORT_ONLY) if (Object.hasOwn(v, key)) ctx.addIssue({ code: 'custom', path: [key], message: key + ' is only valid for a report, not a pause' });
    } else {
        if (!v.kind) ctx.addIssue({ code: 'custom', path: ['kind'], message: 'kind is required' });
        if (v.kind === 'question' && !v.question) ctx.addIssue({ code: 'custom', message: 'question is required' });
        if (v.kind !== 'question' && v.question) ctx.addIssue({ code: 'custom', message: 'question is only valid for kind question' });
    }
    if (Buffer.byteLength(JSON.stringify(shapeOutcome(v)), 'utf8') > 16000) ctx.addIssue({ code: 'custom', message: 'Payload exceeds 16000 bytes' });
});
/** The former union's shape (defaults filled, absent optionals omitted), so record digests are unchanged. */
function shapeOutcome(v: z.output<typeof outcomeSchema>): Report | Pause {
    return v.action === 'pause' ? { action: 'pause', summary: v.summary } : {
        action: 'report', kind: v.kind!, summary: v.summary, ...(v.next ? { next: v.next } : {}),
        evidence: v.evidence ?? [], implications: v.implications ?? [], ...(v.question ? { question: v.question } : {}),
    };
}
export type OutcomeInput = Omit<Report, 'action'> & { action?: 'report' };
type ParsedOutcome = z.output<typeof outcomeSchema>;
export type NormalizedOutcome = Pause | (Omit<Report, 'evidence'> & { evidence: EvidenceItem[] });

/** The label of a plain reference: its last path segment, else its host, else the reference itself. */
export function referenceLabel(href: string): string {
    let path = href, host = '';
    if (!href.startsWith('/')) { try { const url = new URL(href); path = url.pathname; host = url.hostname; } catch { /* the reference schema already refused it */ } }
    const last = path.split('/').filter(part => part.trim()).at(-1)?.trim();
    return (last || host || href).slice(0, 120);
}
/** Stored records keep today's evidence shape: every item is `{label, href}`. */
export function normalizeOutcome(data: ParsedOutcome): NormalizedOutcome {
    const shaped = shapeOutcome(data);
    if (shaped.action !== 'report') return shaped;
    return { ...shaped, evidence: shaped.evidence.map(item => typeof item === 'string' ? { label: referenceLabel(item), href: item } : item) };
}

export interface OutcomeIdentity { projectId: string; threadId: string; parentId: string }
export interface PreparedSubmit { ctx: ToolContext; identity: OutcomeIdentity; data: NormalizedOutcome; logical: string; requestId?: string; key: string }
export interface OutcomeRecord extends OutcomeIdentity {
    version: 1;
    outcomeId: string;
    turnId: string;
    requestId?: string;
    provenance?: { kind: 'legacy'; key: string };
    createdAt: number;
    kind: OutcomeInput['kind'];
    summary: string;
    evidence: EvidenceItem[];
    implications: OutcomeInput['implications'];
    question?: string;
    /** Absent on older records and when the caller omitted it; both mean `parent`. Old readers tolerate the key (recordSchema is not strict). */
    next?: OutcomeNext;
}
/** Delivery fact per record: accepted and terminal-obsolete close it; delivery-failed stays visible. */
export interface OutcomeReceipt {
    state: 'accepted' | 'terminal-obsolete' | 'delivery-failed';
    at: number;
    batchId?: string;
    queuedId?: string;
    reason?: string;
    /** Where a failed send was aimed. Absent on older receipts, whose attempt went to the record's own parent. */
    target?: string;
}
/** Written before the record body; removed once the record has a closing receipt. */
export interface PendingMarker { outcomeId: string; threadId: string; parentId: string; createdAt: number }
export type OutcomeDecisionKind = 'noted' | 'asked-owner' | 'reworked' | 'closed';
export interface OutcomeDecision { outcomeId: string; decision: OutcomeDecisionKind; by: string; at: number; note?: string }
interface UndecidedMarker { outcomeId: string; threadId: string; parentId: string; kind: OutcomeRecord['kind']; acceptedAt: number }
export function outcomeSource(outcomeId: string): {projectId: string; threadId: string} {
    if (!outcomeId.startsWith(P.record)) throw Error('Invalid outcome id');
    const parts = outcomeId.slice(P.record.length).split('/').map(decodeURIComponent);
    if (parts.length !== 4 || parts.some(p => !p)) throw Error('Invalid outcome id');
    return {projectId: parts[0]!, threadId: parts[1]!};
}
export interface OpenRecord { record: OutcomeRecord; receipt?: OutcomeReceipt }

/** Read-only integrity evidence. Presentation can omit damaged rows; observation consumers must hold. */
export interface ReaderDiagnostic {
    reader: 'outcome' | 'delivery' | 'once' | 'parent';
    code: 'missing' | 'malformed' | 'mismatch' | 'cycle' | 'truncated' | 'unreadable';
    key: string;
    reference?: string;
}
const time = z.number().finite().nonnegative();
const id = z.string().min(1);
const recordSchema = z.object({ version: z.literal(1), outcomeId: id, projectId: id, threadId: id, parentId: id,
    turnId: id, createdAt: time, kind: z.enum(['result','failure','question','scope-change']), summary: id,
    evidence: z.array(z.object({label: id, href: reference})), implications: z.array(z.object({text: id, taskId: id.optional()})),
    question: id.optional(), requestId: id.optional(), provenance: z.object({kind: z.literal('legacy'), key: id}).optional(),
    next: z.enum(OUTCOME_NEXT).optional(),
}).refine(r => r.kind !== 'question' || !!r.question);
const markerSchema = z.object({outcomeId: id, threadId: id, parentId: id, createdAt: time});
const questionMarkerSchema = markerSchema.omit({parentId: true});
export const outcomeReceiptSchema = z.object({state: z.enum(['accepted','terminal-obsolete','delivery-failed']), at: time,
    batchId: id.optional(), queuedId: id.optional(), reason: z.string().optional(), target: id.optional()});
const refSchema = z.object({outcomeId: id, createdAt: time, kind: z.enum(['result','failure','question','scope-change'])});
const replySchema = z.object({state: z.enum(['pending','answered','owner-required']), token: id, parentId: id, askingChildId: id,
    outcomeId: id, answeredAt: time.optional()}).refine(r => r.state === 'pending' || r.answeredAt !== undefined);

export interface HostOutcomeTurn {
    id: string;
    kind: 'work' | 'owner' | 'wake' | 'internal' | 'reminder';
    seq: number;
    running: boolean;
    endedAt?: number;
    requestId?: string;
    /** For a retry or provider-started continuation: the request that started the work it continues. */
    originRequestId?: string;
    logicalTurn?: string;
}
export interface OwnerEpisode { requestId: string; seq: number; turnId?: string; closed: boolean }
export interface OutcomeHostState {
    seq: number;
    ownerEpisode?: OwnerEpisode;
    queuedOwner?: boolean;
    active?: HostOutcomeTurn;
    latestWork?: HostOutcomeTurn;
    latest?: HostOutcomeTurn;
    turns?: HostOutcomeTurn[];
}
/** The owner's turn in the thread is queued or still open. An open episode ends only with an outcome of that exact owner turn
 * (or its terminal, resolve, archive). One rule for the coordinator-message queue decision and the verified-close refusal. */
export async function ownerEpisodeOpen(outcomes: { turnRecords(projectId: string, threadId: string, turn: string): Promise<readonly { requestId?: string }[]> }, projectId: string, threadId: string, host: Pick<OutcomeHostState, 'ownerEpisode' | 'queuedOwner'>): Promise<boolean> {
    const episode = host.ownerEpisode;
    if (host.queuedOwner) return true;
    return !!episode && !episode.closed && !(episode.turnId && (await outcomes.turnRecords(projectId, threadId, episode.turnId)).some(r => r.requestId === episode.requestId));
}
export interface OutcomeStore {
    publishStateChanged?(projectId:string):void;
    kvGet<T>(key: string): Promise<T | undefined>;
    kvSet(key: string, value: unknown): Promise<void>;
    kvList(prefix: string): Promise<string[]>;
    kvDelete(key: string): Promise<void>;
    outcomeHost(threadId: string): Promise<OutcomeHostState>;
}
export interface Reminder {
    threadId: string;
    turnId: string;
    endedAt: number;
    state: 'pending' | 'accepted' | 'uncertain' | 'failed' | 'ignored' | 'paused' | 'reported';
    intentId?: string;
    lastText?: string;
}
export interface WorkState extends LatestWorkOutcome {
    outcome?: OutcomeRecord;
    endedAt?: number;
    reminder?: Reminder;
}

export function canonical(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value !== null && typeof value === 'object')
        return '{' + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
    return JSON.stringify(value);
}
export const outcomeKey = (prefix: string, ...parts: string[]) => prefix + parts.map(encodeURIComponent).join('/');
const newest = <T extends OutcomeRef>(a: T | undefined, b: T) => !a || b.createdAt > a.createdAt || b.createdAt === a.createdAt && b.outcomeId > a.outcomeId ? b : a;
/** A marker without a body this old is a crash between marker and body, never an insert in progress. */
const DANGLING_AFTER_MS = 60_000;
type ReplyParentVerifier = (record: OutcomeRecord, parentId: string, currentParent?: string | null) => Promise<boolean>;

/** Read uncertainty is evidence about this question, never proof of no association. */
export class UnknownQuestionRoute extends Error {
    constructor(readonly coverage:'incomplete'|'unavailable') { super(`Owner question routing ${coverage}`); }
}

export class Outcomes implements WorkOutcomePort {
    private readonly decisionChains = new KeyedChain();
    undecidedFacts?: (threadId: string) => Promise<{parentId?: string | null; resolved: boolean; archived: boolean} | null>;
    private verifyReplyParent?: ReplyParentVerifier;
    /** Current direct-parent custody; a replaced immutable parent additionally requires route verification. */
    routedTo?: ReplyParentVerifier;
    private pendingRevisions = new Map<string, Map<string, number>>();
    /** In-process child-to-parent discovery fences, never persisted authority. */
    pendingRevision(projectId: string, parentId: string) { return this.pendingRevisions.get(projectId)?.get(parentId) ?? 0; }
    pendingSnapshot(projectId: string): ReadonlyMap<string, number> { return new Map(this.pendingRevisions.get(projectId)); }
    private changedPending(record: OutcomeRecord) {
        let revisions = this.pendingRevisions.get(record.projectId);
        if (!revisions) this.pendingRevisions.set(record.projectId, revisions = new Map());
        revisions.set(record.parentId, this.pendingRevision(record.projectId, record.parentId) + 1);
    }
    constructor(readonly a: OutcomeStore, readonly now: () => number, readonly diagnostics?: ReaderDiagnostic[]) {}
    /** A fresh, read-only context; a reroute verifier belongs only to this invocation, never an inherited context. */
    withDiagnostics(diagnostics: ReaderDiagnostic[], verifyReplyParent?: ReplyParentVerifier) {
        const reader = new Outcomes(this.a, this.now, diagnostics);
        reader.verifyReplyParent = verifyReplyParent;
        reader.routedTo = this.routedTo;
        return reader;
    }
    private issue(code: ReaderDiagnostic['code'], key: string, reference?: string) {
        this.diagnostics?.push({reader: 'outcome', code, key, ...(reference ? {reference} : {})});
    }
    async receipt(outcomeId: string) {
        const key = P.delivery + outcomeId, raw = await this.a.kvGet<OutcomeReceipt>(key);
        if (this.diagnostics && raw !== undefined && !outcomeReceiptSchema.safeParse(raw).success) {
            this.issue('malformed', key); return undefined;
        }
        return raw;
    }
    private async pointer(key: string, projectId: string, threadId: string, terminal = false) {
        const ref = await this.a.kvGet<OutcomeRef>(key);
        if (!this.diagnostics || ref === undefined) return ref;
        if (!refSchema.safeParse(ref).success) { this.issue('malformed', key); return undefined; }
        const body = await this.readOutcome(projectId, ref.outcomeId);
        if (!body || body.threadId !== threadId || body.kind !== ref.kind || body.createdAt !== ref.createdAt || terminal && !['result','failure'].includes(body.kind)) {
            this.issue('mismatch', key, ref.outcomeId); return undefined;
        }
        return ref;
    }

    private async check(ctx: ToolContext, host: OutcomeHostState) {
        const reason = !ctx.turnId ? 'no-turn-id' : ctx.signal?.aborted ? 'call-aborted' :
            !host.active?.running ? 'no-running-turn' : host.active.id !== ctx.turnId ? 'other-turn-active' : undefined;
        if (reason) return toolStage('outcome.preflight.' + reason, async (): Promise<never> => {
            throw Error('Trusted active turn is missing, stale or ambiguous: ' + reason);
        });
        return host.active!;
    }

    /** Preparation: one host read of the exact active turn names the record.
     * The caller's own tool call keeps that turn running until it returns. */
    async prepareSubmit(ctx: ToolContext, identity: OutcomeIdentity, raw: unknown): Promise<PreparedSubmit> {
        const data = normalizeOutcome(outcomeSchema.parse(raw));
        if (identity.threadId !== ctx.threadId || identity.projectId !== ctx.projectId) throw Error('Caller identity mismatch');
        const turn = await this.check(ctx, await this.a.outcomeHost(ctx.threadId));
        const logical = turn.logicalTurn ?? turn.id;
        const digest = createHash('sha256').update(canonical(data)).digest('hex');
        return { ctx, identity, data, logical, requestId: turn.requestId, key: outcomeKey(P.record, identity.projectId, identity.threadId, logical, digest) };
    }
    /** Preparation, after the caller re-proved membership: the second host read
     * must still show the same logical turn and request. */
    async confirmSubmit(p: PreparedSubmit): Promise<void> {
        const live = await this.check(p.ctx, await this.a.outcomeHost(p.ctx.threadId));
        if ((live.logicalTurn ?? live.id) !== p.logical || live.requestId !== p.requestId) throw Error('Logical turn changed');
    }
    /** Commit: KV only. `current` re-proves membership from the fence and brain. */
    async commitSubmit(p: PreparedSubmit, current: () => Promise<void>): Promise<{ outcomeId?: string; paused?: true }> {
        const { ctx, identity, data, logical, key } = p;
        if (data.action === 'report' && await this.record(key)) return { outcomeId: key };
        await current();
        if (ctx.signal?.aborted) throw Error('Trusted active turn is missing, stale or ambiguous: call-aborted');
        if (data.action === 'pause') {
            await this.saveReminder(identity.projectId,{ threadId: ctx.threadId, turnId: logical, endedAt: this.now(), state: 'paused' });
            return { paused: true };
        }
        const { action: _, ...body } = data;
        await this.insert({ ...identity, ...body, version: 1, outcomeId: key, turnId: logical, createdAt: this.now(), ...(p.requestId ? { requestId: p.requestId } : {}) });
        return { outcomeId: key };
    }
    async saveReminder(projectId:string,value:Reminder) {
        const key=this.reminderKey(value.threadId,value.turnId),previous=await this.a.kvGet<Reminder>(key);
        // endedAt is a stamp; only displayed reminder state/text changes dirty state.
        const changed=previous?.state!==value.state||previous?.lastText!==value.lastText;
        await this.a.kvSet(key,value);
        if(changed)this.a.publishStateChanged?.(projectId);
    }
    async submit(ctx: ToolContext, identity: OutcomeIdentity, raw: unknown, revalidate: () => Promise<void>): Promise<{ outcomeId?: string; paused?: true }> {
        const prepared = await this.prepareSubmit(ctx, identity, raw);
        if (!(prepared.data.action === 'report' && await this.record(prepared.key))) { await revalidate(); await this.confirmSubmit(prepared); }
        return this.commitSubmit(prepared, revalidate);
    }

    /** Marker (and open question) first, then the body, then the pointers. */
    async insert(record: OutcomeRecord, guard: () => void = () => {}) {
        const existing = await this.record(record.outcomeId);
        guard();
        if (existing) return;
        this.changedPending(record);
        let committed=false;
        try {
        // Chained with the dangling-marker repair: a thread-keyed submit stalled between marker and body must not lose its marker.
        await this.markerChains.run(this.pendingKey(record.projectId, record.outcomeId), async () => {
            guard();
            await this.a.kvSet(this.pendingKey(record.projectId, record.outcomeId), { outcomeId: record.outcomeId, threadId: record.threadId, parentId: record.parentId, createdAt: record.createdAt } satisfies PendingMarker);
            committed=true;
            if (record.kind === 'question') await this.a.kvSet(this.questionKey(record), { outcomeId: record.outcomeId, threadId: record.threadId, createdAt: record.createdAt });
            await this.a.kvSet(record.outcomeId, record);
        });
        await this.notePointer(record);
        } finally { this.changedPending(record); if(committed)this.a.publishStateChanged?.(record.projectId); }
    }

    async record(outcomeId: string): Promise<OutcomeRecord | undefined> {
        if (!outcomeId.startsWith(P.record)) { this.issue('mismatch', outcomeId); return undefined; }
        const raw = await this.a.kvGet<OutcomeRecord>(outcomeId);
        if (this.diagnostics && (raw === undefined || !recordSchema.safeParse(raw).success)) {
            this.issue(raw === undefined ? 'missing' : 'malformed', outcomeId); return undefined;
        }
        return raw;
    }
    async readOutcome(projectId: string, outcomeId: string) {
        if (!outcomeId.startsWith(outcomeKey(P.record, projectId) + '/')) { this.issue('mismatch', outcomeId); return undefined; }
        const record = await this.record(outcomeId);
        if (record && (record.projectId !== projectId || record.outcomeId !== outcomeId || this.diagnostics && !outcomeId.startsWith(outcomeKey(P.record, projectId, record.threadId) + '/'))) { this.issue('mismatch', outcomeId); return undefined; }
        return record;
    }
    /** Records of one thread in one logical turn, read by prefix. */
    async turnRecords(projectId: string, threadId: string, turn: string) {
        const keys = await this.a.kvList(outcomeKey(P.record, projectId, threadId, turn) + '/');
        return (await readBatches(keys, async key => {
            const record = await this.readOutcome(projectId, key);
            if (record && (record.threadId !== threadId || record.turnId !== turn)) { this.issue('mismatch', key); return undefined; }
            return record;
        })).filter((r): r is OutcomeRecord => r?.threadId === threadId && r.projectId === projectId);
    }

    reminderKey(threadId: string, turnId: string) { return outcomeKey(P.reminder, threadId, turnId); }
    /** `host`: facts read during preparation, so a commit can decide on KV alone. */
    async latestWorkOutcome(projectId: string, threadId: string, host?: Pick<OutcomeHostState,'latestWork'>): Promise<WorkState> {
        const work = (host ?? await this.a.outcomeHost(threadId)).latestWork;
        if (!work) return { running: false, state: 'none' };
        // Native failures are keyed by request; their stored trusted turn decides the association.
        const failure = await this.pointer(this.failurePointer(projectId, threadId, work.id), projectId, threadId);
        const native = failure ? await this.readOutcome(projectId, failure.outcomeId) : undefined;
        if (this.diagnostics && native && (native.turnId !== work.id || native.kind !== 'failure')) this.issue('mismatch', this.failurePointer(projectId, threadId, work.id), native.outcomeId);
        const records = [...await this.turnRecords(projectId, threadId, work.id), ...(native ? [native] : [])];
        let outcome: OutcomeRecord | undefined;
        for (const r of records) if (!r.provenance && r.turnId === work.id) outcome = newest(outcome, r);
        const reminder = await this.a.kvGet<Reminder>(this.reminderKey(threadId, work.id));
        return {
            latestWorkTurn: work.id, running: work.running,
            state: outcome ? 'outcome' : !work.running && reminder?.state !== 'paused' ? 'ended-without-report' : 'none',
            ...(outcome ? { outcome } : {}), ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}), ...(reminder ? { reminder } : {}),
        };
    }
    /** One read: the pointer every inserted record writes. */
    async hasAnyOutcome(projectId: string, threadId: string) {
        const key = outcomeKey(P.pointer, 'any', projectId, threadId), raw = await this.a.kvGet<{outcomeId: string; at: number}>(key);
        if (this.diagnostics && raw !== undefined) {
            if (!z.object({outcomeId: id, at: time}).safeParse(raw).success) { this.issue('malformed', key); return false; }
            const body = await this.readOutcome(projectId, raw.outcomeId);
            if (!body || body.threadId !== threadId || body.createdAt !== raw.at) this.issue('mismatch', key, raw.outcomeId);
        }
        return !!raw;
    }
    async latestTerminal(projectId: string, threadId: string) {
        return this.pointer(outcomeKey(P.pointer, 'terminal', projectId, threadId), projectId, threadId, true) as Promise<(OutcomeRef & { kind: 'result' | 'failure' }) | undefined>;
    }
    private failurePointer(projectId: string, threadId: string, turnId: string) { return outcomeKey(P.pointer, 'native-failure', projectId, threadId, turnId); }
    /** Written after the body and again when the record closes, so a crash in between is repaired at settle. */
    private pointerChains = new KeyedChain();
    private markerChains = new KeyedChain();
    /** Pointer read-compare-write is per thread; submit (thread key) and settle (project key) may overlap, so the pair is chained here. */
    private notePointer(record: OutcomeRecord) {
        return this.pointerChains.run(outcomeKey(P.pointer, 'chain', record.projectId, record.threadId), () => this.writePointers(record));
    }
    private async writePointers(record: OutcomeRecord) {
        const any = outcomeKey(P.pointer, 'any', record.projectId, record.threadId);
        if (!await this.a.kvGet(any)) await this.a.kvSet(any, { outcomeId: record.outcomeId, at: record.createdAt });
        // A native failure is keyed by request; its trusted turn is found through this pointer.
        if (record.outcomeId.startsWith(outcomeKey(P.record, record.projectId, record.threadId, 'native-failure') + '/')) {
            const key = this.failurePointer(record.projectId, record.threadId, record.turnId), ref = { outcomeId: record.outcomeId, kind: record.kind, createdAt: record.createdAt };
            if (newest(await this.a.kvGet<OutcomeRef>(key), ref) === ref) await this.a.kvSet(key, ref);
        }
        if (record.kind !== 'result' && record.kind !== 'failure') return;
        const key = outcomeKey(P.pointer, 'terminal', record.projectId, record.threadId);
        const ref = { outcomeId: record.outcomeId, kind: record.kind, createdAt: record.createdAt };
        if (newest(await this.a.kvGet<typeof ref>(key), ref) === ref) await this.a.kvSet(key, ref);
    }

    pendingKey(projectId: string, outcomeId: string) { return outcomeKey(P.pending, projectId, outcomeId); }
    private questionKey(r: Pick<OutcomeRecord, 'projectId' | 'parentId' | 'outcomeId'>) { return outcomeKey(P.question, r.projectId, r.parentId, r.outcomeId); }

    /** The pending set: records without a closing receipt, delivery-failed included. `repair` removes dangling and already closed markers. */
    async pendingKeys(projectId: string) { return this.a.kvList(outcomeKey(P.pending, projectId) + '/'); }
    async open(projectId: string, repair = false, discoveredKeys?: readonly string[]): Promise<OpenRecord[]> {
        if (repair && this.diagnostics) throw Error('Diagnostic outcome reads cannot repair');
        const keys = discoveredKeys ?? await this.pendingKeys(projectId);
        if (keys.some(key => !key.startsWith(outcomeKey(P.pending, projectId) + '/'))) throw Error('Foreign pending key');
        const rows = await readBatches(keys, async key => {
            const marker = await this.a.kvGet<PendingMarker>(key);
            if (this.diagnostics && !markerSchema.safeParse(marker).success) { this.issue(marker === undefined ? 'missing' : 'malformed', key); return {key}; }
            const record = marker && await this.readOutcome(projectId, marker.outcomeId);
            if (this.diagnostics && marker && (!record || this.pendingKey(projectId, marker.outcomeId) !== key || marker.threadId !== record.threadId || marker.parentId !== record.parentId || marker.createdAt !== record.createdAt)) this.issue('mismatch', key, marker.outcomeId);
            const receipt = record && await this.receipt(record.outcomeId);
            return { key, marker, record, receipt };
        });
        const open: OpenRecord[] = [];
        for (const { key, marker, record, receipt } of rows) {
            if (!marker) continue;
            if (!record) {
                // The open-question marker goes first, so a crash in between leaves the pending marker to retry.
                if (repair && this.now() - marker.createdAt > DANGLING_AFTER_MS) {
                    await this.markerChains.run(key, async () => {
                        if (await this.a.kvGet<OutcomeRecord>(marker.outcomeId)) return; // the body landed while this repair waited
                        await this.a.kvDelete(this.questionKey({ projectId, parentId: marker.parentId, outcomeId: marker.outcomeId }));
                        await this.a.kvDelete(key);
                    });
                }
                continue;
            }
            if (receipt && receipt.state !== 'delivery-failed') {
                if (repair) await this.close(record);
                continue;
            }
            open.push({ record, ...(receipt ? { receipt } : {}) });
        }
        return open.sort((x, y) => x.record.createdAt - y.record.createdAt || x.record.outcomeId.localeCompare(y.record.outcomeId));
    }
    /** Receipt first; a closing receipt then removes the marker (and an obsolete question). */
    async settle(record: OutcomeRecord, receipt: OutcomeReceipt) {
        const changed=JSON.stringify(await this.receipt(record.outcomeId))!==JSON.stringify(receipt);
        await this.a.kvSet(P.delivery + record.outcomeId, receipt);
        try { if (receipt.state !== 'delivery-failed') await this.close(record, receipt.state === 'terminal-obsolete'); }
        finally { if(changed)this.a.publishStateChanged?.(record.projectId); }
    }
    /** A delivery-failed record whose route changed (coordinator replacement) is pending again: the failure was about another target. */
    async reopen(record: OutcomeRecord) {
        if ((await this.receipt(record.outcomeId))?.state !== 'delivery-failed') return;
        await this.a.kvDelete(P.delivery + record.outcomeId);
        this.a.publishStateChanged?.(record.projectId);
    }
    private async close(record: OutcomeRecord, obsolete = false) {
        const receipt = await this.receipt(record.outcomeId);
        if (!obsolete && receipt?.state === 'accepted' && record.kind !== 'question' && !await this.decision(record.outcomeId)) {
            const marker: UndecidedMarker = {outcomeId: record.outcomeId, threadId: record.threadId, parentId: record.parentId, kind: record.kind, acceptedAt: receipt.at};
            await this.a.kvSet(this.undecidedKey(record.projectId, marker), marker);
        }
        await this.notePointer(record);
        if (obsolete && record.kind === 'question') await this.a.kvDelete(this.questionKey(record));
        await this.a.kvDelete(this.pendingKey(record.projectId, record.outcomeId));
    }

    private undecidedKey(projectId: string, marker: Pick<UndecidedMarker, 'threadId' | 'acceptedAt' | 'outcomeId'>) {
        return outcomeKey(P.undecided, projectId, marker.threadId, String(marker.acceptedAt).padStart(13, '0'), marker.outcomeId);
    }
    decision(outcomeId: string) { return this.a.kvGet<OutcomeDecision>(outcomeKey(P.decision, outcomeId)); }
    async decide(outcomeId: string, decision: OutcomeDecisionKind, by: string, note?: string) {
        if (!['noted', 'asked-owner', 'reworked', 'closed'].includes(decision) || !by || note !== undefined && (note.length > 300 || !note.trim()) || (decision === 'noted' || decision === 'asked-owner') && !note?.trim()) throw Error('A decision requires a note of at most 300 characters');
        return this.decisionChains.run(outcomeId, async () => {
            const record = await this.record(outcomeId);
            if (!record || record.kind === 'question') throw Error('Unknown outcome or question');
            let value = await this.decision(outcomeId);
            if (!value) {
                value = {outcomeId, decision, by, at: this.now(), ...(note ? {note} : {})};
                await this.a.kvSet(outcomeKey(P.decision, outcomeId), value);
                this.a.publishStateChanged?.(record.projectId);
            }
            const receipt = await this.receipt(outcomeId);
            if (receipt?.state === 'accepted') await this.a.kvDelete(this.undecidedKey(record.projectId, {...record, acceptedAt: receipt.at}));
            return value;
        });
    }
    async closeUndecided(projectId: string, threadId: string, by: string) {
        const keys = await this.a.kvList(outcomeKey(P.undecided, projectId, threadId) + '/');
        for (const key of keys) {
            const marker = this.parseUndecided(projectId, key);
            await this.decide(marker.outcomeId, 'closed', by);
            await this.a.kvDelete(key);
        }
    }
    private parseUndecided(projectId: string, key: string) {
        const prefix = outcomeKey(P.undecided, projectId) + '/';
        const parts = key.slice(prefix.length).split('/');
        if (!key.startsWith(prefix) || parts.length !== 3 || !/^\d{13}$/.test(parts[1]!)) throw Error('Invalid undecided marker');
        return {threadId: decodeURIComponent(parts[0]!), acceptedAt: Number(parts[1]), outcomeId: decodeURIComponent(parts[2]!)};
    }
    /** Pure read except deletion of a marker with an existing decision. All facts belong to this invocation. */
    async undecided(projectId: string, viewer: string, cursor?: string) {
        let at = -Infinity, id = '';
        if (cursor !== undefined) {
            const slash = cursor.indexOf('/'); at = Number(cursor.slice(0, slash)); id = cursor.slice(slash + 1);
            if (slash < 1 || !Number.isFinite(at) || !id) throw Error('Invalid undecided cursor');
        }
        if (!this.undecidedFacts) throw Error('Undecided thread facts unavailable');
        const keys = await this.a.kvList(outcomeKey(P.undecided, projectId) + '/');
        const markers = keys.map(key => ({key, ...this.parseUndecided(projectId, key)}));
        const facts = new Map(await readBatches([...new Set(markers.map(m => m.threadId))], async threadId => [threadId, await this.undecidedFacts!(threadId)] as const));
        const joined = await readBatches(markers, async marker => {
            const fact = facts.get(marker.threadId)!;
            if (!fact || fact.resolved || fact.archived || fact.parentId !== viewer) return undefined;
            const value = await this.a.kvGet<UndecidedMarker>(marker.key);
            if (value === undefined) return undefined; // Concurrent decide already removed this listed marker.
            if (value.outcomeId !== marker.outcomeId || value.threadId !== marker.threadId || value.acceptedAt !== marker.acceptedAt) throw Error('Unreadable undecided marker');
            if (value.parentId !== viewer) {
                const record = await this.record(marker.outcomeId);
                if (!record) throw Error('Missing undecided outcome');
                if (!this.routedTo || !await this.routedTo(record, viewer, fact.parentId)) return undefined;
            }
            if (await this.decision(marker.outcomeId)) { await this.a.kvDelete(marker.key); return undefined; }
            return marker;
        });
        const all = joined.filter(m => m !== undefined).sort((a,b) => a.acceptedAt - b.acceptedAt || (a.outcomeId < b.outcomeId ? -1 : a.outcomeId > b.outcomeId ? 1 : 0));
        const after = all.filter(m => m.acceptedAt > at || m.acceptedAt === at && m.outcomeId > id), page = after.slice(0,20);
        const items = await readBatches(page, async marker => {
            const record = await this.record(marker.outcomeId);
            if (!record) throw Error('Missing undecided outcome');
            return {outcomeId: record.outcomeId, threadId: record.threadId, kind: record.kind, summary: record.summary.slice(0,300), acceptedAt: marker.acceptedAt, ageMs: Math.max(0,this.now()-marker.acceptedAt)};
        });
        const last = page.at(-1);
        return {items, total: all.length, nextCursor: after.length > page.length && last ? `${last.acceptedAt}/${last.outcomeId}` : null};
    }

    /** Unanswered questions to one parent, oldest first, 20 per page, exact total. Cursor: `<createdAt>/<outcomeId>` of the last item. */
    async consultations(projectId: string, parentId: string, cursor?: string) {
        const own = await this.a.kvList(outcomeKey(P.question, projectId, parentId) + '/');
        // Questions written under a replaced coordinator keep their immutable parent; they are listed for the parent they now route to.
        const ownSet = new Set(own);
        const moved = this.routedTo ? (await this.a.kvList(outcomeKey(P.question, projectId) + '/')).filter(key => !ownSet.has(key)) : [];
        const read = (rerouted: boolean) => async (key: string) => {
            const marker = await this.a.kvGet<{ outcomeId: string; threadId: string; createdAt: number }>(key);
            if (this.diagnostics && !questionMarkerSchema.safeParse(marker).success) { this.issue(marker === undefined ? 'missing' : 'malformed', key); return undefined; }
            const record = marker && await this.readOutcome(projectId, marker.outcomeId);
            let routingCoverage:'incomplete'|'unavailable'|undefined;
            if (rerouted) {
                if (!record || record.kind !== 'question' || record.parentId === parentId) return undefined;
                try { if(!await this.routedTo!(record,parentId))return undefined; }
                catch(error) {
                    if(!(error instanceof UnknownQuestionRoute))throw error;
                    routingCoverage=error.coverage;this.issue('unreadable',key,record.outcomeId);
                }
            }
            else if (!record || record.kind !== 'question' || record.parentId !== parentId) { this.issue('mismatch', key, marker?.outcomeId); return undefined; }
            if (this.diagnostics && (key !== this.questionKey(record) || marker!.threadId !== record.threadId || marker!.createdAt !== record.createdAt)) { this.issue('mismatch', key, marker?.outcomeId); return undefined; }
            const replyKey = outcomeKey(P.reply, record.outcomeId);
            const reply = await this.a.kvGet<{ state: string; parentId: string; askingChildId: string; outcomeId: string }>(replyKey);
            if (this.diagnostics && reply !== undefined) {
                const valid = replySchema.safeParse(reply).success && reply.outcomeId === record.outcomeId && reply.askingChildId === record.threadId;
                try {
                    if (!valid || reply.parentId !== record.parentId && await this.verifyReplyParent?.(record, reply.parentId) !== true) this.issue('malformed', replyKey);
                } catch(error) {
                    if(!(error instanceof UnknownQuestionRoute))throw error;
                    routingCoverage=error.coverage;this.issue('unreadable',replyKey,record.outcomeId);
                }
            }
            if (this.diagnostics) await this.receipt(record.outcomeId);
            return reply && reply.state !== 'pending' ? undefined : { record, answerState: reply?.state ?? 'unanswered',...(routingCoverage?{routingCoverage}:{}) };
        };
        // One parent's whole open history is read before pagination: the walk turns the loop between batches (a reader, no write to guard).
        const between = recoveryCheckpoint(() => {});
        const rows = [...await readBatches(own, read(false), 8, between), ...await readBatches(moved, read(true), 8, between)];
        const all = rows.filter(r => !!r).sort((x, y) => x.record.createdAt - y.record.createdAt || x.record.outcomeId.localeCompare(y.record.outcomeId));
        let at = -Infinity, id = '';
        if (cursor !== undefined) {
            const slash = cursor.indexOf('/');
            at = Number(cursor.slice(0, slash));
            id = cursor.slice(slash + 1);
            if (slash < 1 || !Number.isFinite(at)) throw Error('Invalid consultation cursor');
        }
        const after = all.filter(r => r.record.createdAt > at || r.record.createdAt === at && r.record.outcomeId > id);
        const page = after.slice(0, 20);
        const items = await Promise.all(page.map(async ({ record, answerState, routingCoverage }) => ({
            ...record, consultationId: record.outcomeId, askingChildId: record.threadId, ageMs: Math.max(0, this.now() - record.createdAt),
            delivery: await this.receipt(record.outcomeId) ?? null, answerState,...(routingCoverage?{routingCoverage}:{}),
        })));
        const last = page[page.length - 1]?.record;
        return { items, total: all.length, nextCursor: after.length > page.length && last ? `${last.createdAt}/${last.outcomeId}` : null };
    }
    /** An answered question leaves the open set before its reply state is written. */
    async closeQuestion(record: OutcomeRecord) { await this.a.kvDelete(this.questionKey(record)); }
}
