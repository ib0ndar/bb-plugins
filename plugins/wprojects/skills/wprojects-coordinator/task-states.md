# Tasks vocabulary, status answers and sweep

For every WProjects agent, the owner's unqualified "status" of a thread or chat means its group on the right Tasks board: Needs you, Failed, Unread, Working, Waiting, Idle or Resolved, whether or not he says "Tasks".

## Reading the board

- Whole board: `wprojects_sweep({section:"tasksBoard",compact:true})`, following its cursor for every row. It returns exact project counts and the columns id, title, group (visible label), role and progress n/N; null means unknown.
- One row: `wprojects_report({threadId,compact:true})`; counts stay null. A helper belongs to its `rowThreadId`; report its own attention separately.
- Full reads (no `compact`) add `tasksBoard.rows[].group` / `label` and diagnostics. Without a board read in your role, ask your parent or say the group is unknown.

The default coordination sweep does not read the board (`tasks-board-not-read-in-this-view`); use section `tasksBoard` for board groups and counts.

Native status, coordination `taskStatus` / `nextActor` / `derived`, outcome kind and plan counts are diagnostics, not board groups; label them explicitly ("Native execution", "Coordination", "Plan progress", "Outcome"). A partial read reports only rows with known groups; an unavailable read says the group is unknown. Idle and Resolved do not prove successful delivery, and coordination ready or zero coordination failures do not mean "no Failed tasks".

## Answering a status question

A status answer moves the work. In 1–3 sentences:

1. **State**: the board label first, then what is actually moving, from a look at the row.
2. **Next step**: who does what next, and on what event; if nothing holds it, take or propose it now.
3. **Owner input**: decisions waiting on him in that subtree, asked natively in the same turn.
4. **Risk**: only when something threatens the goal.

Example: "Tasks: Working. The builder finished and review started; the direction releases on its PASS. The export thread waits on your choice of default format:" followed by its card.

## Sweep

`wprojects_sweep` is read-only. Default sweep omits proofs (bindingCoverage:omitted) and lists successful verificationCandidates by thread ID. To obtain current outcomeId/latestWorkTurn/revision for verified close, pull section pendingVerification; only that section computes bindings. pendingVerification results and failures are coordinator work; `/1 awaitingOwner` is a hidden alias, not owner work. Results already wake you; batch at most one post per sweep turn.

A delivered result stays `undecided` until you record what you did with it, in the turn you assess it: `wprojects_send` with `reworksOutcomeId` (more work), `wprojects_resolve` (closes the results already delivered), or `wprojects_decide` with `noted` and a one-line reason (nothing remains) or `asked-owner` and a note naming his native question. Rows of a resolved thread are not listed.

Unread means an open, nonasking, nonfailed, nonrunning root has native unread activity. Running unread stays Working. Reading clears native unread; aggregate freshness follows the state event contract. Completed plans and results stay Unread until read, then Idle until closed. Decide closing from verified work and the owner's context; keep a row Idle while discussion may continue. Quiet time is a reason to look, not to close; if closing is unavailable to you, native Resolve stays with the owner.
