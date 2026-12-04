// Installed isolated bb UI with synthetic read responses. Never changes live task records.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const lab=upgradeLab(),out=process.argv[2],before=process.argv.includes('--before');
if(!out)throw Error('Output directory required');mkdirSync(out,{recursive:true});
const fixturePath=join(out,'fixture.json');let fixture;
if(existsSync(fixturePath))fixture=JSON.parse(readFileSync(fixturePath));
else {
 const repo=join(lab.data,'waiting-screens');mkdirSync(repo);execFileSync('git',['init','-q',repo]);
 const project=lab.json(['project','create','--name','Waiting screen fixture','--root',repo,'--json']).id;
 lab.cli(['wprojects','enable',project]);
 const spawn=(title,parent)=>{const id=lab.json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Parked synthetic screen fixture.','--send-at','7d','--json']).id;for(const q of lab.json(['thread','queue','list',id,'--json']))lab.cli(['thread','queue','delete',id,q.id]);return id;};
 const coordinator=spawn('Waiting for you');
 lab.cli(['wprojects','coordinator',project,'--thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
 const titles=['Макет экрана «Роли»','Сверка маршрутов',...Array.from({length:10},(_,i)=>`Пакет ${i+3}: проверка результата`)];
 fixture={project,coordinator,titles,children:titles.map(title=>spawn(title,coordinator))};writeFileSync(fixturePath,JSON.stringify(fixture,null,2));
}
const {project,coordinator,children,titles}=fixture;lab.project(project);
if(lab.json(['thread','show',coordinator,'--json']).thread.projectId!==project)throw Error('Wrong fixture coordinator');
const browser=await chromium.launch({headless:true});const results=[];
try {
 const seed=await browser.newPage(),base=process.env.BB_SERVER_URL;
 const baseThreads=await (await seed.request.get(base+'/api/v1/threads')).json();
 const bootstrap=await (await seed.request.get(base+'/api/v1/sidebar-bootstrap')).json();
 const envelope=await (await seed.request.post(base+'/api/v1/plugins/wprojects/rpc/state',{data:{threadId:coordinator}})).json();await seed.close();
 if(!envelope.ok||!envelope.result?.enabled)throw Error('Missing enabled fixture state');
 for(const [width,height] of [[1680,1000],[390,844]])for(const stem of (before?['before']:['S1','S2','S3','S6','S7','S8','S9','S11','S15'])){
  const context=await browser.newContext({viewport:{width,height},colorScheme:'dark',reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(15000);
  const now=Date.now(),indexes=stem==='S1'||stem==='S7'?[]:stem==='S15'?children.map((_,i)=>i):stem==='S3'||stem==='before'||stem==='S11'?[0,1]:[0];
  const rows=indexes.map(i=>({...baseThreads.find(t=>t.id===children[i]),status:'idle',runtime:{displayStatus:'idle'},hasPendingInteraction:['before','S2','S3','S6','S15'].includes(stem)&&(stem!=='S3'||i===0),queuedWork:'none',createdAt:now-100000,updatedAt:now-1000*(i+1)}));
  const outcomes=Object.fromEntries(rows.map(r=>[r.id,{since:r.updatedAt,ownerDirect:false,taskManaged:true,role:'builder',route:{hold:false,loop:stem==='S9',retrying:false,retried:false,failedTwice:stem==='S8'||stem==='S3'&&r.id===children[1],failureId:`request-${r.id}`,deliveryFailed:false}}]));
  const questions=Object.fromEntries(rows.filter(r=>r.hasPendingInteraction).map(r=>[r.id,stem==='S6'?{kind:'approval',text:'Waiting for approval'}:{kind:'user_question',text:'Какой вариант макета выбрать для следующей проверки?'}]));
  if(stem==='S7'){questions[coordinator]={kind:'user_question',text:'Choice'};outcomes[coordinator]={since:now,ownerDirect:false};}
  const turnOutcomes=stem==='S11'?Object.fromEntries(rows.map((r,i)=>[r.id,{latestWorkTurn:`turn-${i}`,running:false,state:'outcome',hasAnyOutcome:true,outcome:{outcomeId:`outcome-${i}`,threadId:r.id,kind:i?'failure':'result',summary:i?'Проверка выявила несовместимый маршрут':'Макет и проверки готовы',createdAt:now-i}}])):{};
  if(stem==='S8'||stem==='S3'){const id=children[stem==='S3'?1:0];turnOutcomes[id]={latestWorkTurn:'failed-turn',running:false,state:'outcome',hasAnyOutcome:true,outcome:{outcomeId:'failed',threadId:id,kind:'failure',summary:'e2e не прошёл: лаборатория без входа',createdAt:now}};}
  const ids=new Set(children),select=arr=>[...arr.filter(t=>!ids.has(t.id)).map(t=>t.id===coordinator?{...t,hasPendingInteraction:stem==='S7'}:t),...rows];
  const boot=structuredClone(bootstrap);boot.projects.find(p=>p.id===project).threads=select(boot.projects.find(p=>p.id===project).threads);
  const state={...envelope.result,outcomes,questions,turnOutcomes,lastResults:{},directionCutover:0,implicitProfile:false,paused:false,configurationErrors:[],configurationNotices:[],limits:{spawns:{used:0},children:{used:0},perProvider:[]},reachedCaps:[]};
  await page.route('**/api/v1/sidebar-bootstrap',r=>r.fulfill({json:boot}));
  await page.route(/\/api\/v1\/threads(?:\?|$)/,r=>r.fulfill({json:select(baseThreads)}));
  await page.route('**/api/v1/plugins/wprojects/rpc/state',r=>r.fulfill({json:{ok:true,result:state}}));
  await page.route('**/api/v1/plugins/wprojects/rpc/taskGates',r=>r.fulfill({json:{ok:true,result:{gates:Object.fromEntries(children.map(id=>[id,{resolved:false,projectId:project}])),errors:[]}}}));
  try {
   await page.goto(`${base}/projects/${project}/threads/${coordinator}`);
   const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('button',{name:/^Tasks/}).first()).first().waitFor();if(await skip.isVisible())await skip.click();
   if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();
   const panel=page.getByTestId('overview');await panel.waitFor();
   if(width===1680){const separator=page.getByRole('separator').first();if(await separator.count()){const box=await separator.boundingBox();if(box){await page.mouse.move(box.x,500);await page.mouse.down();await page.mouse.move(width-440,500,{steps:8});await page.mouse.up();}}}
   if(!before){
    if(stem==='S1')await page.getByTestId('overview-empty').waitFor();
    else if(stem==='S11')await panel.getByText('Done · 2',{exact:true}).waitFor();
    else {await panel.getByRole('button',{name:'Collapse Waiting for you'}).waitFor();if(stem==='S2')await panel.getByRole('button',{name:'Collapse Waiting for you'}).click();}
   }else await page.getByTestId('group-needsYou').waitFor();
   await page.evaluate(()=>document.fonts.ready);await page.mouse.move(0,0);
   const bounds=await panel.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));if(bounds.scroll>bounds.width+1)throw Error('Horizontal overflow');
   const rowIds=await panel.getByTestId('row').evaluateAll(els=>els.map(el=>el.dataset.threadId));if(new Set(rowIds).size!==rowIds.length)throw Error('Duplicate thread rows '+JSON.stringify(rowIds));
   const name=`${stem}-dark-${width}.png`;await page.screenshot({path:join(out,name)});
   writeFileSync(join(out,name.replace('.png','.txt')),await panel.innerText());
   const scroll=await page.locator('.wp-waiting-entries').evaluateAll(els=>els.map(el=>({height:el.clientHeight,scroll:el.scrollHeight})));
   if(stem==='S15'&&!scroll.some(x=>x.scroll>x.height))throw Error('Long list does not scroll');
   results.push({stem,width,height,name,bounds,scroll});
  }catch(error){results.push({stem,width,error:String(error)});await page.screenshot({path:join(out,`error-${stem}-${width}.png`)});writeFileSync(join(out,`error-${stem}-${width}.txt`),await page.locator('body').innerText());}
  finally{await context.close();writeFileSync(join(out,before?'before-results.json':'results.json'),JSON.stringify(results,null,2));}
 }
 console.log(`${results.filter(r=>!r.error).length} captures; ${results.filter(r=>r.error).length} failures`);if(results.some(r=>r.error))process.exitCode=1;
}finally{await browser.close();}
