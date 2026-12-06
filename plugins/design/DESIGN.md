# Design system for bb

Status: **accepted 2026-12-06** (ladder and tints global, one control size 32,
this directory as the single source).

One look for bb's shell, the theme and every plugin: quiet, flat, text first, the way claude.ai reads.
The values live in [`tokens.css`](./tokens.css) and nowhere else; this file gives the rules for using
them. Build a new surface from the tokens and these rules; do not copy a neighbour's pixels.

Sources: design decisions of 2026-12-06 (grid 32 and ×1.5 on a phone, text +2 with body 16, dot 6 without a ring,
hover 7.5% / selected 15%, rule line under group headers, composer pills 40 on a phone), the
claude.ai measurements and the bb shell measurements.

## 1. Grid

One control size and one multiplier.

| | Desktop | Touch phone (`--ds-k: 1.5`) | Token |
|---|---|---|---|
| Control, list row | 32 | 48 | `--ds-ctl` |
| Action inside a row, avatar tile | 24 | 36 | `--ds-ctl-sm` |
| Composer button and chip | 32 | 40 | `--ds-ctl-composer` |
| Icon in a composer button or chip | 16 | 20 | `--ds-ico-composer` |
| Its icon inset and the gap between chips | 8 | 10 | `--ds-sp-composer` |
| Icon | 16 | 24 | `--ds-ico` |
| Small icon (chevron, mark) | 12 | 18 | `--ds-ico-sm` |
| Large icon (navigation rail, row menu glyph) | 20 | 30 | `--ds-ico-lg` |
| Status dot, no ring | 6 | 9 | `--ds-dot` |
| Spacing steps | 4 · 8 · 12 · 16 · 24 | ×1.5 | `--ds-sp-1` … `--ds-sp-5` |

- An icon is centred in its control: the inset is `(control − icon) / 2`, 8 on a desktop and 12 on a phone.
- A phone is "touch and narrow": `@media (max-width: 767.98px) and (pointer: coarse)`. A narrow desktop
  window keeps desktop sizes. Use this exact query; do not write another breakpoint.
- Size from the tokens, so a phone needs no rules of its own. A size outside the table is a new token
  here first, then a use.

## 2. Radius

**A box's radius follows its height: about a quarter.** Pick the step, never a number.

| Box | Step | Desktop | Phone | Token |
|---|---|---|---|---|
| Tag, `kbd`, inline code, box up to 20 high | xs | 4 | 6 | `--ds-r-xs` |
| Box 24–28 high, item inside a menu | sm | 6 | 10 | `--ds-r-sm` |
| Control or row 32–40 high, menu, popover, tooltip | md | 8 | 12 | `--ds-r-md` |
| Card, panel, block inside content | lg | 10 | 14 | `--ds-r-lg` |
| Composer, dialog, sheet | xl | 14 | 18 | `--ds-r-xl` |
| Pill, dot, counter, switch | full | 999 | 999 | `--ds-r-full` |

- A control inside the layout is a rounded square. A circle is for a status dot, a person's avatar
  and a button that floats over content (scroll to latest). A full pill is for chips, counters and
  mention pills only.
- A box inside a padded box uses one step less than its parent (menu md, its items sm).
- The ladder is bb's own: `--radius` is set to `--ds-r`, so bb's `rounded-sm / md / lg / xl` and
  `calc(var(--radius) - 2px)` in plugin CSS give the same steps.

## 3. Type

Four roles; a phone adds 2 px to caption, UI and row, and body text is 16. Font families come from the
Fonts plugin.

| Role | Desktop | Phone | Token | Use |
|---|---|---|---|---|
| Caption | 12 / 16 | 14 / 20 | `--ds-fs-cap` | group header, counter, timestamp |
| UI | 13 / 18 | 15 / 22 | `--ds-fs-ui` | control label, chip |
| Row | 14 / 20 | 16 / 22 | `--ds-fs-row` | list row title |
| Body | 15 / 22 | 16 / 24 | `--ds-fs-body` | chat and document text |

Exception: a composer chip label is 12 on every screen (`--ds-fs-chip`; the Soft pills, 2026-12-06): six
chips share one composer row on a phone.

