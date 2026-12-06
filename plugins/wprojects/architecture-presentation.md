# Presentation and native host surfaces

### Design A sidebar and project turns

| Source | Responsibility |
| --- | --- |
| `src/thread-turn.ts` | Selects the one current mark and actor. Groups members supplied from the native project inventory and preserves the source thread for each action. |
| `src/ending-fact.ts`, `src/server/attention/display.ts` | Match a stored judge answer to its live run, message and revision. The recipient comes from waits_on when it meets the policy confidence threshold. A rejected owner request leaves the displayed request visible. The display RPC distinguishes unavailable history and clocks from a confirmed absence so both surfaces can retain the last known request. |
| `src/app/thread-membership.ts`, `src/bb-adapter-app.ts` | Share confirmed membership across the sidebar and board. Stock inventory supplies display rows. After invalidation, bounded reads by thread ID confirm project, parent and lifecycle before enabling writes. A changed inventory sample revokes the pending read even if the thread moved back. Archived Reopen carries the confirmed row project to each write. |
| `src/app/Sidebar.tsx`, `ChatMark.tsx`, `SidebarSlider.tsx` | Render owner attention and the native chat rows. The desktop thumb uses the host scroll owner and pointer capture. |
| `src/app/Overview.tsx`, `TurnBoard.tsx`, `ThreadCards.tsx` | Present the four live groups, per-helper conversation targets, row details and paged history. At idle, the server folds completed planSteps from the root turn’s event stream and binds the plan to the judged message revision. A named taskGates refusal fences the affected family while its request and chat target remain visible. A failed batch transport retains the board refresh notice. Bulk resolution requires this proof, current family coverage and landed git facts. The server checks the project shown to the owner before resolving or reopening. |
| `src/app/TurnBoard.tsx`, `TurnRow.tsx`, `turn-board.css` | Board redesign (2026-12-05, openspec `board-redesign`): one row per task — status glyph, title, one reason line, at most one action (Your turn only), age — and a progress line that opens steps, helpers, secondary reasons and the landing track. Rows are memoized on a signature of what they show. `withCountdowns` merges Nudger countdowns into idle rows without a current S1 ending. The board is a size container; at 440px and below rows take 44px touch targets. |
| `src/app/continuations.ts`, `useContinuations` in `src/bb-adapter-app.ts` | SDK-free countdown model and the adapter hook that reads `nudger_continuations_v1` for the board roots, re-reads at the due time, and acts with `nudger_continuation_send_now_v1` / `nudger_continuation_cancel_v1`. A missing or failing Nudger yields no countdowns and no buttons. |
| `src/app/Banners.tsx` | `Banners`: notices that block starting tasks, above the list. `NoticeFootnote`: informational notices under it. One sentence and at most one button each; no command, id, path or raw error. |

The previous board groups below document the historical presentation and existing server counts. Design A uses turn groups for the live board and keeps resolution history separate.

### Aggregate display continuity (status delivery C, 2026-11-13)

Header, managed sidebar signal and Overview totals consume last-covered canonical
counts retained by `app/project-facts.ts` during loading/error. The shared
`aggregateStatusLabel` describes updating/stale counts in existing titles, accessible
labels and the Overview notice; the header retains its error popover/retry.
`useProjectState` masks enabled payloads from a different project/coordinator
while preserving request status, errors and refresh. Definitive null/disabled
responses replace old facts; cold/missing counts stay unknown. No additional
cache, polling or timer is introduced. `helperProgress` remains ready-only;
authority/action guards and terminal proofs retain their freshness rules.

### Load-time layout stability

Load-time stability measurements and coverage: [audit](../../spec/ui-layout-stability/audit.md). `app/InlineCardMessage.tsx` reserves the shared loaded-card slots for loading and recovery. `app/card-state.ts` now projects the containing `tasks-board.ts` row for inline cards; its adapter reads tree-scoped shared native plans and verified marks without aggregate outcomes, waits for cold plan coverage, and retains the last covered view with retryable read notices; non-tree cards settle neutral/unavailable. Cold Overview rows wait for known initial marks/plans and banner facts; subsequent refreshes preserve painted rows. A fixed read-notice slot and header counter slot prevent late text from moving rows or header actions. `e2e/layout-probe.mjs` records painted frame boxes/CLS, with an installed `layout-stability` acceptance lane. `ListState.ReadViewport` bounds unknown-cardinality reads and file/note previews. Cold sidebar classification paints atomically inside the final host viewport; forms retain their fields, status and count slots during reads. `e2e/layout-surfaces.mjs` and `layout-read-details.mjs` measure registered read views, previews and the task/report frame; native question/page-host and pre-mount directive-row movement is reported separately, with absolute boxes retained alongside plugin-local measurements. The collector includes standalone task/report roots and unknown sources; the installed lane prints plugin/core/unknown/total scores per scenario and verifies the plugin Git SHA separately from the pinned core runtime.

### Personal chats in the sidebar

`bb-adapter-app.ts` classifies personal-project root chats from the host sidebar
project identity (`isPersonal`). The public projects roster omits this built-in
project, so these rows do not request WProjects project configuration. Native pin
metadata continues to control Pinned membership; unknown standard projects still
require coordinator classification.

The sidebar lists root chats only, so a root row stands for its subtree. One
working rule, `src/working.ts`, serves the sidebar, Task Board, Tasks board,
classification and Threads panel: a thread works when its turn runs
(starting/active/stopping) or its background commands/agents are fresh under
`hasFreshBackgroundWork` (30-minute quiet window); `workingIds` rolls that up
through open (non-archived, non-resolved) ancestors. The sidebar passes the
rolled-up answer to `threadTurn`, so a root whose child runs, or whose child has
fresh background work, shows Working; the board lists such children as their
own working details. Needs you and Failed keep precedence. Needs you rolls up the
same way (`askingIds`, through `rollUp` in the same module): a root whose open
descendant has a native question or input request shows Needs you, above its own
Working or Failed; descendant failure and unread stay their own (2026-11-26 owner
card, restored after a95383fc dropped it). (2026-12-06, owner-approved working rule;
replaces the 2026-11-26 `subtreeIndicator`.)


