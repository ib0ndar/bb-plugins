# bb-plugin-wprojects

## Install

Install it together with the Models plugin, from the same public repository
(`werserk/bb-plugins` is a placeholder until the repository is named):

```sh
bb plugin install git:github.com/werserk/bb-plugins --plugin models
bb plugin install git:github.com/werserk/bb-plugins --plugin wprojects
```

Then turn it on for a project: `bb wprojects enable <project-id>`. It needs bb 0.51.0 or newer.
The rest of this file is the architecture map for contributors.

Native tool work has an 8000 ms active budget and a separate cumulative 2000 ms write-admission budget. Owner interaction pauses active work. Admission cancellation removes only pending callbacks; executing project writes remain owned through their actual receipt/refund.

The H0 harness keeps frozen A1 arrivals/config unchanged; a separate supplementary
scenario probes default sweep, tasksBoard, pendingVerification and helper reports
against ten retained depth-2 open records, an accepted direction result, queued
owner work and a running background command. Receipts include per-call host read
counts; setup pages are distinct from pages attributed to sweep calls.
H0 public reads always use registered tools → Protocol.invoke → observe, with an
invocation-owned displayObservation replay map. Only pure native-prefix display
stamps may persist there; archive discovery stays entirely write-free;
no mechanism-only mode supplies public numbers. The daily-scale scenario has 178
roots and 415 helpers (328 archived, 407 idle), historical outcomes and receipts.
It probes default sweep, a direction report and tasksBoard; receipts retain host
charges, named-row chunk sizes/ids and actual completion after a censored response.
Default sweep must not read the archived 594-member board inventory.
`src/server/tool-concurrency/read-replay.mjs <before> <after> <new-output>` overlays
the harness from `<after>` on both complete runtime archives, checks paired per-call
host charges and completion latency, and writes hashed receipts. No install or lab.
Normal H0 hard-ratchets public resolve and sweep to zero queue/active errors and
zero censored calls, resolve p95 ≤2000ms and sweep p95 ≤3473ms (current receipt).
`H0_STRICT=1` additionally asserts the 2000ms sweep target: known RED until slice A,
with an actual failure. Normal tests have no expected failures. The daily candidate
ratchets completed board-read/helperProgress/plans and named-row cold and warm p95
against the combined A+Q receipt plus a fixed 100ms tolerance, filtering out report invocations.
Warm daily helperProgress ratchets native replays to zero. With corrected A
journal-KV pricing, A+Q board stage p95 is 28564 ms cold / 4238 ms warm for
4 queue rows, and 28564 / 4403 ms for 1000 rows. HelperProgress is 25969 / 3469
and 25969 / 3634 ms respectively. Plans remain 800 / 800 ms; named rows 250 / 150.
Nine warm board calls finish below 8000 ms; the cold call still times out (1/10).
This is modeled H0 evidence, not live deadline acceptance.
Read-replay prices the journal KV load before native queue/event/row reads on
both pinned runtimes. A cold observed miss reuses that loaded journal; only its
stamp write adds a KV call. Queue-stage cold/warm p95 is 151/251 ms for 4 rows
and 316/416 ms for 1000 rows under this corrected tape; Q-on-P timings from the
older journal pricing are not comparable. The fixture requires defined updatedAt; daily rows
seed it explicitly.
Daily H0 also probes 4 and 1000 full unrelated queue rows (1 KiB text each),
charging one read plus assumed 10 MiB/s transfer and 50 MiB/s parsing. Receipts
retain payload bytes and the queue stage even when other work hides its cost.
The replay's older `before` runtime retains its own measured baseline; candidate
stage/chunk ratchets apply to `after`. The frozen arrival mix is unchanged.
Plans (40 ids per chunk) and named rows (200 ids per chunk) read at most four chunks
in parallel, retaining input order. Failed plans chunks mark their ids unavailable;
a failed named-row chunk fails the whole read. Other read concurrency is unchanged.
Deadline messages append open inner stage names in start order, deduped and
without thread-specific binding ids; prefixes and cancellation semantics stay unchanged.
Deadline receipts close every open stage with an error, including nested/parallel
stages, and suppress late successful ends for those spans.
Deadline expiry describes unconfirmed operation completion; outcome expiry names
unconfirmed outcome acceptance. Neither is a native question delivery receipt.
Spawn/send precommit noncreation/non-send proofs keep their existing wording and flags.

Native tool diagnostics emit one content-free `wprojects-tool-stage` settlement per invocation (`toolStageSettlement` in `server/project-state-stages.ts`, 2026-11-22): invocation ID, tool, thread and project, total ms, status, a `stages` map of whole milliseconds (queue wait, preflight, named catalog/capacity/preparation spans and host commit through receipt), failed stage names, stages still open at settlement (a deadline) and the in-call scheduler events (resources, owner/job identity, priority, wait). Events after the caller settled (late actual settlement) are written as their own records. Per-span start/end records are gone (daily: about 9,900 lines and 2.3 MB per 34 h). Durations are monotonic; wall timestamps correlate native events. They never include prompts or tool arguments. Spawn deadline expiry before the guarded SDK commit explicitly proves no creation; committed calls preserve their definitive receipt.

