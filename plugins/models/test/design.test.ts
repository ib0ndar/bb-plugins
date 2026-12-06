// The Models page follows the design system (plugins/design/DESIGN.md): sizes, radii, type and state fills are
// tokens, colours are bb's theme variables, and the phone query is the one exact query. models is a public plugin,
// so it cannot import a sibling plugin's stylesheet (a git install sparse-checks out this folder only); each token
// carries the token's desktop value as a fallback and the installed design plugin supplies the live value.
// jsdom cannot resolve a var() or @media for a stylesheet it never lays out, so this guards the shipped CSS contract;
// the computed values were measured in Chromium for the migration.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ui = (path: string) =>
  readFileSync(new URL(`../ui/${path}`, import.meta.url), "utf8");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const css = strip(ui("models-page.css"));

/** The declarations of the rule whose selector list contains `selector` exactly. */
function rule(selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (
      match[1]!
        .split(",")
        .map((one) => one.trim())
        .includes(selector)
    )
      return match[2]!;
  }
  throw new Error(`no rule for ${selector}`);
}

describe("Models page design system", () => {
  it("imports no sibling plugin: every token carries its desktop fallback", () => {
    expect(css).not.toMatch(/@import\s+"[^"]*design\/tokens\.css"/);
    const reads = [...css.matchAll(/var\((--ds-[a-z0-9-]+)([^)]*)\)/g)];
    expect(reads.length).toBeGreaterThan(0);
    for (const [, name, rest] of reads) {
      // A fallback is a comma after the name; nested var()/color-mix() means one is present.
      expect(rest, name).toMatch(/^,\s*\S/);
    }
  });

  it("takes every radius from the ladder; only a deliberate circle is raw", () => {
    const radii = [...css.matchAll(/border-radius\s*:\s*([^;}]+)/g)].map(
      (match) => match[1]!.trim(),
    );
    expect(radii.length).toBeGreaterThan(0);
    for (const value of radii) {
      expect(value).toMatch(
        /^(var\(--ds-r-(?:xs|sm|md|lg|xl|full), \d+px\)|50%)$/,
      );
    }
  });

  it("maps each box to the step its height asks for", () => {
    const expected: Record<string, string> = {
      ".mdl-scope select": "var(--ds-r-sm, 6px)",
      ".mdl-btn": "var(--ds-r-sm, 6px)",
      ".mdl-chip": "var(--ds-r-full, 999px)",
      ".mdl-banner": "var(--ds-r-md, 8px)",
      ".mdl-warnbox": "var(--ds-r-md, 8px)",
      ".mdl-attn": "var(--ds-r-lg, 10px)",
      ".mdl-detail": "var(--ds-r-lg, 10px)",
      ".mdl-prow": "var(--ds-r-lg, 10px)",
      ".mdl-dialog": "var(--ds-r-xl, 14px)",
      ".mdl-page textarea": "var(--ds-r-sm, 6px)",
      ".mdl-checks": "var(--ds-r-sm, 6px)",
      ".mdl-notice": "var(--ds-r-lg, 10px)",
      ".mdl-pre": "var(--ds-r-sm, 6px)",
    };
    for (const [selector, token] of Object.entries(expected)) {
      expect(rule(selector), selector).toContain(`border-radius: ${token};`);
    }
  });

  it("reads hover at 7.5% and selected at 15% from the state tokens, hover only where it can hover", () => {
    expect(css).toContain("@media (hover: hover)");
    expect(css.match(/background:\s*var\(\s*--ds-hover,/g)?.length).toBe(2);
    expect(rule(".mdl-row.mdl-sel td")).toMatch(
      /background:\s*var\(\s*--ds-selected,/,
    );
    expect(css).not.toContain("var(--accent)");
  });

  it("has no private colour copy: colours are bb variables, no hex and no --mdl-*", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/--mdl-/);
    expect(css).not.toMatch(/var\(--info\b/);
  });

  it("has one breakpoint: the exact touch-phone query", () => {
    const widths = [...css.matchAll(/@media\s+([^{]+)\{/g)]
      .map((match) => match[1]!.trim())
      .filter((query) => /width|pointer/.test(query));
    expect(widths).toEqual(["(max-width: 767.98px) and (pointer: coarse)"]);
  });
});
