import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {verifiedLab,observeContinuity,finishContinuity,assertContinuous,realLockSnapshot} from './pending-send-proof.mjs';
import {upgradeLab} from '../../upgrade-lab.ts';
import {verifySource,assertPackageBinding,assertFrontendBytes} from './pending-send-binding.mjs';
import {composer,fixedTabButtonName} from '../browser.mjs';
import {clearParkedSeed} from '../harness.mjs';
export const selectors={native:'[data-thread-chat]',embedded:'[data-pending-proof-embedded]',items:'[data-timeline-row-id], [data-queued-message-row]',editor:'[data-promptbox-editor-content] [contenteditable="true"]'};
export const delay=ms=>new Promise(r=>setTimeout(r,ms));
export async function until(fn,why,ms=15000){const end=Date.now()+ms;do{const value=await fn();if(value)return value;await delay(50);}while(Date.now()<end);throw Error('Timeout: '+why);}
export function parkedThread(lab,project,title){
  const source=lab.json(['project','show',project,'--json']).sources[0].path;
  const id=lab.json(['thread','spawn','--project',project,'--environment',source,'--provider','pending-proof-scripted','--model','proof','--reasoning-level','low','--permission-mode','full','--title',title,'--prompt','Synthetic parked pending-proof fixture.','--send-at','7d','--json'],project).id;
  clearParkedSeed(lab,project,id);
  return id;
}
export function openFixture(out){
 const identity=verifiedLab(process.env.WPROJECTS_PENDING_RUNTIME_SHA),lab=upgradeLab();
 const project=lab.project(process.env.WPROJECTS_E2E_PROJECT);
 const control=join(lab.data,'pending-proof-control');mkdirSync(control,{recursive:true});mkdirSync(out,{recursive:true});
 const evidence={identity,project,checks:[],phases:{},limits:[],missing:[],errors:[]};
 const save=()=>writeFileSync(join(out,'receipt.json'),JSON.stringify(evidence,null,2));save();
 const note=(name,value)=>{evidence.checks.push({name,value,at:Date.now()});save();};
 const db=new DatabaseSync(join(lab.data,'bb.db'),{readOnly:true});
 const api=async(page,thread,suffix,method='GET',body)=>{
   const response=await page.request.fetch(`${process.env.BB_SERVER_URL}/api/v1/threads/${thread}/${suffix}`,{method,...(body===undefined?{}:{data:body}),...(lab.heldBudget?{timeout:lab.heldBudget.remaining()}:{} )});
   assert(response.ok(),`${method} ${suffix}: ${response.status()}`);return response.json();
 };
 const parked=title=>parkedThread(lab,project,title);
 const arm=(options={})=>{
  const token='prepare-'+randomUUID();const input=join(control,token+'.json');writeFileSync(input,JSON.stringify({directory:control,token,...options}));
  lab.cli(['plugin','rpc','call','pending-proof','arm','--input-file',input,'--json'],project);
  return {token,entered:()=>existsSync(join(control,token+'.entered')),release:()=>writeFileSync(join(control,token+'.release'),'released by independent driver\n'),receipt:()=>JSON.parse(readFileSync(join(control,token+'.entered'),'utf8'))};
 };
 const assertUnadmitted=(thread,submission)=>{
  assert(!db.prepare('SELECT id FROM queued_thread_messages WHERE id=?').get('qsub_'+submission));
  const rows=db.prepare('SELECT data FROM events WHERE thread_id=?').all(thread);
  assert(!rows.some(row=>row.data.includes(submission)),'Submission persisted before resolver released');
 };
 return {lab,project,control,evidence,note,save,db,api,parked,arm,assertUnadmitted,out};
}
export async function mount(page,fixture,thread,surface){
 await page.goto(`${process.env.BB_SERVER_URL}/projects/${fixture.project}/threads/${thread}`);
 const skip=page.getByRole('button',{name:'Skip setup',exact:true});if(await skip.isVisible())await skip.click();
 if(surface==='embedded'){
  const tab=page.getByRole('button',{name:fixedTabButtonName('Pending proof'),exact:true});
  if(!await tab.isVisible()){const panel=page.getByRole('button',{name:/^Show right panel/}).first();if(await panel.isVisible())await panel.click();}
  await tab.click();
 }
 const root=page.locator(selectors[surface]).filter({visible:true}).last();await root.waitFor();return root;
}
export async function compose(root,text,mention=false,budget){
 const run=fn=>budget?budget.step(root.page(),fn):fn();
 const editor=await run(()=>composer(root,selectors.editor));await run(()=>editor.fill(''));
 if(mention){await run(()=>editor.pressSequentially('@Pending proof'));const page=root.page();await run(()=>page.getByText('Pending proof barrier',{exact:true}).click());await run(()=>editor.press('End'));await run(()=>editor.pressSequentially(' '+text));}
 else await run(()=>editor.fill(text));
 return editor;
}
export async function captureSend(page,thread,editor){
 const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===`/api/v1/threads/${thread}/send`,{timeout:30000});
 await editor.press('Enter');return response;
}
export async function matchingSend(page,thread,action){
 const request=page.waitForRequest(r=>r.method()==='POST'&&new URL(r.url()).pathname===`/api/v1/threads/${thread}/send`);
 await action();return request;
}
export async function refreshReads(page,fixture,thread){
 const full=await fixture.api(page,thread,'timeline?segmentLimit=40');
 assert(Array.isArray(full.rows),'Actual SDK full.rows required');
 // Exact server tag obtained from full response, not an invented delta tag.
 const tag=full.tag;
 assert(tag,'Full timeline must expose actual afterTag; inspect final response if changed');
 const delta=await fixture.api(page,thread,'timeline?afterTag='+encodeURIComponent(tag));assert(delta.delta,'Actual delta response required');assert.equal(delta.delta.afterTag,tag);
 return {full,delta};
}
