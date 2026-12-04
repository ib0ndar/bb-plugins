// Disposable synthetic native histories; endpoint and source custody checked before mutation.
import {upgradeLab} from './upgrade-lab.ts';
import {chromium} from 'playwright';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const {data,cli,json}=upgradeLab();
const out=process.argv[2];mkdirSync(out,{recursive:true});
let fixture;
if(existsSync(`${out}/fixture.json`))fixture=JSON.parse(readFileSync(`${out}/fixture.json`));
else{
 const repo=data+'/accent-'+randomUUID();mkdirSync(repo);execFileSync('git',['init','-q',repo]);
 const project=json(['project','create','--name','Accent conflict fixture','--root',repo,'--json']).id;
 cli(['wprojects','enable',project]);
 const spawn=(title,parent)=>{const id=json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Parked synthetic accent fixture','--send-at','7d','--json']).id;for(const m of json(['thread','queue','list',id,'--json']))cli(['thread','queue','delete',id,m.id]);return id;};
 const coordinator=spawn('Accent coordinator');cli(['wprojects','coordinator',project,'--thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
 const child=spawn('Accent child',coordinator),empty=spawn('Empty child',coordinator);
 const db=new DatabaseSync(data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
 const insert=db.prepare('INSERT INTO events (id,thread_id,scope_kind,turn_id,sequence,type,item_id,item_kind,data,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
 for(const thread of [coordinator,child]){
  assert.equal(db.prepare("SELECT count(*) n FROM events WHERE thread_id=? AND type='turn/started'").get(thread).n,0);
  let seq=Number(db.prepare('SELECT coalesce(max(sequence),0) n FROM events WHERE thread_id=?').get(thread).n);
  const providerThreadId=randomUUID();
  for(let i=0;i<3;i++){
   const turn=randomUUID(),item=randomUUID();
   const emit=(type,value,itemId=null,itemKind=null)=>insert.run(randomUUID(),thread,type==='client/turn/requested'?'thread':'turn',type==='client/turn/requested'?null:turn,++seq,type,itemId,itemKind,JSON.stringify(value),Date.now()-60000+seq);
   emit('client/turn/requested',{direction:'outbound',source:'tell',initiator:'user',request:{method:'thread/start',params:{}},requestId:'creq_'+randomUUID().replaceAll('-','').slice(0,10).replace(/[01]/g,'2'),senderThreadId:null,input:[{type:'text',text:i===1?'Long content for layout and colour checks. '.repeat(25):'Check project accent and status hierarchy.',mentions:[]}],target:{kind:'thread-start'},execution:{model:'claude-haiku-5-5',permissionMode:'full',reasoningLevel:'low',serviceTier:'default',source:'client/turn/requested'}});
   emit('turn/started',{providerThreadId});emit('item/completed',{providerThreadId,item:{type:'agentMessage',id:item,text:'Synthetic response. [Example link](https://example.invalid).'}},item,'agentMessage');emit('turn/completed',{providerThreadId,status:'completed'});
  }
 }
 db.close();fixture={project,coordinator,child,empty};writeFileSync(`${out}/fixture.json`,JSON.stringify(fixture,null,2));
}
const {project,coordinator,child,empty}=fixture;
// Native pending questions and errors in these synthetic threads only.
if(process.argv.includes('--status')) {
 const db=new DatabaseSync(data+'/bb.db');const at=Date.now();
 for(const id of [coordinator,child]){
  const turn=db.prepare("SELECT turn_id FROM events WHERE thread_id=? AND type='turn/started' ORDER BY sequence DESC LIMIT 1").get(id).turn_id;
  db.prepare("INSERT OR IGNORE INTO pending_interactions (id,thread_id,origin_kind,turn_id,provider_id,provider_thread_id,provider_request_id,status,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status='pending',status_reason=NULL").run('accent-question-'+id,id,'provider',turn,'claude-code','accent-fixture','accent-request','pending',JSON.stringify({kind:'user_question',questions:[{id:'accent',prompt:'Synthetic Needs you: check status colour priority.',multiSelect:false,allowFreeText:true}]}),at,at);
  if(!db.prepare("SELECT id FROM events WHERE thread_id=? AND type='provider/error'").get(id))db.prepare('INSERT INTO events (id,thread_id,scope_kind,turn_id,sequence,type,data,created_at) VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(),id,'turn',turn,db.prepare('SELECT max(sequence)+1 n FROM events WHERE thread_id=?').get(id).n,'provider/error',JSON.stringify({providerThreadId:'accent-fixture',message:'Synthetic Error: colour conflict fixture',willRetry:false}),at);
  db.prepare("UPDATE threads SET status='idle' WHERE id=?").run(id);
 }
 db.close();
}
const browser=await chromium.launch();
try{
 const colors=(process.env.WPROJECTS_ACCENT_COLORS??'stone,sand,green,indigo,orange,red').split(',');
 assert(colors.every(c=>['stone','sand','green','indigo','orange','red'].includes(c)));
 const results=existsSync(out+'/computed-styles.json')?JSON.parse(readFileSync(out+'/computed-styles.json')).filter(r=>!colors.includes(r.color)):[];
 for(const color of colors){
  writeFileSync(`${data}/projects/${project}/presentation.json`,JSON.stringify({version:1,icon:'Folder',color}));
  for(const [size,width,height] of [['desktop',1680,1000],['phone',390,844]])for(const theme of ['light','dark']){
   const context=await browser.newContext({viewport:{width,height},colorScheme:theme,reducedMotion:'reduce'});
   const page=await context.newPage();page.setDefaultTimeout(20000);
   try{
    const db=new DatabaseSync(data+'/bb.db');
    for(const id of [coordinator,child]){const at=db.prepare("SELECT min(created_at) n FROM events WHERE thread_id=? AND sequence>=5").get(id).n;db.prepare('UPDATE threads SET last_read_at=? WHERE id=?').run(at-1,id);}db.close();
    const snapshots={};for(const id of [coordinator,child]) snapshots[id]=await (await fetch(`${process.env.BB_SERVER_URL}/api/v1/threads/${id}`)).json();
    await page.route('**/api/v1/threads/*/read',route=>{const id=new URL(route.request().url()).pathname.split('/').at(-2);return route.fulfill({json:snapshots[id]});});
    await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
    await page.waitForTimeout(700);const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
    await page.getByRole('button',{name:'Tasks',exact:true}).waitFor();
    await page.locator('[data-wp-neutral-divider]').waitFor();
    const measure=async(kind)=>{
     await page.getByText('Synthetic response.',{exact:false}).locator('visible=true').first().waitFor();
     const root=page.locator('[data-wp-neutral-divider]').last();
     const editor=root.locator('textarea,[contenteditable="true"]').first();if(await editor.count() && await editor.isVisible())await editor.focus();
     const styles=await root.evaluate(root=>({accent:getComputedStyle(root).getPropertyValue('--wp-accent'),headerMark:!!document.querySelector('[data-wp-accent-header]'),elements:[...root.querySelectorAll('[data-composer-box] form,[data-composer-box] button,[data-composer-box] textarea,[data-composer-box] [contenteditable],a,[data-testid="thread-unread-divider"], [data-testid="thread-unread-divider"] > [aria-hidden]')].map(e=>{const c=getComputedStyle(e);return {tag:e.tagName,label:e.getAttribute('aria-label'),classes:e.className,color:c.color,border:c.borderColor,shadow:c.boxShadow,caret:c.caretColor,selection:getComputedStyle(e,'::selection').backgroundColor,background:c.backgroundColor,mask:c.maskImage}}),bubbles:[...root.querySelectorAll('[data-message-column] > .ml-auto .border-border-seam')].map(e=>({background:getComputedStyle(e).backgroundImage,border:getComputedStyle(e).borderColor}))}));
     assert.equal(styles.headerMark,false);results.push({color,size,theme,kind,styles});writeFileSync(out+'/computed-styles.json',JSON.stringify(results,null,2));
     await page.screenshot({path:`${out}/${color}-${size}-${theme}-${kind}.png`});
    };
    await measure('coordinator');
    await page.getByRole('button',{name:'Tasks',exact:true}).click();
    await page.getByText('Accent child',{exact:true}).locator('visible=true').first().click();
    await page.getByRole('button',{name:'Back to tasks'}).waitFor();await page.waitForTimeout(500);
    await measure('child');
    if(color==='stone' && !process.argv.includes('--status')){
     await page.getByRole('button',{name:'Back to tasks'}).click();await page.getByText('Empty child',{exact:true}).locator('visible=true').first().click();await page.getByRole('button',{name:'Back to tasks'}).waitFor();await page.waitForTimeout(400);await page.screenshot({path:`${out}/empty-${size}-${theme}.png`});
    }
   }catch(e){await page.screenshot({path:`${out}/failure.png`});writeFileSync(out+'/failure.txt',await page.locator('body').innerText());throw e;}finally{await context.close();}
  }
 }
 writeFileSync(out+'/computed-styles.json',JSON.stringify(results,null,2));
}finally{await browser.close();}
