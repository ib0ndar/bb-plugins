// Real native Markdown pills in fresh parked threads; fixture writes stay in the verified lab.
import {chromium} from 'playwright';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {upgradeLab} from './upgrade-lab.ts';

export async function transcriptLinks(project:string,coordinator:string) {
  const lab=upgradeLab();lab.project(project);
  const parked=(title:string,parent?:string)=>{
    const thread=lab.json(['thread','spawn','--project',project,'--environment',lab.data+'/repo-e','--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Parked routing fixture','--send-at','7d',...(parent?['--parent-thread',parent]:[]),'--json']).id as string;
    for(const q of lab.json(['thread','queue','list',thread,'--json']))lab.cli(['thread','queue','delete',thread,q.id]);
    return thread;
  };
  const target=parked('Routing target',coordinator);
  const sources=[parked('Routing root source'),parked('Routing child source',coordinator)];
  const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
  const seed=(thread:string,text:string)=>{
    const turn=randomUUID(),item=randomUUID();let seq=Number((db.prepare('SELECT coalesce(max(sequence),0) n FROM events WHERE thread_id=?').get(thread) as {n:number}).n);
    const emit=(type:string,data:unknown)=>{db.prepare('INSERT INTO events (id,thread_id,scope_kind,turn_id,sequence,type,item_id,item_kind,data,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),thread,type==='client/turn/requested'?'thread':'turn',type==='client/turn/requested'?null:turn,++seq,type,type==='item/completed'?item:null,type==='item/completed'?'agentMessage':null,JSON.stringify(data),Date.now());return seq;};
    emit('client/turn/requested',{direction:'outbound',source:'tell',initiator:'user',request:{method:'thread/start',params:{}},requestId:`creq_${randomUUID().replaceAll('-','').slice(0,10).replace(/[01]/g,'2')}`,senderThreadId:null,input:[{type:'text',text:'Routing fixture request',mentions:[]}],target:{kind:'thread-start'},execution:{model:'claude-haiku-5-5',permissionMode:'full',reasoningLevel:'low',serviceTier:'default',source:'client/turn/requested'}});
    emit('turn/started',{providerThreadId:thread});
    const message=emit('item/completed',{providerThreadId:thread,item:{type:'agentMessage',id:item,text}});
    emit('turn/completed',{providerThreadId:thread,status:'completed'});return message;
  };
  const seq=seed(target,'Exact routing message');
  for(const source of sources)seed(source,`Open task @thread:${target}\n\nExact message @thread:${target}#msg=${seq}`);
  db.close();
  const browser=await chromium.launch({headless:true});
  try {
    for(const source of sources) {
      let stage='open source';
      try {
      const page=await browser.newPage({viewport:{width:1440,height:1000}});
      const url=`${process.env.BB_SERVER_URL}/projects/${project}/threads/${source}`;
      await page.goto(url);
      const skip=page.getByRole('button',{name:'Skip setup'});
      await skip.or(page.locator('[data-message-column]').first()).first().waitFor();
      if(await skip.isVisible()){await skip.click();await skip.waitFor({state:'hidden'});}
      await page.locator('[data-bb-plugin-app-overlays] [data-bb-plugin="wprojects"]').first().waitFor({state:'attached'});
      const pill=page.locator(`[data-message-column] a[href$="/threads/${target}"]`).first();
      try {await pill.click();} catch(error) {
        await page.screenshot({path:`${process.env.BB_THREAD_STORAGE ?? lab.data}/transcript-missing.png`});
        writeFileSync(`${process.env.BB_THREAD_STORAGE ?? lab.data}/transcript-missing.html`,await page.content());
        throw error;
      }
      // Core 0.50 retains prior panes in React Activity (hidden DOM). Only visible windows count.
      stage='task pill URL';
      await page.waitForURL(`**/threads/${target}`);
      stage='task pill: single visible thread window';
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('[data-thread-window]')).filter(el=>el.getClientRects().length>0).length===1);
      await page.getByText('Exact routing message',{exact:true}).last().waitFor();
      await page.goto(url);
      await page.locator(`[data-message-column] a[href$="/threads/${target}#msg=${seq}"]`).first().click();
      stage='message pill: target transcript';
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('[data-thread-window]')).some(el=>el.getClientRects().length>0&&el.textContent?.includes('Exact routing message')));
      stage='message pill: exact hash';
      await page.waitForURL(`**/threads/${target}#msg=${seq}`);
      stage='message pill: single visible thread window';
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('[data-thread-window]')).filter(el=>el.getClientRects().length>0).length===1);
      await page.screenshot({path:`${process.env.BB_THREAD_STORAGE ?? lab.data}/transcript-${source}.png`});
      await page.close();
      const failed=await browser.newPage({viewport:{width:1440,height:1000}});
      await failed.goto(url);
      const failedSkip=failed.getByRole('button',{name:'Skip setup'});
      await failedSkip.or(failed.locator('[data-message-column]').first()).first().waitFor();
      if(await failedSkip.isVisible()){await failedSkip.click();await failedSkip.waitFor({state:'hidden'});}
      await failed.locator('[data-bb-plugin-app-overlays] [data-bb-plugin="wprojects"]').first().waitFor({state:'attached'});
      await failed.route('**/api/v1/plugins/wprojects/rpc/project',route=>route.fulfill({status:503,contentType:'application/json',body:'{}'}));
      await failed.locator(`[data-message-column] a[href$="/threads/${target}"]`).first().click();
      await failed.waitForURL(`**/threads/${target}`);
      stage='failed RPC: single visible thread window';
      await failed.waitForFunction(()=>Array.from(document.querySelectorAll('[data-thread-window]')).filter(el=>el.getClientRects().length>0).length===1);
      await failed.close();
      } catch(error) {
        for(const [i,p] of browser.contexts().flatMap(c=>c.pages()).entries()) {
          const base=`${process.env.BB_THREAD_STORAGE ?? lab.data}/transcript-failure-${source}-${i}`;
          await p.screenshot({path:base+'.png'}).catch(()=>{});
          writeFileSync(base+'.html',await p.content());
          writeFileSync(base+'.json',JSON.stringify({stage,url:p.url(),windows:await p.locator('[data-thread-window]').evaluateAll(els=>els.map(el=>({visible:!!el.getClientRects().length,text:el.textContent?.slice(0,500),parent:el.parentElement?.outerHTML.slice(0,800)})))},null,2));
        }
        throw Error(`Transcript links (${source}), ${stage}: ${error}`,{cause:error});
      }
    }
    console.log('PASS native transcript pills from root and child source: center navigation, exact-message hash preserved');
  } finally {await browser.close();}
}
