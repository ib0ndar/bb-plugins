import {describe,it,expect} from 'vitest';
import {chromium} from 'playwright';
import {sidebarThreadRows} from '../e2e/upgrade-sidebar';

describe('upgrade sidebar traversal',()=>{
 it.each(['static','toggle'])('keeps frozen row traversal with a %s heading when native navigation reorders recent chats',async(kind)=>{
  const browser=await chromium.launch({headless:true});
  try {
   const page=await browser.newPage();
   let order=['aaa','bbb','ccc','ddd'],originVisits=0;
   // A live app keeps background requests open; readiness must follow DOM rows.
   await page.route('http://fixture.invalid/**',async route=>{
    const thread=/\/threads\/(thr_\w+)/.exec(route.request().url())?.[1];
    if(thread){const name=thread.slice(4);order=[...order.filter(id=>id!==name),name];}
    if(!thread)originVisits++;
    const rows=order.map(id=>`<div class="wp-chat-link"><button class="wp-root" aria-label="${id}" onclick="location.href='/threads/thr_${id}'"><span>${id}</span><span aria-hidden="true">${originVisits}m</span></button></div>`).join('');
    const delayed=!thread&&originVisits>1;
    await route.fulfill({contentType:'text/html',body:`<script>fetch("/stream")</script><section class="wp-roots">${kind==='static'?'<h2>Chats</h2>':'<h2><button aria-expanded="true">Chats</button></h2>'}${delayed?'':rows}</section>${delayed?`<script>setTimeout(()=>document.querySelector('section').insertAdjacentHTML('beforeend',${JSON.stringify(rows)}),800)</script>`:''}`});
   });
   let streams=0;
   await page.route('http://fixture.invalid/stream',()=>{streams++;return new Promise(()=>{});});
   await page.goto('http://fixture.invalid/origin');
   const rows=await sidebarThreadRows(page,/^Chats/);
   expect(streams).toBeGreaterThan(0);
   expect(rows.map(r=>r.id)).toEqual(['thr_aaa','thr_bbb','thr_ccc','thr_ddd']);
  }finally{await browser.close();}
 });
});
