## What you get

- One catalog of model cards. A card names a provider, a model, a reasoning effort and a role, so "a careful reviewer" or "a fast builder" means the same model everywhere.
- Packs that group cards for a purpose, such as routing work by role, with project-level overrides.
- A Models page under Settings → Plugins: cards, providers and packs, with a Needs attention list for cards whose provider or model is no longer available.
- Agent tools `models_catalog` and `models_resolve`, so an agent can read the catalog and resolve a card to a concrete provider, model and effort before it starts another thread.
- A `bb models` command for reading, importing, exporting and editing the catalog, and the `model-routing` skill that teaches agents how to pick a card.

## How it works

Models checks each card against the providers this bb actually has, caches the result and refreshes it when bb reports a provider change. Resolution can fall back to another card only where the card allows it, and clamps effort to what the model supports.

Models starts in mirror mode: it reads an existing WProjects profile catalog and refuses edits. After you confirm an import, and WProjects adopts the catalog, Models becomes the catalog's owner and you edit it on the page or with the CLI.

## Requirements

The providers and models named in your cards. Models adds no paid service. WProjects uses this plugin; other plugins and agents can read it through the same tools.
