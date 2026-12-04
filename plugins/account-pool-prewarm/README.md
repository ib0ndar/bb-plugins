# Account Pooler Prewarm

Routes Claude and Codex traffic across a pool of your own provider accounts, so a thread keeps
running when one account hits its limit. Feature guide: [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md);
design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); agent skill: [skills/account-pool](skills/account-pool/SKILL.md).

Derived from bb's builtin `account-pool` plugin (MIT, Copyright (c) 2026 Michael Yong; the notice
is kept in [LICENSE](LICENSE)).

## Install

```sh
bb plugin disable account-pool   # the builtin; while it runs it overrides this plugin's routing
bb plugin install git:github.com/werserk/bb-plugins --plugin account-pool-prewarm
```

Accounts are added after install by browser sign-in (Claude), a device code (Codex) or an API key;
none ship with the plugin and a CLI's existing login is never imported.

## Develop

`npm ci`, then `npm rebuild better-sqlite3 --ignore-scripts=false` (npm 12 blocks its install
script), `npm run typecheck`, `npm test`, `npm run build`.
