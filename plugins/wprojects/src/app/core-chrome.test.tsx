// @vitest-environment jsdom
// Core chrome the plugin restyles through its own CSS (owner rule: never a core patch). Selectors are checked
// against core 0.51.1 (thread-detail, index chunks). These fixtures copy that markup, so a core change will not fail
// them: the lab shots on a real core are the check that the selectors still match.
import {readFileSync} from 'node:fs';
import {afterEach,beforeEach,expect,it} from 'vitest';

let style:HTMLStyleElement;
beforeEach(()=>{style=document.createElement('style');style.textContent=readFileSync('src/app/shell.css','utf8');document.head.append(style);});
afterEach(()=>{style.remove();document.body.innerHTML='';});
it('hides core\'s top-bar "Thread context" button but not its card (owner, 2026-12-05; plugin CSS, no core patch)',()=>{
  document.body.innerHTML='<header><button aria-label="Thread context">ctx</button><button aria-label="Pin thread context">p</button>'
    +'<button aria-label="Unpin thread context">u</button><button aria-label="Thread menu">m</button></header>'
    +'<div role="group" aria-label="Thread context" data-thread-context-card><button aria-label="Close">x</button></div>';
  const display=(selector:string)=>getComputedStyle(document.querySelector(selector)!).display;
  for(const label of ['Thread context','Pin thread context','Unpin thread context'])expect(display(`header button[aria-label="${label}"]`)).toBe('none');
  expect(display('header button[aria-label="Thread menu"]')).not.toBe('none');
  expect(display('[data-thread-context-card]')).not.toBe('none');
});

it('caps core thread mention pills with a fade, from plugin CSS (owner, 2026-12-05)',()=>{
  document.body.innerHTML='<p><a class="prompt-mention-pill inline-flex max-w-full"><svg></svg><span class="truncate">A very long thread title</span></a></p>';
  const pill=getComputedStyle(document.querySelector('.prompt-mention-pill')!),label=getComputedStyle(document.querySelector('.prompt-mention-pill>.truncate')!);
  expect(pill.maxWidth).toBe('min(16em,100%)');
  expect(label.textOverflow).toBe('clip');
  expect(label.getPropertyValue('mask-image')||label.getPropertyValue('-webkit-mask-image')).toContain('transparent');
});

it('hides the third-party Taskboard top-bar group and nothing else (owner, 2026-12-06)',()=>{
  document.body.innerHTML='<header><span role="group" aria-label="Taskboard"><button>Open Taskboard on the right</button></span>'
    +'<span role="group" aria-label="Tasks"><button>t</button></span><span role="group" aria-label="Prepare work"><button>p</button></span></header>';
  const style=document.createElement('style');style.textContent=readFileSync('src/app/shell.css','utf8');document.head.append(style);
  try{
    const shown=(label:string)=>getComputedStyle(document.querySelector(`[aria-label="${label}"]`)!).display!=='none';
    expect(['Taskboard','Tasks','Prepare work'].map(shown)).toEqual([false,true,true]);
  }finally{style.remove();}
});

it('puts "your turn N" on the phone grid: 48 control, 12 insets, 9 px dot without a ring, number beside it (owner, 2026-12-06, M2)',()=>{
  const css=readFileSync('src/app/shell.css','utf8').replace(/\/\*[\s\S]*?\*\//g,'').replace(/var\((--ds-[a-z0-9-]+), [^()]*(?:\([^()]*(?:\([^()]*\))*[^()]*\))?[^()]*\)/g,'var($1)');
  const start=css.indexOf('@media(max-width: 767.98px) and (pointer: coarse){\n  span[role=group][aria-label="Tasks"]');
  expect(start).toBeGreaterThan(-1);
  const block=css.slice(start,css.indexOf('\n}',start));
  // core caps its header-action group at 28 px (max-h-7); the phone control lifts the cap for our group only
  expect(block).toContain('span[role=group][aria-label="Tasks"]:has(>.wp-your-turn){max-height:none}');
  expect(block).toMatch(/\.wp-threads-header\.wp-your-turn\.wp-threads-compact\{height:var\(--ds-ctl\);min-width:var\(--ds-ctl\);padding:0 var\(--ds-sp-2\);gap:var\(--ds-sp-1\);font-size:var\(--ds-fs-row\)/);
  expect(block).toMatch(/\.wp-your-turn>\.wp-chat-mark\{[^}]*width:var\(--ds-dot\)[^}]*outline:0[^}]*box-shadow:none/);
  // the design tokens give the phone values: control 48, inset 12, gap 6, dot 9
  const grid=readFileSync('../design/tokens.css','utf8');
  expect(grid).toContain('--ds-ctl: calc(32px * var(--ds-k))');expect(grid).toContain('--ds-sp-2: calc(8px * var(--ds-k))');
  expect(grid).toContain('--ds-dot: calc(6px * var(--ds-k))');expect(grid).toContain('--ds-k: 1.5');
});
