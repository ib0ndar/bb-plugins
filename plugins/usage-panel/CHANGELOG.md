# Changelog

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
