// @vitest-environment node
import {describe,expect,it} from 'vitest';
import {chromium,type Browser} from 'playwright';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openUpgradeReport} from '../e2e/upgrade-report';

// Browser actions await real visibility/stable layout (including animation frames).
// Give that readiness time under parallel CPU load, within Vitest's 30s test bound.
async function reportPage(browser:Browser,viewport={width:390,height:844}) {
 const page=await browser.newPage({viewport});
 page.setDefaultTimeout(10_000);
 return page;
}

describe('report history navigation',()=>{
 it('collapses an expanded native Plan before clicking an overlapping report reference',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'upgrade-plan-')),browser=await chromium.launch({headless:true});
  // The collapse-before-click order is asserted from the helper's own event log, not inferred from a short
  // action timeout: a 1.5 s ceiling failed the Plan click's "stable" wait at load ~70 (accept fbeac3d).
  try {const page=await reportPage(browser);
   await page.setContent(`<div style="position:absolute;top:100px"><p>[Project child report: plan-covered]</p><button aria-label="Open report" onclick="this.dataset.trusted=String(event.isTrusted);document.querySelector('#report').hidden=false">Open</button></div><div data-scroll-overlay style="position:fixed;top:40px;left:0;width:390px;z-index:30"><div data-thread-plan><section data-plan-snapshot="1"><button aria-expanded="true" aria-controls="steps" style="width:390px;height:180px" onclick="this.setAttribute('aria-expanded','false');this.style.height='32px';document.querySelector('#steps').hidden=true">Plan</button><div id="steps">Current step</div></section></div></div><section id="report" aria-label="Report" hidden><pre>REPORT_OK</pre></section>`);
   const report=await openUpgradeReport(page,join(directory,'events.jsonl'));
   expect(await report.locator('pre').innerText()).toBe('REPORT_OK');
   expect(await page.getByRole('button',{name:'Plan',exact:true}).getAttribute('aria-expanded')).toBe('false');
   expect(await page.getByRole('button',{name:'Open report',exact:true}).getAttribute('data-trusted')).toBe('true');
   const stages=readFileSync(join(directory,'events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line).stage);
   expect(stages.filter(stage=>stage==='native-plan-collapsed'||stage==='clicked')).toEqual(['native-plan-collapsed','clicked']);
  }finally{await browser.close();rmSync(directory,{recursive:true,force:true});}
 });
 it('uses keyboard history navigation when header content covers the button',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'upgrade-covered-')),browser=await chromium.launch({headless:true});
  try {const page=await reportPage(browser);
   await page.setContent(`<button aria-label="Scroll to top" style="position:fixed;inset:0 0 auto;height:40px" onclick="document.querySelector('#row').style.contentVisibility='visible'">Top</button><div style="position:fixed;inset:0 0 auto;height:40px;z-index:10">Header content</div><div id="row" style="content-visibility:hidden;margin-top:80px"><p>[Project child report: covered]</p><button aria-label="Open report" onclick="document.querySelector('#report').hidden=false">Open</button></div><section id="report" aria-label="Report" hidden><pre>REPORT_OK</pre></section>`);
   const report=await openUpgradeReport(page,join(directory,'events.jsonl'));expect(await report.locator('pre').innerText()).toBe('REPORT_OK');
  }finally{await browser.close();rmSync(directory,{recursive:true,force:true});}
 });
 it.each([true,false])('uses native history navigation before unpainted controls: hidden=%s',async(hidden)=>{
  const directory=mkdtempSync(join(tmpdir(),'upgrade-report-'));
  const browser=await chromium.launch({headless:true});
  try {
   const page=await reportPage(browser);
   await page.setContent(`<main><div id="row" style="${hidden?'content-visibility:hidden;position:absolute;top:3000px;':'position:relative;'}"><p>[Project child report: fixture]</p><button aria-label="Open report" onclick="document.querySelector('#report').hidden=false">Report action</button></div></main><section id="report" aria-label="Report" hidden><pre>REPORT_OK</pre></section>`);
   if(hidden)await page.evaluate(()=>setTimeout(()=>{
    const top=document.createElement('button');top.textContent='Scroll to top';top.onclick=()=>{const row=document.querySelector<HTMLElement>('#row')!;row.style.contentVisibility='visible';row.style.position='relative';row.style.top='0';top.remove();};document.body.prepend(top);
   },250));
   // Helper must wait for the native control itself, rather than the test hiding that race.
   const report=await openUpgradeReport(page,join(directory,'events.jsonl'));
   expect(await report.locator('pre').innerText()).toBe('REPORT_OK');
  }finally{await browser.close();rmSync(directory,{recursive:true,force:true});}
 });
 it('scrolls normally when an offscreen row has no native history button',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'upgrade-report-')),browser=await chromium.launch({headless:true});
  try {const page=await reportPage(browser);
   await page.setContent(`<div style="height:2500px"></div><div><p>[Project child report: offscreen]</p><button aria-label="Open report" onclick="this.dataset.trusted=String(event.isTrusted);this.dataset.scrollY=String(window.scrollY);document.querySelector('#report').hidden=false">Open</button></div><section id="report" aria-label="Report" hidden><pre>REPORT_OK</pre></section>`);
   const report=await openUpgradeReport(page,join(directory,'events.jsonl'));expect(await report.locator('pre').innerText()).toBe('REPORT_OK');
   const action=page.getByRole('button',{name:'Open report',exact:true});
   expect(await action.getAttribute('data-trusted')).toBe('true');
   expect(Number(await action.getAttribute('data-scroll-y'))).toBeGreaterThan(0);
  }finally{await browser.close();rmSync(directory,{recursive:true,force:true});}
 });

});

it('settles native focus movement before mouse activation',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'upgrade-focus-')),browser=await chromium.launch({headless:true});
 try {
  const page=await reportPage(browser,{width:1680,height:1000});
  await page.setContent(`<div id="row" style="position:absolute;top:120px"><p>[Project child report: focus]</p><button aria-label="Open report" onfocus="document.querySelector('#row').style.top='350px'" onclick="document.querySelector('#report').hidden=false">Open</button></div><section id="report" aria-label="Report" hidden><pre>REPORT_OK</pre></section>`);
  const report=await openUpgradeReport(page,join(directory,'events.jsonl'));
  expect(await report.locator('pre').innerText()).toBe('REPORT_OK');
 }finally{await browser.close();rmSync(directory,{recursive:true,force:true});}
});
