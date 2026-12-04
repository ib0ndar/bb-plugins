// Actual isolated bb UI, synthetic read responses for deterministic status/error states.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const lab=upgradeLab();const out=process.argv[2];if(!out)throw Error('Output required');mkdirSync(out,{recursive:true});
let fixture;
if(existsSync(join(out,'fixture.json')))fixture=JSON.parse(readFileSync(join(out,'fixture.json')));
else {
 const repo=join(lab.data,'status-screens');mkdirSync(repo);execFileSync('git',['init','-q',repo]);
 const project=lab.json(['project','create','--name','Status screen fixture','--root',repo,'--json']).id;lab.cli(['wprojects','enable',project]);
 const spawn=(title,parent)=>{const id=lab.json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Parked synthetic screen fixture.','--send-at','7d','--json']).id;for(const q of lab.json(['thread','queue','list',id,'--json']))lab.cli(['thread','queue','delete',id,q.id]);return id;};
 const coordinator=spawn('Task status model');lab.cli(['wprojects','coordinator',project,'--thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
 const titles=['Choose the upgrade baseline','Build the status groups','Capture acceptance evidence','Review the archive migration','Run the upgrade gate','Define the five task statuses','Review the close guards'];
 const children=titles.map(title=>spawn(title,coordinator));fixture={project,coordinator,children,titles};writeFileSync(join(out,'fixture.json'),JSON.stringify(fixture,null,2));
}
const {project,coordinator,children,titles}=fixture;
lab.project(project);
if(lab.json(['thread','show',coordinator,'--json']).thread.projectId!==project)throw Error('Fixture coordinator mismatch');
const browser=await chromium.launch({headless:true});
const requested=process.env.STATUS_STEMS?.split(',');
const results=requested && existsSync(join(out,'results.json')) ? JSON.parse(readFileSync(join(out,'results.json'))).filter(r=>!requested.includes(r.stem)) : [];
const mockups=new URL('../../../openspec/changes/task-status-model/evidence/screens/',import.meta.url).pathname;
try {
 const seed=await browser.newPage();
 const baseThreads=await (await seed.request.get(process.env.BB_SERVER_URL+'/api/v1/threads')).json();
 const bootstrap=await (await seed.request.get(process.env.BB_SERVER_URL+'/api/v1/sidebar-bootstrap')).json();
 const stateEnvelope=await (await seed.request.post(process.env.BB_SERVER_URL+'/api/v1/plugins/wprojects/rpc/state',{data:{threadId:coordinator}})).json();
 await seed.close();
 const stems=process.env.STATUS_STEMS?.split(',') ?? ['mixed','idle','expanded','five','one','done','done-expanded','long','reasons','runtime','empty','loading','error','partial','unknown','checking','refresh-error','open-error'];
 for(const [width,height] of (process.env.STATUS_DARK_DESKTOP_ONLY ? [[1680,1000]] : [[1680,1000],[390,844]]))for(const theme of (process.env.STATUS_DARK_DESKTOP_ONLY ? ['dark'] : ['dark','light']))for(const stem of stems){
  const context=await browser.newContext({viewport:{width,height},colorScheme:theme,reducedMotion:'reduce'});const page=await context.newPage();page.setDefaultTimeout(12000);
  const statuses=['needs-you','working','working','needs-attention','blocked','done','done'];
  let indexes=stem==='empty'||stem==='loading'||stem==='error'?[]:stem==='five'?[0,1,3,4,5]:stem==='one'||stem==='refresh-error'?[1]:stem==='done'?[5,6]:stem==='long'?[0,4]:['unknown','checking','open-error','idle'].includes(stem)?[0]:stem==='partial'?[0,5]:stem==='reasons'?[0,1,2,4]:stem==='runtime'?[0,1,2,3,4,5]:[0,1,2,3,4,5,6];
  const rows=indexes.map(i=>({...baseThreads.find(t=>t.id===children[i]),status:i===1?'active':'idle',hasPendingInteraction:false,updatedAt:Date.now()-[0,2,4,8,12,18,24][i]*60000,createdAt:Date.now()-6000000}));
  const descriptions=['Which release should the upgrade check use?','Implementing the approved task classification.','Next: render the isolated lab screenshots.','ended without a result','prepare the aged-data fixture','Status model and server checks completed.','Changes requested; review completed.'];
  rows.forEach(r=>r.runtime={...r.runtime,displayStatus:r.status});
  const outcomes=Object.fromEntries(indexes.map(i=>[children[i],{source:'declared',state:statuses[i]==='done'?'done':statuses[i]==='blocked'?'blocked':statuses[i]==='needs-you'?'needs-owner':'continuing',since:1,ownerDirect:false,taskStatus:statuses[i],nextActor:statuses[i]==='needs-you'?'owner':statuses[i]==='working'?'agent':statuses[i]==='done'?null:'coordinator',question:i===0?descriptions[i]:undefined,next:statuses[i]==='working'?descriptions[i]:undefined,summary:statuses[i]==='done'?descriptions[i]:undefined,taskReason:statuses[i]==='blocked'||statuses[i]==='needs-attention'?descriptions[i]:undefined}]));
  if(stem==='long'){
   rows[0].title='Choose the acceptance baseline for the task-status-model upgrade across archived and unresolved descendants';outcomes[children[0]].question='Should the upgrade gate cover the previous released version and all aged child states before implementation begins? Reply in the thread.';
   rows[1].title='Prepare synthetic aged data for the task-status-model upgrade verification';Object.assign(outcomes[children[4]],{nextActor:'Infrastructure team',action:'restore access to the isolated fixture environment and provide a replacement for unavailable-artifact-0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz.',reason:'The previous fixture is unavailable.'});outcomes[children[4]].taskReason=outcomes[children[4]].action;
  }
  if(stem==='reasons')rows.forEach((r,n)=>{r.title=['Check execution','Close the finished task','Find the blocker owner','Restore fixture access'][n];Object.assign(outcomes[r.id],{taskStatus:n===3?'blocked':'needs-attention',nextActor:n===3?'Infrastructure team':'coordinator',taskReason:['Error','finished, not closed · open subthread: Upgrade checks','blocker names no one','restore access to the fixture environment'][n],question:undefined,next:undefined});});
  if(stem==='runtime')rows.forEach((r,n)=>{r.title=['Build the view','Start the reviewer','Stop the old run','Wait for capacity','Render screenshots','Await scheduled continuation'][n];r.status=['active','starting','stopping','pending','idle','idle'][n];r.runtime={...r.runtime,displayStatus:r.status};r.activity=n===4?{...r.activity,activeBackgroundCommandCount:1}:r.activity;Object.assign(outcomes[r.id],{taskStatus:'working',nextActor:'agent',next:n===5?'Next: check again after the declared wait.':'Next: Agent'});});
  if(stem==='mixed'){rows.forEach(r=>{r.status='active';r.runtime={...r.runtime,displayStatus:'active'};Object.assign(outcomes[r.id],{taskStatus:'working'});});outcomes[children[2]].taskManaged=false;rows[2].parentThreadId=children[1];}
  if(stem==='idle'){rows[0].title='Finished turn, runtime idle';outcomes[children[0]]={source:'none',state:null,since:1,ownerDirect:false,taskStatus:'working',taskReason:'waiting for outcome reply',nextActor:'agent'};}
  if(stem==='unknown'||stem==='checking'){rows[0].title='Verify the status read model';delete outcomes[children[0]];}
  const targetIds=new Set(children);const selectThreads=arr=>[...arr.filter(t=>!targetIds.has(t.id)),...rows];
  const currentBootstrap=structuredClone(bootstrap);const proj=currentBootstrap.projects.find(p=>p.id===project);proj.threads=selectThreads(proj.threads);
  const state={...stateEnvelope.result,outcomes,implicitProfile:false,paused:false,configurationNotices:[],configurationErrors:[],lastResults:{}};
  let failRefresh=false;
  await page.route('**/api/v1/sidebar-bootstrap',route=>stem==='loading'?new Promise(()=>{}):stem==='error'?route.fulfill({status:500,json:{error:'Synthetic fixture read failure'}}):route.fulfill({json:currentBootstrap}));
  await page.route('**/api/v1/threads?*',route=>{
   const query=new URL(route.request().url()).search;
   if(stem==='partial'&&query.includes('archived'))return route.fulfill({status:500,json:{error:'Synthetic archive failure'}});
   return stem==='loading'?new Promise(()=>{}):stem==='error'?route.fulfill({status:500,json:{error:'Synthetic fixture read failure'}}):route.fulfill({json:selectThreads(baseThreads)});
  });
  await page.route('**/api/v1/threads',route=>stem==='loading'?new Promise(()=>{}):stem==='error'?route.fulfill({status:500,json:{error:'Synthetic fixture read failure'}}):route.fulfill({json:selectThreads(baseThreads)}));
  await page.route('**/api/v1/plugins/wprojects/rpc/state',route=>stem==='checking'?new Promise(()=>{}):stem==='unknown'||failRefresh?route.abort():route.fulfill({json:{ok:true,result:state}}));
  await page.route('**/api/v1/plugins/wprojects/rpc/taskGates',route=>route.fulfill({json:{ok:true,result:{gates:Object.fromEntries(children.map(id=>[id,{resolved:outcomes[id]?.taskStatus==='done',projectId:project}])),errors:[]}}}));
  if(stem==='mixed')await page.route('**/api/v1/plugins/wprojects/rpc/threadDetails',route=>route.fulfill({json:{ok:true,result:{details:Object.fromEntries(children.map((id,i)=>[id,{model:i===1?'gpt-6.1-sol-long-model-name-for-mobile-truncation':i===2?'claude-sonnet-5-5':'gpt-6.1-sol',effort:'high',serviceTier:i===1?'fast':'default'}]))}}}));
  if(stem==='open-error')await page.route('**/api/v1/plugins/wprojects/rpc/cardTarget',route=>route.abort());
  try{
   await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
   const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('button',{name:/^Tasks/}).first()).first().waitFor();if(await skip.isVisible())await skip.click();
   if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();
   await page.getByTestId('overview').waitFor();
   if(width===1680){const separator=page.getByRole('separator').first();if(await separator.count()){const box=await separator.boundingBox();if(box){await page.mouse.move(box.x,500);await page.mouse.down();await page.mouse.move(width-440,500,{steps:8});await page.mouse.up();}}}
   if(stem==='refresh-error'){await page.getByTestId('row').first().waitFor();failRefresh=true;await page.getByText('Couldn’t refresh tasks. Showing last known tasks.',{exact:false}).waitFor();}
   if(stem==='done-expanded')await page.getByRole('button',{name:'Show or hide Done'}).click();
   if(stem==='open-error'){await page.getByTestId('row').first().click({modifiers:['Control']});await page.getByTestId('row-error').waitFor();}
   await page.waitForTimeout(['loading','error','checking'].includes(stem)?1000:350);
   if(stem==='empty')await page.getByTestId('overview-empty').waitFor();
   if(stem==='loading')await page.getByTestId('overview-loading').waitFor();
   if(stem==='error')await page.getByTestId('overview-error').waitFor();
   await page.evaluate(()=>document.fonts.ready);await page.mouse.move(0,0);
   const overflow=await page.getByTestId('overview').evaluate(el=>({client:el.clientWidth,scroll:el.scrollWidth}));
   if(overflow.scroll>overflow.client+1)throw Error('Horizontal overflow '+JSON.stringify(overflow));
   for(const meta of await page.getByTestId('row-meta').all())if(await meta.evaluate(el=>el.getBoundingClientRect().height)>18)throw Error('Metadata wraps beyond second line');
   const name=`${stem}-${theme}-${width}x${height}.png`;await page.screenshot({path:join(out,name),animations:'disabled'});
   const text=await page.getByTestId('overview').innerText();
   if(await page.getByLabel('Threads view').count())throw Error('Retired view switch');
   const doneHeading=page.getByRole('button',{name:'Show or hide Done',exact:true});
   if(await doneHeading.count() && await doneHeading.getAttribute('aria-expanded') !== (stem==='done-expanded'?'true':'false'))throw Error('Unexpected Done disclosure');
   for(const name of ['Needs you','Working','Needs attention','Blocked']){const heading=page.getByRole('button',{name:'Show or hide '+name,exact:true});if(await heading.count() && await heading.getAttribute('aria-expanded')!=='true')throw Error('Unexpected collapsed '+name);}

   const required={five:['Needs attention','Blocked','Done'],one:['Working'],done:['Done'],'done-expanded':['Done','Define the five task statuses'],idle:['Needs attention'],runtime:['Working','Needs attention'],empty:['No tasks yet'],loading:['Loading tasks…'],error:['Couldn’t load the tasks.'],partial:['1','Couldn’t load archived tasks.'],unknown:['Status unavailable'],checking:['Checking task status…'],'refresh-error':['Couldn’t refresh tasks. Showing last known tasks.','Build the status groups'],'open-error':['Could not open the task. Try again.']}[stem] ?? [];
   for(const copy of required)if(!text.includes(copy))throw Error('Required state copy missing: '+copy);
   if(stem==='mixed' && await page.getByRole('button',{name:'Show or hide Working',exact:true}).count()!==1)throw Error('Duplicate Working sections');
   if(await page.locator('.wp-task-status').count())throw Error('Repeated status word');
   if(await page.locator('.wp-task-runtime').count())throw Error('Redundant runtime badge');
   if(stem==='idle' && await page.getByTestId('overview').locator('.wp-status-spin').count())throw Error('Idle spinner');
   const colours=[];
   for(const label of await page.locator('[data-group-label]').all()){
    const measure=()=>label.evaluate(el=>{
     const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});
     const rgb=colour=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=colour;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3);};
     let bg='rgb(255,255,255)';for(let node=el;node;node=node.parentElement){const c=getComputedStyle(node).backgroundColor;if(c!=='rgba(0, 0, 0, 0)'&&c!=='transparent'){bg=c;break;}}
     const lum=c=>rgb(c).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);
     const fg=getComputedStyle(el).color,a=lum(fg),b=lum(bg);
     return {group:el.dataset.groupLabel,fg,bg,contrast:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
    });
    colours.push({...await measure(),hover:false});await label.hover();colours.push({...await measure(),hover:true});await page.mouse.move(0,0);
   }
   results.push({stem,theme,width,height,name,overflow,text,colours});
   if(colours.some(c=>c.contrast<4.5))throw Error('Header contrast below AA: '+JSON.stringify(colours.filter(c=>c.contrast<4.5)));
  }catch(error){results.push({stem,theme,width,height,error:String(error)});await page.screenshot({path:join(out,`failure-${stem}-${theme}-${width}.png`)});writeFileSync(join(out,`failure-${stem}-${theme}-${width}.txt`),await page.locator('body').innerText());}
  finally{await context.close();writeFileSync(join(out,'results.json'),JSON.stringify(results,null,2));}
 }
 const pairs=results.filter(r=>!r.error&&existsSync(join(mockups,r.name))).map(r=>`<article><h2>${r.name}</h2><div><figure><figcaption>Approved mockup</figcaption><img src="${join(mockups,r.name)}"></figure><figure><figcaption>Installed lab UI (synthetic reads)</figcaption><img src="${r.name}"></figure></div></article>`).join('');
 writeFileSync(join(out,'comparison.html'),`<!doctype html><meta charset="utf-8"><title>Stage B side by side</title><style>body{background:#161719;color:#eee;font:14px system-ui}article{margin:30px 0}article>div{display:flex;gap:16px}figure{margin:0;min-width:0;flex:1}img{width:100%;height:auto;border:1px solid #555}figcaption{margin:8px}</style><h1>Approved mockups / installed isolated lab</h1>${pairs}`);
 console.log(`${results.filter(r=>!r.error).length} captures; ${results.filter(r=>r.error).length} failures`);
 if(results.some(r=>r.error))process.exitCode=1;
}finally{await browser.close();}
