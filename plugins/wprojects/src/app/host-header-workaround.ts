// Temporary host workaround: remove when bb exposes thread header controls.
// bb 0.48 ThreadDetailView supplies these data attributes and aria-labels.
const styleId = "wprojects-host-header-workaround";

export function installHostHeaderWorkaround(): void {
  if (typeof document === "undefined" || document.getElementById(styleId)) return;
  const style = document.createElement("style");
  style.id = styleId;
  style.textContent = `
    [data-thread-header-workflow-actions] > [data-thread-header-responsive-action]:has(button[aria-label^="Open workspace in "]):has(button[aria-label="Choose another app to open workspace"]):not(:has(button:not([aria-label^="Open workspace in "]):not([aria-label="Choose another app to open workspace"]))),
    [data-thread-header-pane-actions]:empty,
    [data-thread-header-workflow-actions] button[aria-label^="Open workspace in "],
    [data-thread-header-workflow-actions] button[aria-label="Choose another app to open workspace"] {
      display: none !important;
    }
  `;
  document.head.appendChild(style);
}
