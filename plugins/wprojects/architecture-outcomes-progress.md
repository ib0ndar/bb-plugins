# Outcomes, progress, delivery and rotation

## Tasks status vocabulary and compact reads

The owner's unqualified chat/thread status means the visible right Tasks group.
All managed roles reach the single rule in `skills/wprojects-coordinator/task-states.md`.
`wprojects_sweep({section:"tasksBoard",compact:true})` returns exact project counts
and paged id/title/group-label/role/progress rows; `wprojects_report({threadId,compact:true})`
returns the containing row with null scoped counts. Both use `server/tasks-board-read.ts`
and the shared `tasks-board.ts` / `rowSteps` UI projection. Missing coverage preserves
unknown groups/progress/counts. Compact mode omits coordination diagnostics and does
not read report text or coordination routing views; terminal helper proofs remain. Coordination digest riders carry
an explicit label. No new CLI, SDK surface or persistence is introduced.

## Run decision state (C6)

`server/outcomes.ts` owns additive `route-outcome-undecided:<project>/<thread>/<13-digit acceptedAt>/<outcomeId>` markers and `route-outcome-decision:<encoded outcomeId>` records. One acceptance finalizer (`close`, shared by settle and pending repair) reads the accepted receipt, writes the identical marker unless already decided, then updates the pointer and deletes pending. Questions and obsolete receipts get no marker. Cutover is new-code finalization, including pre-release accepted receipts with surviving pending markers; no backfill of already finalized records.

Every decision writer uses `Outcomes.decide` and its per-outcome promise chain: re-read, keep the first decision, write decision before deleting the marker. `Router.prepareRework` validates current direct-parent custody without consultation-reply state; an accepted send with `reworksOutcomeId` records reworked, plain messages decide nothing. `ResolutionService` runs its per-thread hook after resolved metadata, descendants-first (including verified close), inside the existing resolve admission. Hook errors are logged and the cascade continues; reopen can expose surviving markers. The hook deletes the exact keys it listed after first-wins decisions, regardless of missing or changed receipt timestamps. Reopen never revives successfully decided rows.

The invocation-local `undecided` reader lists all markers, caches source thread/metadata facts, requires the current parent (and existing route verification for a replaced immutable parent), filters resolved/archived/gone sources without writing (gone sources require no metadata read), joins decisions, sorts and returns exact totals with 20 rows and a key cursor. Only page bodies are loaded for unchanged parents; rerouted rows load their body for route verification. Its sole write is deleting stale markers with a decision. Vanished markers from concurrent decisions are skipped. Reader failures error; reports return `undecided:null` and log the failure, default sweeps omit the section, and explicit undecided pulls retain the error. Malformed report cursors refuse with `invalid-args`. `wprojects_decide` admits on `thread:<source parsed from outcomeId>` alone and rechecks custody inside admission. Reports and explicit sweep pulls share this reader; undecided counts never enter WAKE or the periodic quiet pass. Rollback ignores both families; old-code finalizations during rollback remain the documented cutover gap.

## Busy-parent outcome delivery

Coordinator-target fresh outcomes use `COORDINATOR_CADENCE` and the pure `cadence`
selector in `server/outcome-delivery.ts`: urgent records (question, failure,
scope-change and any `next: owner` result; one `dueIn` rule) at `fast` = 10 seconds
after filing, with the first timer (`armOutcome`) armed for that deadline, routine
results at oldest age 3 minutes or count 5. Each send carries
all eligible records within existing chunks. Helper targets retain 60 seconds.
Existing helper-first, native interaction, question coverage and once backoff
holds take precedence. New routine batches read `ownerActivity` immediately
before freeze: queued/running owner turns and a 3-minute terminal quiet period
hold them; unknown facts fail open, and 30-minute starvation bypasses only this
owner hold. Frozen batches/probes/resends retain their identity and path.
The adapter reads the native queue plus one descending 100-event page; the
content-free `server/owner-activity.ts` reducer uses the initiating accepted
request, never a later steer. No new persistence or dispatch-hook authority.
Rearm renews delivery selection without sending; held cadence always schedules
in the future. Offline measurement: `scripts/coordinator-load.py` and
`scripts/test_coordinator_load.py` from the repository root.

