# Account Workers

Runs an agent on a worker host (which holds the provider login) while its file and shell tools act on a workspace on another host. Behaviour, commands and limits: [`PLUGIN_OVERVIEW.md`](PLUGIN_OVERVIEW.md). Plugin id `account-workers`, package `bb-plugin-account-workers`.

## Install

From the public plugin repository (bb 0.51.0 or newer):

```sh
bb plugin install git:github.com/werserk/bb-plugins --plugin account-workers
```

## Layout

| Part | Files |
|---|---|
| Server bundle | `server.ts` (registration, CLI, tools), `provider.ts` (bound provider and scratch spawn), `provider-id.ts`, `bindings.ts` (SQLite `bindings`, `provider_starts`), `dispatch.ts`, `release.ts`, `thread-account.ts` (Account Pooler `thread-account.v1`), `tools.ts` |
| Provider profiles | `profiles/` (`claude`, `opencode`, `codex`, `codex-canary`): what each provider's native tools turn off on the worker |
| App (UI) | `app.tsx`, `app-contract.ts`, `inputs.ts` (the workspace control of the new-thread environment, stock `experimental_environmentProviderInputs`) |
| Host bundle | `host.ts` with `ops.ts`, `scratch.ts`, `hunk.ts` (workspace file and shell operations the daemon runs on the workspace machine) |
| Both bundles | `confine.ts`, `contract.ts`, `ids.ts`, `profiles/*` |

State: one SQLite database (`bb.storage.database()`, file `data.db` in the plugin data directory); the release script saves it with the KV rows and states `upgrade gate: none declared`.

## Local gate

In this directory: `npm ci --ignore-scripts`, `npm rebuild better-sqlite3 --ignore-scripts=false`, `npm run typecheck`, `npm test`, `npm run build`. The SDK is the registry package `@get-bb/plugin-sdk` pinned in `package.json`; its testing entry needs the optional peers `hono`, `cron-parser` and `better-sqlite3`, so they are dev dependencies here.
