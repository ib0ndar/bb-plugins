# WProjects theme

Native manifest themes, selected through Settings → Appearance (or bb theme set).
Both provide light/dark palettes; Rubik is an alternative, not a plugin preference.
Inter comes from core. Embedded IBM Plex Mono and Rubik subsets support Latin and
Cyrillic; other scripts fall back to the system sans/mono family. Fontsource
@fontsource/ibm-plex-mono@5.3.0 and @fontsource-variable/rubik@5.3.0 distribute
these OFL fonts; the original licenses are in fonts/.

Edit tokens.css or plugin-tokens.css, then run `node themes/build.mjs` from plugins/projects.
The two generated stylesheets intentionally repeat the shared tokens so native
text injection needs neither CSS imports nor a server asset route. No runtime
registration or SDK import is needed. Each stays below core's 256,000-char limit.
Core's success, destructive and timeline colours are inherited. Working consumers
and core touch button sizing are follow-ups; the plugin CSS uses semantic tokens.


Reserved roles: --status-working is reserved for core's working-glyph follow-up
and the plugin's wave-2 vocabulary. --border-strong is the control-edge role;
Legacy outlines consume it until 1b; then the vendored Button outline consumes
it, with --input as the fallback for other native themes. Neither adds a second status model.
Font unicode ranges in fonts/ranges.json come from Fontsource 5.3.0 index.css.
The embedded subsets intentionally cover Latin and Cyrillic; other scripts use
fallback fonts. Generated CSS carries the font copyright/license notice.
Light layers (1c review): canvas #f0f0f0, main #fafafa, cards/popovers/raised white,
recessed fields #f7f7f7. Selection has its own stronger neutral fill in both modes.

Plugin backdrops use --wp-scrim and menus/dialogs use --wp-shadow-float.
plugin-tokens.css is their single source, bundled into the plugin app CSS and
both generated themes. Thus the roles also exist with the owner's werserk theme.
Core --surface-scrim (canvas 92%) and --shadow-lift (composer lift) stay inherited.

Dark layers (owner D2, 2026-11-13): chrome #0a0a0a, panel/sidebar #0f0f0f,
main timeline/composer #151515. Explicit chrome/panel override core .154's
relative defaults; sidebar also supports .144. Canvas remains #0a0a0a: it is
the underlying neutral seed for inherited scrims and image previews,
while --background owns the work surface. Raising canvas would also lighten
those inherited roles. Cards/popovers #1b1b1b and raised #222222 retain their
previous OKLCH separation from main (about +0.022 L shift); recessed #0b0b0b
stays below panel. Borders/hairlines #303030 and seams #404040 follow that
shift; control edges/input #737373 retain >3:1 against raised. White alpha
hover/active/selected overlays stay unchanged, keeping the existing state steps.
