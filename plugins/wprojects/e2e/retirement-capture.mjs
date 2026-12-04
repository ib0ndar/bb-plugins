// Same read fixtures against the installed previous/candidate bundle. Visual evidence only.
// node --experimental-strip-types e2e/retirement-capture.mjs before|after <out>
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {upgradeLab} from './upgrade-lab.ts';
import {readRetirementFixture} from './retirement-history.ts';
const lab=upgradeLab(),fixture=readRetirementFixture(lab),[phase,out]=process.argv.slice(2);
assert(['before','after'].includes(phase)&&out,'Expected before|after output');mkdirSync(out,{recursive:true});
const project=fixture.normal,coordinator=fixture.coordinator,children=[fixture.completed,fixture.unresolved,fixture.waiting];
const base=process.env.BB_SERVER_URL,browser=await chromium.launch({headless:true}),results=[];
try{
 const seed=await browser.newPage();
 const threads=await (await seed.request.get(base+'/api/v1/threads')).json();
 const bootstrap=await (await seed.request.get(base+'/api/v1/sidebar-bootstrap')).json();
 const envelope=await (await seed.request.post(base+'/api/v1/plugins/wprojects/rpc/state',{data:{threadId:coordinator}})).json();await seed.close();
 assert(envelope.ok&&envelope.result.enabled,'Enabled fixture state required');
 for(const [width,height,stem] of [[1680,1000,'results'],[390,844,'results'],...(phase==='after'?[[1680,1000,'partial-error'],[390,844,'empty']]:[])]){
  const context=await browser.newContext({viewport:{width,height},colorScheme:'dark',reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(20000);
  try{
   const now=Date.now(),ids=new Set(children),gone=stem==='empty';
   const rows=children.map((id,i)=>({...threads.find(t=>t.id===id),id,title:['Ship the reviewed change','Review the failed check','Prepare the follow-up'][i],status:'idle',runtime:{displayStatus:'idle'},hasPendingInteraction:false,createdAt:now-100000,updatedAt:now-1000*(i+1)}));
   const select=list=>[...list.filter(t=>!ids.has(t.id)&&t.parentThreadId!==coordinator),...(gone?[]:rows)];
   const boot=structuredClone(bootstrap);boot.projects.find(p=>p.id===project).threads=select(boot.projects.find(p=>p.id===project).threads);
   const outcomes=Object.fromEntries(rows.map(r=>[r.id,{since:r.updatedAt,ownerDirect:false,taskManaged:true,role:'builder',route:{hold:false,loop:false,retrying:false,retried:false,failedTwice:false,deliveryFailed:false}}]));
   const turnOutcomes=Object.fromEntries(rows.map((r,i)=>[r.id,{latestWorkTurn:`turn-${i}`,running:false,state:'outcome',hasAnyOutcome:true,outcome:{outcomeId:`result-${i}`,threadId:r.id,kind:i===1?'failure':'result',summary:i===1?'The gate needs a correction':'Reviewed and checked',createdAt:now-i}}]));
   await page.route('**/api/v1/sidebar-bootstrap',r=>r.fulfill({json:boot}));
   await page.route(/\/api\/v1\/threads(?:\?|$)/,r=>r.fulfill({json:select(threads)}));
   await page.route('**/api/v1/plugins/wprojects/rpc/state',r=>r.fulfill({json:{ok:true,result:{...envelope.result,outcomes:gone?{}:outcomes,turnOutcomes:gone?{}:turnOutcomes,questions:{},lastResults:{},directionCutover:0,implicitProfile:false,paused:false,configurationErrors:[],configurationNotices:[]}}}));
   await page.route('**/api/v1/plugins/wprojects/rpc/taskGates',r=>r.fulfill({json:{ok:true,result:{gates:Object.fromEntries(children.filter((_,i)=>stem!=='partial-error'||i!==2).map(id=>[id,{resolved:false,projectId:project}])),errors:stem==='partial-error'?[children[2]]:[]}}}));
   const writes=[];await page.route(/\/rpc\/(acceptResult|returnResult|setResolved)$/,r=>{writes.push(r.request().url());return r.abort();});
   await page.goto(`${base}/projects/${project}/threads/${coordinator}`);
   const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('button',{name:/^Tasks/}).first()).first().waitFor();if(await skip.isVisible())await skip.click();
   if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();
   const panel=page.getByTestId('overview');await panel.waitFor();
   if(width===1680){const separator=page.getByRole('separator').first(),box=await separator.boundingBox();if(box){await page.mouse.move(box.x,500);await page.mouse.down();await page.mouse.move(width-440,500,{steps:8});await page.mouse.up();}}
   if(phase==='before')await panel.getByTestId('verdict-accept').first().waitFor();
   else{
    if(stem==='results')await panel.getByTestId('group-ready').getByRole('button',{name:'Show or hide Idle',exact:true}).waitFor();
    if(stem==='partial-error')await panel.getByText('Could not verify some task states.',{exact:false}).waitFor();
    if(stem==='empty')await panel.getByTestId('overview-empty').waitFor();
    assert.equal(await panel.locator('[data-testid^="verdict"],[data-testid="resolve-all-ready"],[data-testid="ready-confirm"]').count(),0);
    if(stem==='results')for(const id of children)assert.equal(await panel.locator(`button[data-thread-id="${id}"]`).count(),1,'One ordinary row per task');
   }
   await page.evaluate(()=>document.fonts.ready);await page.waitForTimeout(400);await page.mouse.move(0,0);
   const geometry=await panel.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));assert(geometry.scroll<=geometry.width+1,'Horizontal overflow');assert.equal(writes.length,0);
   const name=`${phase}-${stem}-${width}.png`;await page.screenshot({path:join(out,name),animations:'disabled'});
   writeFileSync(join(out,name.replace('.png','.txt')),await panel.innerText());results.push({phase,stem,width,name,geometry,mockedReads:true,writes});
   if(phase==='after'&&stem==='empty'){
    await panel.getByTestId('new-direction-button').click();await page.getByTestId('new-start').waitFor();
    const actions=page.locator('.wp-new-actions');
    const layout=await actions.evaluate(el=>{const style=getComputedStyle(el);return {display:style.display,direction:style.flexDirection,gap:style.gap};});
    assert.equal(layout.display,'flex');assert.equal(layout.direction,'column-reverse');assert.equal(layout.gap,'8px');
    await page.screenshot({path:join(out,'after-new-task-phone.png'),animations:'disabled'});results.push({phase,stem:'new-task-phone',layout,mockedReads:true,writes});
   }
  }finally{await context.close();writeFileSync(join(out,`${phase}-captures.json`),JSON.stringify(results,null,2));}
 }
}finally{await browser.close();}
