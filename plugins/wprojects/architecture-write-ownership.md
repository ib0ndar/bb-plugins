# Write ownership, spawn and scheduler

### Write ownership and preparation

`server/single-flight.ts` joins identical pending reads for at most 5000 ms and
removes them on actual settlement; a later caller replaces an older pending entry,
whose late settlement cannot remove its replacement. It retains no completed values
and must not be used for authority decisions. Callers own wait budgets and authority
checks, so a cancelled observer cannot cancel another observer’s underlying read.

Protocol commits leave inherited listing passes before rechecking caller, target, transition, pause, catalog versions and live capacity. Provider/environment preparation runs outside the project owner in an operation-local context; it grants no authorization. Spawn validates its prepared source environment again against the thread index.
Send preparation reads nothing (R3): its board offer comes from the memoized board snapshot and indexed rows. Spawn
reads its environment and the provider list in parallel, joining identical pending reads only (no TTL), takes the
Project chat row from the thread index, and waits for the project's first board snapshot so first-turn rules are
never dropped. Neither has a wall budget of its own; the tool deadline owns the wait. A refusal (`error`, `identity`,
`unloading`) logs a content-free `wprojects-host-prepare` record; nested `host.prepare.*` spans measure dependencies
without request content. Prepared board offers carry their original versions and cannot regress a newer accepted receipt. Spawn reservations and fallback/refund retain the project owner throughout the host effect; a caller timeout cannot free that ownership. Send settles its claim before forwarding without a project owner, then reacquires ownership for finalization.

Presentation reads use nonpersisting `archiveObservation` journal scopes; replay/clear remain under the existing per-thread journal owner, and once-delivery retains its per-key owner. Lock order is project/shared admission → local journal/once/board ownership, with no local-owner callback awaiting reacquisition of a held project key. The enabled-project registry has its own short KV transaction owner beneath project setup; it recomputes the set at commit and never owns SDK setup. Board scan keeps its own project owner; board adoption and accepted/queued/clear mutations share the receipt owner. Service-turn and agent-context ledgers retain their existing sole writers. Enable/disable also coordinate with global-catalog dependency checks. Label maintenance discovers graphs/metadata outside P and edits one host row per admission; due outcome batches dispatch one at a time, yielding before the next recipient. Unload closes producers and awaits running project jobs, journal pages, once chains and board scan/receipt writers. No persistence formats change.

### Metadata request bounds and creation receipts

The server adapter's `metadataBatch` chunks all callers into SDK requests of at
most 200 IDs, skips empty inputs, and rejects incomplete reads without returning
partial success. Queue mutation receipts survive a failed follow-up dispatch;
callers retain the committed queue/item IDs and inspect the queue before retrying.
All post-spawn readback, including board receipt reads, shares the created-child
failure path: attempt a stop, retain the child ID, and prevent fallback respawn.

### Native spawn ownership (S2d)

`server/spawn-tool.ts` owns native spawn's project-only claim/finalize group and
its key-free host effect. Capacity listing and running-only metadata batching
start in a fresh adapter scope outside ownership and inherited listing passes.
Missing batch IDs mean empty metadata; malformed rows fail preparation.
A shared in-memory registry overlays those facts with pending candidate sets,
known child identities needed by older inventories and unresolved attempts.
Project/profile/provider caps count each correlated child once; fallback
candidates reserve each distinct profile/provider until settlement. Attempt IDs
use the existing child metadata field. Unknown outcomes keep capacity until a
running inventory matches the attempt or the instance reloads; cap refusals
expose retained unresolved reservations. Proven noncreation releases concurrent
capacity even if the fresh-row rate refund fails.
`Protocol.spawnManaged` remains the queue's thin delegate into the same registry.
Queue fill keeps its existing project/profile admission through creation (S2f);
native host preparation, board preparation and SDK creation hold neither key.
Authority reads and host validation remain inside the claim, with a synchronous
fence at claim end and immediately before SDK creation. Existing-child status is
prefix-consistent: an idle child activated after listing can exceed the soft cap.
Cold listing and fresh claim authority latency remain measurable P0 gaps.
Focused interleaving/exit tests live in `server/spawn-tool.test.ts`; real adapter
scope, batch and pre-SDK checks live in `server/adapter.test.ts`.

### Scheduler groups and timing (S2a, S2b, S2b2)

`server/send-tool.ts` lifts `wprojects_send` out of Protocol's write wrapper:
its budgeted claim admits on `project:`, enters a fresh commit scope, validates
caller/target, reserves the slot and captures caller/target authority. The host
forward runs without scheduler keys under `host.run`, retaining the native lane
and tool budget. After the host receipt, the unkeyed effect patches forwarded,
records rework and finishes the reply in that order, preserving accepted warnings
in the result even if diagnostics fail. Claim failure rolls back locally. The
project finalizer only refunds proven-unsent slots and clears reply exclusivity
in finally; it is enqueued before the result returns, then runs detached. Unknown
delivery retains its slot. Finalizer errors go to diagnostics, never a late result
warning. An immediate resend queues behind that refund/cleanup. `forwardToChild` passes the fence
to the adapter's existing synchronous pre-SDK check. Pre-commit send expiry is
marked by `tool-deadline.ts` and returned as typed not-sent by `registerTool`;
native cancellation and committed host receipts keep their existing semantics.

