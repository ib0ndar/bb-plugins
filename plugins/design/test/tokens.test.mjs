// Guards the token source: every token another file reads exists, the phone block only overrides
// declared tokens, and the global sheet carries no value of its own.
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const declared = (css) => new Set([...css.matchAll(/(--ds-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
const used = (css) => new Set([...css.matchAll(/var\((--ds-[a-z0-9-]+)/g)].map((m) => m[1]));

test("every --ds token that is read is declared in tokens.css", async () => {
  const tokens = strip(await read("tokens.css"));
  const known = declared(tokens);
  for (const file of ["tokens.css", "global.css"]) {
    for (const name of used(strip(await read(file)))) assert.ok(known.has(name), `${file} reads undeclared ${name}`);
  }
});

test("the phone block overrides declared tokens only", async () => {
  const tokens = strip(await read("tokens.css"));
  const [base, phone] = tokens.split("@media");
  assert.match(phone, /\(max-width: 767\.98px\) and \(pointer: coarse\)/);
  const known = declared(base);
  for (const name of declared(phone)) assert.ok(known.has(name), `phone block declares new ${name}`);
});

test("the grid is 32 on a desktop and x1.5 on a phone", async () => {
  const tokens = strip(await read("tokens.css"));
  assert.match(tokens, /--ds-k: 1;/);
  assert.match(tokens, /--ds-ctl: calc\(32px \* var\(--ds-k\)\);/);
  assert.match(tokens.split("@media")[1], /--ds-k: 1\.5;/);
});

test("global.css carries no size, radius or colour value of its own", async () => {
  const css = strip(await read("global.css"));
  for (const [, prop, value] of css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/g)) {
    // A token, or one of bb's own colour variables alone (the theme owns colour, DESIGN.md §4).
    const ok = /var\(--ds-/.test(value) || /^var\(--[a-z-]+\)(\s*!important)?$/.test(value.trim());
    assert.ok(ok, `${prop}: ${value.trim()} must come from a token or a bb colour variable`);
  }
});

test("the radius ladder derives from --ds-r, so the phone base moves every step (xl 14 -> 18)", async () => {
  const tokens = strip(await read("tokens.css"));
  const [base, phone] = tokens.split("@media");
  assert.match(base, /--ds-r: 10px;/);
  assert.match(base, /--ds-r-sm: calc\(var\(--ds-r\) - 4px\);/);
  assert.match(base, /--ds-r-md: calc\(var\(--ds-r\) - 2px\);/);
  assert.match(base, /--ds-r-lg: var\(--ds-r\);/);
  assert.match(base, /--ds-r-xl: calc\(var\(--ds-r\) \+ 4px\);/);
  assert.match(phone, /--ds-r: 14px;/);
  // A step redeclared in the phone block would be a second source for the same number.
  assert.doesNotMatch(phone, /--ds-r-(sm|md|lg|xl)\s*:/);
});

test("a size rule names the buttons it sizes: no descendant selector over the right-panel strip", async () => {
  // bb keeps zero-width "Scroll tabs" buttons and a 20 px tab close button inside that strip; a minimum
  // size on every button there opened the hidden ones and moved the tabs (review of e8feb3ef).
  const css = (await read("global.css")).replace(/\/\*[\s\S]*?\*\//g, "");
  const strip = '[data-testid="thread-secondary-panel-top-chrome"]';
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((match) => match[1].split(/,\s*\n/)).map((selector) => selector.trim()).filter((selector) => selector.includes(strip));
  assert.ok(selectors.length >= 2, "the strip's action buttons are still sized");
  for (const selector of selectors) {
    assert.match(selector.slice(strip.length), /^( \[data-panel-new-tab\]| > div:last-child > button)( :is\(\[data-icon-root\], svg\))?$/, `${selector} must name the strip's own action buttons`);
  }
});

test("the status roles bb lacks are tokens: info follows a theme's --info, merged is fixed", async () => {
  const tokens = strip(await read("tokens.css"));
  assert.match(tokens, /--ds-info: var\(--info, #6ab0ff\);/);
  assert.match(tokens, /--ds-merged: #a371f7;/);
});
