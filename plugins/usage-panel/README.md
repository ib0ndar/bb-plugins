# Usage panel

Provider usage rings for the bb sidebar footer, as a **standalone plugin**
(`usage-panel`) instead of a core patch.

It exists because the owner's rule is: bb changes go through a plugin, and the
core is touched only when a plugin cannot do the job. The rings started life as
bb's builtin `provider-usage` plugin; this repository carries that UI and its
aggregation outside the app.

## What it uses from bb

Nothing private. Both surfaces and both data paths are public plugin API:

| Need | API |
| --- | --- |
| Footer card | `app.experimental_sidebarFooter.register({ kind: "disclosure" })` |
| Settings page | `app.slots.settingsSection({ id: "usage" })` |
| Source discovery | `bb.sdk.plugins.experimental_discoverRpc({ method })` |
| Source calls | `bb.sdk.plugins.callRpc(...)` on `provider-usage.v1.listResources` / `provider-usage.v1.getResource` |
| Machines | `bb.sdk.hosts.list()` |
| Icons | `experimental_Icon`, `experimental_ProviderIcon` from `@get-bb/plugin-sdk/app` |

The `provider-usage.v1.*` methods are a cross-plugin contract: every usage
source plugin (`account-pool`, `account-pool-prewarm`, `provider-acp`,
`provider-claude-code`, `provider-codex`, `antigravity-plus`) publishes them,
and this panel only consumes. Sources do not depend on this plugin, and this
plugin does not depend on the builtin aggregator.

## Differences from the builtin plugin it came from

- The upstream `DropdownMenu` source picker is a native `<select>`; a plugin
  cannot import bb's shared UI components (`@/components/ui/*`).
- The host `ScrollArea` is replaced by a local scroll viewport.
- `Icon` comes from the plugin SDK instead of the shared UI icon set.

Behavior, wording, thresholds, staleness rules and the aggregation logic are the
upstream code as of bb 0.50.1. Upstream licence: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Install

```bash
bb plugin install git:github.com/werserk/bb-plugins --plugin usage-panel
```

The builtin plugin must be off, or the sidebar shows two Usage cards:

```bash
bb plugin disable bb--provider-usage
```

## Syncing with upstream

The builtin keeps evolving in bb's `plugins/provider-usage`. Nothing arrives
here automatically. From a bb source checkout at `$BB_SRC`:

```bash
rsync -a --exclude node_modules --exclude dist --exclude package.json \
  --exclude '*.test.*' "$BB_SRC/plugins/provider-usage/" ./
```

then re-apply the three import swaps above (`@/components/ui/...` → local
modules, `@/lib/utils` → `./lib/utils`, `Icon` → SDK) and run
`npm run typecheck && npm test && npm run build`.

---

The sections below are the upstream behavior notes for the card grid.

# Provider usage

Shows usage from enabled usage-source plugins in the sidebar footer's **Usage**
popover: a grid of compact cards, one per account across every machine and
shared source (such as Account Pooler), ordered by provider and then by
account. The grid adapts to the panel width (container queries): one card per
row when very narrow, two by default, three from 460 px and four from 620 px.
A card shows the provider icon, the account name (the email's local part) and
its plan (hidden when the name already contains it); at narrow widths the plan chip wraps under the name instead of truncating it. Its main ring shows the
weekly window, or the most used all-models window when there is no weekly one,
as percent used. Up to two mini rings stand beside it, stacked to its height,
in the order 5h, 1d, 7d, 1mo (OpenCode Go shows its monthly window as 1mo);
clicking a mini ring swaps it with the main ring, and keyboard focus stays on
that slot. On the main ring stroke a short even-pace tick marks how much of
the window has elapsed (five-hour, daily and weekly windows, including custom
windows whose label names one of these lengths; none for unknown lengths, a
missing reset or a full window); it is light blue, and red when usage is ahead
of pace. Rings are neutral below 90 %, yellow from 90 % and red when full. A
card is full when any of its rings is full and is then tinted red. The bottom
line shows the main ring's window and the time to its reset (`7d · 5d`). A
legend names the even-pace tick.

Providers that report only dollar budgets get a budget tile: the ring is the
budget used, the centre shows the dollars spent, and the bottom line shows the
limit, plus today's spend when a separate daily cost window exists. A weekly, monthly or
custom budget with a future reset and no separate daily cost window shows
`$X left · Mon D` instead of the limit (the date is in the viewer's time zone). Unavailable accounts show a dashed ring with `!` and a
short action chip: **Sign in** for a signed-out or expired account, the HTTP
code and **Fix** when the message names an HTTP status, **Key · Fix** for a
shared key source without an account identity (never Sign in), else **Fix**.
An account with no first reading shows a dashed `–` ring and "no reading yet";
an observed account that reports no limits says so. Cards have no hover
tooltips; each card's accessible label carries every window's percent or
dollars and reset, the error and any failure or staleness.

Account states: ready, full (an all-models window at 100 % whose reset has
not passed), new (no first reading: a source reports `ok` with no windows and a
null `observedAt`) and unavailable (signed out of a shared account, expired, or
a failed collection). Disabled pool accounts are not published by Account
Pooler and never appear. Host entries that are signed out or not installed are
hidden; expired and failing host entries are shown as errors. A source whose
resource list fails shows a compact error line, even when other sources work.
Failed refreshes keep the last measurements with a retry notice, and
unavailable usage is never shown as 0 %. Readings older than 15 minutes (three
missed five-minute pool refreshes) are stale: both ring percentages get a `~`
and the header shows their age.

Settings → Installed plugins → Provider usage contains the usage page, using its
full-size provider groups with email-labeled accounts and fetching only resources
in the selected pool or machine. Both surfaces share the plugin’s aggregation and
cache. Neither display is required for source plugins to publish their usage.

Use `bb plugin rpc list --method provider-usage.v1.listResources --json` to find sources
and `bb plugin rpc inspect <plugin-id> provider-usage.v1.listResources --json`
to inspect their published contracts. RPC calls accept JSON through
`--input-file`. See the Plugin Guide for the contract API.

`bb settings usage --json` and `bb.sdk.system.usageLimits()` remain the
host-local provider-maintenance view; they do not aggregate shared pool accounts.

Codex, Claude Code, and ACP provider plugins explicitly implement the usage contract
for their own providers. Account Pooler implements it for shared accounts. The
contract is owned here and copied into each source; no additional adapter plugin,
provider-kit helper, or core runtime convention is required. Other providers must
explicitly implement the contract to appear in these displays.

OpenCode's host-local source reports OpenCode Go subscription limits when a Go
Console account or API key is configured on the selected machine. Its five-hour, weekly, and monthly
windows come from Go's usage API. Other providers used through OpenCode and Zen
pay-as-you-go spending are not included.

Known provider-issued account identities are deduplicated within a provider
(the popover merges across machines and sources; the settings page within the
selected location), keeping the fresher reading. Unknown identities are never
merged by email. Structured plan and quota
window metadata give both displays consistent labels.

Provider Usage is enabled by default for newly registered installations. Existing
explicit enable/disable choices are preserved. Right-click the footer shortcut and
choose **Hide** to move it into **More**. Settings → Appearance → Sidebar footer
controls order and visibility for every footer action. The usage settings page
remains available. These preferences belong to BB, not the plugin.
