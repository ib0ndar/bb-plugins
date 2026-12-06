# Workflow paths, acceptance and lab checks

## Commands

Run inside `plugins/projects/`.

```bash
npm install
```

`npm install` runs at user level only. npm 12 blocks install scripts unless approved; `package.json`
`allowScripts` approves `better-sqlite3` and `esbuild`. If `better-sqlite3` reports a missing
binding, run `npm rebuild better-sqlite3`.

```bash
npm run typecheck   # tsc --noEmit, the churn alarm for SDK changes
npm run build       # bb plugin build: dist/ bundles for server and app
npm test            # vitest, src/**/*.test.ts(x)
npm run e2e         # e2e/run.ts, lab only (skeleton in B0)
```

For a live install, create an isolated 0.48 lab and a source tree under its data directory, then use the endpoint-checking wrapper created by `scripts/lab-fixture.sh`. See [`scripts/bb-048-lab.md`](../../scripts/bb-048-lab.md). Never use the legacy `bbl` wrapper.

## Controller checks and archive

`scripts/screenshot-pack.sh <commit> [output-directory]` uses a verified isolated lab and endpoint-checking CLI, installing the committed tree from its data directory. Screenshot-pack and `accept.sh --e2e` need a fresh lab with no `tree`; after `--keep` or a failed run, use `lab.sh down --purge` first. It is not a substitute for full acceptance.

From the repository root, `scripts/accept.sh <branch-or-commit> [change-name]` checks
a commit exported with git archive into a temporary directory, then checks the commit against `main`
with gitleaks and merge-tree. It reports each result and the unit test count. Add
`--e2e` to create a fresh isolated per-thread lab, prepare its fixture and run core e2e; `--full` enables the restart gate and `--keep` retains the lab. Shared selection is refused.
Per-thread labs (`scripts/lab.sh`, change `lab-per-thread`): `BB_THREAD_ID=thr_x scripts/lab.sh up` starts the calling
thread's own bb instance under `systemd-run --user` (data in `~/.bb-labs/thr_x/`, `MemoryMax=6G`, `TasksMax=1536`, `Slice=app-bbchecks.slice`, `CPUWeight=1`, `Nice=19`, idle IO (no CPU cap),
server bound to loopback, ports from 38920–38999) and prints `BB_SERVER_URL`, `BB_HOST_DAEMON_PORT` and data-path lines;
`status`, `restart`, `down [--purge]` and `env` work on the same unit. At most three labs: two builder slots and one
reserved for the controller (`--controller`); admission also needs 10 GiB available memory and disk. The unit uses
`ProtectSystem=strict`, a read-only home, private read-only temporary mounts and a writable `data/` only; namespace
creation is restricted. npm cache, temporary files and Codex state live in `data/`; Codex auth and configuration are
read through links to the existing home files, not copied. Plugin build sources and fixture repositories that need writes
must be inside `data/`. `up`, `env` and `restart` refuse older or altered units without these properties; `down` remains available for cleanup. Home remains readable; Unix sockets, networking, kernel and device interfaces are outside the
filesystem guarantee. Systemd properties require user mount namespace support. The thread id is a caller assertion, so
the guard protects cooperating threads from mistakes, not from a same-user adversary.
New per-thread labs read `~/.config/wprojects/lab-pool-parent.env` through systemd's `EnvironmentFile`
only when it is a non-symlink regular file owned by the user with mode `0600`; unsafe metadata or a
missing file blocks startup. It supplies the native Account Pooler parent URL and token; a fresh lab
uses the builtin pool in parent proxy mode. `ANTHROPIC_API_KEY` is excluded from the unit environment;
`lab-anthropic.env` is retained for rollback but is no longer loaded. Existing units must be stopped
and recreated to pick up these properties. Parent credentials never enter command arguments or git.
The metadata check is not a boundary against a concurrent change by the same user between the check
and systemd opening the file. Daily retains its own account selection, including API fallback.
The e2e and `accept.sh --e2e` use only explicit isolated lab identities.