Tool registration (`server/tools.ts`) hands bb `toolParameters` (`server/protocol.ts`), never the handler schemas: bb serves each as an MCP tool, and strict MCP clients (Hermes / the Python MCP SDK, so `acp-assistant`) reject the whole bb session bridge when one inputSchema lacks root `type: "object"` (2026-12-04: the `wprojects_queue` discriminated union, a root `oneOf`, cut every bb tool from the acp-assistant Project chat). So each entry is a zod object (a type check); `wprojects_queue` registers the flat `queueToolParameters` and its handler re-parses `queueToolSchema`. Guards: `tool-parameters.test.ts`, and the e2e ACP fixture checks `tools/list` the same strict way.
Project state has one in-flight build per project across display RPCs, roster counts,
thread state and CLI. State RPCs accept optional `fresh`: only `false` joins the
running build; absence/true keeps post-call freshness. App mount/explicit refresh, realtime
events, visible deadlines and successful mutation invalidations send true.
The poll caller remains a detector of stale clients, with no app state scheduler. Roster counts join. Fresh RPCs, CLI and post-mutation readbacks share
at most one follow-up started after their calls.
Visibility return and reconnect request fresh state through the same retained app owner.
Display callers (`poll`, `event`, `explicit`, `roster`) are answered from the project's last
settled build (§ Kept display state); mutation readbacks, the CLI and unlabeled callers build
fresh. Config is read inside each build, with no caller-supplied bypass.
Project-state builds use the same `wprojects-tool-stage` format without a deadline:
`server/project-state-stages.ts` emits one settlement record per build: total ms,
status and an allowlisted `stages` map under one invocation ID. Durations are
rounded to whole monotonic milliseconds; nested spans stay inclusive, repeated
names accumulate, and the native logger supplies the wall timestamp. State emits
no per-span start/end records. Each build settlement carries projectId, its initiating
caller and a closed-enum joiners count map. The coalescer counts each additional
recipient on the promise it receives (running build or reserved follow-up); the
initiator is excluded. Joiners serialize at promise settlement, without per-caller logs. `state-read-caller.ts` is the closed caller vocabulary
shared by adapters and the app owner; it carries diagnostics only, independently
of freshness. `server/state-dirty.ts` counts raw publisher inputs (`publish` and
`interaction`) separately from successfully emitted coalesced `realtime` outputs.
The optional closed `kinds` map counts lifecycle, queue, interaction, title/environment
and metadata bridge inputs. The enabled-project predicate comes from registration;
existing enable/disable/global invalidations remain unconditional. One unscoped SDK
thread subscription filters kinds before index reads (never appended tokens), ignoring
non-semantic `queue-changed` hints, with
index updates registered before state publication. Host catalog/config hints
(`provider-model-catalog-changed`, and `host-connected`/`host-disconnected` when `hosts.get`
shows a changed status or `maxPermissionMode`, as catalog signals; `system:config-changed` as a
config signal that also drops cached member execution defaults) go to `server/catalog-loop.ts`
with no discovery read. Per host one `hosts.get` runs plus at most one trailing; once the
protocol unloads (`catalogOpen` false) lookups stop. `ProfilesStore` keeps one host-level provider
catalog part plus one workspace part per project for `modelCatalogScope: workspace` providers (no TTL;
one cached read in flight; request-ordered writes within a generation; rejected or `models-failed`
reads are shared, never cached). A pass and a cached read cover only the providers enabled projects
reference; a fresh tool or CLI read lists every provider bb has. Provider states and checks:
[profiles § Provider catalog](architecture-profiles-guidance.md#provider-catalog-any-provider-spawn). Every read result (loop, fresh or tool) passes
one keep point: when it replaces a result with another catalog key, or is dropped while a different
one is current, the store reports the other result as stale (none on the first read after start; a
result dropped before any is kept stands in as the current one). A
pass, run as `maintenance.run('catalog')` and coalescing signals into one more run, reads the
catalog once on a tick, `config` or `catalog` signal (a stale report alone reads nothing),
publishes each project whose profile view (provider list excluded) differs under a stale result
and the latest one (implicit projects never differ), every enabled project on `config`, and on a
tick, a `config` pass or a changed catalog kicks each project
whose queues hold pending work (one queue listing for all projects; a queued item, or a claim
without an executor; checked one row at a
time with an event-loop turn before each, stopping at the first or at dispose) with the pass snapshot, which only
the next `profileWrite` reuses while its generation is current. A 5-minute unref tick
(`CATALOG_TICK_MS`), armed when the previous one fires, bounds a lost push and a retryable queue
item; dispose clears it. Subscription setup failure emits
`wprojects-state-bridge unavailable`; installed delivery is an isolated-lab gate.
Native manual `bb thread queue create` has no semantic publish: it is a named
freshness gap recovered by mount, reconnect, visibility return or Retry. Deferred
spawn/send still emits `message.queued`. Live B1 showed unchanged exhausted queues
re-emitting `queue-changed` every 2.5 s; the bridge was removed without a comparator.
The app-wide appearance overlay intentionally invalidates its shared cross-project
thread cache globally. Child access also retains global recovery when policy,
marks and matching context do not identify its coordinator project; no lookup is added.
The adapter owns one sixty-second diagnostics interval, cleared on dispose. It
flushes only non-zero projects, with actual windowMs; signal admission only increments
counters. Empty projectId is the existing global broadcast scope: analysts add its
input rate to named-project input rates; output counts are not added to input counts. Public tool diagnostics are unchanged. `stage-observation.ts` observes the existing `toolStage`
boundaries; it never grants budget or write authority. It replaces opt-in read timing.
B2 removes the five-second owner and thirty-second state/count shell intervals.
`app/project-state-owner.ts` shares mount, event, mutation and recovery admission
for state/projectState consumers, keyed by known project or unknown coordinator;
existing context/marks project associations join sidebar, Overview and settings.
Last known facts stay in projectFacts, with request fencing and one fresh follow-up.
Plain event reads run at a bounded duty cycle (2026-11-18, daily CPU diagnosis: one rebuild of a ~1500-thread project took 4–9 s and ran back to back, ~95% of wall time): after a read of at least 500 ms the next event read waits twice that read's duration (cap 20 s), events in the wait collapse into one trailing read, and a started read cancels a parked one. Mutation, explicit, replace and every recovery cause (mount, reconnect, visibility, retry, deadline) are never delayed, even when an event shares their tick.
Answers are versioned and merged per section ([Versioned state](#versioned-state-2026-11-22)).
The owner strips nextChangeInMs/nextChangeKey before settling display facts; only
the original RPC response supplies scheduling, so changing delay is not content.
Deadline and visibility recovery keep ready facts while their fresh read runs,
including queued follow-ups; mount/event/mutation/Retry/reconnect retain loading.
One relative deadline timeout per retained owner uses monotonic remaining time,
a 1ms minimum and consumed opaque keys; no same-key/error retry loop. Hidden and
parked Tasks make no automatic state reads. Visibility return always requests fresh
state even without an observed event; hidden-event replay joins that demand.
Landing keeps the full count-bearing roster API on events/reconnect/visible/Retry;
its all-project fan-out is intentional. Identity-only roster/config/marks intervals remain.
`server/state-boundary.ts` collects the earliest UI-visible rate-cap, retry-grace,
wake or background-quiet deadline in the existing Router/idle-signal pass, independently
of listing/display observation scopes. Maintenance exits that scope. Response fields
nextChangeInMs = B - t_eval and JSON.stringify([kind, subjectId, B]) retain the fact
clock and identity even when the build settles after B; below-cap rate and undisplayed
rotation expiry contribute none. Native dispatch and authority policy are unchanged.
Optional recovery attribution on existing state/roster RPCs emits content-free
`wprojects-state-recovery` admission records (mount/reconnect/visibility/retry/deadline),
without a new caller enum or diagnostics timer. Visibility fan-out is up to five
sidebar projects per app context plus Landing's enabled-project count builds;
server coalescer joiners are counted separately from builds.
 Thread details, resolved marks, coordinator identity,
header actions and child-access listeners use known Tasks context or sidebar row
project unions without lookup RPCs. Chat marks use the explicit project or that
union. Unknown identities keep global recovery. Landing's all-project roster and
root-chat coordinator classification intentionally stay global: new/moved roots
must invalidate the complete inventory, including projects not yet in its rows.
Signal-driven display reads (task gates in `app/marks-store.ts`, overview identity, threads
header, thread details, chat marks) refresh on the state signal; their timers share one
backstop, `BACKSTOP_POLL_MS` (120 s) in `app/poll.ts` (P8, 2026-11-22). Each consumer of a
project snapshot (coordinator check, overview identity, header) holds one shared `project`
read per project: fresh on its signal, one backstop timer however many hold it. Coordinator
identity RPCs run only while that snapshot is unknown. Mounted chat-mark lists ask in the same
turn and share one `chatMarks` request per 200 IDs of their union; a backstop tick joins a
read in flight, a signal or explicit refresh queues one re-read. Idle fixture
`bb-adapter-poll-signals.test.tsx`: 4,200 → 120 RPC/h per visible window.

Semantic writers publish at commits: metadata (except display/archive observation),
counter reserve/refund/reset, outcome records/receipts/decisions/reminders, board
version/rules/seen/pending offers and UI usage/status changes. Equal/no-op and
failed-only writes do not notify; committed partial outcomes do. Protocol locks do
not publish automatically: forwarded/read/maintenance labels do not establish a
semantic change. `server/mutation-labels.json` is the effect/publish classification;
its AST inventory test fails when a write label or registered tool is unclassified.
Brain refresh publishes changed config/availability, including watcher failure and
recovery. Label reconcile publishes changed notice after settlement and renewal of
its existing 30s throttle; later eligible events/reads retry it, with no retry timer.
Outcome scanning and terminal recovery keep their existing triggers.
Named gaps remain: aggregate non-turn plan-only edits, external profile/metadata
writes, default edits without a row hint, nested brain-file watch misses and some
background process transitions. Existing lifecycle/explicit/reconnect/visibility
reads recover them; B1 adds no probe or deadline DTO.

State starts maintenance outside observation, then reads its display projection
inside `Protocol.observe` and a named row pass, archived descendants included. Inside a display build the named row pass reuses the build's own listing (`SettledReads.displayBuild` keys it), so a build lists the project once and names no rows it already has.
Its helper proofs use the board's workspace queue read and existing display stamps;
report subtrees and authority replay keep their own paths. `native-plan-read.ts`
reads raw plan results once per build for attention and canonical Tasks counts,
preserving each consumer's schema and error fallback. It keeps each thread's last
plan and core `readRevision` in memory only (never KV) and sends them as `known`;
core's `unchanged` reuses that plan. Any 400 to a request with `known` retries the
chunk once without it (the pre-CC1 request); a successful retry drops the tokens and
logs one `wprojects-plan-read known-rejected` line, a failing one keeps them. Other
errors stay `plan-unavailable` (core-plans-known-revision). The plan ids include the
configured coordinator even if the state's own full-thread lookup fails; Router
may independently recover its attention node. Plans overlap Router reads;
no result is retained across builds.
Every admitted write whose wait or hold reaches 500 ms emits a content-free info
`wprojects-hold` with label, resource keys, priority, wait/hold durations and the active
owner IDs/labels captured at enqueue time. Scheduler events add `ownerLabels` alongside
owner IDs; the existing 10-second error log remains.
Sweep facts and report share request-local named `rowPass` reads with nested Router reads. Sweep names the coordinator and indexed descendants before healing, then rereads membership; pins use the healed row facts and failed named reads fail the sweep. Report uses the same mechanism
(A1r, 2026-11-12): see [Report reads](architecture-read-authority.md#report-reads-a1r-2026-11-12).
Display work readers use `server/display-work.ts` to select the adapter's separate
displayOutcomeHost port. It reuses a journal only for an idle row read by the current
named pass with identical updatedAt, stamps the pre-replay rowAt even at unchanged
seq, and keeps persistence within the existing full-replay ownership. Active rows,
rows outside the pass, archive observations and all authority readers replay.
Public display observation may stamp only a pure native reduction with no active
turn or queued owner and no durable replay in flight. A durable replay invalidates
older observations and waits for admitted stamp writes before loading its cursor;
each observation still owns its replay promises. Concurrent observers retain a
shared maximum stamped seq, preventing cursor rollback; their tokens and maximum
retire after the last observation. Durable replay invalidates active tokens.
Stamp writes are best effort: failure preserves the observed journal and cannot
poison a durable waiter or the next stamp. Display reads share a promise
within their invocation and row timestamp, and a cold observation reuses its loaded
journal instead of reading KV twice. Other KV and native writes remain
forbidden under observation. A replay reads at most ten event pages per call and
throws `NativeReplayIncomplete` (with the seq it reached) past them, and
`outcomeHead` reads the newest relevant native seq directly, never joined to a replay;
full pages of all replays share one 8 ms event-loop slice. Durable replay has
already persisted each page, and an observation keeps its pure reduction ahead of
the stored cursor in process memory (`ReplayAhead`: bounded, never a shared
promise, inert once closed on dispose; a separately bounded per-thread KV floor stops a late
observer re-taking what KV holds), so later calls continue instead of failing from
the same stored seq.
The display port exposes only latestWork; a stamp hit makes no host calls.
Queue and owner-episode facts remain fresh authority reads through outcomeHost.
Router readState defaults to fresh host parents and canonical work replay (rotation
and delivery riders). Its explicit display:true mode, used only by sweep facts,
panel project reads and report/derived, switches both parents and work reads to
the display ports. TasksBoard uses the display work port for helper progress. Full-project board
helper proofs lazily share one `idleSignalsMany(ids, 'workspace')` read: the
adapter intersects one unfiltered `threads.queue.list()` with candidate helpers.
Service rows count (unlike the owner-facing queuedWork); batch failure keeps every
candidate busy. This reads the full workspace queue including prompt payloads,
without a cap or cache. Thread-scoped report boards and all other signal callers
retain their per-thread queue reads.
OutcomeDelivery.view (panel/report) supplies the index parent
reader to OutcomeDelivery.snapshot for chips.
The default snapshot reader stays getThread: verified-close inspect/close, safe archive,
delivery route and sweep binding context retain fresh host parent chains. Index lag
can affect chip placement only; it does not weaken close refusals or archive holds.
Sweep uses descendant facts without execution-default/completed-turn enrichment, batches
metadata before Router and passes that same map into its read, and skips presentation-only
helper progress (other Router callers retain the default). Default sweep returns bindingCoverage:omitted plus successful verificationCandidates IDs with no proof reads. Explicit section pendingVerification alone starts binding enrichment
only for real result candidates and shares one project context. Context plus proofs
have a fixed 1000 ms wall budget (four directions, six members each in flight);
expiry stops admission of further member reads and ignores late receipts. Rows stay
complete; `bindingCoverage:partial` explicitly marks unavailable proof enrichment.
No cursor or cached proof is claimed. The initial factual inventory remains linear
in project size; this bound removes subtree proof cost from the response's critical
path. Per-direction `sweep.binding.<threadId>` stages identify proof cost without
content. Verified-close
checks remain unchanged. Archived descendants remain necessary for closed history,
activity, ancestry and proof epochs. Offset pagination stays sequential: without a host
snapshot token, moving page boundaries can repeat rows, so deduplication/windowed reads
cannot guarantee the same facts.
Content-free tool stages expose `listChildren.pages` / `.enrich` and the Router's `readState.*` subreads even without opt-in read timing.
Sweep section tasksBoard names the coordinator and all indexed descendants, including archives, in rowPass, then refreshes the indexed snapshot after host healing before reading plans and display helper proofs; its signals use named rows, not project pages. The canonical Tasks board reads the indexed project graph (archived rows included, raw host status kept; A1r); verified-close graph reads retain separate active/archived SDK inventories; the default listing pass does not replace those inventories.
Capacity selection reads fresh descendant status/provider facts and metadata only for running members; it does not load idle members' execution defaults or completed turns. Older test/adaptor implementations without the optional facts port retain their full-read fallback.

Project coordinator mode for bb: a host-selected Projects/Chats thread list, Project chat, native task panels,
thread cards, and a file-based project brain. Id `wprojects`, engines `bb >=0.48`, `bbPluginSdk >=0.6.94`. Off for every
project until enabled. Current behaviour: `openspec/specs/` in the development repository.

Icons use Lucide React under the [ISC licence](licenses/lucide-react.txt); the Task Board git icon uses eleven vendored GitHub Octicons 19.42.0 paths under the [MIT licence](licenses/octicons.txt). Vendored Button support uses BB’s [MIT licence](licenses/bb-ui.txt). The SDK icon resolver falls back for some names required by the shell.

Report previews share a 200 UTF-16 code-unit limit in `src/server/report-message.ts`; truncation ends in `…`, RPC and cached snapshots enforce the same bound. B2 task rows omit preview text; full reports remain in the task chat.

Non-default service tiers are preflighted against bb’s Allow Fast Service Tier setting before child or Project chat creation. Disabled Fast refuses with the profile id and recovery action; readback mismatches retain requested and actual tiers without downgrading.

UI copy is English-only. `src/app/strings.ts` owns app labels and server attention labels; user and agent content keeps its original language. Sidebar chat time and exact local hover timestamps are formatted by `src/app/Sidebar.tsx` for ordinary, pinned, resolved and archived rows; the compact-label contract lives in `openspec/specs/panel-rows/spec.md`.

Task progress uses the current root plan plus one helper reference. The transient
`server/helper-progress.ts` read requires an idle helper's latest ended terminal
outcome, its accepted delivery receipt and authoritative absence of queued/running
work before closing that reference. On the native child-notice edge (one predicate,
`usesNativeChildNotice`, memoized 10 min per thread by `nativeEdgeReader`) the host's
notice is the delivery: a `terminal-obsolete`/`native-child-notice` receipt or a
non-archived helper's turn ended without a report closes it too (native-helper-row-closure).
Missing facts preserve the native projection.
`app/thread-row-model.ts` marks unfinished items of explicitly resolved/archived
roots, and closed helpers without proof or a readable plan, as presentation-only
skipped, preserving failures and native plan DTOs.
This proof is shared by app/server Tasks reads and is not saved in display snapshots.

Coordination question discovery reads pending native interactions through the
BB adapter and counts each owning thread once. Visible header/sidebar task counts
use the canonical Board projection described under Task counts below.

CPU-heavy repository phases use `scripts/low-priority.sh`: scopes and labs share
`app-bbchecks.slice` (CPUWeight=1), outside daily `bb.service`. Commands use
nice19 and idle IO; unavailable user systemd falls back to those schedulers.
No CPU quota is imposed. Release dependency/build and restore phases use the
same runner; release locking and reload remain owned by the release script.
Heavy jobs (`accept.sh`, `release-daily.sh`, ad-hoc test runs) first wait in
`scripts/admit.sh`: two machine-wide flock slots, FIFO, admitted only while daily's
`bb.service` CPU pressure is low; a new lab waits for the pressure signal only.
Policy, thresholds and bounds: `scripts/daily-release.md` § Admission queue for heavy jobs (development repository).
`accept.sh` skips `lab.test.sh` (row `SKIP scripts/ unchanged`) only when the lifecycle commit's `scripts/` and root
`.gitattributes` equal its merge base with `main`; with no merge base, or a failed comparison, the suite runs. Release
runs its own four gates. See `scripts/daily-release.md` § Lab-test scope and test ports (development repository).

## Architecture boundaries and source authority

This README is the architecture map. In the development repository, `AGENTS.md` holds the repository rules, `docs/roadmap.md` the open work and file reservations, `spec/` the historical decisions and acceptance, and `openspec/specs/` the merged behaviour; the active change cites the relevant owner decisions.
WProjects runs on stock bb (`bb >=0.51.0`) and builds against `@get-bb/plugin-sdk` 0.6.216 from npm; it uses no fork-only host API.
Domain/UI code depends on plain contracts and adapters; only adapters build SDK arguments.

The catalog stays separate from project.json; removing it returns to implicit setup and blocks managed spawns until profiles are configured.
Only the two `src/bb-adapter-*.ts` files may import experimental SDK names or build SDK argument objects.

Sibling plugins live beside this one in the development repository with their own manifests, locks, maps and skills; they share no code with it.

The WRoutes boundary (`spec/contracts/wprojects-wroutes-v1.md` in the development repository) remains a draft; its decided and proposed parts remain distinct.

## Layout

The entry retains cross-cutting rules above; the following domains locate architecture details. Module paths and relative links retain their plugin-directory base. Original section anchors below remain aliases into these domains.

| Domain | Contents |
|---|---|
| [Native questions, resolution and fixtures](architecture-native-questions.md) | Stock pending-interaction reads and historical fork fixtures |
| [Presentation and native host surfaces](architecture-presentation.md) | Presentation, native host surfaces, shared gate read failures and server-confirmed board families |
| [Runtime module responsibilities](architecture-runtime-modules.md) | Runtime module responsibilities |
| [Profiles, coordinator selection and role guidance](architecture-profiles-guidance.md) | Profiles, coordinator selection and role guidance |
| [Workflow paths, acceptance and lab checks](architecture-workflow-checks.md) | Workflow paths, acceptance and lab checks |
| [Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md) | Outcomes, progress, delivery and rotation |
| [Write ownership, spawn and scheduler](architecture-write-ownership.md) | Write ownership, spawn and scheduler |
| [Row reads, thread index and authority](architecture-read-authority.md) | Row reads, thread index and authority |
| [Tooling, fixtures and entry points](architecture-tooling-modules.md) | Tooling, fixtures and entry points |

**Stale background policy (P3b).** `COMMAND_QUIET_POLICY_MS` in `server/stale-background.ts` is a plugin policy, not a provider fact: commands-only background work on a provider that resumes natively after a settle (`settleContinuation` in `types.ts`, today claude-code) gets the stale notice after 135 minutes of quiet. That is Claude Code's default 120-minute background-command maximum plus the ordinary 15 minutes. The maximum is configurable per session (`BASH_MAX_TIMEOUT_MS`) and the host exposes no session's effective value, so a longer command gets the notice and nothing worse (no hold, no state change). Counter observation is kept apart from the due notice (timing model, `openspec/changes/stale-background-retirement/design.md` § Timing model): the detector first reads an idle thread `OBSERVE_AFTER_IDLE_MS` (5 minutes, policy) after its idle event, again on the host counter signal (an `experimental_thread.events` whose agent count differs from the in-memory watch entry, wired in `register.ts`), and by a backstop at the configured threshold while the episode is uncapped. The tracker starts the quiet clock at the read that first sees new counts, so the notice for work that turns mixed is scheduled within 15 + 5 minutes of the change or the idle event in scheduled intervals (per-step execution and delivery delay accumulate on top); a missed signal or a command-count change while idle is bounded only by change + 30. The signal runs in the host listener before coalescing (`completionBridge().onEvents` second argument). Agents, mixed and unknown work keep 15 minutes; detail in the runtime-modules stale row.

## Original section anchors

## Tasks status vocabulary and compact reads

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#tasks-status-vocabulary-and-compact-reads)

## Run decision state (C6)

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#run-decision-state-c6)

## Busy-parent outcome delivery

Coordinator delivery uses urgency cadence (`dueIn` in `server/outcome-delivery.ts`:
question, failure, scope-change and any `next: owner` record are due 10 seconds
after filing, and the first timer is armed for that deadline; routine results at
3 minutes / five), with a native owner-activity hold only before new routine freezes.
Helper delivery and frozen once-delivery custody retain their existing paths.
On stock bb a coordinator turn caused by a plugin delivery is an ordinary turn: its final reply is visible in the timeline as any reply is, so the envelope's `ownerVisibility` line (`OWNER_VISIBILITY`) tells the coordinator that its final reply reaches the owner and not to repeat a `wprojects_post` from the same turn. Deliveries themselves are agent-only input ([Plugin deliveries](architecture-outcomes-progress.md#plugin-deliveries-stock-bb)).
Progress (`next: self|helper` on `wprojects_outcome`) wakes nobody and is superseded per
thread; urgent records (including a `next: owner` result) bypass the helper hold and a routine result waits behind it at most
30 minutes; no reminder goes out on a tracked wait (scheduled wake, owner question,
background task, live child, single in-progress plan step).
Coordinator rhythm (opt-in `rhythm` block of `project.json`): `server/rhythm.ts` (block, slot clock, attention account, slot journal), `server/rhythm-post.ts` (`wprojects_post` refusals by turn kind), `server/rhythm-slots.ts` (one armed slot per project, `wprojects.slot/1` envelope); reasons `direction-quiet` (quiet batch) and `coordinator-slot` (slot turn); see [Coordinator rhythm](architecture-outcomes-progress.md#coordinator-rhythm).
A resolved source never makes its result, failure or scope-change obsolete (`OutcomeDelivery.route`): only a missing, archived or reparented source, a closed target, a native child notice, a native owner question or a question from a resolved asker does.


[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#busy-parent-outcome-delivery)

## Outcome write path

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#outcome-write-path)

## Layout detail anchors

### Design A sidebar and project turns

The shared turn model supplies the sidebar cell, project attention and the four live board groups. Native read state and confirmed outcome identity determine the result transition. Both surfaces retain the last visible request when its source cannot refresh. A confirmed project membership change moves the thread and its mark together.

Owner decisions (2026-12-05, board redesign): a pending continuation shows its countdown with Continue now and Stop, backed by Nudger (on daily the S1 engine is off; stock `bb thread stop` is a no-op on an idle countdown, so cancel lives in the plugin). Board copy never carries a command, id, file path or raw error; blocking notices sit on top and informational ones in a footnote; the bulk action reads Close merged. Permission requests use the optional recipient when its confidence meets the judge policy's threshold; a legacy permission verdict without that recipient shows the generic pause. [Presentation map](architecture-presentation.md#design-a-sidebar-and-project-turns)

### Personal chats in the sidebar

[Presentation and native host surfaces](architecture-presentation.md#personal-chats-in-the-sidebar)

### Native conversation opening (Board latency, 2026-11-12)

[Presentation and native host surfaces](architecture-presentation.md#native-conversation-opening-board-latency-2026-11-12)

### Sidebar presentation continuity (A / D, 2026-11-12)

[Presentation and native host surfaces](architecture-presentation.md#sidebar-presentation-continuity-a--d-2026-11-12)

### Shared project-state demand (2026-11-12)

[Presentation and native host surfaces](architecture-presentation.md#shared-project-state-demand-2026-11-12)

### Display refresh ownership (O2, 2026-11-11)

[Presentation and native host surfaces](architecture-presentation.md#display-refresh-ownership-o2-2026-11-11)

### Visible-first history (O1, 2026-11-11)

[Presentation and native host surfaces](architecture-presentation.md#visible-first-history-o1-2026-11-11)

## Commands

[Workflow paths, acceptance and lab checks](architecture-workflow-checks.md#commands)

## Controller checks and archive

[Workflow paths, acceptance and lab checks](architecture-workflow-checks.md#controller-checks-and-archive)

## Profiles CLI

Models owns the model cards and packs through `models.v1` (declared by `wprojects.requires` in package.json for release and rollback preflight).
The catalog loop reads cached named providers through Models for each project; it never requests a fresh all-provider read. Project settings → Profiles shows
`Pack: {pack} · Default: {card} · {n} ready, {m} excluded` and **Open in Models**.
The default lives in that summary; General has no rendered surface, so its unused component was removed.
The link uses bb's native `/settings/plugins/models` route (the SDK has no cross-plugin settings navigation).
The summary omits an empty pack, shows catalog errors with their reason and recovery actions, and names the mirror state (missing import, stale import, released authority or adoption pending); copy lives in `openspec/changes/model-catalog-plugin/screens.md` § WProjects summaries.

`bb wprojects profiles <projectId> list|show <id>|validate|providers` reads Models.
Every former mutation exits 2 and names the replacement `bb models` command. Edit cards, packs,
project defaults and templates in Models. WProjects neither edits nor recovers writes to the frozen
`profiles.json` and `profile-layer.json` files: previous builds read those files on rollback.

The coordinator reads `wprojects_profiles` and spawns by card. Setup choices mark Models' `defaultPack` as `recommended`, so guidance can recommend that exact pack. Fork, revert, promote and apply-pack
remain coordinator-only and forward to Models. Queue validation and refusal alternatives call
Models resolve; provider discovery belongs to Models. WProjects retains caps, consent and spawn receipts.

## Coordinator selection and recovery

[Profiles, coordinator selection and role guidance](architecture-profiles-guidance.md#coordinator-selection-and-recovery)

## Role guidance lifecycle

[Profiles, coordinator selection and role guidance](architecture-profiles-guidance.md#role-guidance-lifecycle)

## M4.5 native surface limitations

[Presentation and native host surfaces](architecture-presentation.md#m45-native-surface-limitations)

### Server status reads and Tasks counts

[Presentation and native host surfaces](architecture-presentation.md#server-status-reads-and-tasks-counts)

### Thread plans and attention

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#thread-plans-and-attention)

### Plugin deliveries (stock bb)

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#plugin-deliveries-stock-bb)

### Derived fact board

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#derived-fact-board)

### Profiles (WP2-29, owner-selected layout B)

[Profiles, coordinator selection and role guidance](architecture-profiles-guidance.md#profiles-wp2-29-owner-selected-layout-b)

### Thread plan installed acceptance

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#thread-plan-installed-acceptance)

### Owner question duplicate delivery guard

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#owner-question-duplicate-delivery-guard)

### Write ownership and preparation

[Write ownership, spawn and scheduler](architecture-write-ownership.md#write-ownership-and-preparation)

### Metadata request bounds and creation receipts

[Write ownership, spawn and scheduler](architecture-write-ownership.md#metadata-request-bounds-and-creation-receipts)

### Task Board attention

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#task-board-attention)

### Native spawn ownership (S2d)

[Write ownership, spawn and scheduler](architecture-write-ownership.md#native-spawn-ownership-s2d)

### Scheduler groups and timing (S2a, S2b, S2b2)

[Write ownership, spawn and scheduler](architecture-write-ownership.md#scheduler-groups-and-timing-s2a-s2b-s2b2)

### Row reads for authority (R1, 2026-11-12)

[Row reads, thread index and authority](architecture-read-authority.md#row-reads-for-authority-r1-2026-11-12)

### Thread index (R3, 2026-11-12)

[Row reads, thread index and authority](architecture-read-authority.md#thread-index-r3-2026-11-12)

### Settled reads (2026-11-18)

`server/settled-reads.ts` keeps what the project display build reads for archived threads between builds (daily: 542 event builds/hour, 6–10 s each for ~1500-thread projects). Two caches, one per source of truth. **KV:** every server KV access goes through `pluginKv(bb)` in `bb-adapter-server.ts` (a source test pins this), because inside a running activation this process is the plugin KV's only writer. bb-core can write underneath it: a failed-update rollback restores `plugin_kv` after reloading the previous version (bb-core `plugin-activation.ts`), and e2e harnesses write SQLite directly. Inside `SettledReads.scope`, a read is served from memory; outside it always reaches the host. Each write or delete drops its key and every cached prefix list containing it, both before and after the write. A read or list that overlaps a write is returned but not kept. A cached key takes the written value only if no other write overlapped. Values are copied as JSON. At 100k entries the cache clears and restarts cold; every entry also expires after one hour, which bounds an unseen write on a board nobody refreshes. **Escape hatch:** an owner refresh runs in `SettledReads.refresh`: it reads every archived fact from the host, keeps the result and serves no kept plan, so it repairs a diverged board and re-seeds the cache. Refresh is decided by caller intent, not mode, because the app always reads with `fresh: true`: only `cli` refreshes on demand; the kept display state (§ Kept display state) runs one background refresh per project at most every 10 minutes. App mount, retry and deadline reads (`explicit`), `event` ticks, including visibility and reconnect recoveries, `mutation` readbacks and unlabeled callers stay settled. Until 2026-12-06 `explicit` refreshed too: about 11% of the largest project's builds, p90 24 s on daily. A refresh never joins a running build (it is admitted as explicit), and a queued follow-up refreshes when any caller sharing it asked. `project-state-archived.test.ts` builds through the app's exact RPC call (`state` with `fresh: true` and the tick's caller). **Plans:** native plans of archived threads are kept under the row fingerprint `[archivedAt, updatedAt, status]`. Any host event for the thread drops its plan: row, turn, parent, `experimental_thread.events`, owner post (subscribed only where background turns exist), interaction or queue. A deleted thread's epoch is forgotten, and epochs are bounded like the cache. A read that overlaps such an event is not kept. Only `projectReads` opts in (`readState(…,{settled:true})`, `readNativePlans(…, settled)`): `taskView` and the helper-progress work/receipt reads of archived children run in the scope. Delivery, sweep, rotation and report reads never use it. Per-stage decisions: outcomes/helperProgress → KV scope, plans → plan cache. **Rows (2026-11-22, P6):** a display build lists only live threads (`threads.list({archived:false})`); archived rows, their execution options and the project's archived/live membership are thread facts in the same `SettledReads` (`row`, `options`, membership), kept with the same epochs, TTL and limit as plans. The first build of a project, and every owner refresh, lists in full and re-seeds membership. A later build names (`threads.list({threadIds})`) only ids it cannot place: an archived id without a kept row, or a kept live id missing from the live listing (archived or deleted since). A host event for a thread drops its facts and marks it live, so unarchive, reparent and create-then-archive are seen on the next build; an event that arrives while a build lists (the host has answered, the answer has not arrived) is carried into the membership that build keeps (`membershipRead`). Kept ids of all projects share the cache bound: past it the oldest project memberships go, an expired one is dropped on access, and the next build of that project lists fully. A kept row is a display snapshot: it may show the journal already stamped at that same row, but a replay or a new `route-outcome-observed:host` stamp reads the host's row by name first (operation-scheduling: a stamp needs a row this invocation read), and that row replaces the snapshot. A settled miss on archived options (refresh, event) reads the host, not the 60 s memo. Trade-off: an archived row changed without a host event is seen on the next owner refresh or after the one-hour TTL. Kept fresh: live listing pages, metadata (already indexed) and live execution options (60 s TTL catches inherited host defaults). Non-display callers (riders, rotation, delivery) still list in full. Steady build for 1500 archived + 40 live threads (fake host, `project-state-archived.test.ts`): 15 988 → 351 adapter calls; with P6, 16 listing pages → 1. Cached and uncached builds are deep-equal after unarchive, archive, a late outcome, a receipt, a metadata write, a plan event, delete and reparent. Tests also pin that live threads and non-display `readState` callers reach the host, that a cache hit is a copy (`outcomeHost` edits the journal it reads), and each fingerprint part.

**Helper marks (2026-12-05):** `readHelperProgress` walks every idle helper of the board, archived ones included, and its work-outcome and receipt reads are synchronous plugin KV inside the bb server. On daily (~1300 archived idle helpers on the largest board) one walk held the server's event loop 5–18 s with no turn; the board's `fetch failed` crashes followed (thread `thr_8fhv5cer7g`, `gm05-evidence.md`). Two changes: the walk turns the event loop between batches of 8 (`turnEventLoop`), so no read stalls the server; and an archived helper's result (`result`, `failure` or none) is a thread fact in the same `SettledReads` (`helperMark`), kept under `[archivedAt, updatedAt, status, batched signals]`. A mark is dropped by any host event for its thread and by any KV write or delete whose key names the thread (outcome records, pointers, receipts, reminders and the observed journal all do); a read that overlaps either is not kept; like every fact it is not served inside `refresh` (which re-reads and re-seeds it) and expires after the TTL. Display builds and the agents' board read (`tasksBoard`, the sweep's board section) take marks; the board read has no KV scope, so marks are what keep its warm reads from re-walking archived helpers (daily-shape H0: receipt reads per warm board 407 → 81). Cost left: an owner refresh (`cli`, the 10-minute background refresh) and a cold read still walk every archived helper, now in turns. Pinned by `project-state-archived.test.ts` (archived failures and results deep-equal an uncached build across refresh, a receipt write, a busy helper, unarchive and delete) and `helper-progress.test.ts`.

### Kept display state (2026-12-06)

`server/kept-state.ts` keeps each project's last settled build. Daily evidence (`thr_7snqr2fers` perf report, plugin log over 7.6 h): `state` up to 113 s, event builds p90 7 s, explicit builds p90 24 s, because every display read waited for a full rebuild, often queued behind a running one. Now a display caller (`poll`, `event`, `explicit`, `roster`) gets the kept build at once. A kept build is stale when a state signal arrived after its build started (`stateGeneration`, counted by `createStatePublisher`), when it is 30 s old, or at its own deadline (`nextChangeInMs`, counted from settlement, at most once a second). A stale build is rebuilt in the background on the next display read: single-flight per project, at most 2 across projects; a signal during any build rebuilds behind it. The 30 s limit acts only on a read: the app has no state poll, so a change with no signal shows up on the next read (signal, visibility, mount or deadline). Whenever a newer build replaces the kept one, whoever built it (background, mutation readback, CLI), and its version or `nextChangeKey` differs, the project is published on the state channel (`announceState`), so every view served the older state re-reads; that re-read is answered kept, so it cannot loop. An older build never replaces a newer one. A deadline read (`recovery: "deadline"`) builds fresh, without an archived refresh: the view uses each deadline key once and re-arms only from the answer. The 10-minute archived refresh (§ Settled reads) runs in its own flight beside the project's builds, one at a time across projects, so signals and mutation readbacks never queue behind it; concurrent builds of one project are safe because each has its own listing pass and SettledReads keeps no read that overlaps a write or thread event. Before any kept build exists (startup), display callers join the running build. Activation prewarms every enabled project after 5 s. Mutation readbacks, the CLI and unlabeled callers still wait for a fresh build. `answered` subtracts the kept build's age from `nextChangeInMs`, so client deadlines stay true. Trade-offs: a read answers at once, but after a signal the view is current only after one background build plus the announce round trip, about as long as before; drift in archived facts is repaired by the 10-minute refresh or the CLI, no longer by every mount; a mutation readback can wait behind one running background build; memory holds one state per project. Pinned by `kept-state.test.ts` (including the review reproductions and a real build that is announced and deep-equals an uncached one). Timings come from `state-speed.bench.test.ts` and `rpc-speed.bench.test.ts` (`STATE_BENCH=1`); they measure how fast a read answers, not how fast a view becomes current. The same change runs `judgedEndings` observations 8 at a time and has `taskGates` place threads from the thread index (`threadRow`), not from three host reads per thread.

### Plan reads (2026-12-06)

`server/plan-cache.ts` sits under the adapter's `readThreadPlans`, so the Task Board RPC, display builds and the router share one kept plan per thread. Daily evidence (`thr_7snqr2fers`): every board open waited 1.0–1.7 s of server time on `threadPlans` (two host reads per thread: `experimental_headState` + `interactions.list`). A kept plan is answered from memory until a signal names its thread: a `thread:changed` kind outside `PLAN_NEUTRAL_CHANGES` (read state, title, pin, tabs, terminals, storage, environment), any thread lifecycle event, or `interaction.pending`. Nothing is kept until the `thread:changed` bridge has subscribed (`enable()`), errors are never kept, a read that overlaps a signal for its thread is returned but not kept, concurrent reads of the same version join, and a kept plan is read again after 2 minutes, which bounds a missed signal. Signals come through `createStatePublisher`'s existing subscriptions. Archived plans in display builds are also kept by § Settled reads; the two do not conflict, since that cache sits above this one. Trade-off: a plan change with no host signal shows up within 2 minutes.

### Render cost (2026-12-06)

Daily profile (`thr_7snqr2fers`, 12 s of React work during thread switches): the sidebar was 3.7 s, about 2 s of it in bb's `experimental_useSidebarThreads`, which walks every project and thread for each caller and was called by each thread row's menu. `sidebar-feed.ts` gives one app overlay (`sidebar-feed`) that calls the host hook and publishes rows by id; row menus and coordinator notifications look rows up there and fall back to the host hook only before the first publish or for archived rows. `toProjectThread` is cached per host row object. Sidebar rows (`NativeThreadRow`, `ProjectRow`, `ProjectSignalSource`, `RowMenu`) are memoized; the sidebar gives them stable callbacks and reuses a project's member array while each member is the same object. This relies on host rows being immutable snapshots, so a changed row arrives as a new object (tests model it that way). Train trigger, measured with the read-only guard: every train after the cold open held about 99% of guard-blocked `/threads/:id/read` writes. Core's optimistic markRead rolled back on the failed write, the thread looked unread again, and core marked it read again; each cycle produced two sidebar store updates, and each update re-rendered the whole sidebar. On a writable host markRead succeeds, but every store update cost the same full render before this change.

### Versioned state (2026-11-22)

`server/state-versions.ts` versions the `state` and `projectState` answers (OpenSpec change `versioned-project-state`, archived; behaviour in the `runtime-load` spec). The closed section list and its field map live in `types.ts` (`STATE_SECTIONS`, `STATE_SECTION_FIELDS`): `summary`, `attention`, `outcomes`, `settledOutcomes`, `queues`, `board`, `rotation`. `settledOutcomes` holds the outcomes the read model marks `taskStatus: "done"` (archived or resolved managed threads, `router.ts`); clients present the union with `outcomes`. A section version is the first 16 base64url characters of sha256 over the section's canonical JSON (keys sorted), taken from the delivered shape (`stateWire`: the build as the RPC output schema leaves it, so a field the schema strips moves no version; the schema carries every displayed field); the state version hashes the section versions. Deadline fields (`nextChangeInMs`, `nextChangeKey`) belong to no section. Versions are computed once per build result object (a `WeakMap`), so coalesced joiners share them and the server keeps no state or version after the build. `server/rpc-tasks.ts` answers each caller from the shared build: without `known` the full legacy state plus `version`/`sectionVersions` (the CLI and older bundles); with `known` (`{}` = understands versions, holds none) a delta carrying only the differing sections whole (`delta: true`, `changed`) or `unchanged: true` with no section bodies. Every answer carries the deadline fields. It logs one `wprojects-state-answer` line per enabled answer (`rpc`, `kind`, `bytes` = UTF-8 length of the answer JSON, `versionMs`; no content). `setPaused` keeps the plain state schema. **Client:** `app/project-facts.ts` holds sections and versions per entry key and publishes one reassembled state (`mergeAnswer`); an unchanged answer keeps the same state object, and display equality is identity or equal `version` (JSON only for unversioned states). `app/project-state-owner.ts` sends the held versions (`{}` when none). An answer that does not fit what is held (a section outside the list, a delta against other versions, an answer the host could not validate) drops the versions and reads once with `{}`; a repeat failure is an ordinary error. A strict older server that rejects `known` (`invalid_input` naming it, for example after a rollback) gets the same read once without it, and the owner sends no versions until reload. **Snapshots:** in `app/task-snapshot.ts` every prune keeps the snapshot just written (as before) and reads the `savedAt` tail of each other stored snapshot and parses none (owner decision); no copy of the save times is kept, so snapshots an older client writes, rewrites or back-dates after a rollback keep their real age. `app/Overview.tsx` persists no snapshot while a read is pending over held fresh facts, so an unchanged event or reconnect read writes nothing. Measured on the archived-state fixture (`server/state-answer-cost.test.ts`, 1540 outcomes, 1501 settled): full answer 333 KB, unchanged answer 318 B; the unchanged merge serializes nothing; with 120 stored snapshots the previous prune parsed 121 payloads (312 KB); the tail prune parses none and reads 120 payloads (8 170 chars) to keep 100 (task 0.1 receipt, 2026-11-22).

### Report reads (A1r, 2026-11-12)

[Row reads, thread index and authority](architecture-read-authority.md#report-reads-a1r-2026-11-12)

### Commit discipline (R2, 2026-11-12)

[Write ownership, spawn and scheduler](architecture-write-ownership.md#commit-discipline-r2-2026-11-12)

### Rotation preparation and outcome wake

[Outcomes, progress, delivery and rotation](architecture-outcomes-progress.md#rotation-preparation-and-outcome-wake)

### P0 concurrency acceptance harness (H0)

[Workflow paths, acceptance and lab checks](architecture-workflow-checks.md#p0-concurrency-acceptance-harness-h0)

### Stale-page preparation (S2h)

[Write ownership, spawn and scheduler](architecture-write-ownership.md#stale-page-preparation-s2h)

### Card and count stability (Part B)

[Presentation and native host surfaces](architecture-presentation.md#card-and-count-stability-part-b)

## Tasks surface continuity (core opt-in)

[Presentation and native host surfaces](architecture-presentation.md#tasks-surface-continuity-core-opt-in)

### Release and lab pressure admission

[Workflow paths, acceptance and lab checks](architecture-workflow-checks.md#release-and-lab-pressure-admission)

### Board Resolved pages

[Presentation and native host surfaces](architecture-presentation.md#board-resolved-pages)

### Task counts and task-slot capacity (2026-11-12)

[Presentation and native host surfaces](architecture-presentation.md#task-counts-and-task-slot-capacity-2026-11-12)

Startup emits content-free `wprojects-startup` phase durations. Initial board snapshots run without holding the plugin factory; board offers still await initialization. Mandatory profile recovery and chat policy settle before thread-index/completion warmup begins. Brain disposal is registered before its first awaited initialization.

Recovery checks unload between preparation reads and record units; long passes
yield to the event loop after an 8ms slice. Active effects and their receipt
settlement still drain before storage closes. An already pending host call is
not forcibly cancelled. `server/lifecycle-timing.ts` supplies one protected JSON
format for all `wprojects-dispose` phases: maintenance, scheduler, delivery,
completions, brain and board cleanup. Startup outcomes separate
service recovery from journal recovery. Release `status.tsv` retains its first
four columns and appends epoch seconds and phase elapsed milliseconds. Its 180s
reload limit is a temporary mitigation, independent of core's 30s factory cap.

### Stalled turn (2026-11-28)

A provider can report a retryable error (`provider/error`, `willRetry: true`, e.g. 429 on an exhausted quota) and then go silent. Core never ends such a turn (`agent-runtime` `runtime.ts` settles only `willRetry !== true` errors), so no `turn.failed` or idle event exists and the helper stayed `active` for hours (2026-11-27: three reviewer-codex helpers, 7+ h). A Claude failure instead ends the turn and reaches the parent natively. `server/stalled-turn.ts` holds the facts (`STALLED_AFTER_MS` = 10 min, `readStalledTurn`: the newest non-bookkeeping event is a retrying provider error). `Router.watchStalled` arms one timer per thread on `thread.active` (register.ts, via the owner-turn signal) and on startup recovery of an active live thread; there is no polling. `stalledCheck` reads the tail (`ServerAdapter.stalledTurn`) for a managed, active, unresolved helper with a parent: not yet quiet long enough, it re-arms for the remainder; stalled, it inserts one `failure` outcome keyed by request (`…/stalled-turn/<requestId>`, idempotent) so the parent gets the ordinary failure delivery. The thread is not stopped, and the Tasks projection still follows the host status; ending or hiding the stall in Tasks needs a host signal (open: a core `turn.failed` bound for a silent retry).

### Startup recovery (2026-11-19)

`server/startup-recovery.ts` owns the passes. A start runs one pass over the projects enabled at start: per project, the restart seeds a process left between clearing a context and sending its seed (`outcomes-seeds`, `resumeRestartSeeds` in `bb-adapter-server.ts`), then the router's activation work (`outcomes-recovery`). A project-state read joins that pass when it saw the same coordinator; another coordinator, or a project enabled later, recovers its own project only. The fork's hidden service-turn journal, its stop intents and its daily audit pass are gone with the return to stock bb: stock sends are ordinary messages, so there is no service-turn custody to recover.

The Task Board uses `app/OverlayScrollArea.tsx` (the existing Radix ScrollArea primitive) for thin hover-only overlay chrome while preserving its native viewport ref and scroll restoration. Inline task feedback occupies the existing right-side card rows without changing message height. Ownership and geometry: [presentation map](architecture-presentation.md#thin-board-overlay-2026-11-13).

### Tasks panel B2 slice 1 (2026-11-13)

`tasks-board.ts` owns Unread membership: open, no asking/failure/running, root
native unread, before Waiting/Idle. Running unread stays Working. Server
`threadFacts` copies native `(lastReadAt ?? 0) < latestAttentionAt` into transient
`ThreadInfo.isUnread`; UI uses native sidebar isUnread. `boardCounts`, group
headers, card labels, pulse and sidebar share this projection. No routing state
or stored preference is added. The state bridge admits native
`read-state-changed`, refreshes that named host row in the index before its
existing coalesced publication, and retains interaction/title priority for
combined hints. Ordinary appended/queue hints remain filtered; no polling or
subscription lifetime changes are introduced.
`ThreadCards.tsx` renders one title line and one metrics line with at most ten
bar segments and exact full progress counts. Existing progress disclosure keeps
all steps/helpers. Time is only age from latestAttentionAt (absent hides it);
reading never supplies a replacement timestamp. Role/summary/result lines,
Answer and global density modes are removed. Native menus appear on hover/focus.
Creation behavior is retained; + New owner-first-message and exact Timing B
remain separate work. C display retention and action proofs are unchanged.

### Task Board v1.2 slice 3 (2026-11-14)

One git icon per open task root. `useGitFacts` (`bb-adapter-app.ts`) reads the
builtin `bb--git` `status` and `bb--github-pr-status` `pullRequests` keyed
batches for the environments of open roots only (not archived, not marked
resolved; helpers are out), gated by the Board read admission
(`useTasksReadPolicy().active`), at most 200 ids, invalidated by their owning
plugins without polling; `toGitFacts` maps one row pair. The two read contracts
declare the owning plugins' own key tags (`status:<env>`, `environment:<env>`):
the host's keyed reader is shared per plugin method and takes its tags from the
first consumer's contract, so without them a refresh would depend on mount order.
The owning plugins invalidate only watched environments and the host's keyed
reader keeps a row after its last reader has gone, so a key is re-read once
whenever it enters the admitted set (on admission, or when its root comes back
to the Board); until that settles, and while the branch read is in error, a
held row still draws its icon but is not known. A host thread without an
environment (`toProjectThread` maps the host's `environment: null` to a null
id) has nothing to land (`NO_GIT`); an id the read has not answered, a failed
or unavailable git row, a working tree the host could not compare with a base
(`mergeBase` null or `baseRef` null: the host then reports zero commits ahead),
or a row with no known environment is unknown and shows no icon unless an
available PR row is known. `git-state.ts`
is the only stage/badge/landed/holds/track definition; `GitIcon.tsx` draws the icon
outside the line-2 toggle (a PR link through `UrlLink`, otherwise a focusable
`role=img`), its readout in the row's single scrub state, and the landing track
as the last line of the open plan. The board matches its row clocks to the
named stock inventory read before presenting a verdict. A newer KV revision
keeps the previous request visible until history catches up. The native New
thread button above Pinned is the sidebar compose action. Resolve landed on the Finished heading
resolves current standalone finished reports with a nonempty, completed native plan from the same root turn, fresh family plan coverage and `landed(facts)` one by one through
`useResolved().setResolved` (the owner `setResolved` RPC behind native Resolve),
skips a row that stopped qualifying meanwhile, counts failures and never
reports success; it is not offered while Finished is collapsed. Finished rows
whose icon shows something left to land (`holds(facts)`, known or not) word
their `RowResolve` `Resolve anyway` through `ThreadRowMenu`'s `resolveLabel`. The test-only git source and its `WPROJECTS_TEST_UI` setting
are removed. The lab pass (`e2e/b2-panel.mjs` modes `gitseed`, `git`) gives
each seeded root a real git worktree, so `bb--git` rows are real; a lab has no
remote, so pull requests are faked in the browser by intercepting the
`pullRequests` RPC with rows in the host's shape. Known limits: a real pull
request has never been observed live, and when its state refreshes is the
PR-status plugin's own cadence; the icon refreshes only when the git plugin
invalidates the environment (turn end and host git events, read from core code
and not exercised with a real provider turn), so an edit made outside bb while
no window has the task open stays unseen until the task is opened, a turn
ends or the Board is admitted again (observed in the lab: no read in 10 s,
delivered on open); a merged pull request reads as landed even if commits were
added to the branch afterwards (a squash merge leaves the branch ahead too, so
the two cannot be told apart); roots beyond the first 200
environments show no icon; Merged comes only from a merged pull request, so a
branch merged locally shows no icon; tasks sharing one environment show the
same icon. Tests: `board-v12-git.test.tsx`, `bb-adapter-git.test.tsx`,
`git-state.test.ts`.

### Task Board v1.2 slice 2b (2026-11-14)

Board Working now includes fresh background work. `backgroundWorking`
(`tasks-board.ts`) is true for an idle member whose counts pass
`hasFreshBackgroundWork` (`src/background-activity.ts`, the policy
`isThreadWorking` and direction counts already use); `boardEntries` ORs it
over a task's open members after `taskActivity`, so rows, `boardCounts`,
heading totals, sidebar, pulse, inline card state and the coordinator's board
read move together. `taskActivity.running`/`occupied` and both admission
callers are unchanged: background work takes no task slot. The server board
read (`server/tasks-board-read.ts`) takes counts and the tracker's activity
time from `statusSignalsMany` inside its existing row pass (no extra host
listing or queue read; `adapter.test.ts`) and adds the flag to the row
revision. Known limitation, unmeasured on live data: browser and server keep
separate trackers over two host projections, and the server sees a count
change on its next read, so a heading total and its rows can disagree for up
to the quiet window. A saved display snapshot has neither the agent count nor
the activity time until the sidebar is ready. One disagreement is not bounded
by the window: the browser normalizes host status `error` with an idle runtime
to `idle` (`bb-adapter-app.ts`), the server only for service threads, so such
a member's background work counts in the browser alone while it stays fresh.
A failed signal read degrades the server to grouping without background work.
While its background work is fresh an unread task is Working, not Unread (the
unread marker stays on the row). The browser has no timer; a row leaves
Working on its next render after the window. Dots (slice 2a) read
`boardEntries`' `liveMembers`, so they never show for a closed branch. Tests: `tasks-board.test.ts`,
`task-counts.test.ts`, `server/tasks-board-read.test.ts`.

### Task Board v1.2 slice 1 (2026-11-14)

Presentation only; `tasks-board.ts` grouping, counts, totals, shell contract,
sidebar and server are unchanged. Line 2 of a row with steps is one toggle
button (`aria-expanded`, chevron dim at rest); a row without steps shows only
its age. Hovering a bar segment swaps count and age for a scrub readout
(`<mark> n/total text`, `a–b/total text +k` for a bucket) from
`progressBuckets`, the single bucket definition behind `progressSegments`.
`expansionParts` orders the open list: `N done` fold, live items, the next two
pending, `+N more` fold; settled-only plans list whole; no inner scroll.
`idleSection` splits canonical Idle in `ThreadCards.tsx` only into Stopped early
(known, unfinished progress: half ring, hollow segment, `stopped <age> ago`) and
one-line Finished rows, whose hover/focus reveals the adapter's existing
`RowResolve`. Section counts appear only when the rendered Idle rows equal the
canonical Idle total. Tests: `board-v12.test.tsx`, `bb-adapter-app.test.tsx`
(Finished Resolve).

### Task Board v1.2 slice 2a (2026-11-14)

Presentation; grouping is slice 2b's. `liveSubprocesses` (`app/thread-row-model.ts`) is the one
definition of a row's live sub-processes: an in-progress helper reference, or
an open member with fresh background work per `hasFreshBackgroundWork`
(`src/background-activity.ts`); closed members are excluded. Each entry has a
`lead` (the helper's spawn role from `OutcomeView.role`, or `background`), an
optional shrinking `title` (the helper's) and formatted `detail` (the helper's
own plan `done/total`; command/agent counts and the age since
`backgroundActivityAt`). Line 2 draws one pulsing dot per entry after the bar
(three, then `+N`); a dot shares the scrub's single readout state.
`expansionParts(items, live)` places live lines after the root's current items
and before other live helpers and pending items; a running helper line and a
background line carry the chip (`.wp-helper-role`), and a background line opens
its member's chat. Finished rows show no dots; the section is unchanged here.
`ThreadCards` evaluates freshness into its memo signature. Tests:
`board-v12-live.test.tsx`.

### Shared live scenario harness

`e2e/live/` owns isolated live-test lifecycle and preparation via the existing
`scripts/lab.sh` boundary. Shared load admission, fixture custody, dynamic served
assets, settled browser waits, CDP tracing and cleanup replace per-thread copies
that caused repeated infrastructure failures. `e2e/live/intake/` is the first
scenario port, bound to immutable core abdd0918. Its journal preflight verifies
real scoped storage/lock custody before arming; failure receipts retain raw
journal and passive CDP evidence to classify persistence failures. Its shared
`timeline-reads.mjs` binds refresh packets to actual UI request start times, so
responses from before a mutation cannot satisfy later refresh proof. Shared
`revealQueueRow` opens native queue disclosures and resolves their controlled
portal before proving an exact visible row, retaining direct-stack support. See its [README](e2e/live/README.md).
