# Verification

## Automated checks

The thread-action implementation is checked with `npm test`, `npx tsc --noEmit`, `npm run check:sdk`, and `npm run build` against SDK 0.6.216 and BB app 0.51.0. The app tests exercise the registered action and tab, all modes, independent preset edits, pixel and pane-relative percentage Fill margins, the guard for unsupported split layouts, and layout attachment and cleanup without opening the tab.

State and layout tests also cover version 1 preference migration, malformed storage, bounded numeric values, independent Fill units, local-storage fallback, pane isolation, scroll-history column detection, cleanup and ambient-listener lifetime.

## Historical live checks

Observed with the former popover/drawer in Chromium on 2026-10-26:

- Fresh install keeps native layout; selecting a mode updates both message and input widths.
- Independent preset values survive switching and reload.
- Invalid input keeps the previous valid value and shows a validation message.
- Escape closes the menu and returns focus to its trigger.
- Both columns clamp equally when a side panel opens or the workspace is split.
- Compact-screen controls use a bottom drawer without horizontal page overflow.
- A mid-history width change keeps the visible message anchor within 0.1 CSS px.
- Disable removes the header control and owned layout marks; re-enable recalls preferences.

One initial automated compact-to-desktop sequence appeared to need a reload. A later state readback found that the menu was already expanded and the next click closed it; independent SDK transition probes passed. This is retained as an unclassified observation, not a confirmed runtime defect. Report it if it recurs in ordinary use.

The historical live target was BB 0.47.1 / SDK 0.6.79. The current thread-action tab has not been tested in a live BB install. Internal layout selectors can change between BB versions.
