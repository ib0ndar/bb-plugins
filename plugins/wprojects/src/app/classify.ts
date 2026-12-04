import { BACKGROUND_RUNNING_REASON, hasFreshBackgroundWork } from '../background-activity';
// Pure view model of the Overview: classification of one thread, grouping, counts, paging, time.
// Rules: spec/m2/screens.md section 3 (M1 Q3 [checked]); no SDK imports, so it is unit-tested directly.
import { GROUP_PAGE_SIZE, FINISHED_NOT_CLOSED_REASON } from "../types";
import type { ClassifyInput, ClassifyThread, Classification, ProjectThread, StatusKey, ThreadGroup, OutcomeView } from "../types";
import type { StringsKey } from "./strings";

/** Display order of the groups. */
export const GROUP_ORDER: readonly ThreadGroup[] = ["needsYou", "running", "idle", "resolved"];

export const GROUP_LABEL_KEY: Readonly<Record<ThreadGroup, StringsKey>> = {
  failed: "panel.group.failed", waiting: "panel.group.waiting", taskNeedsYou: "task.needsYou", working: "task.working", needsAttention: "task.needsAttention", blocked: "task.blocked",
  error: "group.error",
  queued: "group.queued",
  needsYou: "group.needsYou",
  running: "group.running",
  ready: "group.ready",
  idle: "group.idle",
  resolved: "group.resolved",
  quiet: "panel.group.quiet",
};

export const STATUS_LABEL_KEY: Readonly<Record<StatusKey, StringsKey>> = {
  taskNeedsYou: "task.needsYou", working: "task.working", needsAttention: "task.needsAttention", blocked: "task.blocked",
  error: "row.status.error",
  queued: "row.status.queued",
  needsYou: "row.status.needsYou",
  running: "row.status.running",
  starting: "row.status.starting",
  stopping: "row.status.stopping",
  ready: "row.status.ready",
  idle: "row.status.idle",
  background: "row.status.background",
  resolved: "row.status.resolved",
};

/**
 * resolved > pending interaction > starting/active/stopping > unread > idle, with one exception
 * (owner decision): a resolved thread that needs the owner again is Needs you and the caller
 * clears its resolved flag. A waiting thread reports `status: "active"`, so the pending check
 * comes before the running one. `error` and `pending` statuses are treated as idle.
 */
export const classifyThread: ClassifyThread = (input: ClassifyInput): Classification => {
  if (input.resolved) return { group: "resolved", statusKey: "resolved", clearResolved: false };
  if (input.hasPendingInteraction) return { group: "needsYou", statusKey: "needsYou", clearResolved: false };
  if (input.status === "error" || input.queuedWork === "failed" && !["active","starting","stopping"].includes(input.status)) return { group: "error", statusKey: "error", clearResolved: false };
  if (input.status === "pending") return { group: "queued", statusKey: "queued", clearResolved: false };
  if (input.status === "starting") return { group: "running", statusKey: "starting", clearResolved: false };
  if (input.status === "stopping") return { group: "running", statusKey: "stopping", clearResolved: false };
  if (input.status === "active") return { group: "running", statusKey: "running", clearResolved: false };
  if (input.queuedWork === "waiting") return { group: "queued", statusKey: "queued", clearResolved: false };
  if (input.isUnread) return { group: "ready", statusKey: "ready", clearResolved: false };
  if (input.backgroundCommands > 0) return { group: "idle", statusKey: "background", clearResolved: false };
  return { group: "idle", statusKey: "idle", clearResolved: false };
};

export function classifyProjectThread(thread: ProjectThread, resolved: boolean): Classification {
  return classifyThread({
    resolved,
    status: thread.status,
    hasPendingInteraction: thread.hasPendingInteraction,
    isUnread: thread.isUnread,
    backgroundCommands: thread.backgroundCommands,
    queuedWork: thread.queuedWork,
  });
}

export interface OverviewRow {
  thread: ProjectThread;
  classification: Classification;
  qualifier?: StringsKey;
  outcome?: OutcomeView;
}

export interface OverviewGroup {
  group: ThreadGroup;
  rows: OverviewRow[];
}

export interface OverviewModel {
  /** Non-empty groups only, in display order. */
  groups: OverviewGroup[];
  total: number;
  unknown: ProjectThread[];
  needsYou: number;
  /** Threads whose resolved flag must be cleared (resolved, but waiting on the owner again). */
  clearResolvedIds: string[];
}

