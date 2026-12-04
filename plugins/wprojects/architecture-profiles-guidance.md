# Profiles, coordinator selection and role guidance

## Models contract (models.v1)

The catalog authority is the Models plugin (`models.v1`), accessed through `ModelsCatalog` in
`src/server/catalog-contract.ts`. Only `bb-adapter-server.ts` makes plugin RPC calls.
`effective` supplies project pack, default, ready/excluded counts and card values; `resolve`
supplies validated spawn candidates, including cards with provider-default effort.

## Profiles CLI

Project settings Profiles is a read-only summary of the pack, default and ready/excluded counts.
General has no rendered surface; its unused component and tests were removed rather than duplicating the default.
The Open in Models outline link uses the native bb route `/settings/plugins/models`, wrapped in `bb-adapter-app.ts` because
BbNavigate has no cross-plugin settings target. The former editor RPCs are unregistered.
CLI mutations refuse with exit 2 and a `bb models` replacement, before file reads or confirmation.

Adopt runs at startup and existing catalog triggers until successful. Refused adoption pauses
managed spawns and the summary names re-import in Models. Missing or invalid contract answers
refuse transiently before capacity reservation. No fallback to the frozen files exists.

## Provider catalog (any-provider-spawn)

The catalog loop compares Models revisions and effective project views, refreshes changed projects and kicks pending queues. The legacy provider-cache stale-report path is removed. Queue preparation uses
Models revision tokens; queue-add validation and refusal-proposal alternatives resolve their own
requests through Models. These paths never discover providers independently. Coordinator execution
settings still read the host catalog: they configure a native coordinator, outside managed card spawning.

WProjects owns caps, windows, consent, caller authority and receipts. Coordinator fork, revert,
promote and apply-pack forward to Models, with existing caller checks and native promotion confirmation.

Frozen profile files remain untouched for rollback. Startup no longer resumes legacy seed/promotion
writes. The legacy evaluator and synthetic presets remain test support for the pinned Models golden
and fake contract; they are not instantiated by production Protocol. Models owns editing and imports.

## Coordinator selection and recovery

The existing native coordinator execution choice is authoritative for model and effort. The coordinator execution picker remains available in the native conversation. The original project.json values are a creation seed, not an automatic override of a live picker choice.

`bb wprojects coordinator <projectId> --new --provider claude-code --model <model>
--effort low --permission-mode full` uses the same creation service as initial
adoption (`--thread <id>`). Plain lookup preserves the current coordinator.
Existing associations require `--replace --provider <id> --model <id> --yes`;
missing-thread reads never authorize automatic replacement. Replacement keeps
brain/counters/reports/resolved state, reparents direct children and transfers
managed descendants before atomic project.json commit. Old history is retained,
with coordinator tools withdrawn. A durable KV receipt gates tools and reports
during partial transitions: the printed `coordinator <projectId> --recover`
resumes the same candidate. A genuinely unknown creation with no matching
attempt receipt refuses another spawn; `--recover --cancel` restores the previous association before commit. After commit only forward recovery is allowed.

Any provider bb lists can host the Project chat ([any-harness-coordinator](../../openspec/changes/any-harness-coordinator/design.md)). `validateExecution` reuses the custom-spawn checks of `provider-checks.ts`. An agent-enforced (ACP) provider needs an explicit permission mode; a replacement onto it does not carry the old provider's mode over. An undiscovered model takes a ladder effort, and its effort-only readback difference is not a mismatch.

Optional `serviceTier` in task defaults, profiles and spawn uses current provider
`serviceTiers` ids (including fast where advertised). Omitted tiers explicitly select
`default` for child and coordinator creation when the provider advertises tiers,
independent of remembered host defaults. Providers without tiers keep tier-less spawning.
The adapter checks a requested tier against actual child execution-option readback;
a mismatch stops the created thread and retains its window reservation.

Created/replacement coordinator bootstrap dispatch is held by the native
message.dispatch hook until config/cache commit and receipt removal. `recheck`
then schedules native queue reevaluation. The hook matches only the plugin's
initial coordinator prompt and attempt metadata; ordinary input and reports are
unaffected. Recovery handles both retained bootstrap rows and rows lost or
released during unload: it sends a missing first prompt after commit, or refreshes
a completed preliminary session. Accepted release before metadata persistence may
repeat the prompt on recovery, never candidate creation. User Send-now bypasses
hooks by SDK design; avoid it during a pending coordinator transaction.
Initial `--thread` adoption preserves existing context: explicitly call
`wprojects_restart` to refresh a pre-existing native tool snapshot when needed.
An explicit restart waits up to 30 seconds for stop readiness within the mutation
queue; a failed wait retains the transition receipt where applicable.

