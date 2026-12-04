---
name: wprojects-plan
description: Use when a lead direction writes, gets approved or runs a plan of several slices, or records out-of-plan work and findings.
---

# WProjects plan

A plan is declared scope in one file; the platform derives state. Format, gates, stages and example: [schema.md](schema.md), the only place for them. Keep the plan in your thread storage as `plan.md`. This grants no authority; the brain's rules hold.

## Write and approve

1. Write the plan from the goal: waves, items, dependencies, gates. Each item is one result the owner would recognise.
2. Run `node scripts/plan-lint.mjs <plan>`; fix it until it exits 0.
3. Put the whole plan and its gate list to the owner once on a native question: "Approve plan", recommended first, and "Edit gates". Start no builder before the answer.
4. On approval set `approved: <date>`, `approved-items: N` and `baseline: yes` on every item; lint again. Lint after every later edit.
5. Put the plan's path into the [takeover packet](../wprojects-thread/SKILL.md#takeover) at every `wprojects_restart`.

## Run to the gates

Beyond the brain's limits (secrets, publishing, daily only through `scripts/release-daily.sh`, OpenSpec owner review before apply), stop only at the plan's gates. Between gates you keep going without asking "continue?".

- Start every unblocked, ungated item first.
- Then ask ONE native question covering all open gates. A native question holds the turn, so asking first idles you.
- Put this line in every helper brief: "findings outside your item go in a separate list in your result line".
- After each spawn, add the thread id to the item's `threads`.
- When an item is released, write its `outcome`: one plain sentence for the owner, no hash, thread id or path.

## Out of plan and findings

Work outside the plan, and any bug, debt, idea or question a helper lists outside its item, goes under `## Parked` (fields in [schema.md](schema.md)). Items, waves and parked work grow through the owner's answer: keep each item to its approved scope and start a parked item once he adds it. If `out-of-plan` is a gate, include it in your next gate question and keep working on unblocked items.

`wprojects_remember` is for lasting rules and lessons only, not for findings.

## Report

Verify a stage at its source (`wprojects_report`, the release log) before you state it. Report progress as "n of N released, k added after approval" rather than a percentage; [schema.md](schema.md#counting-by-hand) shows the count.
