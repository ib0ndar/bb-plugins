import type {EnabledProjectState} from '../types';
// Pure view model of the Threads panel: the app's live rows plus the server's outcome/mark facts, mapped onto the shared
// direction model (src/server/direction-model.ts). One row per direction; helpers only feed their direction.
import { hasFreshBackgroundWork } from "../background-activity";
import { buildDirectionModel, toModelNode, type DirectionModel, type ModelNode, type PanelRow } from "../server/direction-model";
import { isNoteChip, type Chip, type HelperState } from "../server/disposition";
import type { OutcomeView, ProjectThread } from "../types";
import { t } from "./strings";
import { STATE_WORD } from "./StatusMark";

export type { DirectionModel, PanelRow };
export const PANEL_GROUPS = ["needsYou", "failed", "working", "ready", "waiting", "resolved"] as const;
export type PanelGroup = typeof PANEL_GROUPS[number] | "quiet";

export function toPanelNode(thread: ProjectThread, resolved: boolean, outcome: OutcomeView | undefined, lastResult: string | undefined): ModelNode {
  return toModelNode({ id: thread.id, parentId: thread.parentId, title: thread.title, createdAt: thread.createdAt, activityAt: thread.latestAttentionAt || thread.updatedAt, lastActivityAt: Math.max(thread.latestAttentionAt || thread.updatedAt || 0, outcome?.reopenedAt ?? 0),
    unread: thread.isUnread, status: thread.status, pending: thread.hasPendingInteraction, queued: thread.queuedWork ?? "none", backgroundWork: thread.status === "idle" && hasFreshBackgroundWork(thread),
    archived: thread.archivedAt != null }, resolved, outcome, lastResult);
}

export function buildPanel(coordinatorId: string, threads: readonly ProjectThread[], marks: Readonly<Record<string, boolean>>,
  outcomes: Readonly<Record<string, OutcomeView>>, lastResults: Readonly<Record<string, string>>, now: number, cutover?: number, facts?:Pick<EnabledProjectState,'questions'|'turnOutcomes'>): DirectionModel {
  const nodes = threads.map(thread => toPanelNode(thread, marks[thread.id] === true, outcomes[thread.id], lastResults[thread.id])).map(n=>{const turnOutcome=facts?.turnOutcomes?.[n.id];
    // Same inputs as the server (`router.readState`): host activity, reopenedAt and the newest 2a record time.
    return {...n,nativeQuestion:facts?.questions?.[n.id],turnOutcome,lastActivityAt:Math.max(n.lastActivityAt??n.activityAt,turnOutcome?.outcome?.createdAt??0)};});
  const outbox = Object.fromEntries(threads.filter(thread => outcomes[thread.id]?.route?.queued).map(thread => [thread.id, 1]));
  const coordinator:ModelNode={id:coordinatorId,parentId:null,title:t('coordinator.title'),activityAt:outcomes[coordinatorId]?.since??0,managed:false,status:'idle',pending:!!facts?.questions?.[coordinatorId],nativeQuestion:facts?.questions?.[coordinatorId],route:outcomes[coordinatorId]?.route,queued:'none',backgroundWork:false,archived:false,resolved:false};
  return buildDirectionModel(coordinatorId, nodes, {coordinator, now, ...(cutover !== undefined ? { cutover } : {}), outbox });
}

/** The dot a helper chip or card shows; helpers are never one of the four owner states. */
export const helperDot = (state: HelperState): "working" | "failed" | "resolved" => state === "running" ? "working" : state === "failed" ? "failed" : "resolved";

export type CardView = { dot: PanelRow["state"] | "unread" | "unknown" | ReturnType<typeof helperDot>; wordKey?: string };

/** What a `::thread` card shows for one thread: a direction's owner state, a helper's running/ended/failed, nothing invented for Earlier. */
export function cardView(id: string, coordinatorId: string, threads: readonly ProjectThread[], marks: Readonly<Record<string, boolean>>,
  outcomes: Readonly<Record<string, OutcomeView>>, lastResults: Readonly<Record<string, string>>, now: number, cutover?: number, facts?:Pick<EnabledProjectState,'questions'|'turnOutcomes'>): CardView | undefined {
  const panel = buildPanel(coordinatorId, threads, marks, outcomes, lastResults, now, cutover,facts);
  const role = panel.roles[id];
  if (!role) return undefined;
  if (role.role === "earlier") return { dot: "unknown" };
  const rows = [...panel.needsYou, ...panel.failed, ...panel.waiting, ...panel.working, ...panel.ready, ...panel.quiet, ...panel.resolved].filter(row => !row.earlier);
  if (role.role === "direction") {
    const row = rows.find(r => r.id === id);
    return row ? { dot: row.state, wordKey: STATE_WORD[row.state] } : undefined;
  }
  const helper = rows.find(r => r.id === role.rootId)?.helpers.find(h => h.id === id);
  return helper ? { dot: helperDot(helper.state), wordKey: `card.helper.${helper.state}` } : undefined;
}

export function chipText(chip: Chip): string {
  switch (chip.kind) {
    case "failed": return t("panel.line.failed");
    case "failedTwice": return t("panel.line.failedTwice");
    case "helperFailed": return t("panel.line.helperFailed", { role: chip.role });
    case "retried": return t("panel.line.retried");
    case "deliveryFailed": return t("panel.line.deliveryFailed");
    case "looping": return t("panel.line.looping");
    case "waitingForYou": return t("panel.line.waitingForYou");
    case "asks": return chip.line ? t("panel.line.asks", { role: chip.role, line: chip.line }) : t("panel.line.asksNoLine", { role: chip.role });
    case "scheduled": return t("panel.line.scheduled", { at: new Date(chip.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) });
    case "queued": return t("panel.line.queued");
    case "staleBackground": return t(chip.notified ? "panel.line.staleBackgroundNotified" : "panel.line.staleBackground", { n: chip.minutes });
    case "quiet": return t("panel.line.quiet", { n: chip.days });
  }
}

/** A row's delivery notes (`delivery failed`, `not delivered: stopped`); the Task Board shows them under the row. */
export function rowNote(row: PanelRow): string | undefined {
  const notes = row.chips.filter(isNoteChip).map(chipText);
  return notes.length ? notes.join(" · ") : undefined;
}

/** Notes by direction id, over every row of the model. */
export function rowNotes(model: DirectionModel): Record<string, string> {
  const rows = [...model.needsYou, ...model.failed, ...model.waiting, ...model.working, ...model.ready, ...model.quiet, ...model.resolved];
  return Object.fromEntries(rows.flatMap(row => { const note = rowNote(row); return note ? [[row.id, note]] : []; }));
}

/** The one secondary line of a row: the reason it needs you, how long it waits, or its result; a note follows it, never replaces it. */
export function secondaryLine(row: PanelRow): string | undefined {
  const lead = row.chips.find(chip => chip.kind !== "quiet" && !isNoteChip(chip));
  const quiet = row.chips.find(chip => chip.kind === "quiet");
  const parts = lead ? [chipText(lead)] : [quiet ? chipText(quiet) : undefined, row.state === "ready" || row.state === "resolved" ? row.resultLine : undefined];
  const line = [...parts, rowNote(row)].filter(Boolean);
  return line.length ? line.join(" · ") : undefined;
}
