# Changelog

## 0.2.1

- Source resource lists are cached for a minute, so discovery no longer
  queues ahead of the card.

## 0.2.0

- The card opens fast: hot readings first; machine resources that stop
  answering go on a 15-minute cooldown.

## 0.1.0

First standalone release, extracted from bb's builtin `provider-usage`
plugin (bb 0.50.1).

- Sidebar footer disclosure with the usage grid and rings, one tile per
  account across machines and shared sources.
- Settings section `usage` with the source picker and the detailed limits.
- Runs on public plugin API only: `experimental_sidebarFooter`,
  `slots.settingsSection`, and the `provider-usage.v1.*` source contract.
- Ports that differ from the builtin: native `<select>` instead of the
  shared `DropdownMenu`, a local scroll viewport without the host
  `bb-overlay-scrollbar` class, and `experimental_Icon` instead of the
  shared UI icon set.
