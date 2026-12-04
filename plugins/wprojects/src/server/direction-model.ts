import { resultPreview } from './report-message';
// Depth rule and panel grouping, pure. The role of a thread comes from its parent chain and project-child
// metadata only (plan section 3.1). The server and the app both map their rows to `ModelNode` and share this code.
import { disposition, type Chip, type HelperFacts, type HelperView, type OwnerState, type Disposition } from "./disposition";
import {buildWaiting,type WaitingProjection,type NativeQuestion} from './waiting';
import {reportedOutcome,type TurnOutcome} from './work-outcome-view';
import type { OutcomeView, RouteView, ThreadStatus } from "../types";

export interface ModelNode {
  id: string;
  parentId: string | null;
  title: string;
  /** Unknown creation time never demotes a managed child to Earlier. */
  createdAt?: number;
  /** Displayed row time and order. */
  activityAt: number;
  /** The one quiet measure (`close-and-sweep`): latest of the host's real activity, a reopen and the newest 2a record. Absent: `activityAt`. */
  lastActivityAt?: number;
  /** Project-child metadata is present. */
  managed: boolean;
  role?: string;
  status: ThreadStatus;
  unread?: boolean;
  pending: boolean;
  question?: string;
  nativeQuestion?: NativeQuestion;
  turnOutcome?: TurnOutcome;
  queued: "none" | "waiting" | "failed";
  backgroundWork: boolean;
  archived: boolean;
  resolved: boolean;
  /** Platform routing facts: loop cap, retry state, delivery failure. */
  route?: RouteView;
  lastResult?: string;
}

/** The raw facts of one thread, as the host reports them; the server and the app each read these from their own source. */
export interface NodeFacts {
  id: string; parentId: string | null; title: string; createdAt?: number; activityAt: number; lastActivityAt?: number;
  status: ThreadStatus; unread?: boolean; pending: boolean; queued?: "none" | "waiting" | "failed"; backgroundWork: boolean; archived: boolean;
}

/** Shared activity clock for the `quiet` chip (3 days) and read-only quiet-age advisory (7 days). */
export const nodeQuietAt = (n: Pick<ModelNode, "activityAt" | "lastActivityAt">): number => n.lastActivityAt ?? n.activityAt;
export const subtreeQuietAt = (root: Pick<ModelNode, "activityAt" | "lastActivityAt">, below: readonly Pick<ModelNode, "activityAt" | "lastActivityAt">[]): number => Math.max(nodeQuietAt(root), ...below.map(nodeQuietAt));

const firstLine = (text: string | undefined): string | undefined => text?.split("\n").map(s => s.trim()).find(Boolean);

/** The single mapping from raw facts plus the outcome view to a model node, so the panel and the attention count agree. */
export function toModelNode(facts: NodeFacts, resolved: boolean, outcome: OutcomeView | undefined, lastResult: string | undefined, nativeQuestion?:NativeQuestion, turnOutcome?:TurnOutcome): ModelNode {
  const result = firstLine(lastResult);
  return { nativeQuestion,turnOutcome, id: facts.id, parentId: facts.parentId, title: facts.title, ...(facts.createdAt !== undefined ? { createdAt: facts.createdAt } : {}), activityAt: facts.activityAt, ...(facts.lastActivityAt !== undefined ? { lastActivityAt: facts.lastActivityAt } : {}),
    unread: facts.unread, managed: outcome?.taskManaged === true, ...(outcome?.role ? { role: outcome.role } : {}), status: facts.status, pending: facts.pending,
    queued: facts.queued ?? "none", backgroundWork: facts.backgroundWork, archived: facts.archived, resolved,
    ...(outcome?.route ? { route: outcome.route } : {}), ...(result ? { lastResult: result } : {}) };
}

export type ThreadRole = "direction" | "helper" | "earlier";
export interface PanelRow {
  id: string;
  title: string;
  unread?: boolean;
  state: OwnerState;
  chips: Chip[];
  resultLine?: string;
  at: number;
  running: number;
  helpers: HelperView[];
  /** The thread that holds the pending input, or the row's own thread. */
  openId: string;
  quiet: boolean;
  /** Earlier/unmanaged modifier on an ordinary row in its real state. */
  earlier?: { role: string };
}
export interface DirectionModel {
  projection: WaitingProjection;
  agents: Record<OwnerState, number>;
  needsYou: PanelRow[];
  failed: PanelRow[];
  waiting: PanelRow[];
  working: PanelRow[];
  ready: PanelRow[];
  quiet: PanelRow[];
  resolved: PanelRow[];
  roles: Record<string, { role: ThreadRole; rootId: string }>;
  /** One attention entry per asking thread, coordinator included. */
  attention: number;
}

export interface ModelOptions {
  coordinator?: ModelNode;
  coordinatorId?: string;
  coordinatorFailure?: string;
  now: number;
  /** Epoch ms stored on the first activation of owner-only-resolve; children created before it are Earlier. */
  cutover?: number;
  outbox?: Readonly<Record<string, number>>;
}

const byRecent = (a: PanelRow, b: PanelRow) => b.at - a.at || (a.id < b.id ? -1 : 1);
const currentDirection = (n: ModelNode, coordinatorId: string | undefined, cutover: number | undefined) =>
  n.managed && n.parentId === coordinatorId && (cutover === undefined || n.createdAt === undefined || n.createdAt >= cutover);
const helperFacts = (n: ModelNode): HelperFacts => ({ id: n.id, role: n.role ?? "helper", title: n.title, status: n.status, pending: n.pending,
  ...(n.question ? { question: n.question } : {}), queued: n.queued, backgroundWork: n.backgroundWork, updatedAt: n.activityAt,
  ...(n.route?.failedTwice ? { failedTwice: true } : {}), ...(n.route?.retrying ? { retrying: true } : {}) });