`--e2e --full` runs the full suite, including the lab service restart, and requires
controller/owner restart authority. A lab install runs in place, so its temporary source
is retained and its path printed, even if installation fails. Retire that directory only
after the lab has been reinstalled from another source. Neither mode merges or installs
into daily bb.

`scripts/archive-change.sh <name>` requires a clean working tree at local `main` and
completed tasks, rehearses the
archive, strict validation and full unit suite on a clean temporary copy, then applies
the archive locally for review. It never commits. Run it only after the change is merged.

### P0 concurrency acceptance harness (H0)

`server/tool-concurrency-send-finalize.test.ts` adds the S2b2 adversarial schedule
using the same registered-tool driver, virtual clock and shared config. Its
unmasked zero response-gap assertion fails on released main before S2b2 while
the group still owns/drains its queued finalizer. The separate fake-SDK tests
retain coverage of the actual registerTool cancellation/error result boundary.

`src/server/tool-concurrency.test.ts` reuses the S2a real Protocol/Router/scheduler
fixture with virtual time, frozen arrivals and measured host-stage latency anchors.
`src/server/tool-concurrency/config.ts` owns thresholds and slice promotions;
`H0_STRICT=1 npx vitest run src/server/tool-concurrency.test.ts` (from this directory)
exposes the RED acceptance criteria as ordinary failures. Default expected-failure
mode preserves the baseline visibly. Three receipts and limitations live in
[`tool-concurrency-harness`](../../openspec/changes/tool-concurrency-harness/baseline.md).
Only the protocol and deadline path is real; adapter preparation and reads are fake
ports. Since R3 the fixture uses the real `ThreadIndex` over its rows: index-served
ports cost nothing after the warm build, spawn preparation prices environment and
providers one `read` each, and send/spawn price one parallel `read` per captured authority row before commit
([R3 model](../../openspec/changes/tool-concurrency-harness/r3-thread-index.md)).
Since A1r the pricing is honest (`simulate({pricing})`, default `new`): inside a listing pass
children and idle signals share one `pages` listing, a row pass costs one `read` for its named
rows, queue reads one `read` per 8 ids, `readThreadPlans` one `read`, the Tasks board reads the
indexed graph and `completedTurn` one `read`. The receipt also carries report and sweep under
the old pricing (`oldPricing`). `A1r` asserts report; `A1reads` asserts resolve and sweep under honest pricing.
The harness updates recipient row clocks on sends/spawns and completion; its
lab-derived transition helper moves timestamps on start/complete/interrupt/dequeue,
while enqueue/cancel preserve them. Config and arrivals stay frozen.

