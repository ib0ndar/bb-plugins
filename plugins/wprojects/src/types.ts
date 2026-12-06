import type {StateReadCaller,StateRecoveryCause} from './state-read-caller';
import type { ShellRpc as importShellRpc } from "./shell-contract";
// Shared contract of the WProjects plugin (M2 + M3 profiles).
//
// Rules for everyone:
// - Only the two adapter files import experimental SDK names or build SDK argument objects.
// - This file has no runtime imports: types, constants and platform-independent envelope parsers only. It may be
//   imported from both bundles (the app and server SDKs cannot share a bundle, types can).
// - The adapter interfaces below are the minimum each side relies on. The owner of an adapter file
//   may export extra helpers from it without touching this file.
import type { ComponentType } from "react";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PLUGIN_ID = "wprojects";
/** Directive name: the coordinator writes `::thread{id=thr_...}` on its own line. */
export const THREAD_DIRECTIVE = "thread";
/** Fixed tab id of the Overview in the coordinator thread's right panel. */
export const OVERVIEW_TAB_ID = "overview";
/** Upper bound of a child report sent to the coordinator. */
export const REPORT_MAX_CHARS = 4000;
/** bb silently drops everything past this in contributed instructions. */
export const INSTRUCTIONS_HARD_LIMIT = 4096;
/** The injected brain pointer stays well under the hard limit. */
export const POINTER_MAX_CHARS = 3500;
/** Cap of `instructions.md` in the brain. */
export const BRAIN_INSTRUCTIONS_MAX_CHARS = 16000;
/** Rows per group in the Overview before "Show N more". */
export const GROUP_PAGE_SIZE = 20;
export const DEFAULT_CAPS: Readonly<Caps> = { maxSpawns: 500, maxReports: 2000, maxChildren: 10 };

/** Names of the agent tools registered by the server (P2). One tool per operation. */
export const TOOL_NAMES = {
  profiles: "wprojects_profiles",
  profileFork: "wprojects_profile_fork",
  profileRevert: "wprojects_profile_revert",
  profilePromote: "wprojects_profile_promote",
  applyPack: "wprojects_apply_pack",
  queue: "wprojects_queue",
  sweep: "wprojects_sweep",
  spawn: "wprojects_spawn",
  send: "wprojects_send",
  report: "wprojects_report",
  outcome: "wprojects_outcome",
  decide: "wprojects_decide",
  resolve: "wprojects_resolve",
  pause: "wprojects_pause",
  resume: "wprojects_resume",
  restart: "wprojects_restart",
  post: "wprojects_post",
  wake: "wprojects_wake",
  remember: "wprojects_remember",
} as const;
export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

/** Server RPC method names (app to server). Shapes: `WProjectsRpc`. */
export const RPC_METHODS = {
  state: "state",
  setPaused: "setPaused",
  restart: "restart",
} as const;

/** Realtime channel the server publishes on when `ProjectState` changes; the app refreshes on it. */
export const STATE_CHANNEL = "state";

/** Plugin KV keys, retained across reloads. */
export const KV_KEYS = {
  directionQueuePrefix: "dq:", directionBriefPrefix: "dq-brief:", directionConfigPrefix: "dq-config:",
  /** `CloseSweepState` per project: `close-sweep:<projectId>`; lab-only `CloseConfig` under `close-config`. */
  closeSweepPrefix: "close-sweep:", closeConfig: "close-config",
  /** `CustodyRecord` per coordinator close: `close-custody/v1/<rootThreadId>/<closedAt>` (`server/close-custody.ts`). */
  closeCustodyPrefix: "close-custody/v1/",
  /** Already-cleared restart delivery intent per thread; uncleared intents are never resumed. */
  restartSeedPrefix: "service-restart-seed:",
  /** `ProjectCounters` per project: `counters:<projectId>`. */
  countersPrefix: "counters:",
  /** Coordinator rhythm (`server/rhythm.ts`): `RhythmCount` per project and local day, the one `ArmedSlot`, the `SlotItem` journal and the posted turns per project. */
  rhythmCountPrefix: "rhythm-count:", rhythmSlotPrefix: "rhythm-slot:", rhythmItemsPrefix: "rhythm-items:", rhythmPostedPrefix: "rhythm-posted:",
  /** `LastResult` per child: `lastresult:<childId>`. */
  lastResultPrefix: "lastresult:",
  /** Chosen `SummaryModel` per project, or null for Off: `summarymodel:<projectId>`. */
  summaryModelPrefix: "summarymodel:",
  /** Hidden summarizer thread per project: `summarizer:<projectId>` -> `SummarizerThread`. */
  summarizerPrefix: "summarizer:",
  /** Epoch ms of the plugin's first activation, stored once: coordinator children created at or after it are directions. */
  directionCutover: "direction-cutover",
  /** Platform routing (`platform-routing`): outbox per coordinator, hold/loop/delivered per direction, wake and retry per thread. */
  routeOutboxPrefix: "route-outbox:", routeHoldPrefix: "route-hold:", routeReturnedPrefix: "route-returned:", routeLoopPrefix: "route-loop:", routeDeliveredPrefix: "route-delivered:",
  routeWakePrefix: "route-wake:", routeRetryPrefix: "route-retry:", routeSeenPrefix: "route-seen:",
  /** `genui-choices-stay-live`: `true` while the coordinator's latest reply leaves the owner an open choice; digests wait. */
  routeChoicePrefix: "route-choice:",
  /** Stale background signal (`stale-background-signal`): one episode record per thread, `route-stale:<threadId>`. */
  routeStalePrefix: "route-stale:",
  /** Lab-only thresholds of the stale-background signal: `{ afterMinutes, repeatMinutes }`. */
  routeStaleConfig: "route-stale-config",
  /** Helper digest (`direction-leads`): outbox per coordinator holding entries for all its directions, delivered keys per direction. */
  helperOutboxPrefix: "helper-outbox:", helperDeliveredPrefix: "helper-delivered:", helperHandledPrefix: "helper-handled:",
  routeReconcileCutoverPrefix: "route-reconcile-cutover:",
  /** Project memory (`project-memory`): thread ids per project whose Claude auto memory could not be redirected: `memory-redirect:<projectId>` -> string[]. */
  memoryRedirectPrefix: "memory-redirect:",
  /** Owner-stamped hash of the instructions `## Deviations` section (`coordinator-reopen-waiver`): `deviations-stamp:<projectId>` -> sha256 hex. Only the owner's Brain save writes it. */
  deviationsStampPrefix: "deviations-stamp:",
  /** Coordinator rotation (`coordinator-rotation`): `RotationRecord` per project, the owner's last project-chat messages, and the per-turn context samples. */
  rotationPrefix: "rotation:", rotationOwnerPrefix: "rotation-owner:", rotationSamplesPrefix: "rotation-samples:",
  /** Per-install HMAC key of delivery descriptors (`server/delivery-descriptor.ts`), base64url of 32 random bytes; written once, never rotated. */
  deliveryKey: "delivery-key",
} as const;
/** Error code of a send whose sender thread no longer exists; the plugin never falls back to a sender-less send. */
export const INVALID_SENDER = "invalid-sender";

/** One-line result shown under a child in Overview; `message` is the fallback taken from the final message. */
export interface LastResult { turn: number; at: number; text: string; source: "summary" | "message" }
export interface SummaryModel { providerId: string; model: string }
export interface SummarizerThread extends SummaryModel { threadId: string }
export const LAST_RESULT_MAX_CHARS = 200;

// ---------------------------------------------------------------------------
// project.json, counters, thread metadata
// ---------------------------------------------------------------------------

export type ProviderId = "claude-code" | "codex" | (string & {});
export type PermissionMode = "accept-edits" | "auto" | "full";
/** bb accepts any provider-specific string; common values are low, medium, high. */
export type Effort = string;

export interface ModelChoice {
  serviceTier?: string;
  providerId: ProviderId;
  model: string;
  effort: Effort;
  /** Applies to spawned threads only. Absent: use the provider default. */
  permissionMode?: PermissionMode;
}

