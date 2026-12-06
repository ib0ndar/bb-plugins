# Design

One design system for BB. `DESIGN.md` is the spec, `tokens.css` is the single source of the
values, `global.css` puts BB's own shell and third-party plugins on them.

- A private plugin of this repository may import the tokens as a fallback layer:
  `@import "../design/tokens.css" layer(ds);`
- A public plugin (installed from git) must not import across plugin folders; it writes
  `var(--ds-*, <desktop value>)` and the installed design plugin supplies the live value.
- This plugin ships the same tokens unlayered, so a value changed here is live everywhere after one
  release of this plugin.
- A design lint in the release repository refuses a new raw `border-radius` in plugin CSS.

Styles only: no settings, no data, no DOM changes.
