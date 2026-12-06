// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { registerShell } from '../bb-adapter-app';
import { DRAWER_SELECTOR } from './phone';
it('registers the Projects page and list without nav-panel thread tabs',()=>{
  const slots={experimental_appOverlay:vi.fn(),navPanel:vi.fn(),experimental_threadList:vi.fn(),experimental_tab:vi.fn()};
  registerShell({contentScripts:{register:vi.fn()},slots} as any,{Page:()=>null,List:()=>null,Header:()=>null});
  expect(slots.navPanel).toHaveBeenCalledOnce();
  expect(slots.experimental_threadList).toHaveBeenCalledOnce();
  expect(slots.experimental_tab).not.toHaveBeenCalled();
});

it('documents the phone-only project menu breakpoint', async()=>{
  const {readFileSync}=await import('node:fs');
  const css=readFileSync('src/app/shell.css','utf8').replace(/var\((--ds-[a-z0-9-]+), [^()]*(?:\([^()]*(?:\([^()]*\))*[^()]*\))?[^()]*\)/g,'var($1)');
  expect(css).toContain(`:where(:root:not(:has(${DRAWER_SELECTOR}))) .wp-header-project{display:none}`);
});

it('limits sidebar hover content changes to hover-capable devices', async()=>{
  const {readFileSync}=await import('node:fs');
  const css=readFileSync('src/app/shell.css','utf8').replace(/var\((--ds-[a-z0-9-]+), [^()]*(?:\([^()]*(?:\([^()]*\))*[^()]*\))?[^()]*\)/g,'var($1)');
  const withoutHoverMedia=css.replace(/@media\s*\(\s*hover\s*:\s*hover\s*\)\s*\{(?:[^{}]*\{[^{}]*\}\s*)+\}/g,'');
  const rules=[...withoutHoverMedia.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  const unsafe=rules.filter(([,selector,body])=>/\.wp-(?:project-link|chat-link|row-host)[^{]*:hover/.test(selector!)&&/\b(?:visibility|opacity|display|pointer-events)\s*:/.test(body!));
  expect(unsafe.map(rule=>rule[0])).toEqual([]);
});
