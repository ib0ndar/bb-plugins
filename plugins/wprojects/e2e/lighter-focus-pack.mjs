import {upgradeLab} from './upgrade-lab.ts';import {chromium} from 'playwright';import {DatabaseSync} from 'node:sqlite';import {readFileSync,writeFileSync,existsSync} from 'node:fs';import assert from 'node:assert/strict';
const {data}=upgradeLab(),out=process.argv[2],f=JSON.parse(readFileSync(out+'/fixture.json'));
const db=new DatabaseSync(data+'/bb.db');for(const id of [f.coordinator,f.child])db.prepare("UPDATE pending_interactions SET status='interrupted',status_reason='Synthetic capture completed' WHERE id=?").run('accent-question-'+id);db.close();
const colors=(process.env.WPROJECTS_ACCENT_COLORS??'stone,sand,green,indigo,orange,red').split(',');assert(colors.every(c=>['stone','sand','green','indigo','orange','red'].includes(c)));
const b=await chromium.launch(),results=(existsSync(out+'/focus-styles.json')?JSON.parse(readFileSync(out+'/focus-styles.json','utf8')):[]).filter(r=>!colors.includes(r.color));
try{for(const color of colors){
 writeFileSync(`${data}/projects/${f.project}/presentation.json`,JSON.stringify({version:1,icon:'Folder',color}));
 for(const theme of ['light','dark'])for(const [width,height] of [[1680,1000],[390,844]]){
 const c=await b.newContext({viewport:{width,height},colorScheme:theme});const p=await c.newPage();
 try{
 await p.goto(`${process.env.BB_SERVER_URL}/projects/${f.project}/threads/${f.coordinator}`);await p.locator('[data-wp-neutral-divider]').waitFor();
 const root=p.locator('[data-wp-neutral-divider]').first(),editor=root.locator('[contenteditable="true"]').first();await editor.focus();
 const composer=await root.evaluate(root=>{const form=root.querySelector('[data-composer-box] form'),editor=root.querySelector('[contenteditable]');const s=getComputedStyle(form),e=getComputedStyle(editor);return {accent:getComputedStyle(root).getPropertyValue('--wp-accent'),border:s.borderColor,shadow:s.boxShadow,caret:e.caretColor,selection:getComputedStyle(editor,'::selection').backgroundColor,ring:s.getPropertyValue('--ring'),links:[...root.querySelectorAll('a')].map(e=>getComputedStyle(e).color)}});
 if(color!=='stone'){assert.equal(composer.shadow,'none');assert(composer.selection.includes('0.35'));assert(composer.accent.includes('50%'));}
 const button=root.locator('[data-composer-box] button').first();await button.focus();await p.waitForTimeout(200);
 const focused=await button.evaluate(e=>({ring:getComputedStyle(e).getPropertyValue('--ring'),shadow:getComputedStyle(e).boxShadow}));
 results.push({color,theme,width,height,composer,focused});writeFileSync(out+'/focus-styles.json',JSON.stringify(results,null,2));
 if(color==='green'){await editor.fill('Project focus and selection');await editor.evaluate(e=>{const r=document.createRange();r.selectNodeContents(e);const s=getSelection();s.removeAllRanges();s.addRange(r);e.focus();});await p.screenshot({path:`${out}/focus-green-${width}-${theme}.png`});}
 }finally{await c.close();}
 }
}}finally{await b.close();}