### Native conversation opening (Board latency, 2026-11-12)

`useOpenThread` sends ordinary task/helper conversation IDs through the same
synchronous native `plain` path as sidebar chats. It does not await project or
membership RPCs; the native host owns the conversation route and missing-target
state. The local draft guard remains, and Board admission is checked both when
clicked and when a delayed draft decision executes. Malformed IDs, retired or
inactive Board actions and synchronous host failures refuse locally. Project chat
identity, exact Answer/question focus and embedded child-panel access retain their
fresh guards: these actions depend on project membership or a specific target
context, unlike opening a native conversation. Shared display reads and core
continuity controllers are unchanged. Measurements are pending; see
[`board-open-latency.md`](../../docs/board-open-latency.md).

### Sidebar presentation continuity (A / D, 2026-11-12)

`bb-adapter-app.ts` retains verified root-chat classifications only for unchanged
thread/project pairs across unrelated identity reads; fresh roster identities win,
and unknown rows remain withheld. A display-only in-memory roster snapshot seeds
remounted shell readers; successful reads replace it, and native opening retains
its independent fresh checks. No project-state or action authority is cached here.
`app/interaction-placement.ts` holds existing order/date placement while pointer or
keyboard focus is inside the sidebar; current row facts and new rows still render,
removed rows disappear, and natural order resumes after interaction. Window blur
releases the snapshot. Sidebar loading rows share real-row height and gaps.
The Tasks board uses the same helper for order only: current status groups and row facts update immediately, including Needs you and Failed. Native Pinned membership and pinnedAt ordering remain immediate and authoritative during interaction. Core Tasks surface continuity is separate.

### Shared project-state demand (2026-11-12)

`app/project-state-owner.ts` owns the active coordinator's display read, one
five-second recovery timer and one event-burst invalidation. All mounted readers
subscribe to the existing `project-facts.ts` snapshot; a new consumer joins the
current read or immediately sees its result. Explicit refresh invalidates the
older receipt before one trailing read, while recovery polls join pending work.
A new event after that trailing read starts can schedule another fresh read.
Plain event reads are duty-gapped (2026-11-18): after a read of at least 500 ms the next one waits twice its duration (cap 20 s) and parked events collapse into one trailing read; mutation, explicit, replace and recovery reads stay immediate, also when merged into one tick with an event.
Recovery polls preserve ready display and publish nothing for unchanged data.
Last-reader release cancels idle/queued admission and timers; an executing RPC
has no transport cancellation and retains C's request-ordered settlement. A
replacement lifetime fences the retiring read before its own paint/idle start;
without replacement, the running read settles even if a queued follow-up is cancelled.
Hidden Board readers release demand independently of live sidebar/header readers.
Server coalescing, native plan/closure selectors and fresh access guards are unchanged.

### Display refresh ownership (O2, 2026-11-11)

`coalesce.ts` keeps explicit reads fresh (one queued follow-up), while periodic
display polls join the newest pending read before consulting the last success.
A failed pending read remains a failure; no zero-count fallback is introduced.
`bb-adapter-app.ts` retains five-second canonical attention recovery. Shell
uses visible-only 30-second recovery; project identity, header, gates, details
and chat marks refresh on the state signal with one shared backstop (current
interval and rules: README, signal-driven display reads, P8), with existing
realtime, reconnect, write invalidation and explicit retry paths.
Project-row chat marks ignore other named projects; global lists keep global
signals. No server routing, proof, delivery or native plan reads change.

## M4.5 native surface limitations

The [owner’s A-gate decisions](../../openspec/changes/archive/2026-10-27-m45-sdk-gates/owner-decisions.md)
accept that restoring a compact native action tab can move focus from the page composer
to the compact composer. The Projects shell applies no focus patch or custom
composer. Passive refresh and a restored mount are different cases; this observation
is not a claim that every refresh moves focus.

The native Reply composer owns its editable hit area. In the lab, clicking its outer
horizontal padding does not focus the editor. The SDK exposes no supported way to
extend that hit area; WProjects does not patch the host DOM to do so.

Shell-owned form continuations stop on unmount, so late project creation keeps its
receipt and cannot redirect another page or steal focus. Old project refresh callbacks
are ignored. Back restores the opened row (or active filter), and Restart confirmation
owns Escape and restores its trigger on cancellation; these local controls do not patch
the native composer.

bb owns its native thread vocabulary and the **New thread** label on its compose page.
Inside Projects, the approved term is **New chat**. The retained legacy viewer gates resolved input; managed forwarding still refuses until reopen. Native task conversations keep their host-owned composer and do not receive a resolution gate. Shell implementation and recorded consumer
acceptance are retained in the [archived shell change](../../openspec/changes/archive/2026-10-27-m45-projects-shell/tasks.md).

Fresh active background command/agent counts replace only inferred idle "finished, not closed" with Working (reason "background command running"); errors retain priority. Shared `src/background-activity.ts` records count changes and bounds unchanged counts/thread timestamps to 30 minutes in both adapters; polling alone never renews them. Lifecycle busy guards remain independent. See [working-background](../../openspec/changes/working-background/proposal.md).

### Server status reads and Tasks counts

