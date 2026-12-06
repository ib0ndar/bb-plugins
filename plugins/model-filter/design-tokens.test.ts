// Model Filter is a public plugin: a git install checks out this directory alone, so a stylesheet
// may not import a path outside it and every design token must carry its fallback value.
// The tokens themselves come from the installed design plugin at runtime (plugins/design/DESIGN.md).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("design tokens in a public plugin", () => {
  it("gives every --ds-* use a fallback value", () => {
    const uses = [...css.matchAll(/var\((--ds-[a-z0-9-]+)([^)]*)\)/g)];
    // A vacuous pass would hide a broken pattern: at least the radii are in use.
    expect(uses.map(([, name]) => name)).toContain("--ds-r-md");
    for (const [use, , rest] of uses) {
      expect(rest.trimStart().startsWith(","), `${use} has no fallback`).toBe(
        true,
      );
    }
  });

  it("imports no stylesheet from outside the plugin directory", () => {
    expect(css).not.toMatch(/@import\s+(?:url\()?["']?\.\.\//);
  });
});
