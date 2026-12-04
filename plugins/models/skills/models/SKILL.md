---
name: models
description: Read bb's model catalog with the Models plugin - cards, statuses, providers and packs - and resolve a card to provider, model and effort values before starting a thread.
---

# Models

Models runs in one of two modes, shown as `mode` in every result. In **mirror** mode (until WProjects adopts an import) it reads the WProjects profile catalog and refuses every edit with `mirror-mode`; edit cards through WProjects. In **authoritative** mode (after the cutover) the catalog lives in Models and the owner edits it on the Models page or with the commands below.

- `bb models list [--project <id> | --global | --all] [--json]` lists the effective cards with status. An excluded card shows its `code`, `reason` and, where one exists, a `suggestion` (for example the listed model id).
- `bb models show <card> [--project <id>] [--json]` shows one card.
- `bb models providers [--fresh] [--json]` lists provider states, permission modes and models. `--fresh` reads every provider now and may start agent processes; without it the cache answers.
- `bb models validate [--all] [--json]` reads providers fresh and exits 1 when a card is excluded or a source file is unreadable.
- `bb models packs [--json]` shows the packs; mirror mode has only `all`, after cutover the stored packs, the default pack and the scope's pack.
- `bb models import --dry-run [--keep-models <key,…>] [--take-source <key,…>] [--json]` shows what an import would take for those choices, including a re-import's kept, taken and conflicting rows and what it would break. Nothing is written.
- `bb models import --confirm <fingerprint> [--keep-models <key,…>] [--take-source <key,…>]` imports after the owner's native confirmation; every conflicting row needs one choice.
- `bb models export --json` prints the stored catalog and its audit.
- `bb models apply --file <path> [--dry-run] [--json]` replaces the whole global catalog with a file (`{defaultPack, packs, cards, projects}`, as `export --json` prints; `projects` is `"reset-all"` or as exported): `--dry-run` shows the diff and provider warnings; otherwise one native owner confirmation. Applying a previous export rolls back.
- Owner edits (authoritative mode only): `edit --card <json>`, `enable|disable|remove|default|hide|unhide|fork|revert|acknowledge|promote <card>`, `use-pack <pack>`, `pack-save --pack <json>`, `pack-remove <pack>`, `template <id> [--merge|--replace]`, `reset`, `authority --release`. Scope: `--project <id>`, `--global`, else the calling thread's project. Run in a thread, each command raises the owner's native confirmation (always for a global change, an import and a release; outside a thread those exit 2).

Never answer a Models confirmation yourself and never ask another agent to: only the owner confirms. A cancelled confirmation exits 1 and writes nothing. A refusal names its `code` (`revision-conflict`: read again and redo the change; `fork-required`: fork the card first; `in-use`: the card or pack is still referenced).

Agent tools: `models_catalog` reads the calling thread's catalog; `models_resolve` turns a card (or a raw `custom` provider/model) into execution values. Neither creates a thread. Managed WProjects threads still delegate with `wprojects_spawn`.

`source-unreadable` names the file, field and reason: fix the WProjects file, never work around it. A `models-failed` provider is retried by the 5-minute pass; `bb models validate` reads it at once.