**Wake by next holder (P1, `outcome-wake-by-holder`).** `wprojects_outcome`
takes an optional `next` (`parent` default, `self`, `helper`, `owner`), stored on
the record body (`recordSchema` is non-strict, so the previous release still
reads it) and part of the id digest only when set. A `result` with `next`
`self`/`helper` is progress (`isProgress` in the dependency-free `server/outcome-next.ts`, also read by the app through `work-outcome-view.ts`): `cadence`
ignores it, flush settles all but the newest per thread `terminal-obsolete`
`superseded`, and the newest rides along on the next waking send. `evidence`
items may be plain reference strings, normalized after parse to `{label, href}`.
The cadence values come from `server/outcome-cadence.ts` (`coordinatorCadence`,
frozen daily defaults; only an isolated harness passes an override through
`OutcomeDeliveryOptions.cadence`). The helper hold holds only routine `result`
records; question, failure, scope-change and `next: owner` results pass, and a routine result held
`helperHold` (30 minutes) becomes eligible with the `HELPER_STILL_RUNNING` note.
`observe()` sends no reminder while `OutcomeDeliveryOptions.trackedWait`
(`Router.trackedWait`, host reads only) names a tracked wait, in this order:
a scheduled `wprojects_wake` (until 10 minutes past its due time), a pending owner
question (`idleSignals.pending`), a background task (`backgroundRunning`), a live
child (`helperWork`), or a native plan with exactly one open step in progress.
When the wait ends, the turn gets its one reminder unless a later turn of the
episode reported or paused. The digest envelope keeps `outcomeId`, `threadId`,
`kind`, `createdAt`, `summary` and non-empty `question`, `next`, `evidence`,
`implications` and `note`, plus `consultationId`/`askingChildId` on a question
(platform-routing); machine fields (version, project/parent/turn/request ids,
provenance) stay in KV. A coordinator envelope also carries one top-level
`ownerVisibility` line (`OWNER_VISIBILITY` in `server/outcome-delivery.ts`): its
delivery runs as a hidden service turn whose prose the owner never sees, so only
`wprojects_post` and native questions reach him. The field is additive (no version
bump; batches frozen without it validate) and absent on helper deliveries. When core
reports `serviceTurns.finalReply.version` 1 (adapter port `finalReplyVisible()`, read fresh
at each freeze, false on any other answer or a throw), a `direction-result` coordinator
batch freezes `OWNER_VISIBILITY_FINAL_REPLY` instead: the final reply of the hidden turn
reaches the owner as a post if it is the coordinator's last step (core, `service-final-reply.ts`:
the turn completed normally; the reply is the last top-level message and only messages or
reasoning follow it; every top-level item has ended, so no background work or delegation is
left open; it is not a question marker; it does not exactly repeat a successful post of the
same turn; otherwise nothing is shown), so the line says to use `wprojects_post` otherwise,
to end empty when there is nothing for the owner and never to repeat a `wprojects_post`. The text is part of the frozen payload, so a batch keeps
the line it froze with whichever way the capability changes later; a coordinator batch
whose reason is `helper-result` never gets the new line. The stale-background notice
(`Router`, also `direction-result`) appends the same line only when the capability is
present. Rollback cost (accepted, recorded only): if core is rolled back, a batch already
frozen with the new line reaches an old core that hides the reply, as before D3. The daily sweep envelope (`wprojects.sweep/1`, counts only, round-trip-stable bytes)
does not carry it. Progress is not terminal anywhere it is read:
`finishedOutcome` (boards, sweeps), `DirectionQueue.facts` (the stored terminal
pointer is ignored when it or the newest work record is progress, so the executor
keeps its queue slot) and verified close. The row's result line uses
`reportedOutcome`, so a progress summary still shows there; no new board UI.


`server/router.ts` defers typed outcomes only for actual native pending interactions.
Active/starting/stopping parents accept through the existing native queue; their
queued receipt counts as delivery. The same predicate drives `parent-choice` in
read projections, so ordinary execution cannot masquerade as an owner choice.
Legacy stale notices retain their execution guard. No new transport or persistence.


### Coordinator rhythm

