# Draft host feature requests

## Render the host sidebar footer in a custom nav-panel sidebar (obsolete for WProjects)

WProjects now uses the host thread-list slot and retains the host footer.

Please expose a supported component or slot that renders the same host-owned sidebar footer, including Settings, usage, updates and other plugin actions, inside an `experimental_sidebar` nav panel. Preserve host ordering, visibility preferences, state and accessible behavior so plugins do not recreate usage data.

## Expose native composer metadata in ThreadChat

Please expose the host's complete composer metadata, including burn and context indicators, in embedded `ThreadChat` instances. The `full` and `compact` variants with `contained` and `document` layouts show the model picker and project/worktree/branch in the lab but not burn or context; `timeline` intentionally has no composer. A supported host-owned option would keep metadata consistent with native chat.

## Control native navigation for host-rendered thread links

Please expose a supported host mechanism for choosing main-pane native thread navigation when a user activates a thread link rendered in a conversation. The SDK `ThreadChatProps` provides no link-click handler; `messageDirective` controls only plugin directives, not host-rendered history anchors. In bb 0.47.1, a resolved task history link was observed opening the legacy action-tab viewer rather than navigating the main conversation. The WProjects 2a transition retains the viewer for explicit controls and does not intercept host DOM or redirect on tab mount. A supported host contract should preserve normal accessibility, modifier/split semantics and draft guards. This is a draft request, not a claim that the capability exists.

## Keep a plugin panel tab open across native thread navigation

Please offer a supported option so a plugin tab opened with `experimental_useAppPanel().openTab` (fixed or action) stays displayed, or is restored to its previous selection, when the user navigates to another thread, for example an opt-in `persistAcrossThreads` flag or a destination-ready hook with explicit user-intent semantics. On bb 0.48.0 a throwaway fixed tab with `useVisible` true on both threads was shown on the parent; navigating to a descendant closed the panel, and Browser Back restored it (probe commit `2151463`, `spec/evidence/bb-048-a5/README.md`). WProjects 2c avoids the problem for plain child opening by hosting the child chat in the panel without navigation, but Ctrl/Cmd main/split opens and links still close the Threads tab. A related, separate need is an always-visible thread-header slot for a status strip; the header `threadAction` placement folds into a menu on narrow widths. This is a draft request, not a claim that the capability exists.

## Match a thread by its exact ID in the host command palette

Draft, wording to be confirmed by the owner (the original report was not in the briefing for `native-project-pages`). Please let the host palette (Ctrl+K) return a thread when the query is exactly its thread ID, including managed child and hidden threads, so an ID quoted in a report or log can be opened without browsing. This is a draft request, not a claim that the capability exists or is missing.

## Scope message actions to matching messages

SDK 0.6.94 messageAction has no visibility predicate or action-context toast. Please allow plugins to show an action only for matching messages and provide user feedback from the action. WProjects currently shows a notice when the report action is invoked on another message.
