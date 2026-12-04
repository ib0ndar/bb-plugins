import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { NativeReplayIncomplete } from './outcome-host';
import type { DirectionQueue, ServerAdapter, ThreadInfo } from '../types';
import type { HandoffRow } from './rotation';
import type { Outcomes, ReaderDiagnostic } from './outcomes';
import { readBatches, turnEventLoop } from './read-batches';

const reference = z.string().min(1);
const queueSchema = z.object({ schema: z.literal(1), projectId: reference, id: reference, version: z.number().int().nonnegative(),
  items: z.array(z.object({ id: reference, title: z.string(), role: reference, profile: reference, addedAt: z.number().finite(),
    start: z.object({ claimId: reference, claimedAt: z.number().finite(), executorThreadId: reference.optional() }).passthrough().optional(),
  }).passthrough()) }).passthrough();

export interface ContinuityDeps {
  adapter: Pick<ServerAdapter, 'pendingRequests' | 'outcomeHost' | 'outcomeHead'>;
  outcomes: Outcomes;
  queues: (projectId: string) => Promise<DirectionQueue[]>;
  brain: string;
  coordinator: ThreadInfo;
  children: readonly ThreadInfo[];
  directions: readonly HandoffRow[];
  now: number;
}

async function directory(brain: string, create: boolean): Promise<string | null> {
  const root = join(await realpath(brain), 'handoff');
  try { await lstat(root); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    if (!create) return null;
    await mkdir(root, { mode: 0o700 });
  }
  if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw Error('Unsafe continuity handoff directory');
  return root;
}

async function executionHandoff(brain: string) {
  const dir = await directory(brain, false);
  if (!dir) return null;
  const path = join(dir, 'coordinator.md');
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1_000_000) throw Error('Unreadable execution handoff');
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw Error('Execution handoff changed during capture');
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally { await handle.close(); }
}

/** Each bounded attempt persists up to 1000 replayed events, so a coordinator journal that only rotation advances catches up here.
 * The target is the native head read once at the start (a replay already in flight may predate it): the capture repeats while
 * the replay advances, returns only a seq at or past the target, and refuses on the first attempt that does not advance. */
async function watermark(d: ContinuityDeps): Promise<number> {
  const target = await d.adapter.outcomeHead(d.coordinator.id);
  for (let reached = -1; ;) {
    let seq: number;
    try { seq = (await d.adapter.outcomeHost(d.coordinator.id)).seq; }
    catch (error) { if (!(error instanceof NativeReplayIncomplete)) throw error; seq = error.seq; }
    if (seq >= target) return seq;
    if (seq <= reached) throw new NativeReplayIncomplete(seq);
    reached = seq;
  }
}

/** Caller holds the corresponding project write owner; this is a complete capture, never a card projection. */
export async function collectContinuity(d: ContinuityDeps) {
  const { id: coordinatorId, projectId } = d.coordinator;
  const threads = [...new Set([coordinatorId, ...d.children.map(t => t.id)])];
  if (d.children.some(t => t.projectId !== projectId)) throw Error('Continuity thread project mismatch');
  const queues = await d.queues(projectId);
  const queueIds = new Set<string>();
  for (const queue of queues) {
    queueSchema.parse(queue);
    if (queue.projectId !== projectId || queueIds.has(queue.id)) throw Error('Continuity queue identity mismatch');
    queueIds.add(queue.id);
    if (new Set(queue.items.map(i => i.id)).size !== queue.items.length) throw Error('Continuity duplicate queue item');
  }
  const diagnostics: ReaderDiagnostic[] = [];
  const reader = d.outcomes.withDiagnostics(diagnostics);
  const pending = await reader.open(projectId);
  const consultations: { outcomeId: string; threadId: string; parentId: string }[] = [];
  for (const parentId of threads) {
    await turnEventLoop(); // Storage-only per parent: without a turn, ~1600 parents held the loop past keep-alive (see turnEventLoop).
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await reader.consultations(projectId, parentId, cursor);
      consultations.push(...page.items.map(q => ({ outcomeId: q.outcomeId, threadId: q.threadId, parentId })));
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw Error('Continuity consultation pagination repeated');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  if (diagnostics.length) throw Error('Incomplete rotation continuity: ' + diagnostics.map(d => d.code).join(', '));
  const questions = (await readBatches(threads, async threadId => (await d.adapter.pendingRequests(threadId)).map(q => ({ threadId, ...q })))).flat();
  return { schema: 'wprojects.rotation-continuity/1' as const, projectId, coordinatorId, providerId: d.coordinator.providerId,
    capturedAt: d.now, watermark: await watermark(d), queues: structuredClone(queues), directions: structuredClone(d.directions), questions,
    pendingOutcomes: pending.map(({ record }) => ({ outcomeId: record.outcomeId, threadId: record.threadId, parentId: record.parentId })),
    consultations, executionHandoff: await executionHandoff(d.brain) };
}

export async function writeContinuity(brain: string, manifest: Awaited<ReturnType<typeof collectContinuity>>) {
  const root = await directory(brain, true);
  if (!root) throw Error('Missing continuity directory');
  const path = join(root, 'continuity-' + randomUUID() + '.json');
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(bytes); } finally { await file.close(); }
  return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}
