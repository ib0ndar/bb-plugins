import type { Page } from 'playwright';
import {appendFileSync} from 'node:fs';
import assert from 'node:assert/strict';

/** Narrow browser diagnostics: only this synthetic report reference and its controls, no network/auth data. */
export async function openUpgradeReport(page: Page, log: string, latest=false) {
 const note=(stage:string,value:unknown)=>appendFileSync(log,JSON.stringify({at:new Date().toISOString(),stage,value})+'\n');
 const dialog=async(d:any)=>{note('dialog',d.message());await d.dismiss();};
 page.on('dialog',dialog);
 try {
  await page.waitForLoadState('domcontentloaded');
  const references=page.getByText('[Project child report:',{exact:false});
  const reference=latest?references.last():references.first();
  await reference.waitFor({state:'attached'});
  const top=page.getByRole('button',{name:'Scroll to top',exact:true});
  // Native history control can mount after the attached message row (recorded y=-141).
  try {await top.waitFor({state:'visible',timeout:1000});}catch{}
  if(await top.isVisible()){await top.press('Enter');note('native-history-top','keyboard activated');}
  else note('native-history-top','unavailable; using normal scroll');
  // The native Plan overlays the history reference on desktop; dismiss it through its own control.
  for(const toggle of await page.locator('[data-scroll-overlay] [data-thread-plan] [data-plan-snapshot] > button[aria-expanded]').all()){
   if(await toggle.getAttribute('aria-expanded')==='true'){
    await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    note('native-plan-collapsed',await toggle.innerText());
   }
  }
  await reference.scrollIntoViewIfNeeded();await reference.hover();
  const message=reference.locator('xpath=ancestor::*[.//button[@aria-label="Open report"]][1]');
  const action=message.getByRole('button',{name:'Open report',exact:true});
  // Settle native focus scrolling before pointerdown; otherwise pointerup misses the row.
  await action.focus();await action.hover();
  await action.scrollIntoViewIfNeeded();
  // Require a full second of visible, stable geometry before the single trusted click.
  await action.waitFor({state:'visible'});
  const deadline=Date.now()+15000;
  let box=await action.boundingBox(),stableSince=Date.now();
  while(true){
   await page.waitForTimeout(100);
   const next=await action.boundingBox(),viewport=page.viewportSize();
   const visible=await action.isVisible();
   const onScreen=next&&viewport&&next.x>=0&&next.y>=0&&next.x+next.width<=viewport.width&&next.y+next.height<=viewport.height;
   const same=box&&next&&box.x===next.x&&box.y===next.y&&box.width===next.width&&box.height===next.height;
   if(!visible||!onScreen||!same)stableSince=Date.now();
   box=next;
   if(visible&&onScreen&&Date.now()-stableSince>=1000)break;
   assert(Date.now()<deadline,'Report action must be visible, on screen and stable before trusted click');
   if(!onScreen)await action.scrollIntoViewIfNeeded();
  }
  note('action',box);
  await action.click();note('clicked',page.url());
  const report=page.getByRole('region',{name:'Report',exact:true});
  try {await report.waitFor();}catch(e){  note('reference',await reference.evaluate(el=>{
   const parents=[];let p:Element|null=el;
   for(let n=0;p&&n<15;n++,p=p.parentElement)parents.push({tag:p.tagName,rect:{y:p.getBoundingClientRect().y,height:p.getBoundingClientRect().height},scrollTop:p.scrollTop,scrollHeight:p.scrollHeight,clientHeight:p.clientHeight,overflow:getComputedStyle(p).overflowY,attributes:Array.from(p.attributes).filter(a=>['class','data-message-id','data-testid','data-thread-id'].includes(a.name)).map(a=>[a.name,a.value]),buttons:Array.from(p.querySelectorAll('button')).map(b=>({label:b.getAttribute('aria-label'),text:b.textContent?.slice(0,80)}))});
   return parents;
  }));
note('failure',{error:String(e),reportRegions:await page.locator('[aria-label="Report"]').count(),buttons:await page.getByRole('button').evaluateAll(es=>es.map(el=>({label:el.getAttribute('aria-label'),text:el.textContent?.slice(0,60)})))});throw e;}
  note('visible',await report.boundingBox());return report;
 }finally{page.off('dialog',dialog);}
}