`src/server/read-status.ts` labels coordination/routing/custody fields separately
from Tasks groups. `src/tasks-board.ts` is the single pure row grouping used by
ThreadCards and `server/tasks-board-read.ts`. Report returns the containing row
for a requested thread (helpers retain their own attention); explicit sweep
`section:tasksBoard` pages every group and counts root rows, including Idle and
Resolved. Scoped report counts stay null. The server adapter reads native plan
DTOs through the existing optional SDK `threads.plans`, plus active/archived graph
facts and verified resolved metadata. Unknown plan/metadata inputs withhold group
and aggregate counts; unavailable capability never becomes Idle or zero. Each row
carries a revision digest and observation time distinguishes fresh facts from a
client's retained display. Coordination fields, native plans, routing and closure
are unchanged. State RPC/CLI retain an explicit unavailable descriptor and point
to the separate board read; no stored data or new core contract is introduced.
Coordinator wording and sweep/closure interpretation live in
`skills/wprojects-coordinator/task-states.md`, required from the main skill.

### Card and count stability (Part B)

`app/card-state.ts` projects the containing Tasks Board row through `boardEntries`;
`useCardState` shares its native plan and verified-mark inputs, independent of aggregate outcomes. Guarded
opening and explicit archive demand remain authoritative. Card main, metadata,
status and local notice slots share geometry with their loading placeholder.
`app/project-facts.ts` shares one transient, request-ordered coordinator snapshot
between header, sidebar and Tasks, merged from versioned answer sections (README § Versioned state). Refresh failure leaves task counts unknown,
never zero. Header counts use the canonical Board task projection. Overview keeps history
loading as a secondary toolbar action; shown section counts do not claim a
project total. Mounted Board marks retain their recovery subscription until
unmount, instead of releasing after the first background read. Global Next
still requires complete history coverage.


## Tasks surface continuity (core opt-in)

The Tasks fixed-tab registration declares the additive experimental continuity hook
inside `bb-adapter-app.ts`, keeping SDK 0.6.94 and its lockfile. Core owns the retained
pane/project/coordinator/generation body and its current outlet; older hosts retain
thread ownership. Native per-thread open/selection state is unchanged.
`app/tasks-read-policy.tsx` supplies Board-only admission and explicit host selection.
Adapter state/marks/details/activity/archive producers cancel queued work when parked;
identity observation stays live. Native plan demand becomes empty; an existing React
Activity boundary releases SDK Steps' own effects while preserving expansion. Hidden
invalidations coalesce through the single visibility-start refresh. Shared projectFacts
receipts and other card/header/sidebar consumers remain independent. Marks batching
checks current reader demand before each subsequent batch; in-flight receipts settle.
The native archived lifecycle is released while parked; an instance-local, project/coordinator-scoped display snapshot retains loaded rows and coverage until the next admitted native refresh. Route/pane identity can publish in separate commits: the registration retains the last verified project/coordinator pair for presentation through that unknown interval, while read/action admission requires the current identity. An explicit different scope still clears history. It never authorizes actions or mutates shared projectFacts.
No persisted state or migration is added. Core apply/release evidence lives in
`openspec/changes/archive/2026-11-12-core-tasks-surface-continuity/release-evidence.md`;
the released behavior is part of `openspec/specs/overview-ui/spec.md`.
### Board Resolved pages

`app/tasks-read-policy.tsx` owns one SDK-free `ResolvedPages` per retained
project/coordinator/registration/surface provider. Archive consumers join that
owner. Last active demand is revoked immediately at the call/settlement fence;
its abort waits one microtask so PaneTab Retry can replace Overview in the same
commit and join the existing chain. Genuine provider disposal or hidden/parked
admission cancels synchronously. Reactivation resumes a failed target, not the
last smaller success. The
adapter owns one archive event/reconnect/visibility boundary per surface;
parked invalidations only mark the saved window dirty. Independent surfaces
keep independent windows. Board alone uses `useBoardArchive`; native archive
consumers retain their existing behavior.

The fixed-tab continuity callback and Board use the same `useTasksScope`
classification of the current projectPresentation snapshot. Unknown lookup,
same-coordinator unavailable, config-null unavailable and temporary route/transition
states retain the last coherent key and rows with reads/actions closed. Confirmed
project/coordinator replacement, disabled, none/missing or registration retirement
ends that lifetime. Same-ready admission reconciles the retained target once.
`useOverviewCoordinator` remains ready-only for other consumers. A registration-local
set of committed native callback handles supplies Board the same native project
identity (the SDK gives that input only to the callback). No rows/pagers are
shared there. Handles are token-owned and removed on callback retirement; multiple
matching panes keep independent providers. Conflicting native projects for one
thread close admission until unambiguous; no thread-keyed last-writer overwrite.

`boardArchive` validates the coordinator and reads one bounded native project archive
window through `readBoardArchive` in the server adapter, without graph/plan scans.
Native project membership is also the live board boundary. A former parent in another
project cannot own a member's row or carry its resolved history across projects.
The first window is five rows. Continuation reads five new rows plus one overlap
row and compares `(archivedAt,id)`; a display target jumping beyond that next
archive page instead reads `[0,target)` once, so exhaustion follows a window
actually read. An anchor mismatch replaces `[0, expandedWindow)` once and
never walks offsets. HTTP 5xx failures retain warm rows and coverage with an
error and no automatic retry; authorization, schema and refusal failures keep
their existing masks. One operation freezes its target and shares one immediate
retry allowance across overlap and fallback: replacement at most two calls, More
at most three. Only raw RPC TypeError without numeric status, while active/current
and non-aborted, is tagged transport-eligible at the SDK adapter catch. Schema,
HTTP/refusal, abort, syntax, timeout, normalized and plain errors do not auto-retry.
Settled explicit Retry starts a fresh chain for the failed target; concurrent
compatible requests join. More with a different target cannot silently retry a
failed replacement and commit another UI window. No error settlement rearms work
or starts a timer.
Warm transient failure preserves rows; authorization/schema/refusal masks them
through parking and retry until current success. Ignored aborts cannot publish.