export interface Caps {
  /** Total plugin spawns allowed for the project, over its whole life. */
  maxSpawns: number;
  /** Rollback compatibility field for the previous release. */
  maxReports?: number;
  sendsPerWindow?: number;
  /** Optional per-project sliding-window limits and duration. */
  spawnsPerWindow?: number;
  windowMs?: number;
  /** Children running at the same time. Optional extra. */
  maxChildren?: number;
}

/** `<brain>/project.json`. Owner-editable; the server validates on read. */
export interface ProjectConfig {
  board?: {indexLines?:number;cardChars?:number;startReadChars?:number;[key:string]:unknown};
  version: 1;
  projectId: string;
  /** Defaults for the coordinator thread (strong model, low effort). */
  coordinator: ModelChoice & { language?: string };
  /** Defaults for spawned children unless the tool call overrides them. */
  threads: ModelChoice;
  /** Null until `bb wprojects coordinator` runs. One coordinator per project. */
  coordinatorThreadId: string | null;
  paused: boolean;
  caps: Caps;
  /** Maximum running descendants per provider; absent means no provider cap. */
  limits?: { perProvider?: Record<string, number> };
  /** Base branch for child worktrees. Absent: the project's default branch. */
  baseBranch?: string;
  /** ISO timestamp of `enable`. */
  createdAt?: string;
  /** Optional coordinator rhythm block, stored raw; parsed by `readRhythm` (`server/rhythm.ts`). */
  rhythm?: unknown;
}

/** Persisted in plugin KV under `counters:<projectId>`. Reserved before any await, written before the call. */
export interface ProjectCounters {
  spawnsUsed: number;
  spawnTimes?: number[];
  sendTimes?: number[];
  reportsSent?: number;
}

/** Metadata keys written only by a plugin close; every reopen and every non-plugin resolve removes them. */
export const CLOSE_KEYS = ["closeReason", "closedAt", "verifiedCloseId", "closeCustodyId"] as const;

/** Caller kind recorded with a resolve or reopen. `tool` = the plugin's own tool or runtime (explicit coordinator resolution/reopen and descendant cascade); `unknown` = any RPC client or the resolved-chat sweep, because the SDK separates only `plugin` from `client` (app, CLI and agents alike). `app` and `cli` are reserved: nothing can observe them today. */
export type ResolverKind = "app" | "cli" | "tool" | "unknown";

/** This plugin's thread metadata namespace (bb.sdk.threads.get/updatePluginMetadata). */
export interface ThreadMetadata {
  directionQueue?: { queueId: string; itemId: string; claimId: string };
  serviceTier?: string;
  coordinatorAttemptId?: string;
  coordinatorBootstrapToken?: string;
  coordinatorBootstrapReleased?: boolean;
  /** Set on the coordinator thread. */
  coordinator?: boolean;
  /** Set on children the plugin spawned. */
  projectChild?: boolean;
  resolved?: boolean;
  /** Durable resolution epoch; archive eligibility begins 72 hours later. */
  resolvedAt?: number;
  /** Who resolved the thread: `tool` for explicit plugin resolution/cascade, `unknown` for any RPC client (owner UI, CLI or agent alike; see `ResolverKind`). */
  resolvedBy?: ResolverKind;
  /** Who reopened it, and when; cleared by the next resolve. */
  reopenedBy?: ResolverKind;
  reopenedAt?: number;
  /** Compatibility archive guard for historical quiet and verified closes; grants no quiet-time closure authority. */
  closeReason?: "quiet";
  closedAt?: number;
  /** Active audit binding; quiet is the rollback-compatible archive guard, not proof. */
  verifiedCloseId?: string;
  /** Root of a coordinator close: id of its custody record (`KV_KEYS.closeCustodyPrefix`); the record outlives a reopen. */
  closeCustodyId?: string;
  /** Set by the sweep just before it archives a root Chat; seen on an active thread it means the owner unarchived it. */
  autoArchivedAt?: number;
  archiveBlockedReason?: string;
  archiveBlockedAt?: number;
  archiveNotifiedReason?: string;
  reopenPending?: boolean;
  reopenRequestId?: string;
  /** Role string given at spawn; also the name of `roles/<id>.md` when that file exists. */
  role?: string;
  /** The coordinator thread that spawned this child. */
  coordinatorThreadId?: string;
  /** Set on a direction the owner started with New direction; `platform-routing` reads it to start the direction held by the owner. */
  createdBy?: "owner";
  /** Set on a helper spawned under a direction (its immediate parent is that direction) or on a coordinator-commissioned reviewer (a direct child of the coordinator). */
  parentRole?: "direction" | "reviewer";
  /** Set with parentRole: the direction that owns this helper; a direction may address only helpers that name it. */
  directionThreadId?: string;
  /** A reviewer's target: the direction it was commissioned to review (coordinator-commissioned-review). */
  reviewFor?: string;
  /** Set when the plugin forwarded a message to the child. */
  forwarded?: boolean;
  profileId?: string;
  providerId?: string;
  model?: string;
  effort?: string;
  fallbackFrom?: string;
  /** Internal receipt for reconciling a failed spawn response. */
  spawnAttemptId?: string;
}

// ---------------------------------------------------------------------------
// Thread status classification (app side, pure)
// ---------------------------------------------------------------------------

export type ThreadStatus = "active" | "error" | "idle" | "pending" | "starting" | "stopping";
export const RUNNING_CHILD_STATUSES: readonly ThreadStatus[] = ["starting", "active", "pending", "stopping"];
/** Mirrors bb's `PluginSidebarThreadIndicator`; unknown values are treated as "none". */
export type ThreadIndicator =
  | "background-agent"
  | "background-command"
  | "draft"
  | "none"
  | "plan-mode"
  | "queued-failed"
  | "queued-waiting"
  | "runtime"
  | "unread-error"
  | "unread-success"
  | "waiting-for-input"
  | "workflow"
  | "working-draft";

export type ThreadGroup = "failed" | "waiting" | "taskNeedsYou" | "working" | "needsAttention" | "blocked" | "error" | "queued" | "needsYou" | "running" | "ready" | "idle" | "resolved" | "quiet";
/** Suffix of `row.status.*` / `card.status.*` string keys. */
export type StatusKey = "taskNeedsYou" | "working" | "needsAttention" | "blocked" | "error" | "queued" | "needsYou" | "running" | "starting" | "stopping" | "ready" | "idle" | "background" | "resolved";

export interface ClassifyInput {
  resolved: boolean;
  status: ThreadStatus;
  hasPendingInteraction: boolean;
  isUnread: boolean;
  /** Running background commands; an idle thread with some is Idle with its own status line. */
  backgroundCommands: number;
  queuedWork?: "none" | "waiting" | "failed";
}

export interface Classification {
  group: ThreadGroup;
  statusKey: StatusKey;
  /** Compatibility field; always false. Request-driven reopen belongs to the serialized server operation. */
  clearResolved: boolean;
}

/** Order: resolved > pending interaction > starting/active/stopping > unread > idle (with the resolved-reopen rule). */
export type ClassifyThread = (input: ClassifyInput) => Classification;

