// A fresh presentation projection of the pending set. It never authorizes a send.
import type { ThreadRow } from '../types';
import type { OpenRecord, ReaderDiagnostic } from './outcomes';

export type ParentReader = (id: string) => Promise<Pick<ThreadRow,'id'|'projectId'|'parentThreadId'> | null>;

export type OutcomeProjection = Awaited<ReturnType<typeof projectOutcomeView>>;

/** `uncertain`: open records whose batch carries a send diagnostic. */
export async function projectOutcomeView(open: OpenRecord[], uncertain: ReadonlySet<string>, getThread: ParentReader, diagnostics: ReaderDiagnostic[] = []) {
    const threads = new Map<string, ReturnType<ParentReader>>();
    const read = (id: string) => {
        let value = threads.get(id);
        if (!value) threads.set(id, value = getThread(id));
        return value;
    };
    const views = new Map<string, { queued: boolean; deliveryFailed: boolean; pending: Set<string> }>();
    const counts = new Map<string, Record<string, number>>();
    for (const { record, receipt } of open) {
        const queued = !receipt, failed = !!receipt || uncertain.has(record.outcomeId);
        const path = new Set<string>();
        let id: string | null = record.threadId;
        for (let depth = 0; id; depth++) {
            if (path.has(id) || depth >= 12) { diagnostics.push({reader:'parent',code:path.has(id)?'cycle':'truncated',key:id,reference:record.outcomeId}); break; }
            path.add(id);
            const view = views.get(id) ?? { queued: false, deliveryFailed: false, pending: new Set<string>() };
            view.queued ||= queued;
            view.deliveryFailed ||= failed;
            if (queued) view.pending.add(JSON.stringify([record.threadId, record.parentId]));
            views.set(id, view);
            let thread;
            try { thread = await read(id); }
            catch (error) { diagnostics.push({reader:'parent',code:'unreadable',key:id,reference:record.outcomeId}); throw error; }
            if (!thread || thread.projectId !== record.projectId || thread.id !== id) {
                diagnostics.push({reader:'parent',code:thread?'mismatch':'missing',key:id,reference:record.outcomeId}); break;
            }
            if (queued && thread?.parentThreadId) {
                const scoped = counts.get(thread.parentThreadId) ?? {};
                scoped[id] = (scoped[id] ?? 0) + 1;
                counts.set(thread.parentThreadId, scoped);
            }
            id = thread?.parentThreadId ?? null;
        }
    }
    return {
        incomplete: diagnostics,
        counts: (coordinatorId: string) => ({ ...counts.get(coordinatorId) }),
        view(threadId: string, deferredParent?: string) {
            const view = views.get(threadId);
            const queued = view?.queued ?? false, deliveryFailed = view?.deliveryFailed ?? false;
            const deferred = queued && deferredParent && view!.pending.size === 1 && view!.pending.has(JSON.stringify([threadId, deferredParent]));
            return { queued, deliveryFailed, ...(deferred ? { deliveryDeferred: 'parent-choice' as const } : {}) };
        },
    };
}
