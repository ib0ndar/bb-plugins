// @vitest-environment jsdom
// Owner, 2026-12-06: a title fades only when its text really overflows, at the clip edge; the sidebar title takes the
// row up to what actually sits on its right, and the right column is flush with the row edge.
import {readFileSync} from 'node:fs';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,render} from '@testing-library/react';
import {FadeText,useClipFade} from './clip-fade';

const size={scroll:100,client:100};
/** When set, only elements with this class overflow (scrollWidth = size.scroll); others fit. */
let only:string|undefined;
const restore:(()=>void)[]=[];
let style:HTMLStyleElement;
beforeEach(()=>{
  for(const [prop,key] of [['scrollWidth','scroll'],['clientWidth','client']] as const){
    const prev=Object.getOwnPropertyDescriptor(HTMLElement.prototype,prop);
    Object.defineProperty(HTMLElement.prototype,prop,{configurable:true,get(this:HTMLElement){return key==='scroll'&&only&&!this.classList.contains(only)?size.client:size[key];}});
    restore.push(()=>prev?Object.defineProperty(HTMLElement.prototype,prop,prev):delete (HTMLElement.prototype as any)[prop]);
  }
  style=document.createElement('style');style.textContent=readFileSync('src/app/shell.css','utf8')+readFileSync('src/app/turn-board.css','utf8');document.head.append(style);
});
afterEach(()=>{cleanup();style.remove();restore.splice(0).forEach(fn=>fn());size.scroll=size.client=100;only=undefined;document.body.innerHTML='';});
const mask=(el:Element)=>{const s=getComputedStyle(el);return s.getPropertyValue('mask-image')||s.getPropertyValue('-webkit-mask-image');};

it('marks a title clipped only while its text overflows, and re-measures when the text changes',()=>{
  const view=render(<FadeText className="wp-tr-name" text="Short"/>);
  const el=view.container.querySelector('.wp-tr-name')!;
  expect(el.hasAttribute('data-clipped')).toBe(false);
  size.scroll=240;view.rerender(<FadeText className="wp-tr-name" text="A much longer title that overflows"/>);
  expect(el.hasAttribute('data-clipped')).toBe(true);
  size.scroll=80;view.rerender(<FadeText className="wp-tr-name" text="Fits"/>);
  expect(el.hasAttribute('data-clipped')).toBe(false);
});

it('marks the sidebar title clipped when only its inner name overflows',()=>{
  const Title=({text}:{text:string})=><span ref={useClipFade<HTMLSpanElement>(text)} className="wp-sidebar-title"><span className="wp-sidebar-name">{text}</span></span>;
  const view=render(<Title text="Fits"/>);
  const title=view.container.querySelector('.wp-sidebar-title')!;
  expect(title.hasAttribute('data-clipped')).toBe(false);
  only='wp-sidebar-name';size.scroll=300;view.rerender(<Title text="A long name its shrinking span clips"/>);
  expect(title.hasAttribute('data-clipped')).toBe(true);
});

it('fades a wrapped title where its last visible line ends, not at the box edge',()=>{
  const heights=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'scrollHeight');
  Object.defineProperty(HTMLElement.prototype,'scrollHeight',{configurable:true,get(){return 90;}});
  const rect=(left:number,top:number,right:number)=>({left,top,right,bottom:top+20,width:right-left,height:20});
  const box=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue({...rect(10,100,310),bottom:140,height:40} as DOMRect);
  const range=vi.spyOn(document,'createRange').mockReturnValue({selectNodeContents(){},getClientRects:()=>[rect(10,100,300),rect(10,120,190),rect(10,140,280)]} as unknown as Range);
  try{
    const view=render(<FadeText className="wp-tr-name" text="A title wrapped onto three lines"/>);
    const el=view.container.querySelector<HTMLElement>('.wp-tr-name')!;
    expect(el.style.getPropertyValue('--wp-fade-end')).toBe('180px');
  }finally{box.mockRestore();range.mockRestore();heights?Object.defineProperty(HTMLElement.prototype,'scrollHeight',heights):delete (HTMLElement.prototype as any).scrollHeight;}
});

it('fades sidebar and Task Board titles only when clipped, never with an ellipsis',()=>{
  document.body.innerHTML='<aside class="wp-sidebar wp-host-list"><span class="wp-sidebar-title" id="fits"><span class="wp-sidebar-name">A</span></span>'
    +'<span class="wp-sidebar-title" id="long" data-clipped><span class="wp-sidebar-name">B</span></span></aside>'
    +'<article class="wp-tr"><button class="wp-tr-title"><span class="wp-tr-name" id="board-fits">C</span></button>'
    +'<button class="wp-tr-title"><span class="wp-tr-name" id="board-long" data-clipped>D</span></button></article>';
  for(const id of ['fits','board-fits'])expect(mask(document.getElementById(id)!)).toBe('');
  for(const id of ['long','board-long'])expect(mask(document.getElementById(id)!)).toContain('transparent');
  expect(getComputedStyle(document.querySelector('.wp-sidebar-name')!).textOverflow).toBe('clip');
  expect(getComputedStyle(document.querySelector('.wp-tr-title')!).textOverflow).not.toBe('ellipsis');
  expect(mask(document.querySelector('.wp-tr-title')!)).toBe('');
});

it('gives the sidebar title the whole row unless a mark sits on its right, in a flush right column',()=>{
  document.body.innerHTML='<aside class="wp-sidebar wp-host-list"><div class="wp-row wp-chat-link"><button class="wp-root">'
    +'<span class="wp-sidebar-title">Plain</span><span class="wp-signal-cell" id="empty"></span></button></div>'
    +'<div class="wp-row wp-chat-link"><button class="wp-root"><span class="wp-sidebar-title">Marked</span>'
    +'<span class="wp-signal-cell" id="marked"><span class="wp-chat-mark"></span></span></button></div></aside>';
  // The title's right inset (equal to the left one) is measured in Chromium: grid.test.ts.
  const spacer=getComputedStyle(document.getElementById('empty')!);
  expect([spacer.display,spacer.width]).toEqual(['block','0px']);
  const cell=getComputedStyle(document.getElementById('marked')!);
  expect(cell.display).not.toBe('none');
  expect(cell.position).toBe('static');
  expect(getComputedStyle(document.querySelector('.wp-host-list')!).getPropertyValue('--wp-status-inset').trim()).toBe('0px');
  expect(getComputedStyle(document.querySelector('.wp-host-list')!).getPropertyValue('--wp-status-cell').trim()).toBe('var(--ds-ctl, 32px)');
});

it('keeps the section "+" in the same right column as the row marks at every size',()=>{
  const css=readFileSync('src/app/shell.css','utf8').replace(/var\((--ds-[a-z0-9-]+), [^()]*(?:\([^()]*(?:\([^()]*\))*[^()]*\))?[^()]*\)/g,'var($1)');
  const rules=[...css.matchAll(/\.wp-hd-1>\.wp-slot\{([^}]*)\}/g)].map(m=>m[1]!).filter(body=>/width:\s*\d/.test(body)&&!/width:32px/.test(body));
  expect(rules).toEqual([]);
  // The "+" is a row-action pill centred in the right column (geometry measured in Chromium: grid.test.ts).
  expect(css).toMatch(/\.wp-sidebar \.wp-hd-1>\.wp-slot\{right:var\(--wp-action-inset\);width:var\(--ds-ctl-sm\);height:var\(--ds-ctl-sm\)\}/);
  expect(css).toMatch(/--wp-action-inset:calc\(\(var\(--ds-ctl\) - var\(--ds-ctl-sm\)\)\/2\)/);
});