/** The earliest stale-background mark among a direction's threads; the coordinator counts as told only when every marked thread was reported. */
function staleOf(nodes: readonly ModelNode[]): { staleBackground?: { since: number; notified: boolean } } {
  const marks = nodes.filter(n => !n.archived && !n.resolved).map(n => n.route?.staleBackground).filter((m): m is NonNullable<typeof m> => !!m);
  return marks.length ? { staleBackground: { since: Math.min(...marks.map(m => m.since)), notified: marks.every(m => m.notified) } } : {};
}

export function buildDirectionModel(coordinatorId: string, nodes: readonly ModelNode[], options: ModelOptions): DirectionModel {
  const children = new Map<string, ModelNode[]>();
  for (const n of nodes) if (n.parentId !== null) children.set(n.parentId, [...(children.get(n.parentId) ?? []), n]);
  const subtree = (rootId: string): ModelNode[] => {
    const seen = new Set<string>([rootId, coordinatorId]); const out: ModelNode[] = []; const queue = [rootId];
    while (queue.length) for (const c of children.get(queue.shift()!) ?? []) if (!seen.has(c.id)) { seen.add(c.id); out.push(c); queue.push(c.id); }
    return out;
  };
  const model: DirectionModel = { projection:{revision:'',attention:[],ready:[]}, agents: { needsYou: 0, failed: 0, working: 0, ready: 0, waiting: 0, resolved: 0 }, needsYou: [], failed: [], waiting: [], working: [], ready: [], quiet: [], resolved: [], roles: {}, attention: 0 };
  for (const root of children.get(coordinatorId) ?? []) {
    const below = subtree(root.id);
    const isDirection = currentDirection(root,coordinatorId,options.cutover);
    const rootRole: ThreadRole = isDirection ? "direction" : "earlier";
    model.roles[root.id] = { role: rootRole, rootId: root.id };
    for (const n of below) model.roles[n.id] = { role: isDirection ? "helper" : "earlier", rootId: root.id };
    const d: Disposition = disposition({
      now: options.now, status: root.status, pending: root.pending, queued: root.queued, backgroundWork: root.backgroundWork,
      outbox: options.outbox?.[root.id] ?? 0, loop: isDirection && !!root.route?.loop,
      ...(root.route?.retrying ? { retrying: true } : {}), ...(root.route?.retried ? { retried: true } : {}), ...(root.route?.failedTwice ? { failedTwice: true } : {}),
      ...(root.route?.deliveryFailed ? { deliveryFailed: true } : {}), ...staleOf([root, ...below]), ...(root.route?.sendAt !== undefined ? { sendAt: root.route.sendAt } : {}),
      resolved: root.resolved, archived: root.archived, lastActivityAt: subtreeQuietAt(root, below),
      helpers: below.filter(n => !n.resolved && !n.archived).map(helperFacts), ...(root.question ? { question: root.question } : {}),
    });
    const row: PanelRow = { id: root.id, title: root.title, unread: root.unread, state: d.state, chips: d.chips, at: Math.max(root.activityAt, ...below.map(n => n.activityAt)),
      running: d.running, helpers: d.helpers, openId: d.openId ?? root.id, quiet: d.quiet, resultLine: nodeResultLine(root) };
    if (!isDirection) row.earlier = { role: root.role ?? "thread" };
    (d.state === "ready" && d.quiet ? model.quiet : model[d.state]).push(row);
  }
  for (const list of [model.needsYou, model.failed, model.working, model.ready, model.quiet, model.waiting, model.resolved]) list.sort(byRecent);
  const seen = new Set<string>();
  for (const n of nodes) {
    if (!model.roles[n.id] || seen.has(n.id)) continue;
    seen.add(n.id);
    const own = ownDisposition(n, {...options,coordinatorId});
    if (own.state === "ready" && model.roles[n.id]!.rootId !== n.id) continue;
    model.agents[own.state]++;
  }
  model.projection=buildWaiting(nodes,model.roles,options.coordinator);
  model.attention = model.projection.attention.length;
  model.agents.needsYou = model.projection.attention.filter(entry=>entry.kind==='question').length;
  return model;
}

/** A row uses the latest completed work turn (progress included); historical prose never overrides current work. */
export function nodeResultLine(node: ModelNode): string | undefined {
  const summary = reportedOutcome(node.id, node.turnOutcome)?.summary
    ?? (node.turnOutcome?.hasAnyOutcome === false ? node.lastResult : undefined);
  return summary ? resultPreview(summary) : undefined;
}

/** Counts each represented thread's own facts once; parent roll-up is display only. */
export function agentCounts(model: DirectionModel): Record<OwnerState, number> { return { ...model.agents }; }

/** Own state shared by pulse counts and tree rows; no descendant roll-up. */
export function ownDisposition(n: ModelNode, options: ModelOptions): Disposition {
  return disposition({now: options.now, status: n.status, pending: n.pending, queued: n.queued,
      sendAt: n.route?.sendAt, backgroundWork: n.backgroundWork, outbox: options.outbox?.[n.id] ?? 0,
      loop: currentDirection(n,options.coordinatorId,options.cutover) && !!n.route?.loop, retrying: n.route?.retrying,
      failedTwice:n.route?.failedTwice, deliveryFailed:n.route?.deliveryFailed, retried:n.route?.retried, staleBackground:n.route?.staleBackground,
      resolved: n.resolved, archived: n.archived, lastActivityAt: nodeQuietAt(n), helpers: []});
}
