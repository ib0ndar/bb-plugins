# Models

## Install

From the public plugin repository (`werserk/bb-plugins` is a placeholder until the repository is named):

```sh
bb plugin install git:github.com/werserk/bb-plugins --plugin models
```

It needs bb 0.51.0 or newer. WProjects, from the same repository, uses it for model routing.

Global bb plugin `models` ("Models"): provider discovery, model cards and packs for every bb thread, from the OpenSpec
change [`model-catalog-plugin`](../../openspec/changes/model-catalog-plugin/) (slices S1–S3a). It starts in **mirror
mode**: it reads the WProjects profile catalog read-only and refuses every edit. The owner's confirmed import copies that
catalog into the plugin database; when WProjects `adopt`s it with matching hashes, Models becomes **authoritative** and
the owner edits it on the page or with the CLI. `authority --release` returns to mirror mode and keeps the data. Design
decisions D1–D8 live in that change's `design.md`; this file is the module map.

## Modules

| File                                 | Role                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.ts`                          | The only SDK import. Registers RPC `models.v1`, the agent tools, the CLI `bb models`, the provider pass and bb's provider signals.                                                                                                                                                                                                                                                                                                      |
| `rpc-contract.ts`                    | The `models.v1` contract as a value, shared by `server.ts` and the page (zod shapes only).                                                                                                                                                                                                                                                                                                                                              |
| `app.tsx`, `ui/`                     | The Models page: a settings section under Settings → Plugins, and the `confirm-change` renderer of the CLI's native confirmation. `ui/model.ts` holds the pure view logic, `ModelsPage.tsx` the shell, Needs-attention block and edit dispatch, `CardsTab.tsx` (with card actions), `ProvidersTab.tsx` (with Packs), `ImportDialog.tsx` (dry run, conflicts, confirm) and `Editor.tsx` (card, pack, template and confirmation dialogs). |
| `src/contract.ts`                    | Zod shapes of every `models.v1` method's input and result.                                                                                                                                                                                                                                                                                                                                                                              |
| `src/service.ts`                     | The core behind every surface: reads in both modes, caller and mode checks, import, adopt, release, coordinator and owner writes (each one transaction with a revision bump and an audit row), the provider pass.                                                                                                                                                                                                                       |
| `src/db.ts`, `src/store.ts`          | The plugin database (`bb.storage.database()`): append-only migrations, and the store of cards, packs, project scopes, mode, import receipt and audit.                                                                                                                                                                                                                                                                                   |
| `src/catalog-state.ts`               | The stored catalog's schema (64 cards, 16 packs) and its effective set per project: pack, hidden, forks, local rows.                                                                                                                                                                                                                                                                                                                    |
| `src/importer.ts`                    | The state derived from the WProjects files, and the three-way comparison of a re-import (D4).                                                                                                                                                                                                                                                                                                                                           |
| `src/editor.ts`, `src/templates/`    | Owner and coordinator operations on a catalog state, with named refusals, validation and the four pack templates.                                                                                                                                                                                                                                                                                                                       |
| `src/apply.ts`                       | `bb models apply`: the catalog file's schema and named refusals, the state it means (projects reset or restored) and the diff its confirmation shows; written by the editor's `replaceCatalog` op. `src/refusal.ts` holds the shared `EditRefusal`.                                                                                                                                                                                     |
| `src/mirror.ts`                      | Reads `profiles.json` and `projects/*/profile-layer.json` from the WProjects data directory, strictly, read-only; change detection by stamp, then hash.                                                                                                                                                                                                                                                                                 |
| `src/source-schema.ts`               | Version-1 schema and the effective-set rule, copied from WProjects at `01c95ba0`.                                                                                                                                                                                                                                                                                                                                                       |
| `src/provider-entry.ts`              | One provider's entry from bb's list row and its model read (copied from WProjects `catalogEntry`).                                                                                                                                                                                                                                                                                                                                      |
| `src/provider-checks.ts`             | Provider-generic model, effort, permission and tier checks (copied from WProjects; provider-level failures transient, model-level verdicts permanent).                                                                                                                                                                                                                                                                                  |
| `src/provider-cache.ts`              | Host-scoped providers once, workspace-scoped per project; per-entry writes by the newest read (no m7 race).                                                                                                                                                                                                                                                                                                                             |
| `src/catalog.ts`                     | Card statuses with codes and suggestions, and resolution (fallback consent, explicit-only, effort clamp, tier per candidate).                                                                                                                                                                                                                                                                                                           |
| `src/revision.ts`                    | The persisted revision counter (in the same database).                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/views.ts`, `tools.ts`, `cli.ts` | Bounded read views, the agent tools `models_catalog` and `models_resolve`, and the CLI (reads, import, export, owner edits, release).                                                                                                                                                                                                                                                                                                   |
| `skills/`                            | `models` (reading the catalog) and `model-routing` (picking a card from the `routing` pack; moved from the global skill in S4).                                                                                                                                                                                                                                                                                                         |

## Behaviour

- **Contract.** RPC `models.v1` (table in design D2): `effective`, `resolve`, `revision`, `importPreview`, `catalog` and
  `promotePreview` read, for any caller. `fork`, `revert`, `promoteRequest`, `applyPack`, `acknowledgeGlobalChange` and
  `adopt` accept only `plugin:wprojects`; `edit`, `importConfirm` and `releaseAuthority` only a `client` (the page). A
  missing caller is refused (`caller-refused`), and the caller check runs before the mode check (`mirror-mode`). Every
  result carries `contract`, `mode` and `revision`. Every resolve skip and every excluded card carries `transient`.
- **Modes.** Mirror until `adopt`; authoritative after it. The import, adopt and every write are one database
  transaction that bumps the revision and writes an audit row; an owner edit carries the revision it was drafted on and
  is refused `revision-conflict` when another write came first.
- **Bounded reads.** `effective` and `resolve` use the cache. A scope's first read loads only the providers its cards
  name, once; a failure stays cached until the 5-minute pass or a bb provider signal. Provider agents start only on
  `fresh: true`, `bb models validate` or `bb models providers --fresh`. Without `fresh`, `providers` holds only the
  providers read so far in this load and `providerList` says so: `source: cache` with the oldest entry's age. A fresh
  read drops providers bb no longer lists.
- **Revision.** Bumped when a source file's content changes, or when a scope's card statuses change once every provider
  its cards name is read in this load; a reload with nothing changed and a refused mutation leave it alone.
- **Projects.** A bb project with no `projects/<id>/` directory reads the global catalog with no layer, as in WProjects.
  Mirror deviations from WProjects (legacy-only projects, `legacy-inactive`, `local-conflict`, implicit scopes) are
  listed in the change's design D3.
- **No fallback.** A source file that cannot be read or parsed gives `source-unreadable` with file, field and reason
  for the scopes it affects. There is no fallback catalog, and Models never reads its own files instead.
- **Apply.** `bb models apply --file <path>` makes the global catalog exactly the file (cards and packs absent from it
  are removed; projects `"reset-all"` or restored as exported) after checks with named codes (`invalid-file`,
  `duplicate-id`, `unknown-card`, `pack-default`, `unknown-pack`, `unknown-fallback`, `unknown-reference`), then one
  native confirmation with the diff, the file's sha256 and its revision, and one `edit` transaction (audit `apply`);
  `--dry-run` and an empty diff write nothing; provider availability is only a warning.
- **Import.** `bb models import --dry-run` (or the page's Import) shows each scope's synced, forked, local and hidden
  rows, and after a first import the three-way counts and conflicts; it writes nothing. `--confirm <fingerprint>` (or
  Confirm import) writes the receipt and, on a first import or with every conflict chosen, the catalog. In mirror mode
  an import changes no read. It refuses while a source file is unreadable.

## Checks

In this directory: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, `npm run format:check`,
`npm run check:sdk`. CI: the `models` job of `.github/workflows/plugins.yml`.

`test/golden/` copies the fixtures and golden JSON that
`plugins/projects/src/server/model-catalog-golden.test.ts` computes with WProjects' own code; `test/golden.test.ts`
fails when the copies differ or the mirror's result differs from them: every card's values, the default, exclusions,
providers, and each request's candidates and refused attempts in WProjects' order. Regenerate the golden only there
(`UPDATE_MODELS_GOLDEN=1`), then copy both files here.

## Page (S2, editor S3)

Settings → Plugins → Models, read-only. Owner pick A + Needs attention: scope selector, status chips,
the mirror banner, a Needs-attention block (excluded cards, failed providers, an unreadable source, the cache line;
hidden when empty), tabs Providers / Cards / Packs, the cards table grouped Ready / Excluded / Disabled with a detail
pane, and the import preview with **Confirm import** (S3: enabled unless a source is unreadable or a conflict is unchosen). Opening the page and returning to it
read the cache; **Read fresh** and a provider's **Retry** are the only fresh provider reads, on click. The page calls
only `effective` and `importPreview` in mirror mode (plus `importConfirm` when the owner confirms an import). After
cutover it also reads `catalog`, drops the banner and edits through `edit`: card actions by scope and source, the card
and pack editors, templates on an empty catalog, promote with its diff, and Release authority (screens.md § Editor).
Provider messages are cut to 200 characters and any path in them is shortened.

Styling follows the design system (`plugins/design/DESIGN.md`): `ui/models-page.css` reads sizes, radii, type
and state fills from `var(--ds-*, <fallback>)`, with each token's desktop value as the fallback (public installs
sparse-check out this folder only, so the installed design plugin supplies the live value); colours are bb's
theme variables, and the one breakpoint is the touch-phone query.
