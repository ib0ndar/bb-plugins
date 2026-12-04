// coordinator-rhythm task 3.3: `wprojects_post` from a coordinator turn, judged by the kind of that turn.
import { randomUUID } from 'node:crypto';
import type { ProjectConfig, ServerAdapter, ToolContext } from '../types';
import { inQuietHours, nextSlot, readRhythm, slotLabel, turnKind, type RhythmPort } from './rhythm';

type Held = { code: 'quiet-turn' | 'attention-ceiling' | 'quiet-hours' | 'turn-posted'; message: string };
/** Undefined admits the post (and counts it where the account says so); otherwise the refusal, naming the next slot. */
export async function rhythmPost(port: RhythmPort, a: Pick<ServerAdapter, 'turnRequests'>, ctx: ToolContext, config: ProjectConfig, now: number): Promise<Held | undefined> {
    if (ctx.threadId !== config.coordinatorThreadId) return undefined;
    // The config the tool already read: no second read whose error could look like "rhythm off".
    const read = readRhythm(config.rhythm);
    if (read.state !== 'on') return undefined;
    const rhythm = read.rhythm;
    let requests;
    try { requests = ctx.turnId ? await a.turnRequests?.(ctx.threadId, ctx.turnId) : undefined; } catch { requests = undefined; }
    const kind = turnKind(requests), next = `the next slot summary at ${slotLabel(rhythm, nextSlot(rhythm, now))}`;
    switch (kind) {
        case 'owner': return undefined;
        case 'quiet': return { code: 'quiet-turn', message: `quiet-turn: this coordinator turn is quiet; nothing in it reaches the owner. Put the news into ${next} and end with an empty reply.` };
        case 'visible': case 'slot':
            return await port.store.firstPost(ctx.projectId, ctx.turnId!) ? undefined
                : { code: 'turn-posted', message: `turn-posted: this turn already sent its one owner message. End with an empty reply; anything more goes into ${next}.` };
        case 'counted':
            if (inQuietHours(rhythm, now)) return { code: 'quiet-hours', message: `quiet-hours: the project's quiet hours hold posts from this turn. Put the news into ${next}; native owner questions are not held.` };
            return await port.store.admit(ctx.projectId, rhythm, `post/${ctx.turnId ?? 'unknown'}/${randomUUID()}`) ? undefined
                : { code: 'attention-ceiling', message: `attention-ceiling: today's urgent owner messages (${rhythm.urgentCeiling}) are used. Put the news into ${next}; the owner can raise urgentCeiling.` };
    }
}
