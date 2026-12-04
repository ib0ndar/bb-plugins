# Shared live lab harness

Run from the repository root, in a managed thread. Dependencies: Node with
strip-types/node:sqlite, this clone's `scripts/agent-setup.sh`, Chrome, systemd
and the normal `lab.sh` prerequisites. No host or provider contract changes.

```bash
nice -n 19 ionice -c3 node --experimental-strip-types plugins/projects/e2e/live/run.mjs /path/to/package-binding.json "$BB_THREAD_STORAGE/live-1"
```

`LiveLab.run` owns status → quiet entry → up → identity → guarded stages → down.
Entry waits at most 60 minutes for **load1 < 10 AND load5 < 10**. Each guarded
stage waits for the same condition for at most 15 minutes, sleeping between
samples. Entry and stage waits share a 60-minute total budget; a stage refuses
when its wait or the remaining total expires. Stage execution time is separate
from this wait budget. Receipts retain each admitted load/wait and cumulative
wait time. Cleanup always runs despite load. Commands run serially
with nice19/ionice3 and finite timeouts; TERM escalates to KILL for the command
process group after 10 seconds. Existing `lab.sh` remains authoritative for
slots, memory, protected ports, runtime identity and unit cleanup. A retained
own root refuses admission: inspect its receipt, then explicitly use
`scripts/lab.sh down --purge`; the harness never silently purges evidence.
One lab per invocation; there is no automatic retry. At most one separately
recorded infra retry is permitted by this slice's commission.

Cold preparation has separate `compile-fixture` (120s) and `install-fixture`
(600s) stages before the 900s product scenario. A fresh lab must download the
core-pinned build toolchain; its variable registry latency must not consume the
product-step budget or inherit the ordinary 180s CLI limit. Installation still
uses the actual endpoint-checking host CLI and waits for its completion response,
with no polling or detached job. `install-diagnostics.json` retains allowlisted
toolchain start/ready and npm HTTP timings before cleanup (no credentials or
config contents).

A scenario imports shared helpers and supplies product steps. `setupFixture`
reuses its owned real bin/repo/project safely, validates actual project custody
and writes an endpoint-checking CLI. `verifyAssets` compares served bytes with
package files; dynamic `/api/v1/plugin-app-assets/...` URLs require an explicit
installed-plugin file mapping and the same byte comparison (never a static-path
fallback). `installedAssets` binds these URLs to the real host registry and
admitted package/fixture roots. Registered bundles are verified even when loaded
by import() with no script tag. CSS verification fetches the registry raw CSS
URL; host-tailwind transformed CSS is outside this byte comparison. Manifest validity is established by the real host `plugin install`
parser, followed by compiler/entry loading; a hand-written approximation is
not schema validation.

`browser.mjs` supplies settled composer/remount, board and native-selection
waits. `revealQueueRow` opens the native queue category and uses its `aria-controls`
region for portal ownership, or the legacy native toggle. It requires the exact
row visibly rendered within the caller's single timeout budget. The continuity
observer includes only queue panels controlled by the chosen chat root and
keeps the same strict visible-frame and final exactly-one assertions; counts alone
never prove a row. An offline Chrome regression uses the retained bundle queue
button and checks portal ownership and the legacy path. `fixedTabButtonName(title)` uses the host's accessible button name
(`Show ${title.toLowerCase()} panel`); fixed-tab display titles alone do not
match those buttons. An offline accessibility regression uses the unmodified
button subtree from the retained live-5 DOM snapshot, with trace hash provenance.
`clickTrace` records CDP Network monotonic request timestamps plus a CDP
trace with the actual click EventDispatch boundary; it needs no ResourceTiming or route
interception. Callers supply the actual click action and request filter and
inspect the returned trace; ambiguous or absent click events refuse ordering.
Action errors carry `error.evidence`; pass `evidencePath` to persist the trace
before success or failure. The intake refresh scenario separately retains its
original request interception; only `clickTrace` is interception-free.

Receipts include exact argv, load, times, exit/signal, runtime identity, stage
logs and cleanup outcome. Use fresh output directories. Scenario receipts,
Chrome trace (including failure), screenshots and immutable package/served
asset hashes live beneath that output. Real provider turns are asserted zero
from the isolated DB, including on scenario failure. An explicit allowlist may
permit a synthetic fixture provider; the intake scenario allows only
`pending-proof-scripted`. No real provider is selected by fixture setup.
Standard lab bootstrap still uses `lab.sh`'s authorized parent account pool;
zero turns is not a claim of credential-free startup.