`board-archive` post-commit events, realtime reconnect and visibility return refresh
the retained window without polling. Overview merges native live membership and the
archive window by ID and uses the same family-root rule for live rows and Resolved.
Native live rows win over archive duplicates. Plans/details cover live rows and the
displayed history families, not every resolved member. Failed More 5->10 retains five; Retry
commits ten and the next More targets fifteen. Quiet history supplies no canonical
totals, helper proof or action authority. Resolved headings retain their existing
label, failure/retry and unknown-total presentation; no layout change.
`thread-href.ts` is the sole compatibility mapping for archived row hrefs, with encoded
IDs; it follows core `getThreadRoutePath` until threads.list supplies hrefs or the SDK
exposes a native route builder. Native browser tab gestures remain unchanged.
A host keyset `(archivedAt,id)` may reduce reload cost later; it is not implemented.
Tests: `resolved-pages.test.ts`, `resolved-window.test.tsx`, `rpc-board-archive.test.ts`,
`bb-adapter-board-pages.test.tsx`, `bb-adapter-outer-continuity.test.tsx`,
`bb-adapter-tasks-continuity.test.tsx`, `thread-href.test.ts`. Source fixtures prove
the outer key/removal seam and plugin owners; installed core lifecycle remains a
separate gate, not implied by these tests.

### Task counts and task-slot capacity (2026-11-12)

`src/task-activity.ts` owns task identity and live-branch activity for Board and
spawn admission. `tasks-board.ts` keeps status priority and exports `boardCounts`;
header counts use `readTasksBoard` with the current project inventory/metadata
and terminal helper facts, rather than Router agent counts. Plan reads remain
canonical; unavailable coverage does not manufacture zero. Project maxChildren
counts occupied task roots once, including pending work; provider/profile caps
remain worker-resource limits. Native in-flight reservation fencing is retained.
The behavioural rule lives in `openspec/specs/task-counting/spec.md`.
Core's immediate child banner remains a separate owner-held integration.

### Tasks group totals (2026-11-12)

Status headings show the canonical jqzr Board counts that the state response already carries as
`agents` (`readTasksBoard` over `boardEntries`; ready is Idle), exactly as read: they include
pinned roots, count all members rather than rendered rows, and are never adjusted by native pin
or plan state. `app/group-totals.ts` only validates and maps them; there is no subtraction, no
second snapshot and no added read. Pinned is an extra native projection: its total is the count of
pinned roots in the loaded graph, shown only with canonical counts present, active roots proven and
the archive fully loaded; otherwise label-only. While `useProjectState` is not ready or `agents` is
absent every heading is label-only. Row placement is unchanged (local `boardEntries`, native pin
bucket), so a pinned Working root counts in `Working • N` while its row sits under Pinned, and a
group with no rendered row has no heading. Pulse, sidebar and home `agents` counts are unchanged.
Spec: `task-counting`.

### Visible-first history (O1, 2026-11-11)

`Overview` and inline task cards pass explicit archive demand to
`useProjectThreads`. Before Load history, the adapter requests active host rows
only, withholds archived cached rows and exposes `archive.deferred`; no archive
page-drain is admitted. Group headings follow the canonical snapshot (see Tasks group totals) and Next is disabled
until complete graph/plan coverage returns. An inline card for a non-active
target offers Load history instead of asserting the target is missing. Child
chat titles use active rows only; the existing direct access check remains the
opening authority. History is demand-driven per mounted coordinator/card, not a
persisted preference or a new host/SDK contract.

The sidebar uses the owner-picked D layout / unread variant 3 with 16px titles, quiet 13px section labels followed by a thin rule, 40% less desktop section overhead (37.5px), 36px desktop rows with 2px gaps and 44px touch targets. It keeps square identity slots with equal padding, compact right-side statuses aligned with centered hover controls (project counts include 1), iconless chat titles at the left inset, independent unread dots beside slightly heavier titles, and full-box hover/selection using native corner radii without a left marker; host navigation/footer metrics remain native.
The appearance editor uses the native app overlay so thread-menu actions also work with the sidebar unmounted.
Mounted thread identities batch revision-aware reads; unchanged records omit image bytes and preserve the local cache.
Resolve callbacks and their latest-action proxies are created by top-level adapter factories with explicit refs, setters and scalar gate/identity values. They cannot capture the menu data effect scope and its previous result/sidebar snapshots; old host callbacks still dispatch to the latest gate.


## Module map

