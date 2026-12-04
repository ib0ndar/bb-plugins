// B2 and Task Board v1.2 screenshots on the installed isolated plugin. Real task titles; seeded plan/status facts are illustrative.
// Modes: seed | before | red | after (B2) | v12 (Task Board v1.2 interaction checks, slice 1 rows and slice 2 live dots; never resolves anything)
// | gitseed (after seed: one real git worktree per task root) | git (slice 3 git icon: real bb--git rows, faked pull requests, live refresh, Resolve landed).
import {upgradeLab} from './upgrade-lab.ts';
import {labJson} from './question-consumer-density.ts';
import {DatabaseSync} from 'node:sqlite';
import {chromium} from 'playwright';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const lab=upgradeLab(),out=process.argv[2],mode=process.argv[3],file=out+'/fixture.json';mkdirSync(out,{recursive:true});
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,'-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
let f;
if(mode==='seed'){
 const project=lab.project(process.env.WPROJECTS_E2E_PROJECT),coordinator=lab.json(['wprojects','state',project,'--json'],project).config.coordinatorThreadId;
 lab.cli(['thread','stop',coordinator],project);
 const titles=['Статусы в UI пропадают: механика и варианты (схемы)','Скилл координатора: сообщать владельцу о смене статуса','UI-правки: кнопки шапки, счётчики тредов, средний клик, навигация','Ядро: быстрое чтение планов (readThreadPlan)','Координатор: сначала ответ владельцу (apply модели A)','Панели над полем ввода: свернуть и уплотнить (макеты)','Ядро: не терять отправленные сообщения (apply)','Релиз ядра: собрать готовые правки без исправления сообщений','Кастомные вопросы: ошибки выдачи, анализ и стабилизация','Таймауты: новый механизм R1–R4 (Opus)','Правило «координатор не читает код»: зачем, польза, судьба','Правая панель B2: срез 1 — строки и Unread'];
 const ids=[];
 for(const title of titles){const id=lab.json(['thread','spawn','--project',project,'--parent-thread',coordinator,'--environment',lab.data+'/repo-e','--provider','codex','--model','gpt-6.1-sol','--permission-mode','full','--title',title,'--prompt','Parked illustrative B2 fixture','--send-at','7d','--json'],project).id;for(const q of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,q.id],project);ids.push(id);}
 const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');const now=Date.now();
 ids.forEach((id,i)=>{
  const status=i===0?'error':i>=4&&i<=6?'active':i===7?'pending':'idle';
  db.prepare('UPDATE threads SET status=?, latest_attention_at=?, last_read_at=?, updated_at=? WHERE id=?').run(status,now-(i+2)*60000,i>=1&&i<=3?null:now,now,id);
  const t=lab.json(['thread','show',id,'--json'],project).thread;
  const seq=Number(db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id).seq),eid='b2-fixture-'+randomUUID(),itemId='plan:'+eid;
  const steps=Array.from({length:i===0?12:6+i},(_,j)=>({id:'s'+j,step:`Проверить поведение и завершить шаг ${j+1}`,status:j<3?'completed':j===3&&status==='active'?'active':'pending'}));
  const data=JSON.stringify({providerThreadId:'fixture-provider',item:{type:'planSteps',id:itemId,planId:'b2-plan-'+id,status:'completed',steps}});
  db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eid,id,t.environmentId??null,'turn','b2-'+id,t.providerThreadId??null,seq,'item/completed',itemId,'planSteps',data,now);
 });
 // Task Board v1.2 additions (real titles): two fully completed idle plans (Finished n/n) and one idle row without a plan (Finished, age only).
 const extra=['Task Board v1.2: срез 1 — строки, раскрытие, Idle','Тонкий скролл доски (overlay)','Статус C: доставка агрегатов'];
 extra.forEach((title,k)=>{
  const id=lab.json(['thread','spawn','--project',project,'--parent-thread',coordinator,'--environment',lab.data+'/repo-e','--provider','codex','--model','gpt-6.1-sol','--permission-mode','full','--title',title,'--prompt','Parked illustrative v1.2 fixture','--send-at','7d','--json'],project).id;
  for(const q of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,q.id],project);
  db.prepare('UPDATE threads SET status=?, latest_attention_at=?, last_read_at=?, updated_at=? WHERE id=?').run('idle',now-(20+k)*60000,now,now,id);
  if(k<2){
   const t=lab.json(['thread','show',id,'--json'],project).thread,seq=Number(db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id).seq),eid='v12-fixture-'+randomUUID(),itemId='plan:'+eid;
   const steps=Array.from({length:4+k},(_,j)=>({id:'s'+j,step:`Проверить поведение и завершить шаг ${j+1}`,status:'completed'}));
   db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eid,id,t.environmentId??null,'turn','v12-'+id,t.providerThreadId??null,seq,'item/completed',itemId,'planSteps',JSON.stringify({providerThreadId:'fixture-provider',item:{type:'planSteps',id:itemId,planId:'v12-plan-'+id,status:'completed',steps}}),now);
  }
  ids.push(id);titles.push(title);
 });
 // Task Board v1.2 slice 2 (real titles): live sub-processes. Helpers are native plugin-origin drafts (input [], no provider turn)
 // created with their full spawn metadata, so the role reaches OutcomeView.role through the plugin index. Their running status,
 // the plans and the background command (a pending backgroundTask item: the host derives its counts from stored events) are illustrative.
 const planEvent=(id,steps,type='planSteps')=>{const t=lab.json(['thread','show',id,'--json'],project).thread,seq=Number(db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id).seq),eid='v12s2-fixture-'+randomUUID(),itemId=(type==='planSteps'?'plan:':'bg:')+eid;
  const item=type==='planSteps'?{type,id:itemId,planId:'v12s2-plan-'+id,status:'completed',steps:steps.map(([step,status],j)=>({id:'s'+j,step,status}))}:{type,id:itemId,taskType:'local_bash',description:steps,status:'pending',taskStatus:'running',skipTranscript:false,foreground:false};
  db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eid,id,t.environmentId??null,'turn','v12s2-'+id,t.providerThreadId??null,seq,type==='planSteps'?'item/completed':'item/started',itemId,type,JSON.stringify({providerThreadId:'fixture-provider',item}),now);};
 const steps=(texts,done)=>texts.map((text,j)=>[text,j<done?'completed':j===done?'active':'pending']);
 const facts=(id,status,minutes)=>db.prepare('UPDATE threads SET status=?, latest_attention_at=?, last_read_at=?, updated_at=? WHERE id=?').run(status,now-minutes*60000,now,now,id);
 const root=title=>{const id=lab.json(['thread','spawn','--project',project,'--parent-thread',coordinator,'--environment',lab.data+'/repo-e','--provider','codex','--model','gpt-6.1-sol','--permission-mode','full','--title',title,'--prompt','Parked illustrative v1.2 slice 2 fixture','--send-at','7d','--json'],project).id;
  for(const q of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,q.id],project);ids.push(id);titles.push(title);return id;};
 // Parked roots own no environment yet; helpers reuse the coordinator's native one, as the other plugin-origin fixtures do.
 const environmentId=lab.json(['thread','show',coordinator,'--json'],project).thread.environmentId;assert(environmentId,'Fixture coordinator must already own a native environment');
 const helper=async(parent,title,role,plan,done)=>{
  const id=(await labJson('/threads',{projectId:project,origin:'plugin',originPluginId:'wprojects',providerId:'codex',model:'gpt-6.1-sol',permissionMode:'full',environment:{type:'reuse',environmentId},input:[],title,parentThreadId:parent,parentNotifications:'off',pluginMetadata:{projectChild:true,coordinatorThreadId:coordinator,role}})).id;
  facts(id,'active',1);planEvent(id,steps(plan,done));return {id,title,role,plan:`${done}/${plan.length}`};};
 const oneRoot=root('Task Board v1.2: срез 2 — живые подпроцессы');facts(oneRoot,'active',3);
 planEvent(oneRoot,steps(['Модель строки: живые подпроцессы','Точки на строке 2','Подсказка при наведении','Строки помощников в раскрытии','Фоновая работа в Working','Скриншоты в стенде','Ревью и слияние'],3));
 const one=[await helper(oneRoot,'Ревью: точки подпроцессов и строка 2','reviewer',['Прочитать диф среза','Проверить ширину строки 2','Сверить с макетом','Записать замечания'],2)];
 const fourRoot=root('Релиз ядра 0.48.2: проверка перед выкладкой');facts(fourRoot,'active',4);
 planEvent(fourRoot,steps(['Собрать кандидата','Раздать проверки помощникам','Свести результаты','Решение о выкладке','Выкладка и откат'],1));
 const four=[];
 for(const [title,role,plan,done] of [['Сборка: unit, typecheck и build кандидата','builder',['npm ci','typecheck','unit','build','Отчёт'],3],['Ревью: диф ядра против 0.48.1','reviewer',['Сводка изменений','Риски','Регрессии','Вердикт'],1],['Стенд: e2e на изолированной лаборатории','tester',['Поднять стенд','Фикстура','Core e2e','Upgrade e2e','Скриншоты','Отчёт'],2],['Заметки к релизу для владельца','writer',['Черновик','Сверка с диффом','Финальный текст'],0]])four.push(await helper(fourRoot,title,role,plan,done));
 const bgRoot=root('Индекс тредов: перестроить кэш метаданных');facts(bgRoot,'idle',6);
 planEvent(bgRoot,steps(['Описать формат кэша','Миграция индекса','Запустить перестроение','Проверить чтения'],4));planEvent(bgRoot,'npm run reindex -- --all','backgroundTask');
 db.close();
 // Each helper's role must reach the read model before a capture depends on it.
 const outcomes=lab.json(['wprojects','state',project,'--json'],project).state?.outcomes??{};
 const roles=Object.fromEntries([...one,...four].map(h=>[h.id,outcomes[h.id]?.role??null]));assert.deepEqual(Object.values(roles),[...one,...four].map(h=>h.role),'helper role absent from OutcomeView: '+JSON.stringify(roles));
 const read=await labJson('/threads/plans',{threadIds:[...ids,...one.map(h=>h.id),...four.map(h=>h.id)]});assert.deepEqual(read.errors,{},'seeded plans do not parse: '+Object.keys(read.errors));
 const activity=(await labJson('/threads?projectId='+project)).find(t=>t.id===bgRoot)?.activity;assert.equal(activity?.activeBackgroundCommandCount,1,'host does not count the seeded background command: '+JSON.stringify(activity));
 f={project,coordinator,ids,titles,live:{one:{root:oneRoot,helpers:one},four:{root:fourRoot,helpers:four},background:{root:bgRoot,activity}},endpoint:process.env.BB_SERVER_URL};writeFileSync(file,JSON.stringify(f,null,2));
 console.log('Seeded 18 real-title rows (12 B2 + 3 v1.2 + 3 live) and 5 running helpers with illustrative native plans/statuses; roles '+JSON.stringify(Object.values(roles))+'; background activity '+JSON.stringify(activity));process.exit(0);
}
if(mode==='gitseed'){
 // Task Board v1.2 slice 3: each task root gets its own real git worktree of the fixture repository, so the host reads real branch states.
 // A parked root owns no environment, so the environment rows are inserted directly. The fixture repository has no remote, so no pull
 // request can exist: the `git` capture fakes that one RPC in the browser, in the host's own row shape.
 f=JSON.parse(readFileSync(file));const project=lab.project(f.project);assert.equal(f.endpoint,process.env.BB_SERVER_URL);assert(!f.git,'gitseed already ran on this fixture');
 const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');const now=Date.now(),repo=lab.data+'/repo-e';
 const host=db.prepare('SELECT e.host_id AS host FROM threads t JOIN environments e ON e.id=t.environment_id WHERE t.id=?').get(f.coordinator).host;
 const write=(path,names)=>names.forEach(n=>writeFileSync(`${path}/${n}.md`,'fixture\n'));
 const commit=(path,n)=>{for(let i=1;i<=n;i++){write(path,['change-'+i]);git(path,'add','-A');git(path,'commit','-qm','fixture change '+i);}};
 const states={clean:()=>{},edits:p=>write(p,['note-1','note-2','note-3']),branch:p=>commit(p,2),branchDirty:p=>{commit(p,1);write(p,['note-1','note-2']);}};
 // What the board reads from a real row: [hasUncommittedChanges, fileCount, aheadCount, hasCommittedUnmergedChanges].
 const facts={clean:[false,0,0,false],edits:[true,3,0,false],branch:[false,0,2,true],branchDirty:[true,2,1,true]};
 const finished=(title,k)=>{const id=lab.json(['thread','spawn','--project',project,'--parent-thread',f.coordinator,'--environment',repo,'--provider','codex','--model','gpt-6.1-sol','--permission-mode','full','--title',title,'--prompt','Parked illustrative v1.2 slice 3 fixture','--send-at','7d','--json'],project).id;
  for(const q of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,q.id],project);
  db.prepare('UPDATE threads SET status=?, latest_attention_at=?, last_read_at=?, updated_at=? WHERE id=?').run('idle',now-(30+k)*60000,now,now,id);
  const t=lab.json(['thread','show',id,'--json'],project).thread,seq=Number(db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id).seq),eid='v12s3-fixture-'+randomUUID(),itemId='plan:'+eid;
  const steps=Array.from({length:3+k},(_,j)=>({id:'s'+j,step:`Проверить поведение и завершить шаг ${j+1}`,status:'completed'}));
  db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eid,id,t.environmentId??null,'turn','v12s3-'+id,t.providerThreadId??null,seq,'item/completed',itemId,'planSteps',JSON.stringify({providerThreadId:'fixture-provider',item:{type:'planSteps',id:itemId,planId:'v12s3-plan-'+id,status:'completed',steps}}),now);
  f.ids.push(id);f.titles.push(title);return id;};
 const pr=(number,state,checks='no_checks',over={})=>({outcome:'available',pullRequest:{number,title:'Fixture pull request '+number,state,url:'https://github.com/example/fixture/pull/'+number,baseRefName:'main',headRefName:'bb/git-fixture',updatedAt:new Date(now).toISOString(),autoMerge:false,inMergeQueue:null,
  checks:{state:checks,totalCount:checks==='no_checks'?0:4,passedCount:checks==='passing'?4:checks==='no_checks'?0:2,failedCount:checks==='failing'?2:0,pendingCount:checks==='pending'?2:0},review:{state:'none',reviewRequestCount:0},mergeability:{state:'mergeable',mergeStateStatus:null,mergeable:null},attention:'none',...over}});
 // name: [task root, real branch state, faked pull request]. Rows by seed index: 0 Failed, 1-3 Unread, 4-6 Working, 7 pending, 8-11 Stopped early, 12-13 Finished n/n, 14 Finished without a plan.
 const plan={dirtyPr:[f.ids[0],'branchDirty',pr(487,'open','passing')],draft:[f.ids[1],'branch',pr(481,'draft')],passed:[f.ids[2],'branch',pr(482,'open','passing')],
  conflict:[f.ids[3],'branch',pr(483,'open','passing',{mergeability:{state:'conflicts',mergeStateStatus:'DIRTY',mergeable:'CONFLICTING'},attention:'conflicts'})],
  workingEdits:[f.ids[4],'edits'],workingPr:[f.ids[5],'branchDirty',pr(484,'open','pending')],workingFailed:[f.ids[6],'branch',pr(485,'open','failing')],closed:[f.ids[7],'branch',pr(486,'closed')],
  edits:[f.ids[8],'edits'],branch:[f.ids[9],'branch'],branchDirty:[f.ids[10],'branchDirty'],live:[f.ids[11],'clean'],
  landedClean:[f.ids[12],'clean'],merged:[f.ids[13],'branch',pr(488,'merged','passing')],unknownProgress:[f.ids[14],'clean'],
  holdBranch:[finished('Доска задач: иконка git — ветка без PR',0),'branch'],holdEdits:[finished('Доска задач: иконка git — правки без коммита',1),'edits']};
 const rows={},prs={};
 for(const [name,[thread,state,pull]] of Object.entries(plan)){
  const env='env_'+randomUUID().replace(/-/g,'').slice(0,10),path=`${lab.data}/git-fixture/${name}`;
  git(repo,'worktree','add','-q','-b','bb/git-'+name.toLowerCase(),path,'main');states[state](path);
  db.prepare('INSERT INTO environments(id,project_id,host_id,path,is_git_repo,is_worktree,branch_name,default_branch,merge_base_branch,status,created_at,updated_at) VALUES(?,?,?,?,1,1,?,?,?,?,?,?)').run(env,project,host,path,'bb/git-'+name.toLowerCase(),'main','main','ready',now,now);
  db.prepare('UPDATE threads SET environment_id=? WHERE id=?').run(env,thread);
  rows[name]={thread,env,path,state};if(pull)prs[env]=pull;}
 db.close();
 const status=(await labJson('/plugins/bb--git/rpc/status',{keys:Object.values(rows).map(r=>r.env)})).result;
 for(const [name,r] of Object.entries(rows)){const w=status[r.env]?.workspace;assert.deepEqual(w&&[w.workingTree.hasUncommittedChanges,w.workingTree.fileCount,w.mergeBase?.aheadCount,w.mergeBase?.hasCommittedUnmergedChanges],facts[r.state],`bb--git row for ${name}: ${JSON.stringify(status[r.env]).slice(0,400)}`);}
 const listed=Object.fromEntries((await labJson('/threads?projectId='+project)).map(t=>[t.id,t.environmentId]));
 for(const [name,r] of Object.entries(rows))assert.equal(listed[r.thread],r.env,'thread list does not carry the environment of '+name);
 f.git={rows,prs};writeFileSync(file,JSON.stringify(f,null,2));
 console.log(`Git fixture: ${Object.keys(rows).length} task roots with real worktrees (${Object.values(rows).map(r=>r.state).join(', ')}); ${Object.keys(prs).length} faked pull requests; every bb--git row verified`);process.exit(0);
}
f=JSON.parse(readFileSync(file));lab.project(f.project);assert.equal(f.endpoint,process.env.BB_SERVER_URL);
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({viewport:{width:1680,height:1100},colorScheme:'dark'});
 page.on('response',async r=>{if(r.status()>=400)console.log('HTTP',r.status(),new URL(r.url()).pathname,(await r.text()).slice(0,600));});
 page.on('console',m=>{if(m.type()==='error')console.log('BROWSER',m.text().slice(0,600));});
 // v1.2: record each card's section from document start to see whether rows move between sections while plans load.
 if(mode==='v12')await page.addInitScript(()=>{const log=window.__v12sections=[],last=new Map(),t0=performance.now();const tick=()=>{for(const card of document.querySelectorAll('[data-testid=thread-card]')){const id=card.dataset.threadId,section=card.closest('section')?.dataset.testid;if(last.get(id)!==section){last.set(id,section);log.push({id,section,ms:Math.round(performance.now()-t0),lines:card.querySelector('.wp-thread-metrics')?2:1});}}};setInterval(tick,25);});
 // git: count the board's reads of both builtin plugins; pull requests are answered from the fixture, in the host's envelope and row shape.
 const calls={status:[],pr:[]};
 if(mode==='git'){assert(f.git,'run gitseed first');
  page.on('request',r=>{if(r.url().endsWith('/plugins/bb--git/rpc/status'))calls.status.push(Date.now());});
  await page.route('**/api/v1/plugins/bb--github-pr-status/rpc/pullRequests',async route=>{const body=route.request().postDataJSON(),keys=body?.keys??body?.input?.keys??[];calls.pr.push(Date.now());await route.fulfill({json:{ok:true,result:Object.fromEntries(keys.map(k=>[k,f.git.prs[k]??{outcome:'absent'}]))}});});
 }
 if(mode==='red'||mode==='after'){const reset=await page.request.post(`${f.endpoint}/api/v1/threads/${f.ids[1]}/unread`);assert(reset.ok());}
 await page.goto(`${f.endpoint}/projects/${f.project}/threads/${f.coordinator}`);
 const skip=page.getByRole('button',{name:'Skip setup'});
 await page.getByRole('button',{name:'Thread actions',exact:true}).or(skip).first().waitFor({timeout:30000});
 if(await skip.isVisible())await skip.click();
 // Native action contributions settle after the thread chrome on a cold browser.
 await page.waitForTimeout(2500);
 if(!await page.getByTestId('overview').isVisible()){
  const tasks=page.getByRole('button',{name:/^Tasks/}).first();
  if(await tasks.isVisible())await tasks.click();
  else {await page.getByRole('button',{name:'Thread actions',exact:true}).first().click();await page.getByRole('menuitem',{name:/^Tasks/}).click();}
 }
 await page.getByTestId('overview').waitFor();await page.waitForFunction(()=>document.querySelectorAll('[data-testid=thread-card]').length>=1,{},{timeout:15000}).catch(async error=>{writeFileSync(out+'/capture-error.txt',await page.locator('body').innerText());await page.screenshot({path:out+'/capture-error.png'});throw error;});
 await page.evaluate(()=>document.fonts.ready);await page.waitForTimeout(800);
 await page.screenshot({path:out+'/'+mode+'-dark-full.png',animations:'disabled'});
 await page.getByTestId('overview').screenshot({path:out+'/'+mode+'-dark-panel.png',animations:'disabled'});
 writeFileSync(out+'/'+mode+'-text.txt',await page.getByTestId('overview').innerText());
 if(mode==='red'||mode==='after'){
  const group=page.getByTestId('group-unread'),id=f.ids[1];await group.waitFor();
  const total=()=>group.locator('.wp-group-label span[aria-live]').innerText();
  const before=Number(await total());assert(before>1);assert.equal(await group.locator(`[data-testid=thread-card][data-thread-id="${id}"]`).count(),1);
  const reads=[];page.on('request',r=>{if(r.url().includes('/plugins/')||r.url().includes('/plans'))reads.push({method:r.method(),path:new URL(r.url()).pathname});});
  const response=await page.request.post(`${f.endpoint}/api/v1/threads/${id}/read`);assert(response.ok(),await response.text());
  await page.waitForFunction(id=>!document.querySelector(`[data-testid=group-unread] [data-testid=thread-card][data-thread-id="${id}"]`),id,{timeout:15000});
  let settled=true;try{await page.waitForFunction(n=>Number(document.querySelector('[data-testid=group-unread] .wp-group-label span[aria-live]')?.textContent)===n,before-1,{timeout:5000});}catch{settled=false;}
  const result={mode,id,before,after:Number(await total()),rowMovedToIdle:await page.locator('[data-testid=group-idle],[data-testid=group-stoppedEarly]').locator(`[data-testid=thread-card][data-thread-id="${id}"]`).count()===1,settled,reads};writeFileSync(out+'/'+mode+'-read-clear.json',JSON.stringify(result,null,2));
  await page.getByTestId('overview').screenshot({path:out+'/'+mode+'-read-clear.png',animations:'disabled'});
  assert.equal(settled,mode==='after');assert(result.rowMovedToIdle);console.log('Native read clear: '+JSON.stringify(result));
 }
 if(mode==='after'){
  assert.equal(await page.getByRole('button',{name:'Answer',exact:true}).count(),0);assert.equal(await page.locator('.wp-row-modes,.wp-role-chip,.wp-thread-current,.wp-thread-reason,.wp-thread-result').count(),0);
  await page.getByTestId('group-unread').waitFor();
  const metrics=await page.getByTestId('overview').evaluate(el=>Array.from(el.querySelectorAll('[data-testid=thread-card]')).map(row=>({id:row.dataset.threadId,title:row.querySelector('.wp-thread-title')?.getBoundingClientRect().height,segments:row.querySelectorAll('.wp-progress-segments i').length,height:row.querySelector('.wp-thread-line')?.getBoundingClientRect().height})));
  assert(metrics.every(r=>r.segments<=10&&r.title<=21&&r.height===50));writeFileSync(out+'/geometry.json',JSON.stringify(metrics,null,2));
  await page.getByRole('button',{name:/Toggle steps:/}).first().click();await page.getByTestId('overview').screenshot({path:out+'/after-expanded.png',animations:'disabled'});
  await page.emulateMedia({colorScheme:'light'});await page.screenshot({path:out+'/after-light-full.png',animations:'disabled'});
  await page.emulateMedia({colorScheme:'dark'});await page.setViewportSize({width:1050,height:1100});await page.getByTestId('overview').screenshot({path:out+'/after-narrow.png',animations:'disabled'});
  const narrow=await page.locator('.wp-thread-metrics').evaluateAll(nodes=>nodes.map(el=>({width:el.clientWidth,scroll:el.scrollWidth})));assert(narrow.every(m=>m.scroll<=m.width));writeFileSync(out+'/narrow-geometry.json',JSON.stringify(narrow,null,2));
 }
 if(mode==='v12'){
  const overview=page.getByTestId('overview'),result={mode,checks:{}};
  const save=()=>writeFileSync(out+'/v12-checks.json',JSON.stringify(result,null,2));
  const shot=name=>overview.screenshot({path:out+'/'+name+'.png',animations:'disabled'});
  await overview.locator('[data-testid=group-stoppedEarly]').waitFor({timeout:30000});await page.waitForTimeout(1500);
  result.firstLoad=await page.evaluate(()=>window.__v12sections);
  const moved=Object.entries(Object.groupBy(result.firstLoad,e=>e.id)).filter(([,seen])=>seen.length>1).map(([id,seen])=>({id,seen}));
  result.checks.firstLoadSectionMoves=moved;save();
  await shot('v12-b-at-rest');await page.screenshot({path:out+'/v12-b-at-rest-full.png',animations:'disabled'});writeFileSync(out+'/v12-text.txt',await overview.innerText());
  const lines=()=>overview.evaluate(el=>Array.from(el.querySelectorAll('[data-testid=thread-card]')).map(card=>{const m=card.querySelector('.wp-thread-metrics');return {id:card.dataset.threadId,section:card.closest('section')?.dataset.testid,finished:card.classList.contains('wp-row-finished'),line2:m?{height:m.getBoundingClientRect().height,client:m.clientWidth,scroll:m.scrollWidth}:null,card:card.getBoundingClientRect().height,line1:card.querySelector('.wp-thread-line')?.getBoundingClientRect().height};}));
  const geometry=async width=>{const rows=await lines();result.checks['geometry'+width]=rows;save();
   const twoLine=rows.filter(r=>!r.finished);assert(twoLine.length>0&&twoLine.every(r=>r.line2&&r.line2.height>=26),'line 2 under 26px at '+width);
   assert(twoLine.every(r=>r.line2.scroll<=r.line2.client),'line 2 overflows at '+width);
   const finished=rows.filter(r=>r.finished);assert(finished.length>=3,'Finished fixture rows missing');assert(finished.every(r=>r.line2===null&&r.card-r.line1<=6),'Finished row is not one line at '+width);};
  await geometry(1680);
  // Line 2 toggles the plan; the Working row has 3 done, 1 current, 8 pending (12 steps).
  const working=f.titles[6],card=overview.locator(`[data-testid=thread-card][data-thread-id="${f.ids[6]}"]`),toggle=card.getByRole('button',{name:'Toggle steps: '+working,exact:true});
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  const list=card.locator('.wp-flat-steps');await list.waitFor();
  const parts=await list.evaluate(ol=>Array.from(ol.children).map(li=>li.classList.contains('wp-step-fold')?li.textContent.trim():li.dataset.status));
  result.checks.expansion=parts;save();assert.deepEqual(parts,['3 done','in_progress','pending','pending','+6 more']);
  await shot('v12-c-expanded-folds');
  await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'false');assert.equal(await list.count(),0);
  // Scrub: bucket 5 of 10 covers steps 5–6 of 12; leaving restores count and age.
  const scrub=async width=>{
   await card.locator('.wp-progress-segments i').nth(4).hover();const readout=card.getByTestId('scrub-readout');await readout.waitFor();
   const reading={text:await readout.innerText(),count:await card.locator('.wp-progress-count').count(),age:await card.locator('.wp-thread-age').count(),line2:await card.locator('.wp-thread-metrics').evaluate(m=>({height:m.getBoundingClientRect().height,client:m.clientWidth,scroll:m.scrollWidth}))};
   assert.match(reading.text,/^○ 5–6\/12\s*\S.*\+1$/s);assert.equal(reading.count,0);assert.equal(reading.age,0);assert(reading.line2.height>=26&&reading.line2.scroll<=reading.line2.client,'readout overflows at '+width);
   if(width===1680)await shot('v12-d-scrub-readout');
   await page.mouse.move(2,2);await readout.waitFor({state:'detached'});
   const restored={count:await card.locator('.wp-progress-count').innerText(),age:await card.locator('.wp-thread-age').count()};assert.equal(restored.count,'3/12');assert.equal(restored.age,1);
   result.checks['scrub'+width]={reading,restored};save();};
  await scrub(1680);
  // Finished row: one line; hover reveals the existing Resolve action. Never clicked.
  const finishedCard=overview.locator('[data-testid=group-finished] [data-testid=thread-card]').first();await finishedCard.locator('.wp-thread-open').hover();
  const resolve=finishedCard.locator('.wp-row-resolve');
  const shown=await resolve.count()?await page.waitForFunction(el=>getComputedStyle(el).opacity==='1'&&getComputedStyle(el).pointerEvents!=='none',await resolve.elementHandle(),{timeout:5000}).then(()=>true,()=>false):false;
  result.checks.finishedResolve={present:await resolve.count(),shown,label:shown?await resolve.getAttribute('aria-label'):null,disabled:shown?await resolve.isDisabled():null};save();
  assert(shown,'Finished row does not reveal Resolve on hover');await shot('v12-e-finished-resolve');await page.mouse.move(2,2);
  // Slice 2: live sub-process dots. Rows with running helpers or fresh background work are Working; dots never overflow line 2.
  // An overflowing line 2 is recorded with its parts and a capture, the run continues, and the mode fails at the end.
  const failures=result.failures=[],fail=(ok,message)=>{if(!ok){failures.push(message);save();console.log('FAIL '+message);}return ok;};
  const L=f.live,liveCard=id=>overview.locator(`[data-testid=thread-card][data-thread-id="${id}"]`);
  const expectDots={one:{dots:['helper'],more:null},four:{dots:['helper','helper','helper'],more:'+1'},background:{dots:['background'],more:null}};
  const hoverDot=async(name,width)=>{const c=liveCard(L[name].root),count=await c.locator('.wp-progress-count').innerText();
   await c.locator('.wp-live-dots i').first().hover();const readout=c.getByTestId('scrub-readout');await readout.waitFor();
   const reading={text:await readout.innerText(),count:await c.locator('.wp-progress-count').count(),age:await c.locator('.wp-thread-age').count(),line2:await c.locator('.wp-thread-metrics').evaluate(m=>({height:m.getBoundingClientRect().height,client:m.clientWidth,scroll:m.scrollWidth}))};
   result.checks['liveHover'+width]={...result.checks['liveHover'+width],[name]:reading};save();
   if(!fail(reading.line2.height>=26&&reading.line2.scroll<=reading.line2.client,name+' live readout overflows line 2 at '+width+': '+JSON.stringify(reading.line2))){reading.parts=await c.locator('.wp-thread-metrics').evaluate(m=>[...m.querySelectorAll(':scope > *, .wp-row-progress > *, .wp-scrub > *')].map(el=>({cls:el.className?.baseVal??el.className,text:el.textContent.slice(0,40),width:Math.round(el.getBoundingClientRect().width),scroll:el.scrollWidth,client:el.clientWidth})));save();await shot('v12-fail-live-readout-'+width+'-'+name);}
   assert.equal(reading.count,0);assert.equal(reading.age,0);
   if(name==='background')assert.match(reading.text,/^● background\s*· 1 command\s*· \d+m$/);
   else {const h=L[name].helpers.find(h=>reading.text.includes(h.title));assert(h,'readout names no helper: '+reading.text);assert(reading.text.startsWith('● '+h.role)&&reading.text.endsWith('· '+h.plan),'helper readout: '+reading.text);}
   if(name==='one')await shot('v12-h-live-dot-readout'+(width===1680?'':'-'+width));
   await page.mouse.move(2,2);await readout.waitFor({state:'detached'});
   const restored={count:await c.locator('.wp-progress-count').innerText(),age:await c.locator('.wp-thread-age').count()};assert.equal(restored.count,count);assert.equal(restored.age,1);
   return {reading,restored};};
  const live=async width=>{const rows={};
   for(const [name,want] of Object.entries(expectDots)){
    const row=await liveCard(L[name].root).evaluate(card=>({section:card.closest('section')?.dataset.testid,dots:[...card.querySelectorAll('.wp-live-dots i')].map(i=>i.dataset.kind),more:card.querySelector('.wp-live-more')?.textContent??null,line2:(m=>m&&{height:m.getBoundingClientRect().height,client:m.clientWidth,scroll:m.scrollWidth})(card.querySelector('.wp-thread-metrics'))}));
    rows[name]=row;result.checks['live'+width]=rows;save();
    assert.equal(row.section,'group-working',name+' is not Working at '+width);assert.deepEqual(row.dots,want.dots,name+' dots at '+width);assert.equal(row.more,want.more,name+' +N at '+width);
    fail(row.line2&&row.line2.height>=26&&row.line2.scroll<=row.line2.client,name+' dots overflow line 2 at '+width+': '+JSON.stringify(row.line2));
   }
   for(const name of Object.keys(expectDots))rows[name].hover=await hoverDot(name,width);result.checks['live'+width]=rows;save();};
  await live(1680);await shot('v12-g-live-at-rest');
  // Line 2 still toggles the plan; the open plan lists each running helper once, with its role chip.
  const expanded={};
  for(const name of ['one','four']){const c=liveCard(L[name].root),title=f.titles[f.ids.indexOf(L[name].root)],toggle=c.getByRole('button',{name:'Toggle steps: '+title,exact:true});
   assert.equal(await toggle.getAttribute('aria-expanded'),'false');await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'true');await c.locator('.wp-flat-steps').waitFor();
   expanded[name]=await c.locator('.wp-flat-steps .wp-helper-line').evaluateAll(lis=>lis.map(li=>({kind:li.dataset.kind,status:li.dataset.status,text:li.querySelector('.wp-step-text')?.textContent,chip:li.querySelector('.wp-helper-role')?.textContent??null})));
   assert.deepEqual(expanded[name].map(h=>[h.text,h.chip,h.status]).sort(),L[name].helpers.map(h=>[h.title,h.role,'in_progress']).sort(),name+' helper lines');}
  result.checks.liveExpanded=expanded;save();
  await liveCard(L.one.root).scrollIntoViewIfNeeded();await page.mouse.move(2,2);await shot('v12-i-live-expanded');
  for(const name of ['one','four']){const c=liveCard(L[name].root),toggle=c.locator('.wp-progress-toggle');await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'false');assert.equal(await c.locator('.wp-flat-steps').count(),0);}
  await page.mouse.move(2,2);
  await page.setViewportSize({width:1050,height:1100});await page.waitForTimeout(400);await geometry(1050);await scrub(1050);await shot('v12-f-narrow-1050');
  await live(1050);
  result.pass=failures.length===0;save();console.log('v12 checks: '+JSON.stringify({pass:result.pass,failures,firstLoadSectionMoves:moved.length,expansion:result.checks.expansion,scrub:result.checks.scrub1680.reading.text,resolve:result.checks.finishedResolve,live:Object.fromEntries(Object.entries(result.checks.live1680).map(([k,v])=>[k,{section:v.section,dots:v.dots.length,more:v.more,readout:v.hover.reading.text}])),liveNarrow:Object.fromEntries(Object.entries(result.checks.live1050).map(([k,v])=>[k,v.line2])),liveExpanded:Object.fromEntries(Object.entries(expanded).map(([k,v])=>[k,v.map(h=>h.chip)]))}));
  assert.deepEqual(failures,[],'v12 live checks failed');
 }
 if(mode==='git'){
  const overview=page.getByTestId('overview'),G=f.git,result={mode,checks:{},failures:[]},save=()=>writeFileSync(out+'/git-checks.json',JSON.stringify(result,null,2));
  const shot=name=>overview.screenshot({path:out+'/'+name+'.png',animations:'disabled'});
  // A failed check is recorded and the run continues; the mode fails at the end with every failure listed.
  const check=(ok,message)=>{if(!ok){result.failures.push(message);console.log('FAIL '+message);}save();return !!ok;};
  const card=name=>overview.locator(`[data-testid=thread-card][data-thread-id="${G.rows[name].thread}"]`),flat=text=>text.replace(/\s+/g,'');
  const read=()=>overview.evaluate((el,rows)=>Object.fromEntries(Object.entries(rows).map(([name,r])=>{const c=el.querySelector(`[data-testid=thread-card][data-thread-id="${r.thread}"]`),icon=c?.querySelector('[data-testid=git-icon]');
   return [name,c?{section:c.closest('section')?.dataset.testid,shape:icon?.dataset.shape??null,badge:icon?.dataset.badge??null,label:icon?.getAttribute('aria-label')??null,tag:icon?.tagName??null,href:icon?.getAttribute('href')??null,hold:c.dataset.gitHold!==undefined}:null];})),G.rows);
  // name: [shape, badge, readout]; null = no icon.
  const want={dirtyPr:['open','uncommitted','PR #487 · checks passed, uncommitted edits'],draft:['draft',null,'Draft PR #481 · draft'],passed:['open','checksPassed','PR #482 · checks passed'],conflict:['open','conflict','PR #483 · merge conflicts'],
   workingEdits:null,workingPr:['open','ciRunning','PR #484 · CI running'],workingFailed:['open','ciFailed','PR #485 · CI failed, 2 checks'],closed:['closed',null,'PR #486 · closed, not merged'],
   edits:['edits',null,'Uncommitted · 3 files, no commits yet'],branch:['branch',null,'Branch · 2 commits, no PR'],branchDirty:['branch','uncommitted','Branch · 1 commit and uncommitted edits, no PR'],live:null,
   landedClean:null,merged:['merged',null,'PR #488 · merged'],unknownProgress:null,holdBranch:['branch',null,'Branch · 2 commits, no PR'],holdEdits:['edits',null,'Uncommitted · 3 files, no commits yet']};
  const icons=Object.values(want).filter(Boolean).length;
  await page.waitForFunction(n=>document.querySelectorAll('[data-testid=overview] [data-testid=git-icon]').length>=n,icons,{timeout:30000}).catch(()=>{});await page.waitForTimeout(1000);
  const rest=result.checks.atRest=await read();save();
  for(const [name,w] of Object.entries(want)){const r=rest[name];if(check(r,'row not on the board: '+name))check(JSON.stringify([r.shape,r.badge,r.label])===JSON.stringify(w??[null,null,null]),`${name} at rest: ${JSON.stringify(r)}`);}
  check(await overview.getByTestId('git-icon').count()===icons,'icons on the board: '+await overview.getByTestId('git-icon').count()+', expected '+icons);
  for(const name of ['workingEdits','workingPr','workingFailed'])check(rest[name]?.section==='group-working',name+' is not Working: '+rest[name]?.section);
  for(const name of ['landedClean','merged','unknownProgress','holdBranch','holdEdits'])check(rest[name]?.section==='group-finished',name+' is not Finished: '+rest[name]?.section);
  // A pull request icon is a link to it; a local stage is a focusable image. Hold = Finished with something left to land.
  for(const [name,r] of Object.entries(rest))if(r?.shape)check(G.prs[G.rows[name].env]?r.tag==='A'&&r.href===G.prs[G.rows[name].env].pullRequest.url:r.tag==='SPAN'&&r.href===null,`${name} element: ${r.tag} ${r.href}`);
  check(JSON.stringify(Object.entries(rest).filter(([,r])=>r?.hold).map(([name])=>name).sort())===JSON.stringify(['holdBranch','holdEdits']),'hold rows: '+JSON.stringify(Object.entries(rest).filter(([,r])=>r?.hold).map(([name])=>name)));
  check(!(await overview.innerText()).includes('bb/git-'),'a branch name is printed on the board');
  await shot('s3-a-at-rest');await page.screenshot({path:out+'/s3-a-at-rest-full.png',animations:'disabled'});writeFileSync(out+'/git-text.txt',await overview.innerText());
  // Hover reads the icon on line 2 and restores the age; line 2 stays inside the row.
  const box=c=>c.locator('.wp-thread-line2').evaluate(l=>{const m=l.querySelector('.wp-thread-metrics');return {height:m.getBoundingClientRect().height,client:m.clientWidth,scroll:m.scrollWidth,inside:l.getBoundingClientRect().right<=l.closest('[data-testid=thread-card]').getBoundingClientRect().right+0.5};});
  const hover=async(name,width)=>{const c=card(name);await c.getByTestId('git-icon').hover();const readout=c.getByTestId('scrub-readout');
   if(!check(await readout.waitFor({timeout:5000}).then(()=>true,()=>false),`${name}: no readout on hover at ${width}`))return;
   const reading={text:await readout.innerText(),age:await c.locator('.wp-thread-age').count(),line2:await box(c)};result.checks['hover'+width]={...result.checks['hover'+width],[name]:reading};
   check(flat(reading.text)===flat(want[name][2])&&reading.age===0&&reading.line2.height>=26&&reading.line2.scroll<=reading.line2.client&&reading.line2.inside,`${name} readout at ${width}: ${JSON.stringify(reading)}`);
   if(name==='dirtyPr')await shot('s3-b-readout'+(width===1680?'':'-'+width));
   await page.mouse.move(2,2);check(await readout.waitFor({state:'detached',timeout:5000}).then(()=>true,()=>false)&&await c.locator('.wp-thread-age').count()===1,`${name}: line 2 not restored at ${width}`);};
  for(const name of ['dirtyPr','branchDirty','workingFailed'])await hover(name,1680);
  // A click on the icon does not toggle the plan; line 2 does, and the open plan ends with the landing track.
  const track=async name=>{const c=card(name),toggle=c.locator('.wp-progress-toggle');
   if(await c.getByTestId('git-icon').count()&&rest[name].tag==='SPAN'){await c.getByTestId('git-icon').click();check(await toggle.getAttribute('aria-expanded')==='false',name+': a click on the icon toggled the plan');}
   await toggle.click();const line=c.getByTestId('landing-track');if(!check(await line.waitFor({timeout:5000}).then(()=>true,()=>false),name+': no landing track in the open plan'))return null;
   const seen={nodes:await line.locator('.wp-landing-node').evaluateAll(nodes=>nodes.map(n=>n.dataset.tone)),text:await line.locator('.wp-landing-text').innerText()};
   if(name==='branchDirty'){await c.getByTestId('git-icon').hover();seen.highlight=await line.getAttribute('data-scrub')!==null;await shot('s3-c-landing-track');await page.mouse.move(2,2);}
   if(name==='workingEdits')await shot('s3-c-landing-track-working');
   await toggle.click();return seen;};
  const tracks=result.checks.tracks={branchDirty:await track('branchDirty'),workingEdits:await track('workingEdits'),workingFailed:await track('workingFailed')};save();
  check(JSON.stringify(tracks.branchDirty?.nodes)===JSON.stringify(['warn','muted','pending','pending','pending'])&&tracks.branchDirty.highlight&&flat(tracks.branchDirty.text)===flat(want.branchDirty[2]),'branchDirty track: '+JSON.stringify(tracks.branchDirty));
  check(JSON.stringify(tracks.workingEdits?.nodes)===JSON.stringify(['warn','pending','pending','pending','pending'])&&flat(tracks.workingEdits.text)===flat(want.edits[2]),'workingEdits track (shown while Working, no icon): '+JSON.stringify(tracks.workingEdits));
  check(JSON.stringify(tracks.workingFailed?.nodes)===JSON.stringify(['muted','muted','ok','bad','pending']),'workingFailed track: '+JSON.stringify(tracks.workingFailed));
  // Finished: the hover action is worded for what the row leaves behind.
  const resolveLabel=async name=>{const c=card(name);await c.locator('.wp-thread-open').hover();const button=c.locator('.wp-row-resolve');
   const shown=await button.count()?await page.waitForFunction(el=>getComputedStyle(el).opacity==='1'&&getComputedStyle(el).pointerEvents!=='none',await button.elementHandle(),{timeout:5000}).then(()=>true,()=>false):false;
   const label=shown?await button.getAttribute('aria-label'):null;if(name==='holdBranch')await shot('s3-d-resolve-anyway');await page.mouse.move(2,2);return label;};
  const labels=result.checks.resolveLabels={holdBranch:await resolveLabel('holdBranch'),holdEdits:await resolveLabel('holdEdits'),landedClean:await resolveLabel('landedClean'),merged:await resolveLabel('merged'),unknownProgress:await resolveLabel('unknownProgress')};save();
  check(labels.holdBranch==='Resolve anyway'&&labels.holdEdits==='Resolve anyway'&&labels.landedClean==='Resolve'&&labels.merged==='Resolve'&&labels.unknownProgress==='Resolve','Finished hover labels: '+JSON.stringify(labels));
  // Nothing polls: no read of either plugin while the board sits still.
  const quiet={status:calls.status.length,pr:calls.pr.length};await page.waitForTimeout(10000);
  result.checks.reads={untilQuiet:quiet,during10sQuiet:{status:calls.status.length-quiet.status,pr:calls.pr.length-quiet.pr}};save();
  check(calls.status.length===quiet.status&&calls.pr.length===quiet.pr,'the board read git state while idle: '+JSON.stringify(result.checks.reads));
  // Live refresh without a reload; the board is only told through the tags its reads carry. Recorded, not asserted: whether an edit made
  // outside bb reaches the board while nobody has the task open (the host watches a workspace's files only while its thread is open
  // somewhere). Asserted: opening the task in a second window delivers that edit, and a further edit and a commit reach the board.
  const shape=(name,value,timeout=25000)=>page.waitForFunction(([id,value])=>(document.querySelector(`[data-testid=thread-card][data-thread-id="${id}"] [data-testid=git-icon]`)?.dataset.shape??null)===value,[G.rows[name].thread,value],{timeout}).then(()=>true,()=>false);
  const liveLabel=async want=>{let got;for(const end=Date.now()+25000;Date.now()<end;await page.waitForTimeout(250)){got=(await read()).live.label;if(got===want)break;}return got;};
  const live=result.checks.live={};let from=calls.status.length;
  writeFileSync(G.rows.live.path+'/live-note.md','fixture\n');live.editSeenWithTaskClosed=await shape('live','edits',10000);live.readsWithTaskClosed=calls.status.length-from;save();
  const viewer=await browser.newPage();await viewer.goto(`${f.endpoint}/projects/${f.project}/threads/${G.rows.live.thread}`);
  live.editSeenOnOpen=await shape('live','edits');live.readsOnOpen=calls.status.length-from;save();
  check(live.editSeenOnOpen,'live: an edit in the task worktree did not reach the board after the task was opened (status reads: '+live.readsOnOpen+')');
  await viewer.waitForTimeout(3000);from=calls.status.length;writeFileSync(G.rows.live.path+'/live-note-2.md','fixture\n');live.editLabel=await liveLabel('Uncommitted · 2 files, no commits yet');live.editReads=calls.status.length-from;save();
  check(live.editLabel==='Uncommitted · 2 files, no commits yet','live: a second edit with the task open did not reach the board without a reload: '+live.editLabel+' (status reads after it: '+live.editReads+')');
  await shot('s3-e-live-edits');
  from=calls.status.length;git(G.rows.live.path,'add','-A');git(G.rows.live.path,'commit','-qm','fixture live change');live.branch=await shape('live','branch');live.commitReads=calls.status.length-from;save();
  check(live.branch,'live: a commit in the task worktree did not reach the board without a reload (status reads after it: '+live.commitReads+')');
  if(live.branch){live.label=(await read()).live.label;check(live.label==='Branch · 1 commit, no PR','live label after commit: '+live.label);await shot('s3-e-live-branch');}
  await viewer.close();
  // Narrow panel: nothing overflows, Finished rows stay one line.
  await page.setViewportSize({width:1050,height:1100});await page.waitForTimeout(400);
  const narrow=result.checks.narrow=await overview.evaluate(el=>Array.from(el.querySelectorAll('[data-testid=thread-card]')).map(c=>{const l=c.querySelector('.wp-thread-line2'),m=c.querySelector('.wp-thread-metrics'),icon=c.querySelector('[data-testid=git-icon]'),right=c.getBoundingClientRect().right;
   return {id:c.dataset.threadId,finished:c.classList.contains('wp-row-finished'),line2:l&&{height:m.getBoundingClientRect().height,client:m.clientWidth,scroll:m.scrollWidth,inside:l.getBoundingClientRect().right<=right+0.5},icon:icon?icon.getBoundingClientRect().right<=right+0.5:null,extra:c.getBoundingClientRect().height-c.querySelector('.wp-thread-line').getBoundingClientRect().height};}));save();
  check(narrow.every(r=>r.finished?r.line2===null&&r.extra<=6:r.line2&&r.line2.height>=26&&r.line2.scroll<=r.line2.client&&r.line2.inside)&&narrow.every(r=>r.icon!==false),'narrow 1050 geometry: '+JSON.stringify(narrow.filter(r=>r.finished?r.line2!==null||r.extra>6:!r.line2||r.line2.height<26||r.line2.scroll>r.line2.client||!r.line2.inside||r.icon===false)));
  await shot('s3-f-narrow-1050');await hover('dirtyPr',1050);
  await page.setViewportSize({width:1680,height:1100});await page.emulateMedia({colorScheme:'light'});await page.waitForTimeout(400);await shot('s3-g-light');await page.emulateMedia({colorScheme:'dark'});
  // Resolve landed: only Finished rows with a fully done plan and nothing left to land (no icon, or a clean Merged). Last, because it resolves
  // lab rows. Resolve marks the task resolved in the plugin; the archive sweep follows after its delay, so the mark is what is read back.
  const button=overview.getByTestId('resolve-landed'),finishedIds=()=>overview.locator('[data-testid=group-finished] [data-testid=thread-card]').evaluateAll(cards=>cards.map(c=>c.dataset.threadId));
  const names=ids=>ids.map(id=>Object.entries(G.rows).find(([,r])=>r.thread===id)?.[0]??id).sort();
  const landed=result.checks.resolveLanded={before:names(await finishedIds())};
  if(check(await button.count()===1,'no Resolve landed action on the Finished heading')){
   await button.hover();await shot('s3-h-resolve-landed');await button.click();
   landed.left=await page.waitForFunction(ids=>ids.every(id=>!document.querySelector(`[data-testid=group-finished] [data-thread-id="${id}"]`)),[G.rows.landedClean.thread,G.rows.merged.thread],{timeout:30000}).then(()=>true,()=>false);await page.waitForTimeout(1500);
   landed.after=names(await finishedIds());landed.error=await overview.getByTestId('resolve-landed-error').count()?await overview.getByTestId('resolve-landed-error').innerText():null;landed.buttonAfter=await button.count();
   const five=['landedClean','merged','unknownProgress','holdBranch','holdEdits'],gates=(await labJson('/plugins/wprojects/rpc/taskGates',{threadIds:five.map(name=>G.rows[name].thread)})).result;
   landed.resolved=Object.fromEntries(five.map(name=>[name,gates.gates[G.rows[name].thread]?.resolved??null]));landed.gateErrors=gates.errors;save();
   check(landed.left&&JSON.stringify(landed.after)===JSON.stringify(['holdBranch','holdEdits','unknownProgress'])&&landed.error===null&&landed.buttonAfter===0,'Resolve landed on the board: '+JSON.stringify(landed));
   check(JSON.stringify(landed.resolved)===JSON.stringify({landedClean:true,merged:true,unknownProgress:false,holdBranch:false,holdEdits:false}),'Resolve landed in the plugin: '+JSON.stringify(landed.resolved));
   await shot('s3-i-after-resolve-landed');
  }
  result.pass=result.failures.length===0;save();console.log('git checks: '+JSON.stringify({pass:result.pass,failures:result.failures,reads:result.checks.reads,live:result.checks.live,resolveLanded:result.checks.resolveLanded}));
  assert.deepEqual(result.failures,[],'git icon checks failed');
 }
 console.log('Captured '+mode+' installed lab surface');
}finally{await browser.close();}