`clearParkedSeed` preserves a never-started thread's model and reasoning through
the public `thread update` command before deleting its scheduled seed. The queued
start is otherwise the sole stored execution configuration; deleting it first
leaves later intake preparation without a model. Failure to preserve settings
leaves the seed untouched.

Intake `durable()` checks the original envelope marker/hash while it exists.
After compaction it requires `transferred`, the captured request's canonical
fingerprint, accepted/native receipts and an independently committed native
queue or requested event with matching thread, submission and full input.
Sealing or failure never justifies a NULL envelope. Missing native evidence,
consumed queues and enriched input that differs from the captured input refuse
proof; terminal metadata alone cannot pass. This check does not replace the
scenario's separate mandatory held-resolver barrier. The frozen live-8 sample
includes its trace SHA256 and is tested through real offline SQLite reads.

The intake held phase shares a 7-second deadline from the resolver's actual
`.entered` timestamp, leaving margin below the host's 10-second mention timeout.
Saved, A2/B admission, disabled actions and the held refresh/no-handoff assertions
must all fit; exhaustion is an explicit fixture failure. No assertion is dropped
or moved past release to satisfy timing. B native execution/canonical checks run
after release because the resolver may hold the server-wide hook evaluation lock.
Journal tracing, capability and ownership/storage preflight run before arm.
The preflight requires one empty version-1 journal in the actual lab/identity
scope and its real exclusive Web Lock in a fresh no-opener document. Missing,
malformed, ambiguous or waiting evidence refuses before arming; it never skips
the exact entry/submission/intake join. Private host journal status is not exposed:
receipts label it `NOT_EXPOSED` and separately record public banners, raw journal
candidates and real lock-holder facts. No storage or lock implementation is patched.
The existing `finally` releases any armed resolver first, then retains both pages'
raw snapshots and passive CDP samples even on failure, before closing the pages.
Page creation and parked-thread setup share that protected scope; even an early
setup refusal writes the receipt and closes every page already created. A page
that was never created is explicitly recorded as `NOT_CREATED`.
Malformed passive updates remain diagnostic evidence instead of throwing out of
an event handler. Neither unavailable evidence nor a preflight refusal passes
journal custody.

## Proof port

`intake/` ports **only scenario 1** from `thr_2sed76h7vi`'s `7ebe584d` harness:
native held A1/A2, independent embedded B, Saved/canonical handoff, refresh and
custody observations. Source modules were copied into this slice; the original
intake files remain untouched. The immutable package is core `abdd0918`, pinned
by the supplied `package-final-2/package-binding.json`, runtime hash and source
freeze. No candidate rebuild. Scenario 2, production authentication, old-reader
compatibility, Electron and full product acceptance are outside this proof.
The retained scenario reports missing execution/hidden coverage explicitly.

Unit regressions (`npm test`, or `node --experimental-strip-types --test
plugins/projects/e2e/live/harness.test.mjs`) protect admission, idempotency,
symlink refusal, dynamic asset provenance and zero-turn failure. These were
absent before this module (RED: missing module); removing the guard or dynamic
mapping breaks the corresponding behavioural test. Existing product tests do
not exercise these preparation mechanisms.

## Validation status (2026-11-15)

Product unit/typecheck/build gates pass; twenty-six harness tests cover preparation
and state-aware durable custody assertions.
Previous live runs exposed a DOM-script assumption, cold-install budget, implicit
reasoning default and unsupported fixture flag. Cold installs now complete under
the separate budget. The fixture uses `--reasoning-level low`, checked against
the actual pinned abdd0918 CLI parser before any new live run. Live proof remains
**missing** until a successful scenario receipt. Each completed attempt proved
zero real provider turns and successful owned-lab cleanup. Evidence and current
disposition: native result `thr_ivntm4sppr`.

`observeTimelineReads` retains actual UI request start, response time, URL, packet
kind and body. A second refresh must start after unrelated PATCH completion;
a late response from an earlier request cannot pass. Full and delta are valid
reconciliation packets; the intake SDK full/delta probe remains separate.
