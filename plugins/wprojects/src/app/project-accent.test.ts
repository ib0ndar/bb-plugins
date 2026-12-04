// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { installProjectAccentStyles, markAccent, projectAccentColor } from "./project-accent";

function page() {
  document.body.innerHTML = `<main id="app"><section id="pane"><header id="header"><div id="titleBox"><p>Title</p></div><div id="row"><div data-thread-header-workflow-actions><button id="from"></button></div></div></header>
    <div data-thread-window><div data-testid="thread-unread-divider"><span>New</span><span aria-hidden="true"></span></div></div></section>
    <section id="other"><header id="otherHeader"></header><div data-thread-window></div></section></main>`;
  const small = { height: 40 } as DOMRect;
  for (const id of ["row", "header"]) document.getElementById(id)!.getBoundingClientRect = () => small;
  for (const id of ["pane", "app", "other"]) document.getElementById(id)!.getBoundingClientRect = () => ({ height: 900 }) as DOMRect;
}
afterEach(() => { document.body.innerHTML = ""; document.getElementById("wprojects-project-accent")?.remove(); });

it("marks only this pane and its header, and removes every mark", () => {
  page();
  const { slot, undo } = markAccent(document.getElementById("from")!, "rose");
  const pane = document.getElementById("pane")!;
  expect(pane.hasAttribute("data-wp-accent")).toBe(true);
  expect(pane.style.getPropertyValue("--wp-accent")).toBe(projectAccentColor("rose"));
  expect(document.getElementById("header")!.hasAttribute("data-wp-accent-header")).toBe(false);
  expect(document.getElementById("other")!.hasAttribute("data-wp-accent")).toBe(false);
  expect(slot?.nextElementSibling?.id).toBe("titleBox");
  undo();
  expect(document.querySelector("[data-wp-accent-slot]")).toBeNull();
  expect(document.querySelectorAll("[data-wp-accent],[data-wp-accent-header]")).toHaveLength(0);
  expect(pane.style.getPropertyValue("--wp-accent")).toBe("");
});

it("leaves bb's look alone for stone or an unknown header", () => {
  page();
  markAccent(document.getElementById("from")!, "stone").undo();
  markAccent(document.body, "rose").undo();
  expect(document.querySelectorAll("[data-wp-accent],[data-wp-accent-header]")).toHaveLength(0);
});

it("installs the divider rule once", () => {
  installProjectAccentStyles(); installProjectAccentStyles();
  expect(document.querySelectorAll("#wprojects-project-accent")).toHaveLength(1);
  expect(document.getElementById("wprojects-project-accent")!.textContent).toContain('[data-testid="thread-unread-divider"]');
});

it("replaces rules left by an older build instead of keeping them", () => {
  const old = document.head.appendChild(document.createElement("style"));
  old.id = "wprojects-project-accent"; old.textContent = "stale-rule";
  installProjectAccentStyles();
  expect(document.querySelectorAll("#wprojects-project-accent")).toHaveLength(1);
  expect(old.textContent).not.toContain("stale-rule");
  expect(old.textContent).toContain("background: var(--foreground)");
});

it("mixes every known colour once, with neutral fallback", () => {
  expect(projectAccentColor("green")).toBe("color-mix(in srgb, var(--ansi-2) 80%, var(--ansi-8))");
  expect(projectAccentColor("stone")).toBe("var(--ansi-8)");
  expect(projectAccentColor("unknown")).toBe("var(--ansi-8)");
});
it("keeps neutral divider scope for stone and cleans it up without header positioning", () => {
  page();
  const header=document.getElementById("header")!;
  const mark=markAccent(document.getElementById("from")!, "stone");
  expect(document.querySelector("[data-wp-neutral-divider]")).not.toBeNull();
  expect(header.style.position).toBe("");
  expect(document.querySelector("[data-wp-accent-header]")).toBeNull();
  mark.undo();
  expect(document.querySelector("[data-wp-neutral-divider]")).toBeNull();
});

it("keeps the focus ring neutral while preserving the composer focus border",()=>{
  installProjectAccentStyles();
  const rules=document.getElementById("wprojects-project-accent")!.textContent!;
  expect(rules).not.toMatch(/--ring\s*:/);
  expect(rules).toContain('form.rounded-xl:focus-within { border-color: var(--wp-accent);');
  expect(rules).not.toMatch(/--(?:attention|success|destructive):/);
});
it('refuses page ancestors without a single pane marker',()=>{
 document.body.innerHTML='<main><header><div data-thread-header-workflow-actions><button id="from"></button></div></header></main>';
 markAccent(document.getElementById('from')!,'plum');
 expect(document.querySelector('[data-wp-accent]')).toBeNull();
});
it('resolves the live project on inheritance, while explicit and neutral survive moves',async()=>{
 const {resolveChatAccent}=await import('./project-accent');
 expect(resolveChatAccent(undefined,'teal')).toBe('teal');
 expect(resolveChatAccent(undefined,'rose')).toBe('rose');
 expect(resolveChatAccent('plum','rose')).toBe('plum');
 expect(resolveChatAccent('neutral','rose')).toBeUndefined();
 expect(resolveChatAccent(undefined,undefined)).toBeUndefined();
});
