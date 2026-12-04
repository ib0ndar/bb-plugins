# Row reads, thread index and authority

### Row reads for authority (R1, 2026-11-12)

`server/thread-row.ts` routes authority, target, membership, journal-unit and
dispatch-guard checks through the adapter's `threadRow` (since R3 an indexed row;
see Thread index). `getThread` (row + execution options + completed turn: three RPCs)
stays a host read for display, report and turn/revision guards. `Protocol.target`
returns the row and, for directions, the metadata it read, so the send claim does
not reread them. Router `root` walks rows; since A1r `derived` enriches nothing (see Report reads).

### Thread index (R3, 2026-11-12)

`server/thread-index.ts` holds the plugin's view of host thread rows and of WProjects
plugin metadata; it imports no SDK. `createThreadReads` builds one per adapter:
activation warms each enabled project (one paged project listing plus one metadata
batch, and the archived listing for the full graph); an unknown id costs one
`threads.get` (404 is remembered as absent) or one `getPluginMetadata`. There is no TTL.
Rows change only through a newer host row: `thread.created`/`active`/`idle`/`failed`/
`archived`/`unarchived`/`deleted` (a tombstone, replaced only by a strictly newer row),
`experimental_thread.parentChanged`, `experimental_thread.events`, `threads.update`
results and the spawn readback. Metadata changes only through this plugin's own writes
(`patchMetadata` applies its delta; a failed write forgets the id; spawn applies the full
spawn metadata). The plugin is the sole writer of the `wprojects` namespace: no bb CLI
command, owner UI path or other plugin writes it, and a raw public
`PATCH /threads/:id/plugin-metadata` emits no host event, so it stays stale until reload
and is unsupported; fixtures create threads with their full `pluginMetadata` instead
(decided 2026-11-12, `thr_437947ve2i`). A read that started before a write can neither
overwrite it nor be joined by a reader after it. `threadRow`, `getThreadIdentity`, `getMetadata`,
`metadataBatch`, `isDescendant`, `listChildFacts` (spawn capacity, sweep, digest holds,
report `derived`), `threadGraph` and the Tasks board graph are served from it. An indexed row keeps
the raw host status (`hostStatus`) beside the normalised one when they differ (a service-turn
`error` is idle for routing and Failed on the board). `getThread`, `listChildren` and other display
reads, turn journals and queues stay host reads; a report's row pass also heals the rows it reads.

Authority freshness. A claim's fence (`AuthorityFence.snapshot`/`capture`) captures,
synchronously, the indexed rows of the listed threads and their ancestors within the
project (`ThreadIndex.chain`): id, project, parent and archive state. An indexed row
whose parent, project or archive state changes, or which is deleted, bumps that row's
fence generation. At the pre-SDK fence of `forwardToChild`, `sendUserMessage`,
service sends and `spawnChild`, with no scheduler key held, `verifyAuthority` reads
every captured row and the target with one parallel `threads.get` each (`host.identity`
stage; usually 2-3 rows). It compares the host with the capture, never with the live
index. A missing or deleted row, any changed hop, or a Project chat parent whose
environment changed refuses typed not-sent `fenced`; the fresh rows heal the index
either way. The board is memoized: computed at activation, after a brain refresh and
when the Project chat goes idle, never on the send path. Residual risks (no metadata
event, board edits seen at the next refresh) and
H0 receipts are in [r3-thread-index.md](../../openspec/changes/tool-concurrency-harness/r3-thread-index.md).

### Report reads (A1r, 2026-11-12)

`wprojects_report` makes no project listing. `Protocol.reportRows` names the asked thread,
the coordinator, its direction root and the root's descendants (archived included) from the
indexed graph; the adapter's `rowPass` reads them with ONE `threads.list({projectId,
threadIds, includeHidden:true})` per 200 ids, at most four chunks in flight (`rows.read` stage), applies them to the index,
then runs the report in a listing pass whose idle signals for that project come from those
rows (an id not named costs one more named read, never a listing). `threads.get` lacks the
list-only fields (`hasPendingInteraction`, `queuedWork`, `activity`), so named reads use
`list`. Order is rows first, then `derived`, `outcome` and the Tasks board from those rows.
`Router.derived` takes its root from `threadRow` and its subtree from the indexed graph (archived
helpers and their descendants included, as the unfiltered listing showed them); the
stale chip's completed turn comes from `completedTurn` in `Router.view`, the adapter's turn
memo keyed by status and idle `updatedAt` and dropped by `thread.idle`/`active` (no TTL); it
applies to every `view`, so sweep's index rows (turn null) no longer hide a live episode.
`readBoardThreads` is the indexed graph. A failed row read fails the report (as a failed listing
did before), so a hidden question is never shown as a complete answer. Lab evidence, H0 receipts and residual
risks: [a1r-report-reads.md](../../openspec/changes/tool-concurrency-harness/a1r-report-reads.md).

