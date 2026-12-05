import type { EnabledProjectState, ProjectThread } from './types';
import { finishedOutcome } from './server/work-outcome-view';

export type ChatMark = 'needsYou' | 'failed' | 'working' | 'finished' | 'unread';
export type TurnGroup = 'Your turn' | 'Continuing without you' | 'On hold' | 'Finished';
export interface TurnFact {
  group: TurnGroup;
  mark: ChatMark | null;
  reason: string;
  action: string;
  details?: readonly string[];
  checkOnly?: true;
  followUp?: {reason:string;action:string};
}
/** Proven by the native plan snapshot and completed report of one root turn. */
export interface CompletedPlanProof {
  runId: string;
  messageId: string;
  messageRevision: number;
  planRevision: number;
  steps: readonly string[];
}
export interface JudgedEnding {
  kind: 'onHold' | 'finished' | 'request' | 'blocked' | 'scheduled' | 'sent' | 'stopped' | 'exhausted' | 'unconfirmed' | 'off' | 'resumed' | 'transition';
  messageAt: number;
  attentionAt: number;
  dueAt?: number;
  summary?: string;
  permissionRequired?: true;
  completedPlan?: CompletedPlanProof;
  details?: readonly string[];
  lastKnown?: boolean;
}

/** These native roots may have judged endings or live transitions out of them. */
export function eligibleJudgedThreadIds(threads: readonly ProjectThread[]): string[] {
  return [...new Set(threads.filter(thread => !thread.parentId && thread.archivedAt == null).map(thread => thread.id))].sort();
}

const withSummary = (label: string, summary?: string | null): string => summary ? `${label} · ${summary}` : label;

/** Both views classify the same thread. Its unread clock belongs to the host. */
export function threadTurn(thread: ProjectThread, state?: EnabledProjectState, judged?: JudgedEnding, now = Date.now()): TurnFact {
  const {id} = thread;
  const question = state?.questions?.[id];
  const route = state?.outcomes?.[id]?.route;
  const reported = finishedOutcome(id, state?.turnOutcomes?.[id]);
  const ending = judged?.attentionAt === thread.latestAttentionAt || (judged?.lastKnown && judged.kind === 'request') ? judged : undefined;
  const unread = thread.isUnread ? 'unread' : null;
  const failure = !route?.retrying && thread.status !== 'active' &&
    (thread.status === 'error' || thread.hasCurrentFailure || thread.indicator === 'unread-error' ||
      thread.queuedWork === 'failed' || reported?.kind === 'failure')
    ? withSummary(route?.failedTwice ? 'Failed again' : 'Failed', reported?.kind === 'failure' ? reported.summary : thread.indicatorLabel)
    : null;
  const withDetails = (fact: TurnFact, secondary?: string | null): TurnFact => {
    const details = [...(ending?.details ?? []), ...(secondary ? [secondary] : [])];
    return details.length ? {...fact,details} : fact;
  };
  const followUp = ending?.kind === 'exhausted' ? {reason:'Paused after repeated attempts',action:'Review thread'}
    : ending?.kind === 'unconfirmed' ? {reason:'Continuation unconfirmed after restart',action:'Check thread'}
    : undefined;
  const mine = (reason: string, action = 'Open chat'): TurnFact => withDetails({group:'Your turn', mark:'needsYou', reason, action, ...(followUp ? {followUp} : {})},failure);
  const continuing = (reason: string, mark: ChatMark | null = unread): TurnFact =>
    withDetails({group:'Continuing without you', mark, reason, action:'Open chat'});
  const held = (reason: string, secondary?: string): TurnFact =>
    withDetails({group:'On hold', mark:unread, reason, action:'Open chat'},secondary);

  if (thread.hasPendingInteraction || thread.indicator === 'waiting-for-input') {
    if (question?.kind === 'approval') return mine('Approval requested', 'Review request');
    return mine(question?.text ?? 'Your decision is needed', question ? 'Answer' : 'Open chat');
  }
  if (state?.turnOutcomes?.[id]?.outcome?.next === 'owner' && reported?.kind === 'result') return mine('Review the result', 'Open result');
  if (ending?.kind === 'request') return mine(ending.permissionRequired
    ? withSummary('Permission needed from you',ending.summary)
    : ending.summary ?? 'Your input is needed');
  if (failure) return withDetails({group:'Your turn', mark:'failed', reason:failure, action:'Open thread', ...(followUp?{followUp}:{})});
  if (followUp) return withDetails({group:'Your turn',mark:'needsYou',...followUp,checkOnly:true});
  if (thread.status === 'active') return continuing(ending?.kind === 'resumed' ? 'Resumed' : 'Working','working');
  if (route?.retrying) return continuing('Waiting to retry');
  if (thread.status === 'pending' || thread.status === 'starting' || thread.queuedWork === 'waiting') return continuing('Queued');
  if (thread.indicator === 'workflow') return continuing('Waiting for the workflow to finish');
  if (ending?.kind === 'scheduled') return continuing(ending.dueAt && ending.dueAt > now ? `I’ll continue in ${Math.ceil((ending.dueAt-now)/1000)}s` : 'Checking whether the thread continued');
  if (ending?.kind === 'sent') return continuing('Asked to continue · Waiting for a start');
  if (ending?.kind === 'stopped') return held('Stopped by you');
  if (ending?.kind === 'onHold') return held(withSummary('Paused',ending.summary));
  if (ending?.kind === 'off') return held('Paused · Automatic follow-up is off');
  if (ending?.kind === 'blocked') return held('Blocked · No next step reported',ending.summary);
  if (reported?.kind === 'result' || ending?.kind === 'finished') {
    const at = reported?.createdAt ?? ending?.messageAt;
    const resultUnread = thread.isUnread && thread.lastReadAt !== undefined && at !== undefined && at > (thread.lastReadAt ?? 0);
    const summary = reported?.summary || ending?.summary;
    return withDetails({group:'Finished', mark:resultUnread?'finished':unread, reason:withSummary('Finished',summary), action:'Open chat'});
  }
  const days=Math.floor((now-(thread.latestAttentionAt || thread.updatedAt))/86_400_000);
  return held(days>=3?`Quiet for ${days} days`:'Ready to continue');
}

