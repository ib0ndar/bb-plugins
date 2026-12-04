# Recovery

Cold start: read brain index/instructions, `handoff/plane-pending.md`, linked threads and project states. Paginate `plane` work-item lists by `next_cursor` until `next_page_results` is false, with no state filter: select open items locally. Reconcile before new work; no roster/email dumps.

Follow the main [skill](SKILL.md) for access, keys and Work. The existing pending file is an agent-maintained journal, not an automatic queue. Before sending a logical mutation, append a record below with `status: pending` and `result_class: intent`; after the call update that same record to confirmed, pending or held. Use intended fields from a fresh read; never record credentials. Include source-event and first-confirmed UTC times when available, plus `comment_key` for evidence paired with a transition. Preserve confirmed records. Keep legacy prose and companion closure lines as evidence; read/reconcile them before adding a normalized record, never silently drop or replay them.

```yaml
key: <stable source event key>
work_item_id: <item UUID, or creation external_id if not created>
external_id: <stable key of this write>
kind: work_item.update
intended_fields: {state: <project state UUID>}
writer: <bb thread id in the [bb <thread>] marker>
result_class: intent # then not_sent / rejected / unknown_result / confirmed
safe_error_code: null
evidence: <thread/outcome/commit link>
observed_at: <UTC time>
status: pending # pending / held / confirmed
confirmed_at: null
```

Outage: say "Plane unavailable", continue assigned work and retain the journal. `not_sent` keeps the key; re-read before resending. `rejected` needs diagnosis/resolution before authorized retry. Identity/auth failure stops writes. `unknown_result`, `reconciliation_required`, unconfirmed or conflicting receipt means held: read back before any dependent write. Creates match external_source/external_id and marker across all pages; updates compare intended fields; matching effects settle the record without another update. All agents write as one bot, so a match does not identify the writing thread. Otherwise ask the owner once natively with evidence/recommended recovery and stop dependent writes. Update recovery writes still need authorization, resolved in-flight requests, a fresh read and new key. Never reload or change a create key to evade uncertainty.

Worked recovery cases:
- Duplicate outcome: same event/update/comment keys; confirmed record + matching remote state/comment settles it without mutation.
- Lost update response then restart: read the persisted intent and item; matching fields → confirmed without another update. Missing/conflicting result → held and existing escalation.
- State verified, comment rejected: state record stays confirmed; only comment key remains pending. Re-read the item and its comments by external_id before retrying that comment alone.
- Legacy outage prose with a later closure line: preserve both, verify referenced remote effect, then record confirmed or held explicitly.

