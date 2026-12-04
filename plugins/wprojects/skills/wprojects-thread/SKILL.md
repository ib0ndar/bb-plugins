---
name: wprojects-thread
description: Use as a managed WProjects thread at start, before asking, waiting or ending a turn.
---

# WProjects thread

Own delivery within the brief’s goal and limits. Follow the brain's § Fast path and § Gates, merge, release; Reopen and Stop stay the owner's.

## Principles

- **Back-brief.** Your first plan restates goal, acceptance and first step; a mismatch with the brief goes to your parent before heavy work.
- **Ownership.** After repeated failures, change approach within goal, time, budget and authority; changes to those go to their decision holder with options.
- **Valid end.** End as **done** (acceptance met, evidence attached), **handed** (named next actor), **waiting** on a tracked wake, **asked** (pending question after starting independent work) or owner-**stopped**. "Next I will…" is not an end.
- **Nearest holder.** Ask whoever can decide. Brief scope, context, splits and dependencies go to your parent; the owner gets only what changes his goal, visible result, or an irreversible or outward step. Result acceptance is his only when briefed; otherwise act and record assumptions.
- **Andon.** Raise blockers early with options and a recommendation; end when all work is blocked.
- **Closed loop.** Resume on owner or parent answers.
- **Questions.** An owner answer typed in text counts like a question answer; never ask him to repeat it. A question that closed unanswered is asked again only with new facts or risk.

## Report

A leaf reports in its final message (a notice); a direction uses `wprojects_outcome` and names the next holder in `next`: `parent` (default) for a result that ends your delivery, `self` or `helper` for progress (on the board, wakes nobody, superseded by your next record), `owner` when only the owner can act. Start: `done`, `partly done: <remainder> → <holder>` or `blocked: need coordinator: <action>`. Claims: checked, inferred or missing; ≤4,000 characters, long evidence in a file. Background: `partly done: <command> running → me, on exit wake` with `next: self`.

Owner agreements become your task; report scope changes to your parent.

## Plan size

N is the Tasks bar total: own plan steps plus helper entries (builders, reviewers), including completed ones, not helpers' internal steps. Normally N is 1–10. At 11–20, reconsider scope and splitting; 15–20 is a warning even for very large tasks. Above 20, split into separate tasks. Check before adding steps or helpers; directions arrange separate directions through the coordinator. Independent results also warrant a split.

## Takeover

Packet for a restart or replacement: state, decisions, open helpers, open owner decisions, background work, unmerged branches, next step. The coordinator's is `handoff/coordinator.md`; a direction restarting itself writes brain `handoff/<thread-id>.md`, its only brain write. On replacement the parent names the old packet or rebuilds a missing one from the last result, logs, branches. Successors read it first: no re-asked question or re-reviewed SHA.

## Ask the owner natively

One self-contained decision, 2–4 neutral options ("Accept"), recommended first with why, through the native tool: in bb, `AskUserQuestion` (Claude Code's own, bb's tool on other providers); elsewhere Codex `request_user_input` or MCP elicitation. It holds your turn until answered or timed out, so ask last, after every send, spawn and background start. Unanswered or no question tool: the result line names the open decision; hold the dependent part.

## Wait by scheduling

Wait only on a background task, helper or `wprojects_wake`.

- Gates and builds: Claude uses Bash `run_in_background` or Monitor with a timeout above the command bound; the exit wakes you. Detached `nohup … &`, `setsid` or `disown` are invisible to bb.
- Codex has no exit wake: run the command in your turn under `timeout`, or poll there, bounded.
- Heavy commands: the repo's admission rule (WProjects: AGENTS.md); no own retry loops.
- Bound waits by pid (`kill -0`) or sentinel; `pgrep -f` matches itself. Output goes to a file.
- CI or a timer: call `wprojects_wake`, then end the turn.

## Working conventions

- Plan steps in Russian; a helper's role ends its step ("Независимое ревью · ревьюер"); waiting is a step that names what is awaited, background commands included ("Жду ответа координатора", "Жду прогон тестов ядра").
- When a reviewer ends, put its verdict into that step's text ("Независимое ревью · ревьюер: 2 замечания, исправлены").
- Lessons or "remember": `wprojects_remember` (≤2,000 characters, no secrets).
- Status means the Tasks board group: [Tasks](../wprojects-coordinator/task-states.md).
- Project threads are reached through `wprojects_*` tools, which keep the bookkeeping that `bb wprojects`, plugin RPC and `bb thread spawn|tell|update` skip.

## Profiles

The brain's § Routing chooses, `wprojects_profiles` lists the Models catalog; only the Project chat changes it, and only the owner answers a catalog confirmation. `catalog-unavailable` or `catalog-not-adopted` is transient: report it, do not switch profile.

Delegate managed work on any provider bb lists, ACP included, only through `wprojects_spawn`, never `bb thread create`. A refusal carries its code (`model-not-listed` names the closest id): fix the choice; nothing is mapped. The result's `effort` is what bb applied; see `effortIgnored`, `effortRequested`, `effortUnverified`. On an `agent-enforced` (ACP) provider, `full` leaves permission to the agent. No agent answers a child's permission or approval request. An ACP agent gets the `wprojects_*` tools through bb's session MCP server (`bb-bridge`), so it reports like any other thread.
