import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import type {Page} from 'playwright';

/** Freeze traversal labels, but assert identities only from settled native navigation. */
export async function sidebarThreadRows(page:Page,heading:RegExp,log?:string) {
 const origin=page.url();
 const note=(stage:string,value:unknown)=>{if(log)appendFileSync(log,JSON.stringify({at:new Date().toISOString(),stage,value})+'\n');};
 // Previous releases have a section toggle; current releases use a static heading.
 const label=page.getByRole('button',{name:heading}).or(page.getByRole('heading',{name:heading})).first();
 const section=page.locator('section.wp-roots').filter({has:label});
 const expand=async()=>{await label.waitFor();const toggle=section.getByRole('button',{name:heading});if(await toggle.count()&&await toggle.getAttribute('aria-expanded')==='false')await toggle.click();};
 await page.waitForLoadState('domcontentloaded');
 await expand();await section.locator('.wp-chat-link .wp-root').first().waitFor();
 const titles=await section.locator('.wp-chat-link .wp-root').evaluateAll(rows=>rows.map(row=>(row.getAttribute('aria-label')??row.querySelector('.wp-chat-title')?.textContent??row.textContent??'').trim()));
 note('initial-rows',titles);
 assert.equal(new Set(titles).size,titles.length,'Synthetic fixture traversal labels must be unique');
 const result:Array<{id:string;title:string}>=[];
 for(const title of titles) {
  await expand();
  const row=section.locator('.wp-chat-link').getByRole('button',{name:title,exact:true});
  // Native navigation settles before the plugin's async sidebar read restores its rows.
  await row.waitFor({state:'visible'});
  assert.equal(await row.count(),1,`Missing or ambiguous fixture row: ${title}`);
  note('before-navigation',{title,order:await section.locator('.wp-chat-link .wp-root').allInnerTexts()});
  if(await row.getAttribute('aria-current')!=='page') {
   await Promise.all([page.waitForURL(url=>url.href!==origin&&/\/threads\/thr_[a-zA-Z0-9]+(?:[/?#]|$)/.test(url.pathname)),row.click()]);
  }
  await page.waitForLoadState('domcontentloaded');
  const id=/\/threads\/(thr_[a-zA-Z0-9]+)(?:[/?#]|$)/.exec(new URL(page.url()).pathname)?.[1];
  assert(id,`Native sidebar navigation did not identify a thread: ${title}`);
  result.push({id,title});note('identified',{id,title});
  await page.goto(origin,{waitUntil:'domcontentloaded'});
 }
 await expand();note('result',result);return result;
}
