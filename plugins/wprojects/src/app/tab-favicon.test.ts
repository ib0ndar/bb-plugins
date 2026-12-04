// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { mountTabFavicon, setTabFavicon } from './tab-favicon';
it('keeps native favicon intact through updates, restore and disposal',()=>{
 document.head.innerHTML='<link rel="icon" href="/favicon.svg" type="image/svg+xml">';
 const native=document.head.firstElementChild!;
 const stop=mountTabFavicon();
 setTabFavicon('data:image/png;base64,AAAA');
 expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);
 expect(document.head.lastElementChild?.getAttribute('href')).toBe('data:image/png;base64,AAAA');
 expect(native.getAttribute('rel')).toBe(null);
 setTabFavicon(null);expect(native.getAttribute('rel')).toBe('icon');expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);
 setTabFavicon('/image.png');native.setAttribute('href','/updated-by-bb.svg');stop();expect(native.getAttribute('rel')).toBe('icon');expect(native.getAttribute('href')).toBe('/updated-by-bb.svg');expect(document.head.firstElementChild).toBe(native);
 expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);
 setTabFavicon('/late.png');expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);
});

it('replays a URL published before content-script mount',()=>{setTabFavicon('/early.png');const stop=mountTabFavicon();expect(document.head.lastElementChild?.getAttribute('href')).toBe('/early.png');stop();setTabFavicon(null);});

it('keeps an override through theme and unread native link updates',async()=>{
 document.head.innerHTML='<link id="native" rel="icon" href="/light.svg">';
 const native=document.head.firstElementChild!;const stop=mountTabFavicon();setTabFavicon('/project.png');
 for(const href of ['/dark.svg','/unread.svg']){
  native.setAttribute('href',href);native.setAttribute('rel','icon');
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(document.querySelectorAll('link[rel=icon]')).toHaveLength(1);
  expect(document.querySelector('link[rel=icon]')?.getAttribute('href')).toBe('/project.png');
 }
 setTabFavicon(null);expect(native.getAttribute('rel')).toBe('icon');expect(native.getAttribute('href')).toBe('/unread.svg');
 setTabFavicon('/project.png');stop();expect(native.getAttribute('rel')).toBe('icon');expect(native.getAttribute('href')).toBe('/unread.svg');setTabFavicon(null);
});
