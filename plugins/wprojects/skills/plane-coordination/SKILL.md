---
name: plane-coordination
description: Use for a brain-declared Plane project to keep work items, comments, decisions and reconciliation current through the shared plane MCP.
---

# Plane coordination

Plane is task SSOT; bb holds execution. Brain instructions define project id and Definition of Done; a brain rule keeping a role away from Plane wins. See [coordinator](../wprojects-coordinator/SKILL.md) for memory and [thread](../wprojects-thread/SKILL.md#ask-the-owner-natively) for native questions.

Read and follow the `plane-workflow` skill first. It owns access through the shared `plane` MCP, the full read before any readiness, order or status claim, the field matrix, writes and readback, comments and publication approval, deletion and project setup. If `plane-workflow` is not installed, make no Plane writes or readiness claims and report it. This skill adds the WProjects layer: keys, journal, direction lifecycle and reconciliation. Any agent may write; the coordinator stays accountable for record freshness. Never delete in WProjects projects; use Cancelled.

## Keys

Every create sets external_source=`bb` and a stable external_id: work items `<bb project id>:<direction thread id or slug>`, pages a separate slug, comments one key per event/update/decision. Keys survive retries/replacement: max 150 chars, `[a-zA-Z0-9:_-]`. Bodies start `[bb <thread id>]`: all writers share one bot, so the marker names the writing thread.

## Writes

Before each logical mutation read [Recovery](recovery.md): persist intent, re-read, preserve owner edits, write, read back, record confirmed/pending/held. Unreadable readback or a racing change is held; report it, no rollback. A state change gets a separate evidence comment after verified readback.

## Work

Use the project's own states (`state list`); match them by group and description, not by a fixed list. An owner wait uses the project's waiting state with the question in a comment. Done requires Definition of Done, no owner acceptance.

1. Accepted work: an unstarted state; find/create one item per direction result, return its link. Replacements reuse it; leaves have none. Create it complete per `plane-workflow` (relations, cycle, module, dates).
2. Before dispatch or recommending what starts next, do the `plane-workflow` full read (Floor 1). Dispatch directly, not wprojects_queue; owner scope/Cancelled wins. Spawn with item id -> started state + thread-link comment; failed spawn leaves it unchanged.
3. Verified outcome -> review state + branch@sha/review/gate comment in the handling turn. Done needs release evidence when required; an outcome alone does not close it.
4. Owner question -> waiting state. Comment the answer; lasting decisions get a Decision page linking affected/superseded records and one executable SSOT rule; update the descriptions the decision changes.
5. Before resume/selection honour fresh scope/priority/Cancelled and blockers. Digest milestones/releases once. Immediate stop stays in bb; Plane cancellation applies at the next read.

## Recovery

On cold start, outage, uncertainty or restart read [Recovery](recovery.md) before writes: pending-file records, legacy preservation, reconciliation, comment-only replay; no automatic outbox.

## Daily reconciliation

On cold start, before resume and on the separately authorized daily job, complete [Daily reconciliation](daily-reconciliation.md): job authority, full bb/Plane inventory, freshness page, escalation threshold. Activation needs owner approval; installed code enables no job.
