# Chat Width architecture

## Homes
README.md is the user/developer entry point. This file owns module boundaries and runtime decisions. docs/compatibility.md owns observed host selectors and tested versions. README.md describes the product contract. CHANGELOG.md records releases.

## Structure
- server.ts is the minimal BB-required backend factory; it registers no services or RPC.
- app.tsx registers one header action, the thread action tab it opens, and the trusted content-script generation. It owns the controls in the tab.
- width-state.ts owns validated presets, browser-local storage, preview/commit state and subscriptions.
- width-layout.ts owns all host DOM selectors, the lifecycle of supported thread layouts, per-pane width changes, scroll anchoring and cleanup.
- app.css owns scoped control styles and layout overrides.
- components/ui and lib retain the previous host-vendored overlay code, outside the app entry's imports.

Allowed imports: app -> state/layout/UI. state and layout do not import app or each other. The server imports only the public SDK type.

## Operations
Run npm run typecheck, npm test, npm run check:sdk and npm run build. scripts/check-sdk.mjs applies the SDK's import scanner with an exact allowlist of the public UI packages used by the plugin; CI runs it too. The SDK is pinned in package.json. Runtime state lives only in a versioned localStorage record namespaced by the public runtime plugin ID. Build artifacts live in ignored dist/. Installation/reload is owned by BB. assets/icon.svg is the one artwork source for branding and the namespaced header glyph.

## Rationale
The native thread action tab owns the UI lifecycle. It uses the SDK's split layout to match the thread to its measured pane and disable preset selection for unsupported layouts. The content script keeps applying widths while the tab is closed, and rebinds a pane only when its conversation layout changes. The unique top-level timeline locates the centered column; owned markers keep CSS independent from transient scroll-attachment attributes. CSS clamps each pane without overwriting the saved preference. Native mode removes owned overrides. The content-script generation owns cleanup, including during hot reload.