If bootstrap send succeeds but its metadata checkpoint fails, recovery may refresh
that preliminary working session; this is the documented at-least-once window.
A scheduled-release checkpoint is checked against the current queue/turn state:
a disappeared row with no started turn can be resent, while an active/completed
working context is preserved.


## Role guidance lifecycle

The initial coordinator message is a wait/task instruction plus reply language; child messages
contain only the task prompt. The existing configure callback selects `wprojects-coordinator`
for the enabled project's configured coordinator, `wprojects-direction` (with the subtree tools)
for a validated direction (a managed child of the coordinator), or `wprojects-thread` for any deeper
managed descendant. Role metadata alone grants neither selection nor tools. Coordinator tools/skill
resolve synchronously even on cold reload; child ancestry and role files are prepared in the
async dispatch guard before session construction. Source forks do not inherit managed roles.

Standing guidance lives in the three manifest skills. The common brain pointer keeps unreadable-read
and coordinator profile/language guidance. A simple custom role keeps the `roles/<id>.md` seam:
preflight rejects symlinks and files over 32,000 characters (this check does not freeze later file changes), then short configure instructions
point to that file with the same read bound. This preserves the full role instead of silently
cutting it at the SDK's 4096-character instruction limit; the provider reads current file content
and follows the brain refusal guidance if permissions deny it. Free-text roles are quoted context
and select no file. Selection changes apply at next provider session construction; a busy
environment can retain its current skill catalog until safe relaunch. Saved coordinator identity
invalidates in-flight watcher refreshes so old reads cannot restore retired authority.

A retained coordinator bootstrap from before this change is still recognized by dispatch/recovery
so upgrading cannot bypass a pending transition or send a duplicate initial task. An unsafe
custom role file withholds that file context; validated children retain their thread skill.


### Profiles (WP2-29, owner-selected layout B)

The former editor is replaced by `app/ProfilesSummary.tsx`; internal roles tab ids and
context/profiles routes remain compatible. The default lives in this summary, whose section, row,
outline link and refused-adopt notice reuse the existing project-setting controls and theme tokens. The historical layout recipe remains in
[`spec/wp2-29-profiles-b/implementation.md`](../../spec/wp2-29-profiles-b/implementation.md).

## Module map