Opt-in per project through the `rhythm` block of `project.json` (OpenSpec change `coordinator-rhythm`). `server/brain.ts` keeps the block raw; `server/rhythm.ts` reads it (`readRhythm`: timezone required, slots 09/13/18/22, quiet hours 02:00-08:00 and ceiling 6 by default; an invalid block is off and named in the project's `configurationNotices`, without the catalog repair hint), owns the slot clock (`nextSlot`, `inQuietHours`, `localDay`, DST-safe through `Intl`), the turn kind (`turnKind`) and the durable state (`RhythmStore`, KV `rhythm-count:` daily account, `rhythm-posted:` the turns that used their one post (per project, so a turn across midnight still has one), `rhythm-slot:` one armed slot with its frozen payload, `rhythm-items:` slot journal). Without the block nothing changes and no rhythm key is written.

- **Freeze** (`OutcomeDelivery.prepareBatch`): a coordinator `direction-result` batch is chosen `attention: visible` (an urgent record, outside quiet hours, a unit admitted under the daily ceiling at the freeze claim; a lost claim or a batch withdrawn unsent refunds it; an unreadable block freezes nothing and retries, so a batch never goes out uncounted) or `quiet` (routine, or `held: quiet-hours | attention-ceiling`). A quiet batch is sent with reason `direction-quiet` and the `OWNER_VISIBILITY_QUIET` line; a visible one keeps `direction-result`, its D3 line and the one-message line. Both fields are additive on the frozen batch; a batch frozen without them delivers as before. On acceptance the batch's non-progress records go into the slot journal.
- **Posts** (`server/rhythm-post.ts`, called by `wprojects_post` on the coordinator): the adapter port `turnRequests(threadId, turnId)` (`bb-adapter-server.ts`, from `turn/input/accepted` and `client/turn/requested` events) gives the turn's requests. The check reads the block from the config the tool already read and runs in `commitScope`, because `wprojects_post` is an observation whose KV writes are otherwise refused. An owner turn (a request passing the strict owner-row test: user, no sender thread, no plugin in the provenance or the event, app, CLI or no origin) posts freely; `quiet-turn` refuses in a quiet turn; a visible or slot turn posts once (`turn-posted` after); any other plugin-started or unknown turn is refused in quiet hours (`quiet-hours`) and counts one unit (`attention-ceiling` at the ceiling). Each refusal names the next slot.
- **Slots** (`server/rhythm-slots.ts`, `Router.slots`): re-armed on activation, on a managed thread's idle and when the brain watcher refreshes `project.json`; timer key `slot:<projectId>`. When due it re-reads the block (gone: the slot is dropped; unreadable: the slot and its period stay, retry in 60 s), waits behind a native pending interaction, lists the journal and the directions closed since the previous accepted slot, and freezes one `wprojects.slot/1` envelope (slot instant and label, since, at most 40 items with `held`/`shown` marks, the one-summary line) in the armed record. It goes out once through once-delivery as a hidden `coordinator-slot` turn with the coordinator as sender and deliveryId `slot/<projectId>/<slot ISO>`, so a restart probes (key, sender, payload) instead of resending. An unreadable close list retries the same slot rather than moving `since` past it. An empty period sends nothing; acceptance prunes the listed items; a failure keeps them for the next slot; slots missed while down end in one catch-up turn.
- **Stale notice**: with the block on, the stale-background notice is a `coordinator-background` turn (final reply hidden, posts counted), not a `direction-result` one.

## Outcome write path

`server/outcomes.ts` preserves trusted active-turn checks and names each refusal (`no-turn-id`, `call-aborted`, `no-running-turn`, `other-turn-active`; absent or ended active turn is `no-running-turn`) in the error and content-free `outcome.preflight.<reason>` diagnostic. `server/router.ts` passes idle final text to `server/outcome-delivery.ts`, which captures it once on the existing reminder, including a text-less reminder issued earlier by reconcile (non-empty, at most 1800 characters; longer text uses the first 1793 plus `… [cut]`). Only an ignored reminder with captured text, an eligible idle child, no running host turn and no later turn after that reminder can insert a deterministic automatic, unverified result through the ordinary pending/window/once-delivery path. The summary explicitly warns that the thread text may not be this turn's output. Explicit reports, pauses and native child notices suppress fallback. `wprojects_report` omits reminder `lastText` from its projection while retaining stored capture. Router flush re-arms open, unreceipted delivery during coordinator transitions, and the retry reads the current coordinator. No host journal or scheduler change. Thread-scoped outcome writes belong to `thr_pusqivqzqh` S1; this change owns C2/C3/C5 only, with acceptance sequenced after S1 per `openspec/changes/outcome-write-path/design.md` D5.

### Thread plans and attention

The fixed panel and visible heading are **Task Board** (owner-picked layout A,
`qst_hp452i6sac`). Its optional **Pinned** section moves pinned root tasks out of
their ordinary display groups without duplicating rows or changing canonical
status/closure. Native `pinnedAt` is copied through the app adapter and sorted
newest first; sidebar and board share pin state, with no new persistence schema.
Helpers stay in their root's plan. Pinned starts expanded and remembers disclosure
in the existing coordinator session store. Archived pins appear when their bounded Board archive window is loaded. Rows reuse `ThreadRowMenu` and bb's native menu,
with Open thread as an inline action and existing guarded Resolve/Reopen; only the
trigger placement differs from sidebar rows. Board archived menus join the same
explicit archive inventory, never load history before its row is shown.
`src/app/Overview.tsx` retains loading/errors, archive retry, guarded actions, last-known metadata and focus/scroll restoration. `ThreadCards.tsx` owns grouped flat rows and steps from the existing `useThreadPlans` DTO. Needs you / Failed / Working / Waiting / Stopped early / Finished (a presentation split of canonical Idle) / collapsed Resolved replace per-card chrome. Asking descendants surface their role/reason on the root row; Answer opens that descendant's chat and requests native focus. Expanded helpers are ordinary step-style references in the same folded list as plan items, never recursively boxed cards or a separate pinned list. Root plan items and helper references share one presentation list and progress total; each helper counts once. `thread-row-model.ts` derives displayed states from each actual thread, native attention and closed marks without changing native plans. Root row failure comes only from the root; failed descendants retain one bounded count/disclosure in the header, with individual guarded chat references in the shared list, while current helper input retains priority and executing helpers keep an idle root Working. Closed/archived failures retain failed references and segments rather than successful completion. Known per-member facts and segments survive incomplete plan coverage; exact numeric and accessible totals require every row member’s plan record, independently of unrelated rows. An unknown closed helper plan cannot imply successful completion. Saved active steps become neutral when their thread is idle; stale incomplete steps cannot revive current work or failure. Role badges appear on the right of their step text. R1 keeps segmented progress and n/m visible, offers Compact/Expanded, and uses the folded `expansionParts` list (no inner scroll). The real root role remains a neutral chip in both densities. Own metadata (including earlier) stays in the primary action tooltip and, when there is no higher-priority question/failure/current-step subtitle, its expanded header. Exact native selection paints only the opened root or whole helper action, never its enclosing plan. Status/title/chip/subtitle form one navigation action; progress/chevron is a separately bounded disclosure aligned to the title line. The helper status and chip share its navigation action. Secondary metadata stays outside the step list; last results are muted lines. Idle/Waiting stay neutral; every section has a button disclosure remembered in the existing coordinator-scoped overview session store across panel remounts. Stopped early and Finished start expanded; Resolved starts collapsed and contains actual closed history only. Completed unresolved plans render as one-line Finished rows with done/total; asking/root-failure facts take precedence, and executing members keep an unresolved completed-plan root Working. Pre-execution pending members remain Waiting. Compact closes failed lists too. Each segment and glyph mirrors the same projected row state; the progress arc rotates unless reduced motion is selected. The subscribed data container is separate from a memoized semantic row view: native revisions, timestamps within the displayed minute and identical polls do not repaint it. Real plan/title/state/metadata changes do. Ready rows stay usable while distinct archive/config notices withhold exact counts. Files/Info are unchanged.

`src/app/thread-plans.ts` owns the plan view DTO, graph/coverage validation and `todoPlanView`. On stock bb a plan is the thread's `pendingTodos` from `threads.experimental_headState` (present only while the thread is active; no plan history), and own attention is `needs_input` exactly when the thread has pending interactions. `readThreadPlans` in `bb-adapter-server.ts` reads both per thread (two host calls, batches of 8; a failing thread is `plan-unavailable`), `server/native-plan-read.ts` gives settled threads an empty plan without a read, and the app reads plans through the `threadPlans` plugin RPC on mount and on state events, never by polling (`useThreadPlans` in `bb-adapter-app.ts`). There is no question navigator, plan focus or core step renderer: Answer opens the thread.

### Plugin deliveries (stock bb)
Every plugin send is an ordinary `threads.send` (`sendPlugin` in `bb-adapter-server.ts`) with `mode:'queue-if-active'`: it waits behind a running turn, where `auto` would follow the user's Enter setting and could steer it. A send to another thread carries `senderThreadId`; a send to the thread itself (wake, reminder, restart seed, coordinator bootstrap) is wholly `agent-only`, since stock drops a sender equal to the target. Each send appends one agent-only descriptor part `{"wprojectsDelivery":{"version":1,"reason","deliveryId"?,"mac"}}` (`server/delivery-descriptor.ts`). Any SDK or CLI client can set `originPluginId` and agent-only parts on a send, so readers trust a descriptor only on a `wprojects`-origin row whose MAC verifies: an HMAC-SHA256 under a per-install key in plugin KV (`delivery-key`), loaded or created at startup before anything sends or classifies. A forged descriptor is no descriptor, and its request is ordinary work. An agent can resend a descriptor it received verbatim; that repeats an existing reason and delivery id and mints nothing new. The key stops API clients only: a process running as the same OS user can read it from `plugin_kv` in the database file, and a descriptor forged that way, like a replay, yields at most a non-owner classification. A KV record per sent delivery id was the alternative; the MAC was chosen because the outcome-host replay and admission read descriptors synchronously, deliveries without an id and the coordinator's spawn input need covering too, and one key needs no retention. `server/outcome-host.ts` classes a request by descriptor first (a `self-reminder` with `reminder/<turn>` binds to that logical turn), then by sender, then by `originPluginId` (any plugin send or spawn is work, never the owner's), and only then by `initiator`. Delivery de-duplication is the plugin's own: the once-delivery receipts in plugin storage, matched against native request events by `deliveryId`.
`src/types.ts` owns versioned wake/restart envelopes and the handoff size bound; `src/server/service-events.ts` verifies handoff custody and hashes before restart. The coordinator bootstrap is the spawn's first input, agent-only with its descriptor and, as on a child spawn, the rules and board blocks (`spawnBoardReceipt` records the board once that input is queued or requested); its token is written atomically into the spawn's plugin metadata; the dispatch guard matches that token. A restart writes a durable `service-restart-seed:` record before the context clear; recovery sends only already-cleared seeds, drops uncleared, gone, archived and unparsable records, and recognizes an already-persisted request by its `deliveryId` after a crash.
Leaves are spawned with `parentNotifications:"auto"`: the stock parent notice carries the leaf's final message (up to 4,000 characters), so no `helper-result` delivery follows a leaf. Stock coalesces notices that arrive within 2 s into one status-only list without results; the direction then reads the leaf itself. Directions and the Project chat stay `off`.
Archive retention is metadata (`archiveBlockedReason`, `archiveBlockedAt`) available in `wprojects_report`, with no coordinator input.

### Derived fact board

`src/server/board.ts` reads the existing `memory/*.md`, serializes scans per project,
and writes recoverable private `board/history/` and `board/log.jsonl` before the additive
`board:<project>` ledger. It never edits memory or starts a turn. Digest delivery does
not scan live and archived project threads to append board-health advice: that optional
line caused sequential per-thread SDK reads under the shared mutation queue.
The pure `boardHealth` analyser remains separate from delivery. `src/server/board-attach.ts` composes
validated hidden rules/snapshot/delta blocks, scopes executor cards, tracks accepted
versus queued offers in `board-seen:<thread>`, and invalidates on plugin clears.
`register.ts` initializes upgrade baselines; the board snapshot is memoized (R3): it is
computed at initialization, after a brain refresh and when the Project chat goes idle
(coalesced per project), never on the send path. The common visible/service send
boundaries and spawn input carry blocks from that snapshot, without changing
outcome/router delivery; executor idle only reconciles pending offers. `project-reads.ts` exposes offered versions and lag;
provider compaction signals remain unavailable until 3f supplies its consumer input.

`e2e/board-delivery.mjs` runs against a retained endpoint-verified upgrade lab:
visible work, real multi-block join-turn steer and a hidden service wake are checked
against native request events and the owner DOM. It writes screenshots and a JSON
receipt, never targets daily/legacy, and creates no additional lab.

Board scans cache storage bytes and size/mtime stamps in the derived ledger. An
unchanged scan neither lists board history nor reads the log nor rewrites its KV
ledger; delta composition reads only the requested log tail. Memory content is
still read for hashing. Native compaction re-offer remains pending 3f; plugin-owned
clears invalidate the offered versions today.

Historical typed acceptance-return requests retain queue occupancy through the read-only `ServerAdapter.isAcceptanceRework` decoder. No producer remains; ordinary questions and terminal slot release retain queue semantics. Overview restores focus after ordinary row moves to the row, group heading or panel heading only when focus fell to body.

Plane access moved to the shared `plane` MCP (owner 2026-11-21): the plugin registers no Plane tool, setting or fixture; see the `skills/plane-coordination/` row in [Profiles, coordinator selection and role guidance](architecture-profiles-guidance.md).

### Thread plan installed acceptance

Retired with the return to stock bb: the dedicated `thread-plan-needs-input` gate exercised core plan history, question focus and a core step renderer that stock bb does not have.

### Owner question duplicate delivery guard

`server/owner-question-observation.ts` reads the owner's pending prompts from the thread's pending interactions (stock has blocking questions only). `OutcomeDelivery.route` retires a legacy question outcome whose text equals a pending prompt after whitespace normalization, before freezing and again at dispatch. A failed read is `unavailable` coverage, never an empty success. Distinct parent consultations continue unchanged.

### Task Board attention

Owner follow-up removes the Next: needs you pill and its navigation state from
Overview. Needs you sections and per-row Answer retain the native attention flow.
The single-line toolbar uses aligned28px title/mode/New controls; row controls
share16px outer insets,8px gaps and32px row targets;
progress and menu align with the title, while reason and Answer use the text origin.

`app/thread-row-model.ts` also owns `rowProgress`: UI numeric/accessible totals,
segments and server Tasks reports exclude skipped items from both segments and totals; only completed counted
items enter the numerator. Skipped-only rows retain disclosure/history without
a bar or numeric count. The single bar groups completed, failed, active/input, then pending segments;
stable ties preserve source order because native DTOs have no item completion times.
`progressBuckets` is the one ten-bucket compression (inclusive ranges plus a
representative); `progressSegments` and the scrub readout derive from it.
Expanded steps retain native order inside the `expansionParts` partition
(Task Board v1.2, README). Pending segments have a visible neutral fill. Native removed items are absent;
text, provider identity and an idle runtime never imply cancellation.

### Rotation preparation and outcome wake

`server/rotation.ts` uses the shared scheduler operation group for coordinator
idle processing. Context, project-state, continuity and handoff preparation run
without the project key; turn ends coalesce to the latest idle per coordinator,
with one trailing preparation after the active group settles. Native inputs and
active signals, idle arrivals and manual restart invalidate older preparations.
Legacy adoption retains its individual guarded write units. The final project
owner rechecks the authority epoch, coordinator, pause/transition, owner activity,
cooldown and fresh native execution/quiet state before committing rotation. The mutating restart
keeps ownership until its actual host receipt; it is never abandoned on a timer.
If native activity cancels the attempt during the cooldown write, the final
restores the exact previous rotation record before releasing ownership; an
attempted host restart still retains its cooldown even if the host fails.
Content-free `wprojects-rotation-stage` diagnostics distinguish context, quiet,
children, state, continuity, handoff and restart. Preparation remains tracked
through unload and may produce an unused handoff when authority changes.


`src/server/rotation-continuity.ts` captures full direction-queue records, unconsumed
outcome references, all pages of open consultations, native pending request IDs,
open direction rows and the local execution handoff hash before the existing idle
rotation. It writes a private `handoff/continuity-<uuid>.json`; the bounded human
handoff links that complete record with its byte count and SHA-256. Failed native,
queue or diagnostic outcome reads prevent restart. Its storage-only walk turns the
event loop once per parent (`turnEventLoop` in `read-batches.ts`): plugin KV is
synchronous SQLite in the bb server, and without the turn a ~1600-thread project
held the loop for 8–12 s, so the following host read reused a keep-alive socket the
server had closed: on daily all 13 attempts in the retained log ended in `fetch
failed`, and none completed after 2026-11-11 (checked 2026-11-21; the closed-socket reuse is inferred from a local repro). The walk still lists the
project-wide question prefix once per parent, so its cost grows with parents × open questions (19.1 s on
daily after P12, 2026-11-21, while two projectState builds completed, so not one stall). These manifests are retained
for recovery; this additive capture does not establish atomic queue handoff,
within-turn context enforcement or acknowledged rotation completion.

The manifest watermark is the coordinator's own host-journal seq, and rotation is in
practice its only reader, so the journal can trail by thousands of native events. A
replay reads at most 1000 per call and persists each page, so continuity repeats a
`NativeReplayIncomplete` read while its reached seq grows and refuses on the first
attempt that does not advance, instead of aborting the rotation. Its target is the
native head read once at the capture's start (`outcomeHead`, never a joined replay,
which may predate it); only a seq at or past that target is the watermark, so
neither a replay in flight nor a journal growing during the capture can end it
early or hold it (daily 2026-11-21: both coordinators failed once with that error after
the `fetch failed` fix).


The shared cadence values live in `src/server/outcome-cadence.ts`, re-exported by
`outcome-delivery.ts`. The isolated strip-only e2e runner imports this leaf module
so loading constants does not load delivery classes with TypeScript parameter properties.
