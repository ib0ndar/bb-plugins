# Plan schema

A plan is one Markdown file of declared scope: what the owner approved, never where the work stands. This file is the only place for the vocabulary, the stage table and the example. The rules are in `openspec/changes/observability-plan-contract/specs/plan-ledger/spec.md` (`openspec/specs/plan-ledger/spec.md` once archived); `scripts/plan-lint.mjs <file>` checks them (exit 0 valid, 1 errors, 2 usage). How to work a plan: [SKILL.md](SKILL.md).

## Vocabulary

The closed sets. A key, gate or extension outside them is an error. A test compares this block with the validator.

<!-- vocabulary:begin -->
front-matter-keys: goal, direction, approved, approved-items, gates
item-keys: deps, gates, threads, outcome, baseline, added, proposed, relates
gates: mockup-pick, failed-twice, out-of-plan, core-release, data-or-deletion
path-extensions: .md, .ts, .tsx, .mjs, .json, .sh, .css, .html, .yaml
<!-- vocabulary:end -->

Required front matter: `goal`, `direction`, `approved`, `gates` (`gates` may be empty). `approved-items` is required once `approved` is a date and is an error while it is `no`. `approved` is `YYYY-MM-DD` or `no`. Lists are comma-separated.

A `stage`, `status`, `progress`, `percent` or `done` key is an error: the plan never declares state.

## Gates

A gate is a named point where the direction stops and asks the owner. Gates add no authority; the brain's own limits hold with or without them. The plan lists its gates; an item may list a subset. The owner may edit the list on the approval card; a change after approval is a new approval. An empty list means stopping only where the brain already requires.

| Gate | Stop when |
|---|---|
| `mockup-pick` | a UI slice needs the owner's pick among mockups before code |
| `failed-twice` | a slice had two failed attempts by one profile, counting after the platform's own retry (the brain's two-attempt rule before escalation) |
| `out-of-plan` | work appears that is outside the plan or not tied to the goal |
| `core-release` | a bb core release is needed |
| `data-or-deletion` | the slice changes stored data or deletes something |

## Example

One valid plan. Item headings are exactly `### <id> · <title>`; an id is letters, digits, `.`, `_` or `-`.

```markdown
---
goal: Agents panel and pulse
direction: thr_nte6re48bc
approved: 2026-11-06
approved-items: 2
gates: mockup-pick, failed-twice
---
## Wave 1 · agents
### 1a · The agents panel shows who works on what
gates: mockup-pick
threads: thr_aaaaaaaaaa
outcome: Agents are grouped by what they work on, not by start time.
baseline: yes
### 1b · Clicking the pulse opens the panel
deps: 1a
baseline: yes
## Parked
### P1 · Back and forward for overlays
proposed: 2026-11-07
relates: 1a
```

## Items

- **Size.** An item is one result the owner would recognise, in plain words, so items count alike. Progress is reported as "n of N released, k added after approval", never as a bare percentage.
- **Title and outcome.** Plain words. No commit hash, thread id or path. A path is a token that starts with `/`, `./`, `../` or `~/`, or ends in a listed extension; "and/or" and "Node.js" are not paths. A hash is seven or more hex characters with a digit and a letter a-f.
- **Outcome.** `outcome:` is one sentence, at most 200 characters, written when the item is released.
- **Ids and deps.** Ids are unique. Each `deps` entry names an existing item; no cycles. An item with no unmet dependency is unblocked.
- **Threads.** `threads` lists the ids (`thr_` plus lowercase letters and digits) of the threads that did the work, filled after each spawn.
- **Waves** are level-2 headings in order; they group and do not gate.

## Approval and baseline

- While `approved: no`, no item has `baseline` or `added`.
- On approval the front matter records `approved-items: N`, and every item outside Parked carries `baseline: yes`; the count of baseline items equals N.
- After approval only the owner's answer adds an item, as `added: <date> owner`. Any other author is an error.
- Deleting, splitting or replacing an approved item, or changing the gate list, is a new approval with a new N.

## Parked

`## Parked` (exact spelling) holds work outside the approved plan: bugs, debt, ideas, questions and helpers' findings. A parked item has `proposed: <date>` and may have `relates: <item id>`. It has no `deps`, `threads`, `baseline` or `added`, is never started, and does not count toward N. Only the owner's answer moves it into a wave, as an `added` item. A wave item never depends on a parked one, and `proposed` appears only in Parked.

## Stages

Derived by a consumer from facts each time; never stored in the plan or elsewhere. Informative.

| Stage | Derived from |
|---|---|
| planned | no listed thread, or every listed thread is unstarted |
| building | a listed build thread is running or waiting, or ended without a following review thread |
| review | an independent review thread exists and has not ended with a verdict |
| verifying | review passed; the acceptance receipt for the item's commit is not PASS yet |
| released | the change is in the daily release log, or its commit is on `main` and installed |
| accepted | reserved for a later owner action; not implemented and not counted |

Silence is acceptance: a released item the owner does not act on counts as done.

## Counting by hand

N is the number of items outside Parked. n is the number of those in stage `released`, checked at the source (`wprojects_report`, the release log). k is the number carrying `added`. Say it as "n of N released, k added after approval".