/** A thread as the app sees it: plain data copied from bb's sidebar view. */
export interface ProjectThread {
  lastReadAt?: number | null;
  id: string;
  /** WProjects builds a thread href only through threadHref, a compatibility mapping until the SDK exposes a native href builder. */
  href?: string;
  archivedAt?: number | null;
  /** Native bb pin metadata; shared with the sidebar, never a second preference. */
  pinnedAt?: number | null;
  title: string;
  parentId: string | null;
  status: ThreadStatus;
  hasCurrentFailure?: boolean;
  hasPendingInteraction: boolean;
  isUnread: boolean;
  backgroundCommands: number;
  backgroundAgents?: number;
  backgroundActivityAt?: number;
  queuedWork?: "none" | "waiting" | "failed";
  indicator: ThreadIndicator;
  /** bb's accessible label for the indicator, or null. */
  indicatorLabel: string | null;
  providerId: string;
  environmentId?: string | null;
  branchName?: string | null;
  model?: string | null;
  effort?: string | null;
  profileId?: string;
  fallbackFrom?: string;
  serviceTier?: string;
  /** Epoch ms. Rows sort by `updatedAt` descending. The host also moves it when the owner reads the thread. */
  updatedAt: number;
  /** Epoch ms of the last real activity; reading does not move it. Zero or absent: use `updatedAt`. */
  latestAttentionAt?: number;
  /** Native status transitions can advance even when the attention clock stays put. */
  statusChangedAt?: number;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Server state the app reads (read-only) and the actions it may request
// ---------------------------------------------------------------------------

/** Disabled state does not read project.json or invent counter/cap values. Null RPC: calling thread missing. */
export type ProjectState = DisabledProjectState | EnabledProjectState;
export interface StateBoundary {
  /** Positive relative delay from the display facts' evaluation clock, never response settlement. */
  readonly nextChangeInMs?:number;
  /** Opaque stable identity JSON.stringify([kind, subjectId, deadlineMs]). */
  readonly nextChangeKey?:string;
}
export interface DisabledProjectState extends StateBoundary {
  readonly enabled: false;
  readonly projectId: string;
  readonly next: string;
}
export interface ProjectLimits {
  spawns: {used:number;cap?:number};
  children: {used:number;cap?:number};
  perProvider: {provider:string;used:number;cap:number}[];
}
export const FINISHED_NOT_CLOSED_REASON = "finished, not closed";
export type TaskStatus = "queued" | "error" | "needs-you" | "working" | "needs-attention" | "blocked" | "ready" | "done";
export interface TaskStatusView { taskStatus: TaskStatus; taskReason?: string; nextActor: string | null }
/** Routing facts of one thread, read from the platform router (`platform-routing`). */
export interface RouteView { failureAt?:number; loopAt?:number; failureId?:string; loop: boolean; retrying: boolean; retried: boolean; failedTwice: boolean; deliveryFailed?: boolean; /** An outcome of this direction is in the pending set. */ queued?: boolean; /** The only pending outcome waits for a native parent choice. */ deliveryDeferred?: "parent-choice"; sendAt?: number;
  /** An idle thread of this direction (or the direction itself) keeps a background task quiet past the stale threshold; `notified` once the coordinator was told. */
  staleBackground?: { since: number; tasks: number; notified: boolean } }
/** One thread's row of the read model: derived task axis plus routing facts (`platform-routing`); nothing an agent declared. */
export interface OutcomeView extends Partial<TaskStatusView> { route?: RouteView; role?: string; taskManaged?: boolean; since: number;
  /** Owner reopen time: an input of the one activity measure (`lastActivityAt`), so the quiet chip and the close rule read the same clock. */
  reopenedAt?: number }
/** What the owner and the 7-day metric read about rotation; the source is `src/server/rotation.ts`. */
export interface RotationState {
  status: "ready" | "unavailable";
  /** Context tokens at the last coordinator turn end. */
  usedTokens?: number;
  lastRotatedAt?: number;
  /** Brain-relative path of the newest handoff. */
  lastHandoff?: string;
  /** Last seven days: rotations, and the median and 90th percentile of the context at turn end. */
  rotations7d: number; samples7d: number; contextP50?: number; contextP90?: number;
}
export interface EnabledProjectState extends StateBoundary {
  /** Fresh presentation proof only; never persisted in the Tasks display snapshot. */
  readonly helperProgress?: import('./app/thread-row-model').HelperProgress;
  /** Additive scope labels; older servers omit them. Counts below are coordination, not Tasks groups. */
  readonly readSemantics?: import('./server/read-status').ReadStatus['readSemantics'];
  readonly tasksBoard?: import('./server/read-status').ReadStatus['tasksBoard'];
  readonly board?: {version:number;rules:string;threads:{id:string;board:number|null;rules:string|null;behind:number|null;signal:"available"|"unavailable"|"unknown"}[]};
  queues?: QueuesView;
  /** Epoch ms of the direction cutover mark; older coordinator children are Earlier. Absent when unread. */
  readonly waiting?: import('./server/waiting').WaitingProjection;
  readonly questions?: Record<string,import('./server/waiting').NativeQuestion>;
  readonly turnOutcomes?: Record<string,import('./server/work-outcome-view').TurnOutcome>;
  readonly directionCutover?: number;
  readonly outcomes?: Record<string, OutcomeView>;
  readonly attentionCount?: number;
  readonly agents?: Record<import("./server/disposition").OwnerState, number> & {unread?:number};
  readonly running?: { used: number; cap?: number };
  readonly rows?: Partial<Record<import("./server/disposition").OwnerState, number>>;
  /** Latest result line per current child (id -> text); absent when none is recorded. */
  readonly lastResults?: Readonly<Record<string, string>>;
  readonly limits?: ProjectLimits;
  readonly enabled: true;
  readonly next: string | null;
  readonly coordinatorStatus?: "none" | "ready" | "missing" | "unavailable";
  readonly message?: string;
  readonly implicitProfile?: boolean;
  readonly reachedCaps?: { counter: string; used: number; cap: number; path: string }[];
  readonly rateWindows?: { spawn: { used: number; cap: number; nextAt: number | null } };
  readonly projectId: string;
  readonly coordinatorThreadId: string | null;
  readonly paused: boolean;
  readonly spawnsUsed: number;
  /** Absolute brain directory. */
  readonly brainPath: string;
  readonly profilesExcluded?: number;
  /** Coordinator rotation: context threshold facts; `unavailable` when the provider reports no usage (`coordinator-rotation`). */
  readonly rotation?: RotationState;
  /** Threads that start on Claude Code's default auto memory because the redirect into the brain could not be written (remote host, unreadable settings, repeated conflict). */
  readonly memoryRedirectUnavailable?: string[];
  readonly configurationErrors?: string[];
  readonly configurationNotices?: string[];
  /** Legacy permission-mode diagnostic; not evidence of brain readability. */
  readonly claudeAcceptEditsInPlay: boolean;
  /** Content versions of this answer (`versioned-project-state`); older servers and `setPaused` omit them. */
  readonly version?: string;
  readonly sectionVersions?: SectionVersions;
}

/** Closed section list of an enabled state; each version hashes only its section's content (README § Versioned state). */
export const STATE_SECTIONS = ['summary', 'attention', 'outcomes', 'settledOutcomes', 'queues', 'board', 'rotation'] as const;
export type StateSection = typeof STATE_SECTIONS[number];
export type SectionVersions = Readonly<Record<StateSection, string>>;
type SectionedField = Exclude<keyof EnabledProjectState, keyof StateBoundary | 'version' | 'sectionVersions'>;
/** Every content field of an enabled state belongs to exactly one section; `outcomes` splits into live and `settledOutcomes`. */
export const STATE_SECTION_FIELDS: Readonly<Record<SectionedField, Exclude<StateSection, 'settledOutcomes'>>> = {
  enabled: 'summary', projectId: 'summary', next: 'summary', message: 'summary', coordinatorStatus: 'summary', coordinatorThreadId: 'summary',
  paused: 'summary', rateWindows: 'summary', spawnsUsed: 'summary', limits: 'summary', reachedCaps: 'summary', running: 'summary',
  agents: 'summary', attentionCount: 'summary', rows: 'summary', implicitProfile: 'summary', memoryRedirectUnavailable: 'summary',
  brainPath: 'summary', profilesExcluded: 'summary', configurationErrors: 'summary', configurationNotices: 'summary',
  claudeAcceptEditsInPlay: 'summary', readSemantics: 'summary', tasksBoard: 'summary',
  waiting: 'attention', questions: 'attention', turnOutcomes: 'attention', helperProgress: 'attention', lastResults: 'attention', directionCutover: 'attention',
  outcomes: 'outcomes', queues: 'queues', board: 'board', rotation: 'rotation',
};
/** Sent known versions; `{}` means "I understand versions and hold none". */
export type KnownSections = Partial<Record<StateSection, string>>;
/** The sections in `changed` replace the held ones whole; a field absent from a changed section was removed. */
export type ProjectStateDelta = StateBoundary & Partial<Omit<EnabledProjectState, keyof StateBoundary>> & {
  readonly enabled: true; readonly projectId: string; readonly delta: true; readonly changed: StateSection[];
  readonly version: string; readonly sectionVersions: SectionVersions; readonly settledOutcomes?: Record<string, OutcomeView>;
};
export interface ProjectStateUnchanged extends StateBoundary {
  readonly enabled: true; readonly projectId: string; readonly unchanged: true; readonly version: string; readonly sectionVersions: SectionVersions;
}
/** What the two state RPCs answer: the full state without `known`, else a delta or an unchanged answer. */
export type ProjectStateAnswer = ProjectState | ProjectStateDelta | ProjectStateUnchanged;

/** Authenticated owner-app RPCs validate explicit targets. Tool/CLI invoke paths separately validate caller-thread authority; shell RPCs grant no coordinator role. */
export interface WProjectsRpc extends importShellRpc {
  /** Owner UI only (New direction): managed spawn path under the coordinator; a refusal is thrown as a conflict with its text. */
  boardArchive: { input: { coordinatorId:string; offset:number; limit:number }; output: { rows:ProjectThread[] } };
  createDirection: { input: { coordinatorId: string; result: string; task: string; profile?: string }; output: { ok: true; threadId: string } };
  coordinatorIdentity: { input: { threadId: string }; output: { isCoordinator: boolean } };
  cardTarget: { input: { threadId: string; targetId: string }; output: "ready" | "missing" | "foreign" | "malformed" };
  childAccess: { input: { threadId: string; targetId: string }; output: "ready" | "missing" | "foreign" | "malformed" };
  /** Display joins remain compatible with older clients; current app demand is fresh. */
  projectState: { input: { projectId: string; fresh?: boolean; caller?: StateReadCaller; recovery?:StateRecoveryCause; known?: KnownSections }; output: ProjectStateAnswer };
  state: { input: { threadId: string; fresh?: boolean; caller?: StateReadCaller; recovery?:StateRecoveryCause; known?: KnownSections }; output: ProjectStateAnswer | null };
  setPaused: { input: { threadId: string; paused: boolean }; output: ProjectState };
  restart: { input: { threadId: string }; output: { ok: true } };
}

export type RemoteStatus = "loading" | "ready" | "error";

export interface ProjectStateResult {
  /** Adapter-only stream observation; never an RPC fact or action/proof guard. */
  displayFreshness?: 'disconnected' | 'recovering';
  /** Configuration errors consumed by the existing repair banners. */
  error?: string;
  /** Actual read failure, shown only inside error details. */
  readError?: string;
  status: RemoteStatus;
  state: ProjectState | null;
  refresh(): Promise<void>;
}

export interface ProjectActions {
  setPaused(paused: boolean): Promise<void>;
  restart(): Promise<void>;
}

export interface ProjectThreadsResult {
  /** Active host inventory has no missing ancestry; absent means unproven. */
  activeComplete?: boolean;
  status: RemoteStatus;
  stale?: boolean;
  archive?: { status: RemoteStatus; deferred?: boolean; retry(): void };
  /** Descendants (children) of the coordinator, not the coordinator itself. */
  threads: readonly ProjectThread[];
}

export interface ResolvedMarks {
  status: RemoteStatus;
  /** Missing id: not resolved. */
  marks: Readonly<Record<string, boolean>>;
  /** Acknowledged server operation; never exposes input optimistically. */
  setResolved(threadId: string, resolved: boolean, projectId?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Agent tool arguments and results (protocol, server side)
// ---------------------------------------------------------------------------

export interface SpawnArgs {
  serviceTier?: string;
  profile?: string;
  /** Short role line; if `<brain>/roles/<role>.md` exists its text is added to the child's first message. */
  role: string;
  /** The task, becomes the child's first message. */
  prompt: string;
  title?: string;
  providerId?: ProviderId;
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  baseBranch?: string;
}
export interface SendArgs {
  threadId: string;
  text: string;
}
export interface ReportArgs {
  threadId: string;
}
export interface ResolveArgs {
  threadId: string;
  /** Default true. */
  resolved?: boolean;
}
export interface RestartArgs {
  /** First message of the fresh session. */
  text?: string;
}

export type RefusalCode =
  | "setup-required"
  | "not-enabled"
  | "not-coordinator"
  | "not-executor"
  | "not-descendant"
  | "paused"
  | "conflict"
  | "cap-reached"
  | "invalid-args"
  | "owner-conversation-active"
  | "unknown-thread"
  | "unavailable"
  | "resolved"
  | "delivery-unknown"
  /** coordinator-rhythm `wprojects_post` refusals; each message names the next slot. */
  | "quiet-turn"
  | "attention-ceiling"
  | "quiet-hours"
  | "turn-posted"
  | "failed";

/** What every tool returns (JSON-encoded string). A refusal changes no counter and sends nothing. */
export type ToolResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; refusal: RefusalCode; message: string };

export interface SpawnResult {
  card: string;
  serviceTier?: string;
  profile: string;
  providerId: string;
  model: string;
  /** The level bb recorded, only when the model lists it at spawn time; otherwise null (receipt rule, any-provider-spawn D4). */
  effort: string | null;
  /** The level sent, when `effort` differs from it. */
  effortRequested?: string;
  /** The caller's effort, not sent because the model has no effort control. */
  effortIgnored?: string;
  /** A level was sent for a model whose efforts bb has not discovered. */
  effortUnverified?: true;
  permissionMode: PermissionMode | null;
  fallbackFrom?: string;
  clamped?: { requested: string; effective: string };
  attempts: { profile: string; reason: string }[];
  threadId: string;
  title: string;
  spawnsUsed: number;
}
// ---------------------------------------------------------------------------
// App adapter (implemented in src/bb-adapter-app.ts, owner P1)
// ---------------------------------------------------------------------------

export type OpenVia = "tab" | "split" | "none";
export interface OpenOutcome {
  opened: boolean;
  via: OpenVia;
}
export interface OpenThreadOptions {
  title?: string;
  /** Plain activation opens the native center; legacy panel targets use the same path. */
  target?: "auto" | "panel" | "tab" | "split";
  onError?: () => void;
}

export interface PaneTabDef {
  id: string;
  title: string;
  /** bb icon name. */
  icon: string;
  component: ComponentType<{ threadId: string }>;
  /** Receives the thread id of the tab owner; the Overview shows only on a coordinator thread. */
  useVisible(props: { threadId: string }): boolean;
}

export interface ThreadActionDef {
  id: string;
}

export interface StatusGlyphProps {
  indicator: ThreadIndicator;
  size?: "compact" | "default";
}

export interface ThreadCardProps {
  attributes: Readonly<Record<string, string>>;
}

export interface AppAdapter {
  /** Overview tab (wraps the experimental tab slot, availability "fixed"). */
  registerPaneTab(app: PluginAppBuilder, def: PaneTabDef): void;
  /** `::thread{id=...}` card (wraps `slots.messageDirective` with `THREAD_DIRECTIVE`). */
  registerThreadCard(app: PluginAppBuilder, component: ComponentType<ThreadCardProps>): void;
  /** Native thread header actions. */
  registerThreadAction(app: PluginAppBuilder, def: ThreadActionDef): void;
  /** Opens a validated task natively ; async failures use onError. */
  useOpenThread(coordinatorId?: string, projectId?: string): (threadId: string, options?: OpenThreadOptions) => OpenOutcome;
  /** Hook. Children of the coordinator as plain data (wraps the experimental sidebar-threads hook). */
  useProjectThreads(coordinatorId: string, includeArchived?: boolean, skipDetails?: boolean, loadArchive?: boolean): ProjectThreadsResult;
  /** Hook. Resolved marks from plugin metadata (batch read, per-id fallback). */
  useResolved(threadIds: readonly string[], strict?: boolean, background?: boolean): ResolvedMarks;
  /** Hook. Read-only server state, refreshed on realtime signals and on demand. */
  useProjectState(coordinatorId: string, background?: boolean): ProjectStateResult;
  /** Hook. Pause, resume, restart through the server RPC. */
  useProjectActions(coordinatorId: string): ProjectActions;
  /** Hook. True for the configured coordinator of an enabled project. */
  useIsCoordinatorThread(threadId: string): boolean;
  /** bb's status glyph; a drawn dot if bb's component is missing. */
  StatusGlyph: ComponentType<StatusGlyphProps>;
}

// ---------------------------------------------------------------------------
// Server adapter (implemented in src/bb-adapter-server.ts, owner P2)
// ---------------------------------------------------------------------------

/** Plain view of a thread, copied from bb's response. */
export interface RootThread {
  id: string;
  projectId: string;
  parentThreadId: string | null;
  status: ThreadStatus;
  updatedAt: number;
  pinned: boolean;
  archivedAt: number | null;
  providerId?: string;
  /** Background agents still running inside an idle thread; absent when bb does not tell. */
  backgroundAgents?: number;
}

export interface ThreadInfo {
  /** Native read state, copied for Tasks grouping only. */
  isUnread?: boolean;
  /** Native row pin, with the same truthiness as RootThread.pinned. */
  pinned?: boolean;
  /** Host creation time, epoch ms; compared with the direction cutover mark. */
  createdAt?: number;
  /** Host row timestamp for missed idle recovery and duplicate event detection; never a report turn id. */
  updatedAt?: number;
  /** Host last real activity, epoch ms; reading does not move it (`close-and-sweep` activity measure). */
  latestAttentionAt?: number;
  effort?: string | null;
  serviceTier?: string;
  archivedAt?: number | null;
  id: string;
  projectId: string;
  parentThreadId: string | null;
  title: string | null;
  providerId: string;
  model: string | null;
  permissionMode: PermissionMode | null;
  status: ThreadStatus;
  environmentId: string | null;
  /** Number of completed turns, used as the report turn. Null when bb does not tell. */
  turn: number | null;
}

/** Host row facts only; `getThread` adds execution options and the completed turn (two more RPCs). */
export type ThreadRow = Omit<ThreadInfo, 'model' | 'effort' | 'permissionMode' | 'serviceTier' | 'turn'>;

export interface SpawnChildArgs {
  /** Caller correlation ID; adapter generates one for legacy callers. */
  spawnAttemptId?: string;
  serviceTier?: string;
  projectId: string;
  /** The coordinator. The adapter reads its environment host; it is the parent unless `directionThreadId` is set, and the sender of every spawn except an `ownerPrompt`. */
  coordinatorThreadId: string;
  /** A direction of this coordinator: becomes `parentThreadId`. */
  directionThreadId?: string;
  /** The sender of the first turn when it is not the coordinator (a direction spawning its own helper). */
  senderThreadId?: string;
  title: string;
  prompt: string;
  providerId: ProviderId;
  model: string;
  /** null: send no reasoning level (a model without effort control). */
  effort: Effort | null;
  permissionMode?: PermissionMode;
  baseBranch?: string;
  /** The owner's own prompt (`createDirection`): the only spawn without a sender. */
  ownerPrompt?: boolean;
  /** Written to the child's plugin metadata at creation. */
  metadata: ThreadMetadata;
}

export interface ChildIdleEvent {
  thread: ThreadInfo;
  /** Last assistant text of the turn, unbounded; the caller bounds it. */
  lastAssistantText: string | null;
}

/** Public dispatch metadata, never message contents or authenticated owner identity. */
export interface ChildInputEvent {
  projectId:string; threadId:string; kind:'owner'|'work'|'internal'|'wake';
  /** The sending thread of the first `work` row; null otherwise. */
  sender?:string|null;
  /** Any message of the dispatch is the owner's own. */
  ownerInput:boolean;
  consultationReply?:{outcomeId:string;token:string};
  /** Texts of the owner rows in the dispatch; a queued row is matched against them. */
  texts?:readonly string[];
  /** `join`: joins the running turn; `start`: starts a turn on a thread that is not active; `wait`: core will queue it behind the active turn and re-run the hook on drain. */
  turn:'join'|'start'|'wait';
}

/** A failed turn of a thread (host `turn.failed`): the request to retry and which attempt failed. */
export interface ChildFailedEvent { threadId: string; requestId: string; attemptNumber: number; turnId?:string; reason?:string }

/** Thread facts the owner-turn latch follows besides idle; `queued` is only ever an owner message core queued after the hook. */
export type OwnerTurnSignal =
  | { kind:'active'|'failed'; threadId:string; updatedAt?:number }
  | { kind:'queued'; threadId:string; text:string };

export interface ToolContext {
  /** Supplied only by the native tool adapter for a provider call; the CLI bridge has neither. Never inferred. */
  turnId?: string; signal?: AbortSignal;
  threadId: string;
  projectId: string;
}

export interface ToolDef {
  name: ToolName;
  description: string;
  /** A zod object schema. The adapter registers it with bb. */
  parameters: unknown;
  /** The call is bound to the turn running when it arrives (`ToolContext.turnId`): stock tool context names no turn. */
  turnScoped?: boolean;
  /** Returns the JSON-encoded `ToolResult`, or `{ error }` to fail the call. */
  execute(args: unknown, ctx: ToolContext): Promise<string | { error: string }>;
}

export interface CliDef {
  name: string;
  summary: string;
  run(argv: string[], ctx: { projectId?: string; threadId?: string }): Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
}

export interface AgentThreadContext {
  projectId: string;
  threadId: string;
  parentThreadId: string | null;
  sourceThreadId: string | null;
  originKind: "fork" | null;
}
export interface AgentSessionContext extends AgentThreadContext { metadata: ThreadMetadata }
export interface AgentSelection { tools: ToolName[]; skills: string[]; instructions?: string }

/** Host facts of one idle thread. `background` is present while commands or agents run in the background; `since` is the last count-pair change or host update (polling never renews it). A row the host read filled in always carries `queuedWork`; without it the row is unread (the conservative default). */
export interface IdleSignals { pending: boolean; busy: boolean; backgroundRunning?: boolean; queuedWork?: "none" | "waiting" | "failed"; background?: { commands: number; agents: number; since: number } }
/** One input the host took for a thread: when, who sent it, and the head of its text. */
export interface RecentInput { at: number; initiator: 'user' | 'agent' | 'system'; senderThreadId: string | null; state: 'accepted' | 'queued'; text: string }

/** Plan views by thread (`todoPlanView`), raw for each consumer's schema. */
export interface NativePlanResponse { plans: Record<string, unknown>; errors: Record<string, string> }
/** One `models.v1` call as WProjects (caller `plugin:wprojects`). Rejects with `ModelsRpcError` when the call fails: the
 * plugin is absent or disabled, the method is unknown, or the transport fails. The answer is unvalidated JSON. */
export interface ModelsRpc { call(method: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> }

export interface ResolutionScope { rootId:string; projectId:string }

export interface ServerAdapter {
  /** Plan views from stock `pendingTodos` and pending interactions (`todoPlanView`). */
  readThreadPlans?(threadIds:string[]):Promise<NativePlanResponse>;
  /** Archived-thread reads kept between display builds (README § Settled reads). */
  settled?: import('./server/settled-reads').SettledReads;
  /** Includes archived history for the Tasks graph, without execution enrichment. */
  readBoardThreads?(projectId:string):Promise<ThreadInfo[]>;
  /** Content-free delivery stages, through the host's regular plugin logger. */
  deliveryLog?: (message: string) => void;
  /** Kept display state (README § Kept display state): a counter every state signal of the project (or of all projects) advances. */
  stateGeneration?(projectId: string): number;
  /** Tells open views to re-read a project without advancing its generation. */
  announceState?(projectId: string): void;
  /** `senderThreadId`'s own recent agent-sent inputs to a thread, newest first: queued rows and accepted turn requests (`threads.promptHistory` omits agent-sent ones). Text only, wrapper removed. */
  /** True only when this exact work turn was started by a typed return of the given result. Reads existing native input; stores nothing. */
  isAcceptanceRework?(threadId: string, workTurnId: string, outcomeId: string): Promise<boolean>;
  recentInputs(threadId: string, senderThreadId: string, limit: number): Promise<RecentInput[]>;
  /** Trusted host turn facts of one thread (turn kinds, owner episode). */
  outcomeHost(threadId: string): Promise<import('./server/outcomes').OutcomeHostState>;
  /** Newest native seq an outcomeHost replay of the thread must reach; a direct read, never joined to a replay in flight. */
  outcomeHead(threadId: string): Promise<number>;
  /** Display only; authority and archive readers must use outcomeHost. */
  displayOutcomeHost?(threadId: string): Promise<Pick<import('./server/outcomes').OutcomeHostState,'latestWork'>>;
  /** True for a leaf spawned with the stock parent notice (`parentNotifications: "auto"`): its final message is its report. */
  usesNativeChildNotice?(threadId: string): Promise<boolean>;
  /** Turns native parent notifications off for a managed thread that is not such a leaf; false when the host refused. */
  ensureOutcomePolicy(threadId: string): Promise<boolean>;
  /** `fence` is compared synchronously right before the SDK call; a refusal throws `notSent` with code `fenced`. */
  sendOutcomeReminder(threadId: string, turnId: string, fence?: () => boolean): Promise<{ delivery: 'sent' | 'queued'; queuedId?: string }>;
  /** Hidden service delivery ports of `OnceDeliveryService`. */
  onceDelivery: Pick<import('./server/once-delivery').OncePorts, 'sequence' | 'probe' | 'send'>;

