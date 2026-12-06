import {describe,it,expect} from 'vitest';
import {chromium} from 'playwright';
import {groupRows} from '../e2e/board-rows';

// A collapsed board group renders no rows; the upgrade check must not read that as 0 (review thr_6typmc32kt).
describe('board group rows',()=>{
 it.each([true,false])('counts the rows of a group (collapsed first: %s) and leaves its collapse state as found',async(collapsed)=>{
  const browser=await chromium.launch({headless:true});
  try {
   const page=await browser.newPage();
   await page.setContent(`<section data-testid="group-Your turn"><h3><button data-group-heading="Your turn" aria-expanded="${!collapsed}">Your turn</button></h3><div id="rows"></div></section>
    <script>const head=document.querySelector('button'),rows=document.getElementById('rows');
     const render=()=>{rows.innerHTML=head.getAttribute('aria-expanded')==='true'?'<article data-testid="thread-card"></article>'.repeat(3):'';};
     head.onclick=()=>{head.setAttribute('aria-expanded',String(head.getAttribute('aria-expanded')!=='true'));render();};render();</script>`);
   expect(await groupRows(page.locator('[data-testid="group-Your turn"]'))).toBe(3);
   expect(await page.locator('button').getAttribute('aria-expanded')).toBe(String(!collapsed));
   expect(await groupRows(page.locator('[data-testid="group-missing"]'))).toBe(0);
  }finally{await browser.close();}
 });
});
