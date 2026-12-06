# bb plugins

Plugins for [bb](https://getbb.app). Each one lives in `plugins/<name>/` with its own
package.json, README and tests.

| Plugin | What it does |
| --- | --- |
| [design](plugins/design/) | One design system for bb plugins: shared size, radius, type and state tokens with desktop fallbacks. |
| [models](plugins/models/) | Pick the model, effort and provider for each thread from one catalog of model cards and routing packs. |
| [wprojects](plugins/wprojects/) | Run a project from one coordinator thread that briefs child threads, tracks their results on a board, and keeps a project brain. |
| [model-filter](plugins/model-filter/) | Show only the models you choose in bb's standard model pickers. |
| [chat-width](plugins/chat-width/) | Choose your chat width. Save two presets or fill the pane. |
| [thread-titles](plugins/thread-titles/) | Write thread titles in one fixed style: English, 2-3 words, a noun phrase. |
| [office-viewer](plugins/office-viewer/) | View and edit spreadsheets, Word, PowerPoint, PDF, images, video, audio and HTML inside bb. |
| [usage-panel](plugins/usage-panel/) | Usage rings for every provider account: a sidebar card and a settings page, fed by usage-source plugins. |
| [sub2api-usage](plugins/sub2api-usage/) | Show a Sub2API key's dollar budget and spend limits in bb's native Usage. |
| [account-pool-prewarm](plugins/account-pool-prewarm/) | Route Claude and Codex traffic across pools of provider accounts, with warm-up and per-thread routing. |
| [account-workers](plugins/account-workers/) | Run an agent on a worker host while its file and shell tools act on a workspace on another host. |

## Install

Each plugin installs on its own from this repository:

```sh
bb plugin install git:github.com/werserk/bb-plugins --plugin models
bb plugin install git:github.com/werserk/bb-plugins --plugin wprojects
bb plugin install git:github.com/werserk/bb-plugins --plugin model-filter
bb plugin install git:github.com/ib0ndar/bb-plugins --plugin chat-width
bb plugin install git:github.com/werserk/bb-plugins --plugin thread-titles
bb plugin install git:github.com/werserk/bb-plugins --plugin office-viewer
bb plugin install git:github.com/werserk/bb-plugins --plugin usage-panel
bb plugin install git:github.com/werserk/bb-plugins --plugin sub2api-usage
bb plugin install git:github.com/werserk/bb-plugins --plugin account-pool-prewarm
bb plugin install git:github.com/werserk/bb-plugins --plugin account-workers
```

The bb versions each plugin supports are in its `package.json` (`engines.bb`) and README.
Dependencies between them:

- WProjects needs Models; install Models first.
- Usage panel replaces bb's builtin provider-usage UI; disable that first
  (`bb plugin disable bb--provider-usage`). Sub2API Usage shows its data in bb's Usage.
- Account Pooler Prewarm replaces bb's builtin `account-pool`; disable that plugin first
  (`bb plugin disable account-pool`).
- Thread Titles generates titles through an OpenCode Go sign-in.

## Develop

In a plugin directory: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
With npm 12, `npm ci` builds only the native packages a plugin lists in `allowScripts`
(better-sqlite3), and Office Viewer's SheetJS tarball needs `npm ci --allow-remote=root`.

## Licence

MIT; see [LICENSE](LICENSE). Plugins derived from other MIT projects carry their own
`LICENSE` and notices: Chat Width, Usage panel and Account Pooler Prewarm (bb, Michael Yong),
Office Viewer (Kirill Vechkasov), Model Filter (vendored bb UI source and Radix).