  workOutcomes?: import('./server/work-outcome-port').WorkOutcomePort;
  waitingCoordinator?(id:string):Promise<ThreadInfo|null>;
  /** Full native owner prompts for duplicate outcome detection; never presentation snippets. */
  pendingOwnerPrompts?(threadId:string):Promise<import('./server/owner-question-observation').OwnerQuestionRead>;
  pendingQuestion?(threadId:string):Promise<import('./server/owner-question-observation').OwnerQuestionRead>;
  /** With `senderThreadId` the send carries it and an invalid sender throws `INVALID_SENDER` (no sender-less fallback); without it the send is the owner's own action. */
  /** coordinator-rhythm: what core accepted into this running turn (service reason, or an owner request); undefined when unknown. Absent on a fixture without it. */
  turnRequests?(threadId: string, turnId: string): Promise<{ reason?: string; owner: boolean }[] | undefined>;
  sendUserMessage(threadId: string, text: string, senderThreadId?: string, serviceReason?: "coordinator-background" | "helper-result" | "direction-result" | "self-reminder", fence?: () => boolean): Promise<{ delivery: "sent" | "queued"; queuedId?: string }>;
  /** The thread's newest events end in a retryable provider error with nothing after it (README § Stalled turn); null when they do not or the read fails. */
  stalledTurn?(threadId: string): Promise<import('./server/stalled-turn').StalledTurn | null>;
  /** One bounded event page: the latest failed turn of a thread. */
  candidateFailure(threadId: string): Promise<{ requestId: string; createdAt: number; reason?: string; turnId?:string } | null>;
  /** Aggregate presentation facts from fresh native rows; never a strict busy/dispatch check. */
  statusSignalsMany?(threadIds: string[]): Promise<Record<string, IdleSignals>>;
  /** Board helper proofs alone request one full workspace queue read, service rows included. */
  idleSignalsMany?(threadIds: string[], queueScope?: 'workspace'): Promise<Record<string, IdleSignals>>;
  ownerActivity?(threadId: string): Promise<import('./server/owner-activity').OwnerActivity | undefined>;
  idleSignals(threadId: string): Promise<IdleSignals>;
  writeBrainFile(root: string, path: string, text: string, expectedSha256: string | null): Promise<boolean>;
  guardCoordinatorDispatch(guard: (projectId: string, threadId: string, attempt: string) => Promise<"proceed" | "wait" | "reject">): void;
  recheckCoordinatorDispatch(): Promise<void>;
  releaseCoordinator(threadId: string, prompt: string): Promise<void>;
  createCoordinator(config: ProjectConfig, prompt: string, attempt?: string): Promise<string>;
  findCoordinatorAttempt(projectId: string, attempt: string): Promise<string | null>;
  reparentThread(threadId: string, parentId: string | null): Promise<void>;
  /** The catalog of every provider bb lists, or of `only` (any-provider-spawn D7): one model read per provider. */
  providerCatalog(projectId: string, only?: readonly string[]): Promise<import("./profiles-types").CatalogProvider[]>;
  /** The Models plugin's RPC (model-catalog-plugin D2), the only catalog source; `server/catalog-contract.ts` validates
   * every answer. Absent: no catalog, so managed spawns refuse `catalog-unavailable`. */
  models?: ModelsRpc;
  /** Identity-only navigation read, without execution options or transcript history. */
  getThreadIdentity?(id: string): Promise<Pick<ThreadInfo, 'id' | 'projectId' | 'parentThreadId'> | null>;
  /** Indexed host row (status, ancestry, archive) without execution options or turn history; an unknown id costs one host read.
   * Authority, membership and routing checks use it; display/turn guards keep `getThread`. */
  threadRow?(id: string): Promise<ThreadRow | null>;
  /** Lists the project into the thread index once (activation); later reads are served from the index. */
  warmThreadIndex?(projectId: string): Promise<void>;
  getThread(threadId: string): Promise<ThreadInfo | null>;
  updateCoordinatorExecution(threadId: string, model: string, effort: string): Promise<void>;
  projectName(projectId: string): Promise<string>;
  renameThread(threadId: string, title: string): Promise<void>;
  /** True when `threadId` is a descendant of `ancestorId` (any depth). */
  isDescendant(threadId: string, ancestorId: string): Promise<boolean>;
  /** `known` is the already-read coordinator, saving a second thread read. */
  listChildren(coordinatorId: string, projectId?: string, known?: ThreadInfo): Promise<ThreadInfo[]>;
  /** Status/ancestry only, from the thread index. Execution choices and completed turn are unavailable;
   * use for hold checks, never for turn/revision guards or display defaults. */
  listChildFacts?(coordinatorId: string, projectId?: string, known?: ThreadInfo): Promise<ThreadInfo[]>;
  /** Runs one read pass: inside it every project thread listing (children, status and idle signals) is made once and shared. A nested call joins the running pass; the pass is closed when the job ends and is never read afterwards (later reads list afresh). */
  listingPass?<T>(job: () => Promise<T>): Promise<T>;
  /** A listing pass that first reads the named threads of one project with one `threads.list({threadIds})` (no project listing),
   * applies them to the thread index and serves that project's idle signals from them. */
  rowPass?<T>(projectId: string, threadIds: readonly string[], job: () => Promise<T>): Promise<T>;
  /** The completed turn of a row, memoized by status and idle `updatedAt` and dropped by thread.idle/active (no TTL). */
  completedTurn?(t: Pick<ThreadInfo, 'id' | 'status' | 'updatedAt'>): Promise<number | null>;
  /** Runs `job` without the current pass in its async context, for work that outlives the build (reconcile, outcome scans and their timers). */
  commitScope?<T>(job:()=>Promise<T>):Promise<T>;
  outsideListingPass?<T>(job: () => T): T;
  probeQueueClaims?(projectId: string, coordinatorId: string, since: number): Promise<{matches: Record<string,string>; complete: boolean}>;
  /** Operation-local SDK/environment/board preparation. It grants no authority;
   * validate runs again under the project owner before any host mutation. */
  withProviderCatalog?<T>(projectId:string,providers:import("./profiles-types").CatalogProvider[],run:()=>Promise<T>):Promise<T>;
  prepareHostWrite?(projectId:string,coordinatorId:string,spawn:boolean):Promise<{validate():Promise<void>;run<T>(job:()=>Promise<T>):Promise<T>}>;
  spawnChild(args: SpawnChildArgs, fence?: () => boolean): Promise<ThreadInfo>;
  /** Sends unchanged work content with native sender identity and an optional authenticated consultation association. `queue` queues behind the target's running turn instead of letting the host steer it. */
  forwardToChild(threadId:string,text:string,senderThreadId:string,reply?:{outcomeId:string;token:string},signal?:AbortSignal,fence?:()=>boolean,queue?:boolean):Promise<{delivery:'sent'|'queued'}>;
  /** Schedules a send to `threadId` at `sendAt` (epoch ms) with `senderThreadId`. */
  scheduleSend(threadId: string, text: string, sendAt: number, senderThreadId: string): Promise<void>;
  /** Sends the restart seeds a process left between clearing a context and sending the seed; one project, or all. */
  resumeRestartSeeds?(projectId?: string): Promise<void>;
  /** Re-submits a failed turn at `sendAt`. */
  retryTurn(threadId: string, turnRequestId: string, sendAt: number): Promise<void>;
  /** Observe-only `turn.failed`. Returns a disposer. */
  onChildFailed(handler: (event: ChildFailedEvent) => void | Promise<void>): () => void;
  /** Refuses agent-sent upward input: handler decides per (project, sender, target). */
  guardOutcomeDispatch(check:(projectId:string,sender:string,target:string,reply?:{outcomeId:string;token:string})=>Promise<string|null>):void;
  guardUpwardInput(isUpward: (projectId: string, senderId: string, targetId: string) => Promise<boolean>): void;
  /** Plain send, mode auto (reports, restart message). */
  sendToThread(threadId: string, text: string): Promise<void>;
  /** Stop, clear context, send `text`. */
  restartCoordinator(threadId: string, text: string): Promise<void>;
  /** Context tokens in use by the thread's provider session; null when the provider reports no usage or the read fails. */
  contextUsage(threadId: string): Promise<number | null>;
  stopThread(threadId: string): Promise<void>;
  getMetadata(threadId: string): Promise<ThreadMetadata>;
  patchMetadata(threadId: string, set: Partial<ThreadMetadata>, remove?: (keyof ThreadMetadata)[], scope?: ResolutionScope): Promise<void>;
  metadataBatch(ids: readonly string[]): Promise<Record<string, ThreadMetadata | null>>;
  threadGraph(projectId: string): Promise<{id:string;projectId:string;parentThreadId:string|null;title?:string}[]>;
  /** Library: whether this bb can locate a thread's storage, and where (null: none). */
  threadStorageSupported(): boolean;
  threadStorageRoot(threadId: string): Promise<string | null>;
  pendingRequests(threadId: string): Promise<{ id: string; kind: string }[]>;
  /** `extra` atomically adds close/audit metadata to an explicit plugin resolution; a resolve without it clears previous close bindings. */
  markResolved(threadId: string, resolved: boolean, by?: ResolverKind, extra?: Pick<ThreadMetadata, (typeof CLOSE_KEYS)[number]>, scope?: ResolutionScope): Promise<void>;
  /** Non-archived root threads (no parent) of every bb project. */
  listRootThreads(): Promise<RootThread[]>;
  /** Fresh read of one thread for the sweep; null when it is gone. */
  rootThread(threadId: string): Promise<RootThread | null>;
  archiveThread(threadId: string): Promise<void>;
  /** Points a Claude Code thread's auto memory at `directory` through its worktree's local settings, before its first turn. Only when the thread's host reads `sameFileAs` (a brain file) with the same bytes as the plugin does, so `directory` means the same place there. `not-applicable`: another provider; `unavailable`: the thread starts on provider defaults. */
  redirectAutoMemory?(threadId: string, directory: string, sameFileAs: string): Promise<"written" | "unchanged" | "unavailable" | "not-applicable">;
  /** Drops the deny rules the former coordinator source guard wrote (`server/source-guard.ts`) from a Claude coordinator's environment `.claude/settings.local.json`; the owner's entries stay. Same result values and file safety as `redirectAutoMemory`. */
  releaseCoordinatorSourceGuard?(threadId: string): Promise<"written" | "unchanged" | "unavailable" | "not-applicable">;
  /** Whether archiving would lose work: unsafe when the managed worktree has uncommitted files, commits beyond its merge base, or cannot be read. */
  worktreeState(threadId: string): Promise<{ safe: boolean; reason?: string }>;
  /** close-custody: read-only live references of a closing subtree (`server/close-custody.ts`); every unreadable source is an `unchecked` hit. Absent: a close fails closed. */
  custodyFacts?(subject: import('./server/close-custody').CustodySubject): Promise<import('./server/close-custody').CustodyReport>;
  /** P4 observations only; bounded membership includes hidden and archived intermediates. */
  archiveReadPage?(projectId:string,archived:boolean,offset:number,limit:number):Promise<import('./server/safe-archive').ArchivePage>;
  /** Public display reads may persist only a pure native-prefix display stamp. */
  displayObservation?<T>(read:()=>Promise<T>):Promise<T>;
  /** Fresh P4 read-only scope: exits inherited listing caches and owns its native replay promises. Nested calls start new scopes; no KV or journal writes. */
  archiveObservation?<T>(read:()=>Promise<T>):Promise<T>;
  /** Strict byte/source snapshot. It grants no native lifecycle authority. */
  archiveWorkspace?(threadId:string):Promise<{source?:import('./server/safe-archive').ArchiveSource;holds:string[];incomplete:string[]}>;
  /** Non-archived threads of every bb project, children and hidden ones included. */
  listLiveThreads(): Promise<RootThread[]>;
  /** A user message to a resolved root Chat clears its resolved mark (the dispatch itself always proceeds). */
  clearResolvedOnUserMessage(onCleared: (projectId: string, queueExecutor?: true) => void): void;
  prepareReopen(threadId: string, scope?: ResolutionScope): Promise<void>;
  /** Observe-only routing of each input sent to a thread. Returns a disposer. */
  onChildInput(handler: (event: ChildInputEvent) => Promise<void>): () => void;
  /** Observe-only `thread.idle`. Returns a disposer. */
  onChildIdle(handler: (event: ChildIdleEvent) => void | Promise<void>): () => void;
  /** Synchronous: `thread.active`, `thread.failed` and owner `message.queued`, for the owner-turn latch. */
  onOwnerTurnSignal(handler: (event: OwnerTurnSignal) => void): () => void;
  registerTool(def: ToolDef): void;
  /** One synchronous selection; asynchronous preparation runs before message dispatch proceeds. */
  configureAgents(select: (ctx: AgentSessionContext) => AgentSelection, prepare: (ctx: AgentThreadContext) => Promise<void>): void;
  /** Synchronous in bb: keep the answer in memory. Return null for projects that are not enabled. */
  contributePointer(provider: (ctx: { threadId: string; projectId: string }) => string | null): void;
  registerCli(def: CliDef): void;
  /** Registers the `WProjectsRpc` methods. The handler context carries the calling thread id in the input. */
  registerRpc(handlers: { [M in keyof WProjectsRpc]: (input: WProjectsRpc[M]["input"]) => Promise<WProjectsRpc[M]["output"]> }): void;
  /** Publishes on `STATE_CHANNEL`. */
  publishStateChanged(projectId: string): void;
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet(key: string, value: unknown): Promise<void>;
  kvList(prefix: string): Promise<string[]>;
  kvDelete(key: string): Promise<void>;
}

/** `catalog`: provider model list or host connection changed; `config`: system config changed (inherited execution settings).
 * `catalogOpen` is false once the receiver unloads: host lookups stop before the adapter's own dispose hook runs. */
export type CatalogSignal = "catalog" | "config";
export type CreateServerAdapter = (bb: BbPluginApi, stateEnabled?: (projectId:string)=>boolean, stateProjects?:()=>readonly string[], catalogChanged?:(kind:CatalogSignal)=>void, catalogOpen?:()=>boolean) => ServerAdapter;

export const HANDOFF_MAX_BYTES = 16_000;

/** Versioned agent-only bodies. These parsers are also the outbound validation boundary. */
export interface WakeEnvelope { schema: 'wprojects.wake/1'; note?: string }
export interface RestartEnvelope { schema: 'wprojects.restart/1'; handoff: {path:string;sha256:string;bytes:number}; usedTokens?:number;language?:string;note?:string }
function envelopeObject(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid service envelope');
  return value as Record<string,unknown>;
}
function envelopeText(value:unknown, max:number): string|undefined {
  if(value===undefined)return undefined;
  if(typeof value!=='string'||value.length>max)throw new Error('Invalid service text');
  return value;
}
export function parseWakeEnvelope(value:unknown): WakeEnvelope {
  const v=envelopeObject(value);if(v.schema!=='wprojects.wake/1')throw new Error('Invalid wake schema');
  return {schema:v.schema,...(v.note===undefined?{}:{note:envelopeText(v.note,32000)})};
}
export function parseRestartEnvelope(value:unknown): RestartEnvelope {
  const v=envelopeObject(value),h=envelopeObject(v.handoff);
  if(v.schema!=='wprojects.restart/1'||typeof h.path!=='string'||!h.path||typeof h.sha256!=='string'||!/^[a-f0-9]{64}$/.test(h.sha256)||typeof h.bytes!=='number'||!Number.isInteger(h.bytes)||h.bytes<1||h.bytes>HANDOFF_MAX_BYTES)throw new Error('Invalid restart envelope');
  if(v.usedTokens!==undefined&&(typeof v.usedTokens!=='number'||!Number.isFinite(v.usedTokens)||v.usedTokens<0))throw new Error('Invalid token count');
  return {schema:v.schema,handoff:{path:h.path,sha256:h.sha256,bytes:h.bytes},...(v.usedTokens===undefined?{}:{usedTokens:v.usedTokens as number}),...(v.language===undefined?{}:{language:envelopeText(v.language,100)}),...(v.note===undefined?{}:{note:envelopeText(v.note,32000)})};
}

/** Daily pass state per project (`close-sweep:<projectId>`) and the lab-only knob (`close-config`). */
export interface CloseSweepState { startedAt: number; lastAt: number; lastDeliveredAt: number; cycle?: { at: number; tries: number }; lastError?: string }
export interface CloseConfig { quietMinutes?: number; dailyMinutes?: number }
export interface SweepCounts { pendingVerification: number; autoClosed: number; failed: number; endedWithoutReport: number; openQuestions: number; queuesBlocked: number; quietSoon: number; closedByPlugin: number }
/** Hidden daily wake to the coordinator: counts only, never task text. */
export interface SweepEnvelope { schema: 'wprojects.sweep/1'; projectId: string; trigger: 'daily'; counts: SweepCounts }
const SWEEP_COUNT_KEYS: (keyof SweepCounts)[] = ['pendingVerification', 'autoClosed', 'failed', 'endedWithoutReport', 'openQuestions', 'queuesBlocked', 'quietSoon', 'closedByPlugin'];
/** The only legacy wire alias; never rewrite queued /1 requests or their identity. */
export function serializeSweepEnvelope(envelope: SweepEnvelope): string {
  const {pendingVerification, ...counts} = envelope.counts;
  const wire = {...envelope, counts:{awaitingOwner:pendingVerification,...counts}};
  parseSweepEnvelope(wire);
  return JSON.stringify(wire);
}
export function parseSweepEnvelope(value: unknown): SweepEnvelope {
  const v = envelopeObject(value), c = envelopeObject(v.counts);
  if (v.schema !== 'wprojects.sweep/1' || typeof v.projectId !== 'string' || !v.projectId || v.trigger !== 'daily') throw new Error('Invalid sweep envelope');
  const counts = {} as SweepCounts;
  for (const key of SWEEP_COUNT_KEYS) { const n = c[key === 'pendingVerification' ? 'awaitingOwner' : key]; if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error('Invalid sweep count'); counts[key] = n; }
  return { schema: v.schema, projectId: v.projectId, trigger: v.trigger, counts };
}

/** Probe-backed facts only. Absent providers/cells are unknown. */
export interface ProviderFacts {
  resumesOnBackgroundSettle?: boolean | 'unknown';
  signalsBackgroundSettle?: boolean | 'unknown';
  signalsCompaction?: boolean | 'unknown';
}
export const providerFacts: Readonly<Record<string, ProviderFacts>> = {
  // Isolated 0.48.1 journal: completion-events/evidence/provider-matrix.md.
  'claude-code': { signalsBackgroundSettle: true, resumesOnBackgroundSettle: true, signalsCompaction: 'unknown' },
  codex: { signalsBackgroundSettle: 'unknown', resumesOnBackgroundSettle: 'unknown', signalsCompaction: 'unknown' },
};
/** Who continues a thread after a background settle: core natively (`native`), the plugin's synthetic delivery of an
 * eligible settled item (`plugin`, completion-events; stopped, killed, foreground and skipped-transcript items are not
 * delivered), or nobody known (`null`). The one capability predicate for completion delivery and the stale signal. */
export function settleContinuation(f: ProviderFacts | undefined): 'native' | 'plugin' | null {
  if (f?.resumesOnBackgroundSettle === true) return 'native';
  if (f?.signalsBackgroundSettle === true && f.resumesOnBackgroundSettle === false) return 'plugin';
  return null;
}
export type CompletionSignal = 'available' | 'unavailable';
export interface CompletionEnvelope {
  schema: 'wprojects.completion/1'; kind: 'command' | 'agent' | 'workflow'; itemId: string;
  status: 'completed' | 'failed'; exitCode?: number; label?: string; settledAt: number; seq: number;
}
export function parseCompletionEnvelope(value: unknown): CompletionEnvelope {
  const v = envelopeObject(value);
  if (v.schema !== 'wprojects.completion/1' || (typeof v.kind !== 'string' || !['command', 'agent', 'workflow'].includes(v.kind)) ||
      typeof v.itemId !== 'string' || !v.itemId || (typeof v.status !== 'string' || !['completed', 'failed'].includes(v.status)) ||
      typeof v.settledAt !== 'number' || !Number.isFinite(v.settledAt) ||
      typeof v.seq !== 'number' || !Number.isInteger(v.seq) || v.seq < 0 ||
      (v.exitCode !== undefined && (typeof v.exitCode !== 'number' || !Number.isInteger(v.exitCode)))) throw new Error('Invalid completion envelope');
  return { schema: v.schema, kind: v.kind as CompletionEnvelope['kind'], itemId: v.itemId,
    status: v.status as CompletionEnvelope['status'], settledAt: v.settledAt, seq: v.seq,
    ...(v.exitCode === undefined ? {} : { exitCode: v.exitCode as number }),
    ...(v.label === undefined ? {} : { label: envelopeText(v.label, 32000) }) };
}
export const completionSignal = (providerId: string): CompletionSignal => providerFacts[providerId]?.signalsBackgroundSettle === true ? 'available' : 'unavailable';

export type ItemStatus = 'cancelled'|'blocked'|'queued'|'starting'|'finished'|'failed'|'closed'|'running';
export interface QueueItem {
 id:string; title:string; role:string; profile:string; effort?:string; baseBranch?:string; addedAt:number; cancelledAt?:number;
 start?:{claimId:string;claimedAt:number;executorThreadId?:string;unconfirmed?:{at:number;why:'absent'|'unreadable'}};
 refusal?:{scope:'project'|'item'|'created-failed';code:string;message:string;at:number;threadId?:string};
}
/** `closedAt`: cache of "every item terminal and every executor resolved or archived", kept by `close-and-sweep` so quotas count open queues only. */
export interface DirectionQueue {schema:1;id:string;projectId:string;name:string;goal?:string;createdAt:number;version:number;items:QueueItem[];closedAt?:number}
export interface QueueItemView {id:string;title:string;role:string;profile:string;status:ItemStatus;executorThreadId?:string;unconfirmed?:boolean;unconfirmedDetail?:{at:number;why:'absent'|'unreadable'};refusal?:QueueItem['refusal'];outcome?:{outcomeId:string;kind:'result'|'failure';at:number}}
export interface QueuesView {concurrency:{limit:number;occupied:number;free:number;paused:boolean};total:number;truncated:boolean;queues:{id:string;name:string;goal?:string;createdAt:number;counts:Record<ItemStatus,number>;items:QueueItemView[]}[]}

/** SDK archive window arguments must fit the host signed 32-bit range. */
export const BOARD_ARCHIVE_MAX = 2147483647;