| Path | Responsibility |
|---|---|
| `src/types.ts`, `src/profiles-types.ts` | Shared plain data and adapter contracts |
| `src/server/catalog-contract.ts`, `profiles.ts`, `profiles-choice.ts`, `catalog.ts` | Models contract client and WProjects caps, execution receipts and consent proposals |
| `src/server/provider-checks.ts` | Pure provider, model, effort and permission checks against the catalog, reason codes, closest-id suggestion and the effort receipt; no storage, SDK or selection policy |
| `src/app/ProfilesSummary.tsx`, `ProfileCatalog.tsx` | Read-only summaries and native Models settings links |
| `src/app/PromoteConfirmation.tsx`, `src/profiles-diff.ts`, `src/bb-adapter-server.ts` | Native coordinator Promote confirmation, shared diff and audit |
| `src/server/legacy-profiles-fixture.ts`, `profiles-storage.ts`, `profiles-layer.ts`, `profiles-sync.ts`, `profiles-migration.ts`, `presets/`, `profiles-presets.ts` | Frozen evaluator and synthetic file fixtures for the Models golden; preset JSON is also the template oracle in Models tests. No runtime writer |
| `skills/plane-coordination/` | Opt-in Plane rules for Plane as task SSOT; `BrainStore.hasPlaneProject` reads the bounded `Plane project: <id>` line from brain instructions during coordinator selection, including cold resume. Plane access is the shared BB Agent Plugins MCP server `plane` (bot "WProjects Agent"; owner 2026-11-21, `thr_3h2bteajx2`): any agent may write, the coordinator stays accountable for freshness. The plugin ships no Plane tool, setting or credential: the former native `plane_agent_*` tools and `plane*` settings were removed because the Plane App grants only workspace-wide `read write` scopes and their granular scope request returned `invalid_scope`. The skill points first to the global `plane-workflow` skill (werserk-skills), which owns access, the full read before readiness or order claims, the field matrix, writes and readback, publication approval, deletion, project setup, MCP traps and the bot Admin check; this skill keeps only the WProjects layer (keys, journal, lifecycle, reconciliation, coordinator accountability for freshness, never delete; use Cancelled), so no rule lives in both, and without `plane-workflow` installed it makes no Plane writes or readiness claims. Writes carry external_source `bb`, a stable external_id and a `[bb <thread>]` marker; states come from the project's own `state list`, not a fixed list. Pre-send intent and pending/held/confirmed recovery stay in the existing handoff; reconciliation runs on cold start/resume/daily. The main skill stays within 4K; linked `recovery.md` and `daily-reconciliation.md` hold branch details. One separately authorized BB automation targets the current coordinator; one Plane page records freshness. Projects without the brain line retain their selection. |
| `skills/wprojects-coordinator/`, `skills/wprojects-direction/`, `skills/wprojects-thread/`, `src/server/agent-context.ts` | Manifest role guidance (direction skill: `direction-leads`, below); the coordinator skill owns the [orchestration boundary](skills/wprojects-coordinator/SKILL.md#principles) (design: [operating model](../../docs/operating-model.md)) and quiet routing, conditional thread cards, bounded owner messages and capability-aware living content (see [coordinator-router-policy](../../openspec/changes/coordinator-router-policy/proposal.md)); child tells and task status transport stay unchanged. The single synchronous configure callback selects coordinator identity directly (`BrainStore.coordinatorId`) and children from the dispatch-validated verdict, which an in-flight, failed or superseded prepare does not withdraw. A thread with no verdict since load (compaction, Send now and edits skip the dispatch hook) is selected from its plugin-written membership, including its custom role pointer (`roleFileSync`), without the ancestry proof: listing grants nothing, and every call re-checks the caller ([cold-session-tools](../../openspec/changes/cold-session-tools/proposal.md)). Roles are withheld from unrelated and forked threads |
| `skills/wprojects-plan/` (`schema.md`, `SKILL.md`), `../../scripts/plan-lint.mjs`, `src/server/plan-lint.test.ts` | Plan contract (`observability-plan-contract`): the schema is the SSOT for the plan vocabulary, stage table and example; the skill is the lead's operating guide, reached only by the link in the direction skill, not by role selection; the script validates a plan file and the test runs it and compares it with the schema. A plan file is declared scope, not plugin state; no plugin code and no stored data |
| `src/server/coordinator.ts`, `execution.ts` | `project.json` coordinatorThreadId is the identity source; reconciliation heals the metadata mirror and aligns the coordinator title with the bb project name on startup, state reads and identity transitions. Shared provider/model selection for any provider bb lists (spawn checks) and durable coordinator replacement; tier support from the provider catalog |
| `src/server/protocol.ts`, `wake-schema.ts` (leaf schema shared with the router to avoid registration import cycles), `rate-window.ts`, `register.ts` (wiring), `cli.ts`, `tools.ts`, `profiles-cli.ts`, `project-state.ts` | Coordinator tools, background per-project label reconciliation on startup/state/identity change with 30-second retry backoff, and serialized durable spawn sliding window (default 60 per hour) and a shared send/restart sliding window (`caps.sendsPerWindow`, default 120 per `windowMs`); idle observations feed the overview last result, RPC/CLI and shared state read model |
| `src/server/register.ts`, `server-context.ts`, `rpc-tasks.ts`, `rpc-project.ts`, `rpc-profiles.ts`, `project-reads.ts`, `label-reconcile.ts` | `registerServer` only wires the runtime; each module returns its slice of `WProjectsRpc` (tasks and resolution, project page, profile catalog) from a shared `ServerCtx`. `project-reads.ts` owns the coalesced project-state read and `state-versions.ts` its per-caller versioned answer (README § Versioned state), `label-reconcile.ts` the debounced coordinator-label check. `roster` is a plain read outside mutation admission (like `project`; queued, it waited seconds behind state builds right after a start); `roster({counts:false})`, the sidebar's and settings' read, skips the per-project state fan-out that only Landing needs for `agents`/`running` |
| `src/server/protocol.ts` (`authorized`, `directionTarget`), `agent-context.ts`, `tools.ts`, `skills/wprojects-direction/` | Directions retain subtree spawn/send/report/restart and read-only profiles; helpers retain only own outcome/pause, wake, remember and read-only profiles. Tool descriptions own outcome bounds, retry/pause/reminder and consultation instructions; the direction coordinates skill-pointer updates separately. Reparented helpers never acquire direction authority. Native dispatch revalidates downward work and reply provenance. Shell impersonation and direct file writes remain the documented soft host boundary; no outcome exception grants sibling/ancestor authority. Independent review and release remain separate project gates. |