| Path | Responsibility |
| `src/app/presentation-reads.ts` | Shared client presentation request ownership: overlapping header/menu/marks gate IDs batch together, `ResolutionService.batch` tags failures of shared project reads and returns named row refusals separately. `server/gate-families.ts` partitions the complete server graph, including archived ancestors. The gate response carries those member IDs to live rows and Resolved history through the marks store. Each project key and gate batch settles independently, project reads reuse recent results, signals and successful writes invalidate in-flight/cache ownership. Fresh marks refreshes and navigation guards remain separate from display reuse. |
| `src/app/ListState.tsx`, `list-state.css` | Shared loading skeleton, empty anatomy and collapsed read error details and immediately visible action failures (UI rules §4.6); the thread header exposes read failures in a native popover. |
|---|---|
| `src/app/session-draft.ts` | Session-only recovery for editable Instructions, profiles and New direction after host dismissal. Retains write base versions; explicit navigation Discard clears only mounted draft state. No automatic writes or confirmation recovery. |
| `src/app/OverlayShell.tsx`, `overlay-routes.ts` | Settings and create route classification and reconstructible form bodies. The adapter registers one optional host C1 modal; stock hosts retain C3 routes. No plugin modal frame or history store. |
| `src/app/navigation-reads.ts` | Navigation guard read policy: project reads shared by project/task activation, parallel task membership validation, project-only hover/pointerdown one-use warm reads capped at 2 seconds; adapter retains SDK and navigation fences |
| `src/app/open-thread.ts` | Shared click/keyboard activation and row-only browser-tab opening using bb-provided thread hrefs; existing guarded navigation owns SDK calls. Native finding and scope: [middle-click](../../spec/middle-click/screens.md). Strict new-tab capability probe: `e2e/new-tab-sdk-probe.mjs`, [findings](../../spec/middle-click/new-tab-sdk.md) |
| `src/app/views.ts`, `AgentsView.tsx`, `AgentsTabs.tsx`, `AgentsTable.tsx`, `agents-views.css` | View arrangements over one loaded tree: defaults, urgency tags, session filters with ancestors, flat table and render fallback. Legacy AgentsTree retains visible-only detail reads; pure AgentsTreeRows and the alternative renderers consume supplied facts. The no-data-path test guards alternatives; prune a view by removing its renderer branch and native setting option. |
| `src/app/agents-focus.ts`, `AgentsLegend.tsx`, `agents-legend.css`, `agents-focus.css` | Pulse requests coordinator-scoped heading focus across header/panel mounts; subthread opens wait on the coordinator header and retry while host tab visibility settles, requests expire after two seconds; session-only legend reuses status marks and overview disclosure state. |
| `src/app/Pulse.tsx`, `pulse-model.ts`, `pulse.css`, `server/tasks-board-read.ts` | Header, home and sidebar consume task counts from the canonical Board projection, with unknown totals preserved on incomplete coverage. Roster reuses project reads without per-card polling. Router coordination agent counts are a separate diagnostic unit. |
| `src/app/StatusMark.tsx`, `status.css` | Owner-picked B ring family shared by panel rows/steps/helpers, cards, header and native chat rows; only Working rotates (including pending/stopping runtime threads), with reduced-motion support. Running capacity is text, not a Waiting glyph. Unread stays a neutral modifier. |
| `src/app/classify.ts` | Shared task classification for chat cards and Threads; current host agent execution bounds Working, excluding lifecycle busy/queue/background waits; delayed task reads cannot animate idle tasks; terminal tasks join ordinary Idle rows with coordinator as next actor, including legacy ready snapshots; the retired readyToResolve group/labels are removed while native Unread remains separate; Queued/Error retain separate groups |
| `src/app/task-snapshot.ts` | Validated bounded per-coordinator persistent display snapshot of full outcome status, marks, result lines and cutover; salvages valid entries, prunes old coordinators by each stored payload's `savedAt` tail, parsing none (README § Versioned state), and persists only changed facts. Overview reconciles fresh lifecycle/resolution, requires fresh verification for open rows, and never uses snapshots for actions |
| `src/app/status-presentation.ts`, `src/app/marks-store.ts` | Per-project memory/localStorage last-known resolution display, shared batched background revalidation; presentation never authorizes strict input or navigation |
| `src/app/ThreadAccentControls.tsx`, `src/app/ProjectAccent.tsx`, `src/app/project-accent.ts` | Independent optional thread accent through the shared appearance cache, explicit > live project > native resolution; Neutral stops inheritance. Rollback to A rejects records containing the new accent field until re-upgrade (strict v2 parser); stored identity bytes remain intact. Main/header mounts fail closed without a single conversation window; compact uses the verified child id and local wrapper. Editor preview reuses the same message/focus rules; semantic tokens stay unchanged. |
| `src/app/TabFavicon.tsx`, `tab-favicon.ts` | SDK-context thread → project (including default Folder/legacy appearance) → native favicon reader and content-script-owned browser favicon; cancels stale reads, preserves overrides across native theme/unread updates and restores native links on navigation/unload |
| `src/app/IdentityEditor.tsx`, `appearance-image.ts`, `AppearanceVisual.tsx`, `appearance-cache.ts`, `ThreadAppearance.tsx` | Shared project/thread draft editor, alpha-preserving static PNG normalization, fallback rendering and mounted-entity batched cache with state-event invalidation; native thread action opens the editor. No images in task metadata or model context |
| `src/server/memory-inbox.ts`, `memory-redirect.ts`, `wprojects_remember` (`tools.ts`, `protocol.ts`), `AgentContext.redirect`, `redirectAutoMemory` and `worktreeState` in `src/bb-adapter-server.ts`, `memoryInbox` RPC (`rpc-project.ts`), `src/app/Memory.tsx`, digest line in `router.ts` | Project memory (`openspec/changes/project-memory/`, owner 2026-11-05 Q2/Q4). **Inbox:** any managed thread (the coordinator or a validated descendant, self only) calls `wprojects_remember({text})` (≤2,000 chars; known credential shapes refused without echo; `instructions.md` is not loaded) and the plugin writes one file `memory/inbox/<threadId>/<UTC stamp>.md` (`from`/`at` front matter, `O_EXCL`, `O_NOFOLLOW`, mode 0600, no symlink on the path). Nothing here writes `memory/MEMORY.md` or a topic file: the coordinator accepts a proposal into a topic file and the index, or drops it, and deletes the file. An inbox write wakes nobody; the next digest carries `Memory inbox: N pending` (`countInbox`, which also counts topic files Claude auto memory wrote into a thread's folder and skips each folder's `MEMORY.md`). The Memory page lists the inbox (newest first, ≤200 shown, real total shown; a thread folder holds ≤50 `wprojects_remember` files) above the notes via the `memoryInbox` RPC. **Redirect (Claude only):** before a managed thread's first turn when its worktree exists (`prepare`, called by the dispatch hook; once per thread and directory per process) `redirectAutoMemory` merges `autoMemoryDirectory` into the thread worktree's `.claude/settings.local.json` through SDK `files.read/write` (`mergeAutoMemoryDirectory`: other keys kept, `expectedSha256` guard, one reread on conflict, invalid JSON left alone): the coordinator to the brain `memory/`, every other thread to its own `memory/inbox/<threadId>/`. It applies only when the thread's host reads the same brain bytes (`hostSeesBrain`: sha256 of `project.json` over the host equals the local one, because the SDK has no local-host flag); otherwise the thread keeps provider defaults and is listed in project state as `memoryRedirectUnavailable`. A different `autoMemoryDirectory` already in the file is never replaced (another thread sharing the environment, or the owner's own), so a thread that was once a child and later becomes the coordinator in the same environment stays unavailable until that value is removed by hand; an unavailable thread is retried at each dispatch. A missing settings file is recognised by the host's `HTTP 404: Path does not exist` (lab-checked on 0.48.1). **Known limit:** a child spawned into a new managed worktree has no environment at its first dispatch (`pending`, nothing provisioned) and a running Claude session does not reread settings written later, so it is listed unavailable; only the coordinator and threads dispatched in an existing worktree are redirected. `worktreeState` ignores that one file (git pathspec exclude) so the plumbing never blocks an archive. bb's Claude provider passes only `autoMemoryEnabled` in its flag settings, not `autoMemoryDirectory`, so the local file wins (bundle-checked; live check recorded in the change's tasks). **Codex gap:** Codex memory is provider-global (`memories.use_memories` / `generate_memories` from the provider setting `memoryEnabled`); the SDK offers no per-thread switch, so a Codex thread's memory is not redirected and its lessons reach the project only through `wprojects_remember`. The redirect and the inbox reader stay in the server adapter; SDK argument builders stay in `bb-adapter-server.ts`. Tests: `memory-inbox.test.ts`, `memory-redirect.test.ts`, `adapter.test.ts` (project memory, worktreeState), `router.test.ts`, `MemoryInbox.test.tsx` |
| `src/server/library.ts`, `src/app/Library.tsx`, `library.css`, `libraryList`/`libraryFile` RPCs (`shell-contract.ts`, `rpc-project.ts`), `threadStorageSupported`/`threadStorageRoot` (`bb-adapter-server.ts`) | Project Library tab in Context ([screens](../../openspec/changes/project-library/screens.md), variant A): read-only index of the files threads left in their storage (root from the public SDK `threads.storageLocation`, feature-detected; size, mtime and checks from local `node:fs`) plus brain `briefs/` and `handoff/`. Grouped by direction, newest first; depth 3, 200 files per thread, walk ceiling 5000. Skips dotfiles, `.env*`, `*.pem`, `*.key`, `id_*`, symlinks and a symlinked or mis-named storage root; a preview is served only for a path in a fresh listing, text up to 1 MB, images (SVG as `<img>`, via data URL) up to 10 MB. No write, delete or upload. Without the SDK surface, or when every location call fails, it shows the brain groups and a notice; a thread that never started (bb answers `thread_environment_unavailable`) simply has no files. Both RPCs are plain reads outside mutation admission, and the tab reads once when opened and on Retry (no polling, no state events) because a listing walks every thread's storage and a preview can carry 13 MB of base64. A storage root that does not exist on this machine, or is not named after its thread id, shows no files (this covers a thread on a remote host) |
| `src/app/ChildTab.tsx`, `src/bb-adapter-app.ts` | The owner-approved legacy header slot registers `src/app/ThreadsHeaderButton.tsx` once: visible icon for coordinator and verified child, guarded Project chat / Threads opening, project attention count. The slot is retired from SDK typings, so the adapter reads it through a local type (`legacyHeaderSlot`); on a host without it there is no Tasks button (migration to a `placement:"header"` thread action is a separate follow-up: badge component, panel focus semantics), and Resolve registration never depends on the slot. Child Resolve/Reopen uses the native thread menu, so stock bb does not render a duplicate header button. Shared lightweight Threads tab identity and Chats classification read configured project identity; child action tab validates coordinator and membership before hosting compact, contained `ThreadChat`, with `ProjectAccent.tsx` scoping the existing project-colour rules to the verified child chat; the guarded panel opener reports refusal and leaves the center unchanged. Overview opens the pending shell directly and ChildTab validates access through `childAccess`. The native message action parses report references and opens the same tab; its report view uses the membership-checked exact-turn RPC. Full params identify tabs: `{threadId}` for chat, `{threadId, turn}` for reports |
| `src/app/host-header-workaround.ts` | Temporary CSS hides bb thread-header Open workspace controls using host data attributes and aria-labels. |
| `src/app/MissingThread.tsx` | Inline recovery searches only the supplied coordinator descendants; malformed/foreign ids never navigate |
| `src/coalesce.ts`, `src/server/file-cache.ts`, `src/app/poll.ts`, `publishStateChanged` in `src/bb-adapter-server.ts` | Runtime load reduction (see `openspec/changes/archive/2026-10-31-runtime-load-reduction`): single-flight state reads (`fresh:false` timer polls and roster counts join the running build; missing/true RPC freshness, CLI and readbacks share one fresh follow-up), stamp-validated file reads with a 2 s racy-clean rule (write and planning paths read fresh), visibility-aware polling with one catch-up on return, project-scoped state events, and a 250 ms leading+trailing publish window per project |
| `src/server/report-message.ts`, `report-history.ts`, `src/app/ReportView.tsx`, `report-reference.ts` | `resultPreview` bounds row/Ready previews with a visible ellipsis; its shared limit also guards RPC/snapshots. Result lines and membership-checked exact-turn views preserve historical bracket references. |
| `src/server/rpc-tasks.ts`, `src/shell-contract.ts`, `src/app/Overview.tsx` | Retired acceptResult/returnResult names are no-effect unsupported-action tombstones with no verdict DTO/service/writer. Threads renders native plan attention; terminal work creates no additional owner queue. Historical snapshot actions are stripped and cannot authorize controls. |
| `src/server/disposition.ts`, `direction-model.ts`, `src/app/direction-panel.ts`, `NewDirection.tsx`, `ChildTab.tsx` | Existing backend structural direction/helper classification, custody, caps and closure remain unchanged. Sidebar/message cards retain their disposition and status vocabulary. `createDirection` still uses guarded managed spawn and owner metadata. Threads presentation is separately owned by the native-plan row below and does not apply ancestor attention roll-up. |
| `ThreadRowMenu` in `src/bb-adapter-app.ts`, `.wp-row-*` in `src/app/shell.css` | bb's own thread menu ("..." button, right-click, long-press) around chat rows (`Sidebar.tsx`) and Overview rows (optional adapter member). No menu while the row is absent from sidebar data. The `needs-you-chat` menu action (bb `state` group, order 100) offers Resolve/Reopen for plain root Chats and managed child threads. Resolve stays visible with a disabled reason while work is running or a request awaits an answer. `RowResolve` remains mounted by the adapter but is hidden on plugin-rendered Chats and Board rows, except one-line Finished Board rows, which reveal it on hover/focus (Task Board v1.2); Resolve/Reopen stays in the native ellipsis/context menu. `registerResolveCommand` registers `resolve-thread` (default `Mod+Shift+D`; `Mod+Shift+E` is the host's `pane.maximize.toggle`, and a conflicting default is dropped silently), reading entries published by mounted Resolve menu hooks. Project rows keep their own menu. Change: `openspec/changes/quick-resolve-everywhere/`. |
| `src/app/project-accent.ts` | Shared 80% project / 20% neutral-mixed project colour, pane-scoped focus ring and own-message/composer tint and neutral wavy unread divider; shared icon chip uses the same colour helper. |
| `src/app/project-presentation.ts`, `ProjectAccent.tsx`, `ThreadsHeaderButton.tsx` | Shared display-only project snapshots (versioned localStorage, 24-hour expiry) with coordinator-scoped Overview rows; host rows override snapshots, and marks remain in status-presentation v1. Header identity/ancestry paints from these stores, visible marks/details wait two frames, and Overview aggregate refresh waits for idle via poll.ts. Snapshots are seeded by request-ordered roster/fresh RPC responses; successful writes fence older in-flight polls; known header and child accents render before asynchronous controls. Navigation still uses fresh identity-only shell project reads outside the mutation queue, avoiding execution/history fetches. |
| `src/app/Shell.tsx`, `Sidebar.tsx`, `shell-selection.ts`, `Landing.tsx`, `ProjectPage.tsx`, `ShellHeader.tsx`, `shell-shared.tsx` | Host-selected Projects/Chats list, native conversation opening and plugin-page selection; CHATS lists non-coordinator root chats across the host sidebar data, regardless of selected project, grouped by last activity, `latestAttentionAt` with `updatedAt` as fallback, because the host also moves `updatedAt` on read; a live chat (running or needs the owner) takes the later of the two (Today / Yesterday / This week / Older, collapsible, paging inside Older); resolved chats leave the date groups for one collapsed `Resolved` group after Yesterday (newest resolved first, dated, `Archives after N days` caption from `resolvedArchiveDays`; the open chat stays visible while collapsed; a resolved chat that needs the owner or runs stays in its date group). `useChatMarks` keeps last-known marks per chat id in module memory (sorted-id key, stale-while-revalidate, no reset on a failed read; see `openspec/changes/resolved-chats-stable-group`). An `Archived` group listing archived roots (date and an icon Unarchive slot); pinned root chats and projects appear in Pinned; `PinnedList.tsx` reorders them with a gutter handle (Pointer Events: 5 px threshold, pointer capture on the list, one insertion index from row midpoints drives both the in-flow slot and the saved result, a fixed plate follows the cursor per animation frame; Escape, cancel or a release outside the list writes nothing) or Alt+Up/Down, and merges the visible order into the full `wprojects.sidebar.pinorder.v1` order so keys not shown now keep their slots. Headers follow the ruled-sections system of `openspec/changes/sidebar-ruled-sections` (`SidebarHeaders.tsx`): Pinned / Projects / Chats are `section.wp-sec` with a hairline, small-caps static `SectionHeader` (always expanded, no toggle or row hover; Projects/Chats keep one `+` slot centred on the group-chevron rail); every date, Resolved and Archived group is a sentence-case `GroupHeader` whose count follows the label (accessible name `{label}, {count}`, unpaged totals, none on sections); `MoreRow` is the Show more row. One block at the end of `shell.css` owns hover 6% / selected 11% / focus 16% plus a 2px inset ring, the subtle-to-muted lift and the 44px touch rows; the host nav-panel inset, the thread menu and its trigger stay core-owned. Subthreads are absent from the sidebar; archived threads remain accessible through native search and archive, with host-owned search, scrolling, navigation and footer. The lists never wait on state rebuilds: the sidebar reads `roster({counts:false})`, and `useSidebarChats(roster.projects)` splits Chats from coordinators locally, asking `project` only for a project the roster does not list yet (just created, or unavailable). Shell pages publish their current project so the shared list can highlight it. Legacy chat pages validate the project or root and hand off to a native conversation; the adapter replaces the legacy history entry with the landing before opening, so Back returns there |
| `src/app/ShellForms.tsx`, `Overview.tsx`, `ThreadCards.tsx`, `thread-plans.ts`, `thread-cards.css`, `bb-adapter-app.ts` | Grouped flat thread rows rendered from the existing plan DTO. Guarded opening/context menus, metadata/report access, retryable archive reads, snapshot reconciliation and focus/scroll restoration stay available. No state groups, waiting card, custom question form or Plan tab. See Thread plans and attention below for API/coverage and verification boundaries. |
The primary row button includes its status glyph, title, subtitle and remaining space up to progress. Progress disclosure, helper-failure disclosure and Answer remain separate controls with their own focus and activation.

