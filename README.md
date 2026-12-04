# bb plugins

Plugins for [bb](https://getbb.app). Each one lives in `plugins/<name>/` with its own
package.json, README and tests.

| Plugin | What it does |
| --- | --- |
| [models](plugins/models/) | Pick the model, effort and provider for each thread from one catalog of model cards and routing packs. |
| [wprojects](plugins/wprojects/) | Run a project from one coordinator thread that briefs child threads, tracks their results on a board, and keeps a project brain. |

## Install

Each plugin installs on its own from this repository (bb 0.51.0 or newer):

```sh
bb plugin install git:github.com/werserk/bb-plugins --plugin models
bb plugin install git:github.com/werserk/bb-plugins --plugin wprojects
```

WProjects needs Models; install Models first.

## Develop

In a plugin directory: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.

## Licence

See [LICENSE](LICENSE).
