# Native question contracts, resolution and fixtures

Part of the architecture map: [entry and domain index](README.md#layout).

## Stock 0.51

The BB server adapter reads pending native interactions with `bb.sdk.threads.interactions.list`. `readOwnerQuestions` supplies the question and prompt views. The asking thread owns the native response.

## Historical fork SDK contract and persistent reads

The remaining sections describe the archived fork and its frozen lab fixtures.

Build declarations use the reproducible fork SDK in [`vendor/`](vendor/README.md),
including question observation/resolution v1 and subscription readiness. Host
support is negotiated through its explicit capability, independently of the
installed build dependency. SDK argument builders remain in the two adapters;
the app adapter forwards native parent-notification state into thread action targets.

`server/owner-question-observation.ts` performs a fresh owner-question read for
the two adapter ports. Coverage is explicit (complete, unsupported, incomplete,
unavailable); original card IDs, owning threads, revisions and full prompts stay
in the read result, separately from the existing presentation schema. Temporary
SDK subscriptions wait for server watch readiness. An invalidation during a read
requires one follow-up; a second leaves incomplete coverage. Dispose aborts the
read and removes subscriptions. No cache, timer service, stored snapshot or new
pending interaction is created. Duplicate routing compares observed full prompts;
question counts and navigation continue through their existing canonical readers.
Router retains its native-pending detail guard; it does not scan every child's
cards on each state read. A fresh blocking native read survives a card API
failure, while invalidation/disposal clears stale facts. Incomplete/unavailable
card coverage cannot authorize an upward question send: only that record is held
for the existing bounded delivery retry; independent records still flow. Frozen
payloads remain intact while held, without blocking unrelated batches.
Reparented consultation reads retain an unknown item with `routingCoverage`;
they do not claim it has no asks or drop healthy neighbours. Association writes
refuse unknown routing. Archive observation marks it incomplete, and the existing
per-member discovery boundary retains that thread while continuing the page.

`e2e/scripted-question-probes.ts` shares the unchanged three native-question
assertions between the full suite and `e2e/scripted-question-run.ts`, a guarded
entry for the lifecycle owner's narrow installed retest.
Both installed entries use `e2e/question-pair.ts` for the frozen core/runtime
version and actual entry hash, refusing historical fixture environments.
`e2e/scripted-provider/` is a headless lab-only public provider bridge, installed
only by the endpoint-checked e2e harness into a separate disposable project.
Every attempt uses a unique native source repo; preserving a prior fixture
cannot cause project reuse or replace/stop its existing coordinator.
Its fixed native calls exercise real question publication and outcome custody,
including an original open card beyond 200 newer history records. Host responses
advance the script; refusals fail the turn. It is absent from product bundles.
Each scripted turn opens a provider-owned ID and scopes its deltas/tool requests
to that ID; the host assembler maps it to the exact native originating turn.
Its read-only lab RPC invokes the exact production adapter ports, preserving
coverage and original card references. `e2e/question-consumer-density-run.ts`
uses the already-kept exact-pair lab, its installed scripted project and workers;
native empty-input drafts reach 1314 visible threads without starting models.
It checks a fresh duplicate against the old original beyond 200 history rows,
both reader ports, current project/digest/Tasks projections and a real answer.
Fixed read samples retain all errors and latencies; any read above two seconds
is a finding. Reverted `questionAttention` DTO/navigation is an explicit gap.

The aged plugin-upgrade fixture uses `e2e/upgrade-pending-question.ts` and the
same public scripted bridge to request a blocking provider `pint` deterministically.
Released140+84 already chooses a nonblocking `qst` for the old model prompt, so
that prompt cannot establish the provider-pending precondition. The upgrade-only
provider declaration enables native questions; the ordinary qst fixture is unchanged.
The host creates and owns the interaction; pint Needs-you and cold-reload checks
remain unchanged. No pending rows, qst replacements or production paths are written.

`e2e/upgrade-provider-restart.ts` collects after-only evidence for the released
core defect where a pending provider question becomes interrupted/error after a
daemon restart. A passing install checkpoint, the original interaction/turn,
native restart event and exact ended-turn time are required to normalize that
one activity row; unrelated errors and KV mutations still refuse. This is test
evidence, not provider recovery. The next uncovered cursor-value change remains
blocking pending the coordinator's acceptance-path decision.


## Resolution authority

`server/question-resolution-scope.ts` provides the core's managed qst policy
through `bindQuestionResolution` in `bb-adapter-server.ts`. It prepares the current
coordinator and host parent chain outside scheduler ownership, verifies fresh host
rows, then accepts synchronously under project/thread keys and the shared authority
fence. Unmanaged projects retain self only; siblings, old coordinator ownership,
cycles and unavailable ancestry refuse. The versioned host capability is required;
stored attribution, queue custody and native UI remain core-owned. Both provider
pint agent actions are unsupported in this slice.