| `src/app/ProjectContext.tsx`, `Files.tsx`, `files.css`, `Memory.tsx`, `memory.css`, `SettingSection.tsx`, `CoordinatorSettings.tsx`, `ProfilesSummary.tsx`, `ContextDialog.tsx`, `navigation-guard.ts`, `context.css` | Project settings navigation and one pane (Instructions, Memory, Profiles, Files), shared setting rows/sections and navigation profile snapshot, active-tab browser scrolling with an overflow hint, bounded hash-checked goal saves, guarded replacement dialog in the sidebar, file-backed views, grouped read-only source browser and read-only Models summary; the shared native modal top-layer guard confirms before shell navigation discards a draft; host drawer and split placement requires live acceptance; native project and task opening validates current project/coordinator and descendant membership after the guard and rejects stale continuations |
| `src/app/ThreadMeta.tsx`, `src/app/` | Shared execution metadata for Overview rows and cards, labels and banners using adapter data; shared button activation preserves Ctrl/Cmd and Enter; the Task Board git icon is `git-state.ts` (stage, badge, landed, landing track), `GitIcon.tsx` (icon, readout, track) and `octicons.ts` (vendored paths), fed by the adapter's `useGitFacts`; historical task and recovery buttons suppress pointer-down focus scrolling so activation is not displaced by the host |
| `src/app/index.ts`, `src/server/index.ts` | Frozen plugin entry points; all registrations live in `register.ts` of each side |
| `src/app/adapter.tsx`, `test-utils.tsx` | App components read the frozen `AppAdapter` from context; `test-utils.tsx` is a fake adapter and thread fixtures for tests (not bundled) |
| `src/app/tabs.tsx`, `Banners.tsx`, `Controls.tsx` | The fixed Overview tab and per-thread tab; Overview banners; pause/restart in-flight state shared by every Pause/Resume button |
| `src/app/ThreadCard.tsx`, `open-thread.ts` | `::thread{id=...}` cards and native-button activation helpers; transcript pills retain host link handling |
| `src/app/tree.ts`, `hooks.ts`, `goal-text.ts`, `src/format.ts` | Pure descendant/status parsing, small shared hooks, goal text stripping and `{name}` string formatting |
Settings tabs replace their C3 route (or update the existing C1 modal entry). In-page Project chat Back replaces with the known parent route, including when the modal was opened over another project; Projects Back closes an open C1 modal through the host, while C3 uses parent-route replacement. Instructions, profile edits and project creation recover session drafts across Back, Escape and reload; explicit Discard still clears a draft. The shell's dirty-draft guard covers other WProjects navigation, while native host navigation has no SDK blocker.
Project chat and main or split task conversations are native host surfaces; the child tab hosts a compact `ThreadChat`. Its collapse button cannot be hidden through the installed SDK's supported props.
The host-owned thread-list slot retains its shared navigation, search and footer. WProjects does not write the user's list-provider preference. Context and usage figures belong to native host surfaces; the embedded child tab does not expose all native composer metadata. See the [draft requests](docs/host-feature-requests.md).
Memory reads the server-owned brain index and its listed topics, but does not expose
an Open source action: FileLink requires an explicit host, workspace or thread-storage
target, and the brain data directory has no verified host identity in this contract.
The project source host cannot safely be assumed to own the server's brain files.
To enable WProjects for an existing disabled bb project, open the Projects landing
page and choose **More actions → Use existing project**. Threads are displayed flat in status sections.