Weights: 400 text, 500 labels and titles, 600 only for unread or needs-you. Group headers are
sentence case with the rule line. No uppercase labels, no letter-spacing.

## 4. Colour

The theme owns colour. Use bb's variables, or a `--ds-*` role where bb has none; never a hex value in a plugin.

| Role | Variable |
|---|---|
| Page, sidebar and panel, card, popover | `--background`, `--sidebar`, `--card`, `--popover` |
| Text: primary, secondary, quiet | `--foreground`, `--muted-foreground`, `--subtle-foreground` |
| Lines | `--border`, `--border-hairline` |
| Accent, focus ring | `--primary`, `--ring` |
| Status | `--success`, `--warning`, `--destructive` |
| Info (running, unread), merged: bb has no variable, so the tokens hold them | `--ds-info`, `--ds-merged` |

Three surface levels and no more: page, sidebar or panel, popover. A surface is separated by its
colour or a 1 px `--border`, not by a shadow; only a popover or a floating button casts one.

## 5. States

| State | Look | Token |
|---|---|---|
| Hover | text colour at 7.5% | `--ds-hover` |
| Selected, pressed, open | text colour at 15% | `--ds-selected` |
| Selected and hovered | stays at 15% | |
| Focus (keyboard) | 2 px ring, `:focus-visible` only | `--ds-focus` |
| Disabled | 50% opacity, no hover | `--ds-disabled` |

- Hover and selected are a fill of the whole box with the box's own radius. No border, no shadow, no
  text weight change.
- Hover exists only under `@media (hover: hover)`; a phone shows pressed (selected) instead.
- An action that appears on hover (row menu) takes the place of the status dot; nothing shifts.

## 6. Motion

Colour and opacity only, `--ds-dur` (150 ms) with `--ds-ease`. A fill may switch with no transition.
Nothing moves, grows or bounces on hover. A panel or sheet may slide for at most 220 ms. Under
`prefers-reduced-motion: reduce` every transition is off.

## 7. Overlays

Menu, popover, dropdown list, tooltip, dialog and, on a phone, bottom sheet.

| Part | Rule |
|---|---|
| Container | one surface, `--popover` (a dialog or sheet may use `--background`); 1 px `--border`; radius md, dialog and sheet xl |
| Row: menu item, list option | list row: `--ds-ctl` high, UI text, radius sm, fills from §5 |
| Section header, menu label | caption text in `--muted-foreground`, no fill, on the same left edge as the row text |
| Segmented control | segments `--ds-ctl-sm` high, radius sm; the selected one takes the selected fill |
| Switch | pill; on and off differ by fill only |
| Dropdown trigger | a control: `--ds-ctl` high, radius md, UI text |
| Tooltip | radius md, caption text |

Nothing inside an overlay takes the page colour: a sticky header or a tab strip is filled with the
overlay's own surface.

## 8. How a plugin uses this

1. A plugin in this repository (a private install) imports the tokens as a fallback layer, once, in its main
   stylesheet: `@import "../design/tokens.css" layer(ds);`
2. A plugin installed from git (a public install) must not import across plugin folders: bb sparse-checks out
   `.bb/` and that plugin's folder only, so the build cannot resolve a sibling. It reads
   `var(--ds-*, <value>)` and puts the token's desktop value in `<value>`; the installed design plugin supplies
   the live value, and the fallback keeps the page usable without it.
3. Use `var(--ds-*)` for every size, gap, radius, font size and state. Use bb's variables for colour.
4. Keep no private copy of the grid (`--wp-*` is being replaced by these tokens; composer-chips moved off `--cc-*`).
5. The release repository's design lint fails on a new raw radius in plugin CSS (`border-radius`)
   and TS/TSX (`borderRadius:`, `rounded-[…]`). Drawn content (a device mock-up, a slide shape) is exempt by
   `ds-lint-content: <reason>` on its line or the one above.

The design plugin ships the same tokens unlayered and maps bb's own variables onto them
(`global.css`), so bb's shell, third-party plugins and ours share one set of values and a change is
one release of this plugin.
