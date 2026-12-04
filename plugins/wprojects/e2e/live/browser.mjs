import assert from 'node:assert/strict';
import {until} from './harness.mjs';
// Host fixed-tab accessible name (PluginThreadFixedTabs.tsx), distinct from title.
export const fixedTabButtonName=title=>`Show ${title.toLowerCase()} panel`;
// Reveal through native controls; context details may portal outside chat-root.
// Every operation consumes the caller's single visibility budget.
export async function revealQueueRow(page,root,id,{timeout=4000}={}){
 const end=performance.now()+timeout;
 const remaining=()=>{const ms=end-performance.now();assert(ms>0,'Timeout revealing queued row');return ms;};
 const selector=`[data-queued-message-id=${JSON.stringify(id)}]`;
 const direct=root.locator(selector).filter({visible:true}).last();
 if(await direct.isVisible())return direct;
 await root.locator(`[role="toolbar"][aria-label="Thread context summary"] button[data-context-category="queue"], button[aria-label="Toggle queued messages"], ${selector}`).filter({visible:true}).first().waitFor({timeout:remaining()});
 const category=root.getByRole('toolbar',{name:'Thread context summary',exact:true}).locator('button[data-context-category="queue"]');
 let owner=root;
 if(await category.isVisible()){
  const controls=await category.getAttribute('aria-controls',{timeout:remaining()});assert(controls,'Queue disclosure has no owned panel');
  if(await category.getAttribute('aria-expanded',{timeout:remaining()})!=='true')await category.click({timeout:remaining()});
  owner=page.locator(`[role="region"][aria-label="Thread context"][id=${JSON.stringify(controls)}]`);
  await owner.waitFor({timeout:remaining()});
 }else{
  const toggle=root.getByRole('button',{name:'Toggle queued messages',exact:true});
  if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded',{timeout:remaining()})==='false')await toggle.click({timeout:remaining()});
 }
 const row=owner.locator(selector).filter({visible:true}).last();await row.waitFor({timeout:remaining()});return row;
}
// Re-resolve locators after React remount. Require two animation frames with
// the same connected editable node and expected value before returning.
export async function composer(root,selector='[data-promptbox-editor-content] [contenteditable="true"]'){
 const editor=root.locator(selector).filter({visible:true}).last();
 await until(async()=>{
  try{return await editor.evaluate(async el=>{
   const tick=()=>new Promise(r=>requestAnimationFrame(r));await tick();await tick();
   return el.isConnected&&el.isContentEditable&&el.getBoundingClientRect().width>0;
  });}catch{return false;}
 },'settled composer');return editor;
}
export async function boardVisible(board){
 await board.waitFor({state:'visible',timeout:30000});
 await until(()=>board.evaluate(async el=>{
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  return el.isConnected&&el.getBoundingClientRect().height>0&&!el.querySelector('[aria-busy="true"]');
 }),'visible settled board');return board;
}
export async function nativeSelection(page,text){
 await until(()=>page.evaluate(text=>{
  const selection=getSelection();return selection&&!selection.isCollapsed&&selection.toString()===text;
 },text),'native selection settled');
 // A frame boundary catches selection collapsed by the click's rerender.
 await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
 assert.equal(await page.evaluate(()=>getSelection()?.toString()),text);
}
// CDP trace EventDispatch.ts and Network timestamps share Chrome's monotonic
// clock. Only an unambiguous actual click event establishes the ordering boundary.
// This helper uses neither ResourceTiming nor request interception.
export async function clickTrace(page,action,{matches=()=>true,evidencePath}={}){
 const cdp=await page.context().newCDPSession(page),requests=[],events=[];
 let error,started=false;
 cdp.on('Network.requestWillBeSent',event=>{if(matches(event.request.url))requests.push({url:event.request.url,timestamp:event.timestamp,requestId:event.requestId});});
 cdp.on('Tracing.dataCollected',({value})=>events.push(...value));
 try{
  await cdp.send('Network.enable');
  await cdp.send('Tracing.start',{categories:'devtools.timeline,blink.user_timing',transferMode:'ReportEvents'});started=true;
  await action();
 }catch(e){error=e;}finally{
  try{
   if(started){
    let timer;
    const finished=new Promise((done,reject)=>{
     cdp.once('Tracing.tracingComplete',()=>{clearTimeout(timer);done();});
     timer=setTimeout(()=>reject(Error('CDP trace settlement timeout')),10000);
    });
    // Observe rejection even if Tracing.end itself fails before awaiting finished.
    finished.catch(()=>{});try{await cdp.send('Tracing.end');await finished;}finally{clearTimeout(timer);}
   }
  }catch(e){error??=e;}finally{await cdp.detach().catch(e=>{error??=e;});}
 }
 const clicks=events.filter(e=>e.name==='EventDispatch'&&e.ph==='X'&&e.args?.data?.type==='click');
 const clickAt=clicks.length===1?clicks[0].ts/1e6:null;
 const evidence={clickAt,requests,events,afterClick:clickAt===null?null:requests.filter(r=>r.timestamp>=clickAt)};
 if(clickAt===null)error??=Error('CDP ordering requires exactly one actual click dispatch');
 if(evidencePath){const {writeFileSync}=await import('node:fs');writeFileSync(evidencePath,JSON.stringify(evidence,null,2));}
 if(error){error.evidence=evidence;throw error;}
 return evidence;
}