/** Most recent activity first; creation order newest first when activity ties; id as the last tie-break. */
export function compareRows(a: ProjectThread, b: ProjectThread): number {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Only a resolved mark or archive closes a task: a declared Done that is still open needs attention. */
export const isThreadWorking = (thread: ProjectThread): boolean => ['active','starting','stopping'].includes(thread.status) || thread.status === 'idle' && hasFreshBackgroundWork(thread);
const TASK_GROUP = {queued:'queued',error:'error','needs-you':'taskNeedsYou',working:'working','needs-attention':'needsAttention',blocked:'blocked',ready:'idle',done:'needsAttention'} as const;
/** Both cards and panel use the host thread snapshot for current activity.
 * A slower task RPC cannot keep an idle thread spinning after its background work stops. */
export function currentTaskOutcome(thread: ProjectThread, outcome?: OutcomeView): OutcomeView | undefined {
  if(outcome?.taskStatus==='ready')return {...outcome,nextActor:'coordinator'};
  const inferredIdle = outcome?.taskReason === FINISHED_NOT_CLOSED_REASON;
  if (outcome?.taskStatus !== 'working' && !(outcome?.taskStatus === 'needs-attention' && inferredIdle)) return outcome;
  const runtime = classifyProjectThread({...thread,isUnread:false},false);
  if (runtime.group === 'needsYou') return {...outcome,taskStatus:'needs-you',nextActor:'owner'};
  if (runtime.group === 'error') return {...outcome,taskStatus:'error',nextActor:'coordinator',taskReason:'Error'};
  if (runtime.group === 'queued') return {...outcome,taskStatus:'queued',nextActor:'agent'};
  if (['active','starting','stopping'].includes(thread.status)) return outcome;
  const backgroundEligible = inferredIdle || outcome.taskStatus === 'working' && outcome.taskReason === BACKGROUND_RUNNING_REASON;
  if (thread.status === 'idle' && backgroundEligible && hasFreshBackgroundWork(thread)) return {...outcome,taskStatus:'working',nextActor:'agent',taskReason:BACKGROUND_RUNNING_REASON};
  if (outcome.taskStatus !== 'working') return outcome;
  return {...outcome,taskStatus:'needs-attention',nextActor:'coordinator',taskReason:outcome.taskReason === BACKGROUND_RUNNING_REASON ? FINISHED_NOT_CLOSED_REASON : outcome.taskReason || FINISHED_NOT_CLOSED_REASON};
}
export function buildOverview(threads: readonly ProjectThread[], marks: Readonly<Record<string, boolean>>, outcomes: Readonly<Record<string, OutcomeView>> = {}): OverviewModel {
  const buckets = new Map<ThreadGroup, OverviewRow[]>();
  const unknown: ProjectThread[] = [];
  for (const thread of [...threads].sort(compareRows)) {
    const outcome = currentTaskOutcome(thread, outcomes[thread.id]);
    let classification: Classification;
    let group: ThreadGroup;
    // Absence is not exemption. The server alone derives the managed task axis.
    const exempt = thread.parentId === null || outcome?.taskManaged === false;
    if (exempt) {
      classification = classifyProjectThread(thread, marks[thread.id] === true || thread.archivedAt != null);
      group = classification.group === 'ready' ? 'idle' : classification.group;
      if (thread.parentId !== null && outcome?.taskManaged === false) {
        group = classification.group === 'resolved' ? 'resolved' : classification.group === 'needsYou' ? 'taskNeedsYou' : classification.group === 'error' ? 'error' : classification.group === 'queued' ? 'queued' : isThreadWorking(thread) ? 'working' : 'needsAttention';
        classification = {group,statusKey:group as StatusKey,clearResolved:false};
      }
    } else if (outcome?.taskStatus && outcome.taskStatus in TASK_GROUP) {
      const native = classifyProjectThread(thread, marks[thread.id] === true || thread.archivedAt != null);
      group = ['done','ready'].includes(outcome.taskStatus) && (marks[thread.id] === true || thread.archivedAt != null) ? 'resolved' : TASK_GROUP[outcome.taskStatus];
      if (native.group === 'resolved') group = 'resolved';
      else if (!['needs-you','blocked'].includes(outcome.taskStatus) && ['error','queued'].includes(native.group)) group = native.group;
      classification = {group, statusKey:group as import('../types').StatusKey, clearResolved:false};
    } else { unknown.push(thread); continue; }
    const rows = buckets.get(group) ?? [];
    rows.push({thread,classification,...(!exempt ? {outcome} : {})});
    buckets.set(group,rows);
  }
  const order: ThreadGroup[] = ['taskNeedsYou','working','needsAttention','blocked','error','queued',...GROUP_ORDER];
  const groups = order.flatMap(group=> {const rows=buckets.get(group); return rows?.length ? [{group,rows}] : [];});
  return {groups,unknown,total:threads.length,needsYou:(buckets.get('taskNeedsYou')?.length ?? 0)+(buckets.get('needsYou')?.length ?? 0),clearResolvedIds:[]};
}

/** Rows shown in a group after `pages` extra pages of `GROUP_PAGE_SIZE`, and what "Show N more" reveals. */
export function pageRows<T>(rows: readonly T[], pages: number): { visible: T[]; hidden: number; nextCount: number } {
  const limit = GROUP_PAGE_SIZE * (1 + Math.max(0, pages));
  const hidden = Math.max(0, rows.length - limit);
  return { visible: rows.slice(0, limit), hidden, nextCount: Math.min(hidden, GROUP_PAGE_SIZE) };
}

export type RelativeTime = { key: "row.time.now" } | { key: "row.time.minutes" | "row.time.hours" | "row.time.days"; n: number };

export function relativeTime(now: number, then: number): RelativeTime {
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return { key: "row.time.now" };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { key: "row.time.minutes", n: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: "row.time.hours", n: hours };
  return { key: "row.time.days", n: Math.floor(hours / 24) };
}