export interface BoardTurn {
  thread: ProjectThread;
  group: TurnGroup;
  members:ProjectThread[];
  details: {thread: ProjectThread; fact: TurnFact}[];
}

/** Membership was already selected by native project id. Parent links outside it stop at the boundary. */
export function boardThreadRoot(thread: ProjectThread, coordinator: string | null | undefined,
  members: ReadonlyMap<string, ProjectThread>,familyRoots?:ReadonlyMap<string,string>): ProjectThread {
  if(familyRoots)return members.get(familyRoots.get(thread.id)??thread.id)??thread;
  let root = thread;
  const seen = new Set([thread.id]);
  while (root.parentId && root.parentId !== coordinator && !seen.has(root.parentId)) {
    const parent = members.get(root.parentId);
    if (!parent) break;
    root = parent;
    seen.add(root.id);
  }
  return root;
}

/** Membership has already been selected by native project id. A moved or missing
 * parent therefore cannot pull a member across project boundaries. */
export function projectTurns(threads: readonly ProjectThread[], coordinator: string | null | undefined,
  state: EnabledProjectState | undefined, endings: Readonly<Record<string, JudgedEnding>>,
  resolved: Readonly<Record<string, unknown>>, now = Date.now(),familyRoots?:ReadonlyMap<string,string>): BoardTurn[] {
  const members = new Map(threads.map(thread => [thread.id, thread]));
  const families = new Map<string, BoardTurn>();
  const order: TurnGroup[] = ['Your turn','Continuing without you','On hold','Finished'];
  for (const thread of members.values()) {
    const fact = threadTurn(thread, state, endings[thread.id], now);
    const closed=thread.archivedAt!=null||thread.id in resolved;
    if (thread.id === coordinator && fact.reason === 'Ready to continue' && !fact.mark && !fact.details?.length) continue;
    const root = boardThreadRoot(thread,coordinator,members,familyRoots);
    let family = families.get(root.id);
    if (!family) {
      family = {thread:root, group:fact.group, members:[], details:[]};
      families.set(root.id,family);
    }
    if (thread.id === root.id) family.members.unshift(thread);
    else family.members.push(thread);
    const reopened=thread.hasPendingInteraction||thread.status==='active';
    if(closed&&!reopened)continue;
    if((root.archivedAt!=null||root.id in resolved)&&!reopened)continue;
    if(root.id!==thread.id&&fact.group==='On hold'&&!endings[thread.id])continue;
    family.details.push({thread,fact});
  }
  for (const family of families.values()) {
    const own = family.details.find(entry => entry.thread.id === family.thread.id);
    const working = family.details.some(entry => entry.thread.id !== family.thread.id && entry.fact.mark === 'working');
    if (own?.fact.group === 'On hold' && working && own.fact.reason === 'Ready to continue' && !own.fact.details?.length) {
      family.details = family.details.filter(entry => entry !== own);
    }
    const relevant = family.details.filter(entry =>
      !(entry.thread.id !== family.thread.id && entry.fact.mark === 'failed' && family.thread.status === 'active'));
    family.group = order.find(group => relevant.some(entry => entry.fact.group === group)) ?? 'On hold';
  }
  return [...families.values()].filter(family=>family.details.length>0);
}
