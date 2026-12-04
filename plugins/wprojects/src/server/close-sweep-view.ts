import { readStatus } from './read-status';
// `wprojects_sweep`: the coordinator's read-only look over the project. Pure paging over `SweepFacts`; it writes and wakes nothing.
import { z } from 'zod';
import { PAGE_ROWS, QUIET_ADVISORY_MS, isQuietSoon, type SweepFacts, type SweepRow } from './close-sweep';

export const SWEEP_SECTIONS = ['undecided', 'pendingVerification', 'quietSoon', 'autoClosed', 'failed', 'closedByPlugin', 'endedWithoutReport', 'openQuestions', 'archiveBlocked', 'archiveCandidates', 'queues'] as const;
export type SweepSection = (typeof SWEEP_SECTIONS)[number];
export const sweepArgs = z.object({ section: z.union([z.enum(SWEEP_SECTIONS),z.literal('tasksBoard')]).optional(), cursor: z.string().max(2000).optional(), compact:z.boolean().optional() }).strict().superRefine((a,c)=>{
  if(a.compact&&a.section!=='tasksBoard')c.addIssue({code:'custom',message:'compact requires section tasksBoard'});
  const archive=a.section==='archiveBlocked'||a.section==='archiveCandidates';
  if(a.cursor&&!(a.section==='undecided'?/^\d+\/.+$/:archive?/^(live|archived):(0|[1-9]\d{0,5})$/:/^\d{1,6}$/).test(a.cursor))c.addIssue({code:'custom',message:'Invalid section cursor'});
});
export interface SweepPage { total: number; rows: SweepRow[]; cursor?: string }

const page = (all: readonly SweepRow[], offset: number): SweepPage => {
  // Oldest first with a stable order: an offset neither skips nor repeats while new items append at the end.
  const sorted = [...all].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const rows = sorted.slice(offset, offset + PAGE_ROWS);
  return { total: sorted.length, rows, ...(offset + rows.length < sorted.length ? { cursor: String(offset + rows.length) } : {}) };
};

/** `lastDeliveredAt` bounds `autoClosed`; `quietMs` is the active threshold (lab knob aware). */
export function sweepView(facts: SweepFacts, args: z.infer<typeof sweepArgs>, ctx: { now: number; quietMs?: number; lastDeliveredAt: number }) {
  const quietMs = ctx.quietMs ?? QUIET_ADVISORY_MS;
  const open = facts.tasks.filter(t => t.direction && !t.resolved && !t.archived);
  const rows: Record<SweepSection, SweepRow[] | undefined> = {
    undecided: undefined,
    pendingVerification: open.filter(t => t.pendingVerification).map(t => ({ id: t.id, title: t.title, at: t.verificationSince ?? t.lastActivityAt, ...t.binding })),
    quietSoon: open.filter(t => isQuietSoon(t, ctx.now, quietMs)).map(t => ({ id: t.id, title: t.title, at: t.lastActivityAt + quietMs, detail: 'quiet-age advisory only; remains open until explicit resolution' })),
    autoClosed: facts.closed.filter(c => c.closedAt > ctx.lastDeliveredAt).map(c => ({ id: c.id, title: c.title, at: c.closedAt })),
    failed: facts.failed,
    closedByPlugin: facts.closed.map(c => ({ id: c.id, title: c.title, at: c.closedAt, kind: c.kind ?? 'quiet', detail: c.kind ?? 'quiet', ...(c.auditRef ? {auditRef:c.auditRef} : {}) })),
    endedWithoutReport: facts.endedWithoutReport,
    openQuestions: facts.openQuestions,
    archiveBlocked: facts.omitted.includes('archiveBlocked') ? undefined : [],
    archiveCandidates: undefined,
    queues: facts.queueItems,
  };
  const omitted = SWEEP_SECTIONS.filter(s => rows[s] === undefined);
  const offset = args.cursor ? Number(args.cursor) : 0;
  const names = args.section && args.section!=='tasksBoard' ? [args.section] : SWEEP_SECTIONS;
  const sections: Partial<Record<SweepSection, SweepPage>> = {};
  for (const name of names) if (rows[name]) sections[name] = page(rows[name]!, args.section ? offset : 0);
  return { ok: true as const, ...readStatus('sweep'), sections, ...(facts.bindingCoverage?{bindingCoverage:facts.bindingCoverage}:{}), ...(facts.verificationCandidates?{verificationCandidates:facts.verificationCandidates}:{}), ...(omitted.length ? { omitted } : {}) };
}