The test-only `tool-concurrency/virtual-runtime.ts` exports a shared virtual clock,
keyed latency tape, deferred requests and SDK overlap counters. The clock fakes
`setImmediate` too, so an event-loop turn (`turnEventLoop`) costs no virtual time
(2026-12-05). Daily-scale runs give the fake adapter the production `SettledReads`,
with KV writes and deletes routed through it. Real adapter tests
inject bound read/prepare ports with `simulate({adapterExtension})` after fake-port
wrapping. `registered-tools.ts` shares the real registerTools/deadline driver for
separate slice scenarios. `replay.mjs` runs a committed support snapshot against
before/after runtime refs with three receipts each; the [design](../../openspec/changes/tool-concurrency-harness/design.md#applied-shared-seam)
records invocation and the distinction from the original one-hour S2b receipts.

The H0 receipt's `hostCallsInCommit` counts every non-KV port call made inside a
scheduler commit by label and port; the harness passes each call through the
shared `assertHostIo` gate. R2 replaced the S2b/S2c/S2d holder attribution with
that structural rule: A3 asserts zero refusals and no host call outside pinned
debt; `RED R4` stays red until journal recovery is migrated. Historical
evidence: [S2b](../../openspec/changes/tool-concurrency-harness/s2b-promotion.md).

### Release and lab pressure admission

`scripts/release-daily.sh` refuses before release work and again after taking the
release lock when the one-minute host load exceeds the online CPU count.
`scripts/lab-lease.sh` admits one `gate` lease across builders and controllers
per shared lab root, through command cleanup (and inherited locks on orphans).
Standalone labs keep their existing capacity; `accept.sh --e2e` uses this lease.
This limits pressure; it does not repair core send or reload lifecycle waits.

| Workflow path | Responsibility / rationale |
|---|---|
| `src/server/verified-close.ts`, `verified-close-proof.ts`, `resolution.ts` | Current coordinator completion through `wprojects_resolve`: bounded result/work binding and subject-bound class-gate/release receipts, an optional `review` (owner 2026-11-18: no independent verifier is required; a supplied review must still name an independent managed verifier of this coordinator) and fresh subtree checks before each descendants-first write. Receipt assessment/classification remain coordinator and review responsibilities, not plugin attestation. An additive `resolution-audit:<projectId>:<operationId>` intent precedes effects; partial and pending-finalization results preserve member receipts for retry. `verifiedCloseId` plus matching audit/closedAt is the canonical verified reason; existing `closeReason:quiet` is only the old-reader archive-retention guard. Reopen/non-plugin resolve clears active bindings; history remains, and archive expansion stays with P4. Direct/aggregate thread reads share `threadFacts` in the SDK adapter, including createdAt/latestAttentionAt for eligibility and revision guards. Owner-input hooks synchronously invalidate in-flight closes; this is not a host-wide CAS. |
| `src/server/deviations.ts`, `VerifiedClose.recentVerifiedClose`/`noteRecentReopen`, `wprojects_resolve` `reason` and the retired waiver proof (`verified-close-proof.ts`), `BrainStore.saveInstructions` stamp | Coordinator reopen window and recorded deviations (`openspec/changes/coordinator-reopen-waiver/`, owner 2026-11-11, WP2 step 3 slice B). **Ordinary close:** the current coordinator can close without proof or an owner turn through the existing resolution service; only existing `resolvedBy:tool` metadata is written, with no new audit/schema. Behaviour and completion reporting: [Close and reopen](skills/wprojects-coordinator/SKILL.md#close-and-reopen). **Reopen:** `wprojects_resolve resolved:false` with a non-empty `reason` succeeds without an owner turn only for a direction of this coordinator whose verified close (`activeVerifiedClose`: audit present, `closedAt` matches) is at most `REOPEN_WINDOW_MS` (7 days) old; decided inside the write lock from fresh metadata, the pre-lock gate only lets a reasoned reopen through. The reopen is written to the close audit first (`reopened: {at, by: coordinator-recent, callerId, reason}`) and withdrawn if the reopen fails, so an autonomous reopen is distinguishable from an owner-instructed one; older or never-verified work stays owner-turn only for reopening. **Waiver (retired 2026-11-18):** the proof no longer needs `review` or `waiver`; gates and the exact subject stay mandatory. `waiver` stays in the proof/audit schema only so audits written earlier still parse, and `close()` refuses a new one. The audit stores `verifier` only when a review was supplied. `deviations.ts` and the `deviations-stamp:<projectId>` stamp written by Brain saves are no longer read by close (follow-up: remove if nothing else needs them). Tests: `deviations.test.ts`, `verified-close.test.ts`, `protocol.test.ts` |
| `src/server/safe-archive.ts`, `safe-archive-facts.ts`, `safe-archive-source.ts`, `safe-archive-capability.ts`, `e2e/p4-fixture.ts`, `e2e/p4-archive-{observations,upgrade}.ts` | P4 bounded explicit `wprojects_sweep` observations reuse canonical work/outcome/queue readers and verified-close audit bindings. Each facts call owns fresh delivery/queue reads; adapter observation scopes exit inherited listing passes and isolate replay promises without persisting journals. `Outcomes.withDiagnostics` and delivery snapshots expose typed read-only integrity diagnostics for referenced markers, bodies, pointers, receipts, replies, batches, once states and incomplete parent paths; source observations retain incomplete reads. Archive consultation diagnostics verify a changed reply parent through the existing `OutcomeDelivery.route` using an invocation-local read-only verifier; original-parent replies need no route read, and missing/failed verification stays incomplete. Ordinary delivery repair remains separate. The real native diagnostic v1 is read in the adapter and remains execution-held; unavailable/unknown responses never fall back. Native closure, environment users, source exclusion, review custody and recovery are explicitly incomplete; every observed member stays retained. No approval or operation record is written. The strict read-only Git helper is exercised only by disposable fixtures until host execution can be attested. Controller fixtures refuse protected endpoints; only the three opt-in P4 members run native warmup with the parked fixture’s declared model and environment readback before resolution/audit/queue bytes freeze; removing the deferred start queue leaves no stored execution model. Scoped lifecycle/upgrade/rollback expectations preserve queue/audit/reopen custody; source/runtime admission remains incomplete. [Read contract and recovery boundary](../../docs/p4-safe-archive.md). |
| `src/server/archive-close.ts`, `startArchiveClose` (next to `createLifecycleOps` in `src/bb-adapter-server.ts`) | Archive close path ([`disk-retention`](../../openspec/changes/disk-retention/proposal.md) slice 3). Only a WProjects task of an enabled project counts (`isArchiveCloseTask`: `projectChild`, a coordinator id not its own, a parent, never `coordinator`); coordinators, plain chats and other projects' threads are never recorded or written to. `thread.archived` records the task's managed-worktree repository and storage root in KV `archive-close:<environmentId>:<threadId>`; `experimental_environment.removed` (the provider finished teardown, after its retire grace) then applies the artifact-retention rules to that repository and every checkout under the thread storage, if the thread is still an archived task: merged work (ancestor, or patch-equivalent with no merge commit in the range) is removed with its branch; unique work is tagged `refs/tags/preserve/<thread>` (lightweight, the one form `safe-archive-source.ts` `preserveRefOf` defines) and its branch is kept so an unarchive restores it (owner tag-keep); dirty, provider-managed, multi-thread and tag-taken entries are kept and listed in `archiveBlockedReason`. A branch is the thread's only by its id. A stale worktree record (directory gone, HEAD possibly detached) is judged and tagged like a live one, then only that record is removed; the repository-wide `git worktree prune` is never run. A failed thread or environment read, or a disabled project, defers the record (retry with backoff, 1 to 30 min; dropped after 7 days) and never sweeps. Unarchive and delete drop the record; startup reconciles records left by a restart. An archive the plugin did not see (not running) is left to the R2 backlog sweep (`ops/worktree-retention`); repositories are only the managed worktree's and those found under thread storage. Installed check: `e2e/archive-close.mjs` (`scripts/accept.sh <sha> disk-retention --e2e`) archives one merged and one unmerged project-child task and one plain thread and waits out the provider's retire grace. |
| `src/components/ui/button.tsx`, `motion.ts`, `src/lib/utils.ts` | Vendored BB 0.48.1 registry Button and support: cva/Slot/ref semantics, plugin role/sizing/focus adaptations. Action buttons consume variants; list rows and SDK controls retain their owners. |
| `src/app/phone.ts`, `src/app/phone.test.ts` | The design system (2026-12-06): every app size, gap, radius, type size and hover/selected tint is `var(--ds-*, <desktop value>)`, read at run time from the installed design plugin (`plugins/design/tokens.css`, rules in `DESIGN.md`). A public plugin is git-installed from its own directory only, so it never imports ../design; without the design plugin it renders the desktop grid. The one phone switch, `(max-width: 767.98px) and (pointer: coarse)`, scales sizes only. Layout for a narrow window (header project switcher, stacked panes, bottom sheets, ShellDialog `compact`) follows bb's own drawer (`DRAWER_SELECTOR`, the sidebar panel bb renders below its mobile width with any pointer) through `:where(:root:has(...))`, so a narrow desktop window gets it too. phone.ts holds both. phone.test.ts fails on any other width query or drawer selector, a private grid or tint variable, a design import, or a fallback that differs from the tokens' desktop value. |
| `themes/tokens.css`, `themes/plugin-tokens.css`, `themes/build.mjs`, `themes/fonts/` | Plugin-shipped WProjects light/dark theme and Rubik alternative, registered in package.json. Edit tokens.css or plugin-tokens.css, regenerate with node themes/build.mjs; plugin-only scrim/shadow roles also bundle with shell.css so other active themes retain them; embedded OFL fonts work in host-injected CSS without network requests. Core supplies Inter. |
| `../../openspec/specs/`, `../../openspec/changes/` | Merged behaviour and proposed deltas stay separate until archive after merge |
| `../../spec/closed-changes/`, `../../docs/changes-reconciliation.md` | Owner-authorized supersession records preserve original artifacts and acceptance gaps; the reconciliation ledger names active successor obligations. Closed intent never syncs into merged specs |
| `../../spec/flows/` | Source-pinned routing trace cards and gap registry; SP-1 reconciliation separates merged baseline from unbuilt repairs and preserves archived acceptance obligations |
| `../../openspec/config.yaml` | WProjects-specific artifact constraints; root AGENTS.md owns the workflow |
| `../../scripts/agent-setup.sh`, `../../.codegraph/` | Pinned local tooling/dependencies and ignored machine-local code index |
| `../../scripts/lab-aged-fixture.sh`, `e2e/aged-fixture.ts`, `e2e/upgrade-lab.ts`, `e2e/upgrade-observations.ts`, `e2e/upgrade-report.ts`, `e2e/upgrade-health.ts`, `e2e/upgrade-sidebar.ts`, `e2e/upgrade.ts` | Synthetic previous-release data, lifecycle custody and before / required after-install / after-cold-reload browser and RPC receipts, with phase-restricted known-host-note evidence for restart-ended pending turns. `e2e/upgrade-service-cursor.ts` admits only unchanged serialized service cursors with a phase-bound timestamp rewrite, authenticated lab thread/project, and a complete same-transaction native selected-event anchor; missing evidence and seq/request progression remain failures. This corrects only the empty-page rewrite reproduced on unchanged 9c → 9c, not the original progressing cursor or full upgrade acceptance. Health reads scoped rotating logs and crash files with a required phase-local WProjects load marker. Sidebar traversal freezes unique fixture labels, waits for native navigation to settle and asserts URL thread ids. Report capture uses native history navigation and settles action focus before trusted mouse activation of lazy message controls and retains timing/geometry diagnostics; `accept.sh --upgrade-from <commit> --lab per-thread` installs previous then candidate in the same disposable lab; the invoking committed HEAD supplies an independent harness so historical candidates can be tested. The previous-build baseline may absorb only exact accepted/closed-result pending-marker repair with matching custody and unchanged body; candidate KV comparisons stay strict. Native transcript checks count visible windows because core 0.50 retains hidden panes. Lab systemctl failures preserve timeout/property diagnostics through runner identity checks. `scripts/accept.test.sh` verifies signal cleanup with fake services |
| `../../docs/bb-fork/`, `../../ops/bb-fork/` | bb fork: architecture SSOT, boundaries, release policy and patch ledger in [docs/bb-fork/README.md](../../docs/bb-fork/README.md); the stock 0.48.1 daily upgrade runbook; host ops scripts ([ops/bb-fork/README.md](../../ops/bb-fork/README.md)): `build-candidate`, `compare-stock`, `release`/`rollback` (runtime prefix) and `release --desktop` (Desktop AppImage: files and the Desktop process only, `core-desktop-release`); weekly sync and the perf bench are later changes. Core code lives in `werserk/bb` (`~/src/bb-core`); WProjects uses fork capabilities only by runtime detection in the adapters |
| `../../scripts/codex-voice-transport.mjs`, `../../spec/diagnostics/codex-voice-transport/README.md` | Read-only installed provider hash check after bb updates; exact candidate preparation in private temp storage from a table of known bb versions (0.48.0, 0.48.1). No install/reload command; owner approval remains separate. On a fork build whose `bb-fork-build.json` lists `codex-voice-transport` (`core-voice-transport`, built into `provider-codex` in `werserk/bb`) the check reports `fork-native` and the table is not consulted. Recovery archive is provenance, not the maintenance entrypoint |
| `../../scripts/release-daily.sh`, `../../scripts/release-daily.test.sh`, `../../scripts/release-plugins.test.sh`, `../../scripts/release-manifest.py`, `../../scripts/release-manifest.test.sh`, `../../scripts/release-plugins.json`, `../../scripts/plugin-registry.py`, `../../scripts/plugin-registry.test.sh` | Locked scripted release of any plugin of the registry (`--plugin <id>`, default WProjects; one lock on the lab checkout, one release checkout, state and reload per plugin, `--adopt` creates the checkout; `accept.sh --plugin` runs the same gates): preflight refuses a dirty release checkout, gates in state-root scratch, gated fast-forward, private pre-release copy of the plugin's KV rows (and, for WProjects, the brains) read-only, then the exact-bytes swap: the gated `node_modules/` and `dist/` move into the release checkout under a durable plan (`deploys/txn`) and are verified against the gate manifest and the ported host mtime predicate before reload; offline restore, `--recover` and `--rollback` to recorded snapshots, retention of 3. `release-manifest.py` (stdlib) owns manifest, verify, `fresh` and the transaction. The registry names each plugin's directory, gates and data and is checked against `plugins/*/package.json`. [Exact-bytes release](../../scripts/daily-release.md#exact-bytes-release); data restore: [daily-release.md](../../scripts/daily-release.md#pre-release-data-backup-and-restore-manual-chain). Sandbox harnesses never target daily. |
| `../../scripts/daily-release.sh`, `../../scripts/daily-release/` | Independent CLI release store, explicit target binding, owner TTY approval for daily, controller acceptance plus exact-pair upgrade gate, retained baseline and offline rollback. Runtime server hash remains unproven; required readback plus smoke verifies the transaction, and accepted rollback closes after readback. Usage: [daily-release.md](../../scripts/daily-release.md). Tests run in the existing unit gate |
| `../../scripts/accept.sh`, `../../scripts/archive-change.sh`, `../../scripts/screenshot-pack.sh` | Standard pre-handoff: `scripts/accept.sh HEAD` (committed candidate, strict OpenSpec included). Stale fixtures refuse before admission/builds; dependency failure stops cascading checks; all phase logs survive scratch cleanup. Isolated checks (`--runtime`, `--expect-runtime-sha`, runtime identity in the receipt), archive rehearsal, scripted isolated-lab screenshot pack |
| `e2e/explicit-thread-resolution.mjs`, `e2e/close-sweep-live.mjs`, P4 scenario in `e2e/run.ts` | The dedicated explicit-resolution gate proves an installed timer leaves quiet tasks open and preserves historical closes; its optional post-release capture checks real plan projection and native owner Resolve. The older standalone harness retains historical-close custody, plugin metadata and UI activity clocks, typed hidden counts-only request and rendered transcript, and owner-message reopen. The mandatory core scenario and standalone check require a fresh completed timer/daily pass, then retain both aged owner-resolved and plugin-closed tasks. Existing synthetic audit/native queue fixtures and exact metadata/custody snapshots cover retention; explicit discovery is a read-only serial barrier and cannot recreate fixture replay journals. Synthetic time compression changes only disposable lab schedule/fixture clocks. |
| `e2e/threads-owner-native.mjs` | Verified isolated-lab native descendant/RPC reproduction and optional fixed-result assertions at both dark viewports; no synthetic interception. Complements the state-capture harness without inferring provider access from server reads |
| `e2e/entity-appearance-{capture,native,lifecycle,restart,cache-live}.mjs` | Verified installed-lab identity controls, real PNG upload/CSP/transparency, same-server reads, desktop/phone captures, native menu (including a closed mobile sidebar), archive/fork and restart receipts. Capture labels synthetic fallback/read-error/editor-title cases; no upgrade acceptance substitution |
| `e2e/chat-accent-capture.mjs` | Installed isolated-lab appearance writes, two-client invalidation, independent compact accents, reset/conflict/neutral and desktop/mobile dark/light captures. The pre-implementation header-slot experiment is retained in thread evidence; it is not a production harness. |
| `e2e/tab-favicon.mjs` | Verified isolated-lab favicon decode, native chat appearance/reset event and project default/navigation restoration; desktop/mobile light/dark captures and actual Chromium tab chrome on a private Xvfb display |
| `e2e/ui-view-settings-capture.mjs` | Isolated dark desktop before/after view fixtures, native settings writes and live-change readback. Synthetic read fixtures are visual evidence, not provider acceptance. |
| `e2e/task-status-capture.mjs` | Endpoint- and fixture-verified installed lab UI captures of 17 task-panel states at both viewports/themes, with synthetic HTTP read responses for deterministic statuses/failures. Native pane resizing and the actual app/adapter render the captures; side-by-side mockup comparison and overflow metrics are retained. This is visual/interaction evidence, not end-to-end routing proof |
| `e2e/retirement-capture.mjs`, `verified-close-live.ts`, `retirement-history.ts` | Acceptance retirement: six key dark before/after desktop/phone, partial-error and empty captures against installed previous/candidate bundles (synthetic reads; UI evidence only). Two bounded live scenarios exercise real provider result/subtree refusal, current proof, audited close/reopen, actual previous-build rollback, aged archive retention with an owner-resolved control, old-reader sweep/1 parsing, preserved historical native queue identities and single consumption, and old reopen → new quiet close. `WPROJECTS_ACCEPTANCE_RETIREMENT=1` adds audit/binding/queued-return/wake fixtures to the exact-pair upgrade gate; strict KV and metadata comparisons remain unchanged. Retired Accept/Return and Resolve-all executable harnesses remain in git history. |
| `e2e/long-history-fixture.ts`, `e2e/switch-probe.mjs`, `e2e/native-switch-probe.mjs` | Verified isolated-lab synthetic native-event history and generation-scoped rAF timing probes; separate target-header, transcript and accent measurements. |
| `e2e/journal-pressure.ts` | Verified retained-lab pressure probe: 1,000 synthetic idle managed children (950 resolved), 100,000 synthetic journal events, no copied histories/provider sessions. Existing cutover markers prevent synthetic ended work from starting reminders. Identical fixtures can be reused for baseline/candidate comparison. Streamed native coordinator output exercises two real profile calls. Opt-in `WPROJECTS_PRESSURE_DIGEST=1` uses a separate 300-helper tree (699 resolved), one already-due synthetic typed record and a live probe child while the coordinator is idle; it requires an accepted digest receipt as well as successful bounded native calls. The probe retains JSON evidence. Purge the lab afterward. |
| `../../scripts/lab.sh`, `../../scripts/lab-lease.sh`, `../../scripts/lab-parity.mjs`, `../../scripts/lab-runtime.sh`, `../../scripts/lab-parent-pool.mjs`, `../../scripts/lab.test.sh`, `../../scripts/lab-fixture.sh` | Per-thread isolated bb 0.48 lifecycle (runtime follows daily’s `bb-app/current` release pointer, explicit overrides permit stock/candidates, and missing defaults fail closed; identity in `lab-runtime.sh`: `up` records entry, version and SHA-256, `env`/`restart` refuse when the running process is another `bb-app.js`), admission and endpoint-verified fixtures. A read-only home and one writable data directory contain native Claude/Codex session state; empty lab-owned `CLAUDE_CONFIG_DIR` makes Claude stop/resume persist without inheriting user config or credentials. Older units require down/up. Parent-pool authentication is verified read-only before start/restart. Daily and legacy are refused. Limits, fixture execution and configuration are owned by [bb-048-lab.md](../../scripts/bb-048-lab.md). |
| `../../.claude/commands/opsx/`, `../../.claude/skills/openspec-*` | OpenSpec-generated Claude workflow entry points; regenerate with the CLI |