`server/operation-scheduler.ts` admits group claims, runs effects without resource
keys, and drains owned finalizers during unload without caller signals or tool
budgets. Groups await finalization by default; send opts into detached settlement
with a mandatory terminal error observer. Both token removal and completion happen
in the observer finally, so unload still drains a finalizer after the tool returns.
`server/timing-metrics.ts` owns integer-ms frequency aggregates by key
family/label (nearest-rank p50/p95). `server/send-lane.ts` preserves the adapter's
per-target FIFO and records wait/hold on both acceptance and rejection. Native
lane and queue-refusal logs contain labels, resource families and durations;
per-target metric identities remain in memory. Delivery send-bearing units now
use that shared scheduler: claim captures/revalidates/freezes, effect calls once
without keys, and the ungated group finalizer records receipts/riders and removes
the batch even during transition or disposal. Preparation/repair units retain
their existing admission port. Stale pages use the same claim/effect/finalize
path. Per-thread epochs change on reset/create/replacement, preserving identity
across task-count refreshes. Epochs recorded after claim writes prevent reset/recreate ABA,
and digestInflight reserves each thread until finalization; the finalizer updates
only the stored episode with the captured epoch and always releases reservations.
Authority snapshots precede host reads, including reads that discover roots.
The adapter compares optional synchronous
fences after board preparation immediately before the SDK call; once treats
`fenced` as withdrawn, and Router classifies it as provably unsent.

`server/authority-fence.ts` owns in-process project-transition and thread
generations and the `REVOKERS` inventory. Coordinator transition writes,
replacement/reparent, BrainStore.disable and ResolutionService.mark wrap revoking
writes with bumps before the first await and in finally. The mark helper preserves
adapter resolve metadata semantics and the separate reopenPending patch; reopening
and pause do not revoke. `register.ts` observes the existing SDK0.6.94 post-commit
thread.archived (including cascades) and thread.deleted events synchronously.
External archive/delete authority before observation remains with the host.

### Commit discipline (R2, 2026-11-12)

`server/commit-context.ts`: the scheduler runs every keyed job (plain run, group
claim, group finalizer) inside an AsyncLocalStorage commit marker. A commit uses
only plugin KV, brain/local files, memory and the AuthorityFence. The server
adapter applies `hostBoundary(bb)` at every entry point: a proxy over `bb.sdk`
(except `files`) and `bb.experimental_threads` throws `HostIoInCommit` for a
host call inside a held commit under the strict gate (tests, H0); in production
an unlisted label logs once (`bb.log.error`, label, port, keys, stack), is
counted as `unlisted:<label>` and proceeds. Labels on `HOST_IO_DEBT` (18, not
yet migrated) are counted (`hostIoDebt()`); `commit-context.test.ts` pins that
list so it can only shrink, scans the source so every keyed label is debt or
covered by a named gate test, and checks every adapter entry point installs
the gate.

Migrated to prepare (unkeyed host reads after a fence snapshot) → commit (KV,
brain, fence comparison) → effect (unkeyed host call) → finalize (KV):
`wprojects_send` (authority, target, reply association; reply reservation and
send slot stay in the claim; `host.validate` moved to the effect),
`wprojects_spawn` (direction target in preparation, `host.validate` in the
effect), `wprojects_resolve` (claim compares authority and fence; the subtree
work runs unkeyed through `ResolutionService`, every mark re-checks the fence),
`wprojects_outcome` (`Router.prepareOutcome` reads membership, implication
targets and the active turn twice; `commitOutcome` stores the record),
delivery units (planned routes checked by `routeCurrent` against the flush
snapshot) and thread idle (`Protocol.idle` reads membership, each `thread:`
commit compares the fence; `OutcomeDelivery.observe`/`fallback` take a
`ThreadCommit` for their KV decisions and send the reminder after it, with the
idle guard as a pre-SDK fence), the coordinator label edits (`coordinator.ts`),
the daily close-sweep pass (KV decision, unkeyed fenced wake, settle commit)
and queue close (`maintainClosed`, prepared per queue).
`AuthorityFence` keeps a monotonic generation and an in-flight count per key:
`begin` returns an idempotent `end`; a snapshot authorizes only if no key was
or is in flight and no generation moved, so overlapping revocations stay safe.
Resolve revokes first: the claim begins the target's revocation and
`resolveTree` begins every subtree member's before reading any member's state,
ending them after the walk (no KV marker). `Maintenance.scope` tracks async
effects and `Protocol.dispose` drains maintenance before the scheduler.
Journal recovery (`journal-record`, R4) is migrated too: `Router.journalThread`
captures the fence, reads row, membership (index-served), native notice and, on
the full startup pass only, `candidateFailure`, then commits a KV-only decision
(failure facts come from the `turn.failed` payload); the retry and the reminder
are effects behind the captured fence (the reminder gets its chain), and an
unfenced own-intent commit settles them, so a fenced reminder lands `failed`.
Inventory and decisions: [r2-commit-discipline](../../openspec/changes/tool-concurrency-harness/r2-commit-discipline.md),
[r4-event-background](../../openspec/changes/tool-concurrency-harness/r4-event-background.md).

### Stale-page preparation (S2h)

`server/stale-background.ts` prepares page membership, ancestry, signals,
metadata, roots and holds outside project ownership in a fresh adapter scope.
The project claim rereads config/transition and episode KV, rejects revoked
preparations, and skips episode epochs changed since preparation. The existing
key-free digest effect, digestInflight and ungated epoch-guarded finalizer keep
repeat/cap and persistence semantics. maintain() enumerates outside ownership
and delegates each page to this path. `server/stale-ownership.test.ts` reuses
H0's virtual clock and registered-tool driver to show foreground spawn/send
completing during a suspended stale host read. Notes and residual ownership
inventory: `openspec/changes/tool-concurrency-harness/s2h-stale-page.md`.