### Approved UI corrections A (2026-11-13)

The header uses `Pulse` counts-only presentation of canonical Tasks row totals:
idle (`ready`), working, needs-you and failed, omitting zeros and capacity.
Landing keeps the existing summary presentation. The header action sizes to its
content; the host still owns placement and overflow. Board row controls share
the primary row's grid track, centered independently of expanded steps.
`ThreadCard` keeps transient checking, refresh and recovery text in a stable
right-side slot beside title/model metadata. Its persistent live region contains
only the notice; Retry remains a separate accessible action outside the opening
button. Transient notices never append a bottom row or move following content.
Loading/recovery cards use the same two-row main height and right action slot.
Scrollbar and
resize geometry live in core because the host owns the sidebar scroll viewport.
The owner selected A, then directly confirmed implementation in thr_rbts3qw3xq.
Core middle-click and seam changes are prepared separately for an owner release.

The Board scroll viewport (`wp-task-scroll`) consumes the core-owned
`--bb-panel-scrollbar-inset` (8px fallback). Core owns scrollbar width/style;
the plugin has no local width override. Core provides the sidebar/chat gutter.
Sidebar Resolve remains in its native
ellipsis menu; its separate hover button and reserved extra width are omitted.

Status delivery C review delta derives `ProjectStateResult.displayFreshness` only
in the app adapter from the existing realtime connection hook. Request status and
RPC/storage facts are unchanged. Disconnected/connecting streams qualify retained
counts as Last known; reconnect recovery keeps Updating until a new ready snapshot.
The header/sidebar show that muted qualifier on touch too; only aggregate Working
marks pause animation. Overview failure notices retain priority, and only errors
offer Retry. Explicit null coordinator facts cannot feed a selected coordinator.

Sidebar fit (C): a stale-qualified project signal (`data-wp-counts-stale`) lets its
slot grow (`width:auto`, still at least the 36px/44px row floor); the value is
`nowrap`, so mark, count and qualifier stay on one line inside the row and the
project title, not the signal, ellipsizes. Ready rows and the existing
hover/focus/touch-selected signal hiding are unchanged. CSS only, in `shell.css`.

### Thin Board overlay (2026-11-13)

`app/OverlayScrollArea.tsx` uses the same Radix ScrollArea primitive as the core reading panes. It owns only the Board chrome; Overview keeps its viewport ref, scroll restoration, focus and data projection. A 4 px painted thumb has an 8 px overlay target inset 1 px; hover, keyboard focus and captured drag reveal it, while scroll activity alone does not. Scoped plugin CSS supplies the same appearance before the queued core release. Core owns the separate 6 px resize region shifted 2 px right; physical adjacency is a browser acceptance check, not a plugin SDK contract. There is no new host API or shared package export.
