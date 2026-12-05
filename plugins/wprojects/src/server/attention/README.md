# Attention engine (ported from Nudger)

The judgement layer that decides what a stopped thread leaves for the owner: continue it, leave it
alone, report a blocker, or show a request.

Provenance: ported from `bb-plugin-nudger` v0.1.1 (`detectors.ts`, `jev-key.ts`, `recovery.ts`),
Apache-2.0, upstream [ComicBit/bb-plugin-nudger](https://github.com/ComicBit/bb-plugin-nudger); the
licence text sits in `licenses/nudger-apache-2.0.txt`. Question wording, criteria, thresholds and
routing rules are verbatim, so the engine replaces Nudger without changing a single verdict.

| File | What it holds |
|---|---|
| `contract.ts` | The typed questions sent to the judge, the answer schema (zod), thresholds, default endpoint/model, key normalisation |
| `policy.ts` | Pure routing: `routeJudgeAnswers`, `isCheckIn`, `blockerFacts` — no I/O, no host access |
| `schedule.ts` | Pure planning of what follows a verdict: nudge after the 20 s countdown, late check-in at 30 min doubling with the streak, holds for its own subthread or workflow, the streak-3 stop, auto-continue off |
| `admission.ts` | Pure re-check at send time: same ending, still idle, no owner request or manual Stop, nothing of its own running, auto-continue still on — otherwise withheld with Nudger's gate ids |
| `judge.ts` | The HTTP client (`createJudge`) and the free key check (`checkJudgeKey`) |
| `store.ts` | Per-thread state in the plugin's JSON KV under `attention.*`: streak, sent count, the ending a verdict was made about, the per-thread override, the global pause. A verdict optionally stores the existing ending, boundary and confident waits_on choices. Only an absent key inherits global enablement. Invalid and unreadable controls prevent dispatch. Display reads distinguish an unreadable row from an absent verdict |
| `watcher.ts` | The engine: one observation in, at most one continuation out — judge, plan, admit at send time, then send `please continue`. Reading, sending, timers, the clock and settings come in through `AttentionHost` |
| `service.ts` | Owns one watcher per background run. The run reconciles persisted pending rows before serving idle events and revokes admission on the SDK's abort signal, including on a service-only restart. |
| `service.ts` | Each stock background-service run owns a watcher. Its abort signal revokes pending dispatch and a restarted run reconciles existing KV records. |
| `host.ts` | The adapter: bb's thread facts turned into one observation (newest root turn, its `turn/completed`, the last `agentMessage`; the message's `seq` is the revision) and the send back out |

State: wired and exercised in the isolated stock lab. `src/server/register.ts` defines the four settings
(`attentionEnabled` off by default, secret key, endpoint, model) and registers one `thread.idle`
listener scoped to the current run of `wprojects-attention-v1`.
The settings callback invalidates the run's pending dispatch permits when effective auto-continue
changes. An override write likewise invalidates only its thread, starting before the write.

Still missing before this replaces Nudger:

- per-thread override and the global pause have no UI or CLI yet (the store and the engine support both);
- the composer banner and the "Ждёт меня" feed are slice S2;
- a workflow hold: a thread running its own workflow is not detected yet, only a running subthread;
- the decision log Nudger kept in KV is not rebuilt here.

Stock quirk, verified on 0.51.1-nightly.47409777521.1: the native composer offers
`Stop run` during an active turn. Clicking it emits `system/thread/interrupted` with
`reason=manual-stop` and no `initiator`. While a continuation was pending and the
board displayed `I’ll continue in 20s`, the idle composer at both 390 and 1440 px,
the thread menus, the board and the command palette offered no Stop action.
Calling `bb thread stop` from the CLI in that state returned success, produced no
interrupt event and left the timer pending. An owner reply in the stock Codex
composer emits `client/turn/requested` with `initiator=user`. This request blocks the old nudge immediately, including the interval before the new root turn starts. A rejected request keeps the auto-send hold and leaves the owner request on screen. Display observes acceptance separately. The sender reads controls after history. Immediately before the SDK call it checks whether the service stopped, global enablement changed, or its thread override changed during admission.

The history reader requests up to 100 supported events per page, in ascending sequence order,
with the same 10,000-event budget per observation. The stock composer trace in
`fixtures/stock-owner-reply.json` contains the native request, turn start, input acceptance
and completed assistant message. The captured reply produced no completed user-message item.

See [`spec/nudge-engine-s1/notes.md`](../../../../../spec/nudge-engine-s1/notes.md) for the slice
plan, owner decisions and gate evidence.

Tests: `policy.test.ts`, `judge.test.ts`, `schedule.test.ts`, `admission.test.ts`, `store.test.ts`,
`watcher.test.ts`, `host.test.ts` (`npx vitest run src/server/attention`). They cover the verdicts
Nudger's own suite pinned — permission outranks a continuation-looking ending, the higher
continuation threshold, a chosen-state ending settled, nudge only when the assistant is named next,
late check-in for work running elsewhere, malformed answers never default to a continuation, the
402/401/other HTTP split — plus every continuation gate with its delay, and the engine's own path:
one judgement per ending, a changed message or a newer turn withheld at send time, a pause honoured,
a failed judge call never becoming a nudge, the streak-3 stop, and a thread that is not ours left
alone.
