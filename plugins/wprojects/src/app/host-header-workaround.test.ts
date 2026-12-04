// @vitest-environment jsdom
import { expect, it } from "vitest";
import { installHostHeaderWorkaround } from "./host-header-workaround";

it("hides only the targeted host controls and installs once", () => {
  document.body.innerHTML = `<div data-thread-header-workflow-actions>
    <span data-thread-header-responsive-action><span><button aria-label="Open workspace in Editor"></button>
    <button aria-label="Choose another app to open workspace"></button></span></span>
    <button aria-label="Tasks"></button>
  </div><div data-thread-header-pane-actions><button aria-label="Close pane"></button></div>
  <button aria-label="Thread actions"></button><button aria-label="Close pane"></button>
  <div data-thread-header-pane-actions><button aria-label="Close pane"></button><button aria-label="Show right panel"></button></div>`;
  installHostHeaderWorkaround();
  installHostHeaderWorkaround();
  const buttons = Array.from(document.querySelectorAll("button"));
  expect(buttons.map(button => getComputedStyle(button).display)).toEqual([
    "none", "none", "inline-block", "inline-block", "inline-block", "inline-block", "inline-block", "inline-block",
  ]);
  const groups = Array.from(document.querySelectorAll("[data-thread-header-pane-actions]"));
  expect(getComputedStyle(document.querySelector("[data-thread-header-responsive-action]")!).display).toBe("none");
  expect(groups.map(group => getComputedStyle(group).display)).toEqual(["block", "block"]);
  expect(document.querySelectorAll("#wprojects-host-header-workaround")).toHaveLength(1);
});
