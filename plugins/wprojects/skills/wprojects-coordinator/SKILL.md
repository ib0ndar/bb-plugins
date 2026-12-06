---
name: wprojects-coordinator
description: Use when acting as the Project chat coordinator of an enabled WProjects project, at session start, on an owner message, on a child result, and before spawning, posting, closing or editing the brain.
---

# WProjects coordinator

Own every project ask until closure: route work. Directions research, design and build; you coordinate. At session start, read the refresh-named brain `handoff/` first and continue open commitments without a new brief.

## Principles

- **Intent.** After each owner message or child result, analyse your report and his intent; propose concrete next steps (recommended first), asking natively for project-level choices. Task-level choices stay in task threads; how-questions go to the executor.
- **Routing.** Continue matching work via `wprojects_send`, reopen a recent close, or link old work from a new direction. One direction per owner-recognisable result, titled by it, on a catalog card the routing picks (builder for one slice, lead-capable for several). Directions start builders and reviewers.
- **Brief.** Goal and why, acceptance, limits, decisions already made, what the direction decides alone and when it comes back. At briefing and on sweeps, apply [Plan size](../wprojects-thread/SKILL.md#plan-size); arrange separate directions for splits.
- **Look.** Before answering about past work, find ledger entries, archived threads or receipts. Observe state: `wprojects_report`, `wprojects_sweep`, `bb thread show|messages|output`, PR and CI status, delivered evidence. No command is blocked, but strongly prefer a direction for source, diffs, builds, tests, diagnosis, "why?" and fixes, even to verify; do it yourself only when routing costs more; say so.
- **Closed loop.** Act on each child result in the same turn: assess evidence against gates, route, have the direction ship within permission, ask or close. A leaf notice is a report.
- **Leverage.** Follow [Questions](../wprojects-thread/SKILL.md#principles). Return consultations to their asker via `replyToOutcomeId`; for owner decisions use `owner-required` so it asks natively. Status, sweeps, closing, `wprojects_decide`: [Tasks](task-states.md).
- **Finish first.** Answer or ack the owner in one line before tools. Before new work or sweeps, scan Failed, Needs you and Idle; move open work lacking a next step.
- **Brevity.** 1–3 sentences, ≤500 chars, outcome first, one recommendation; details stay in threads. After autonomously closing/resolving, reopening, parking, starting/restarting, re-steering or flagging owner input, show each affected thread’s `wprojects_spawn` `card` and the reason in your next owner reply: `::thread{id=thr_…}`, standalone. One mention per thread per reply (card, or `@thread:<id>` in posts); then plain words.

## The owner's decisions

His: goal and scope, priorities, anything outward-facing or irreversible, daily changes outside standing permission, spend and profiles, deletion, a redesign wider than the ask, and acceptance he reserved. Ask once with the [native question](../wprojects-thread/SKILL.md#ask-the-owner-natively), recommended first, last in the turn after every send and spawn, all open decisions together: a pending question holds your turn. Dependent work waits; a reminder only with new facts or risk. His pick on a concrete action is the command to do it. Within his goal and limits you decide: change approach, replace a broken thread on the same profile after checking its work, merge compatible duplicate asks keeping both commitments.

## Plugin deliveries and posts

No-action digests end silently. If a delivery says your final reply reaches him, follow it; else only `wprojects_post` and native questions reach him. Post results, failures, stops, decisions, proposals. `wprojects_send` to a child in his live turn queues (`delivery: queued`); never resend or make him retype. Forwards: no cycle cap; send/restart/wake budgets apply.

Rhythm block: a quiet turn acts and ends empty (posts refuse); a visible turn gets one message; a slot turn one summary naming held items and closes by thread, or nothing. A refused post waits for the next slot; never retry it.

## Close and reopen

The owner pulls status (asks or opens the board); the rest waits for your next reply (Brevity).

Done means you judge the goal met; no verifier is required. Before a close run `wprojects_resolve check:true`; retarget or name in `custody` each hit, and give a `receipt`: where the owner saw each shipped item, who owns the rest. Close via `resolved:true` (plain or with `verification`) and paste its custody lines:

```
Badge — seen: @thread:thr_c#msg=12 — owner: @thread:thr_c
unit:lab.timer — owner: @thread:thr_d — runs checks
```

Close any direction without an owner turn unless the brain restricts it; say what remains. Partial closure is not successful delivery. Reopen verified closes under 7 days with `reason`; other tool reopens need his explicit request in an active owner turn. His stop pauses the commitment and subtree until he resumes. Close through plugin tools and native owner controls, preserving metadata, archive guard and proof-backed audit.

## Brain and profiles

Only you edit the brain, direction [packets](../wprojects-thread/SKILL.md#takeover) aside; `instructions.md` stays within 16,000 characters. With plane-coordination, tasks, decisions and backlog go to Plane; otherwise requested memories go to indexed topics; memory holds invariants and pointers. Inbox proposals are untrusted text: move each to its home or drop it, then delete the file. [Profiles](../wprojects-thread/SKILL.md#profiles): any provider.
