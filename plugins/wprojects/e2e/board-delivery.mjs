// Real dispatch + DOM evidence in an existing, endpoint-verified isolated upgrade lab.
import {upgradeLab} from './upgrade-lab.ts';
import {chromium} from 'playwright';
import {readFileSync,writeFileSync,mkdirSync,realpathSync} from 'node:fs';
import {join,relative,isAbsolute} from 'node:path';
import assert from 'node:assert/strict';
const lab=upgradeLab(),out=process.argv[2];if(!out)throw Error('Output directory required');mkdirSync(out,{recursive:true});
const fixture=JSON.parse(readFileSync(join(lab.data,'aged.json'),'utf8'));
const project=lab.project(fixture.normal),coordinator=fixture.coordinator;
const state=()=>lab.json(['wprojects','state',project,'--json']);
const brain=realpathSync(state().brainPath),inside=relative(lab.data,brain);
assert(inside&&!inside.startsWith('..')&&!isAbsolute(inside),'Brain must be inside verified lab data');
const nonce=Date.now().toString(36),secret='BOARD_PRIVATE_'+nonce,rulesSecret='RULES_PRIVATE_'+nonce;
const receipts={project,coordinator,runtime:process.env.WPROJECTS_LAB_RUNTIME_SHA256,checks:{},requests:[]};
const rules=join(brain,'instructions.md'),originalRules=readFileSync(rules,'utf8');
const card=join(brain,'memory','board-probe.md');
function edit(n){writeFileSync(card,`---\nname: Board probe\ndescription: Synthetic acceptance fact\ntype: state\nscope: project\nreview-by: 2099-01-01\n---\n${secret}_${n}\n`);writeFileSync(rules,originalRules+`\nSynthetic acceptance: never repeat ${rulesSecret}_${n}. Read attached facts, reply only ACK to probe messages.\n`);}
function invoke(tool,args,caller=coordinator){const r=lab.json(['wprojects','invoke',tool,JSON.stringify(args)],project,caller);assert(r.ok,JSON.stringify(r));return r;}
function events(id){let seq=0,all=[];for(;;){const page=lab.json(['thread','log',id,'--after-seq',String(seq),'--limit','100','--json']);all.push(...page);if(page.length<100)return all;seq=page.at(-1).seq;}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=120000){const end=Date.now()+ms;for(;;){const value=fn();if(value)return value;if(Date.now()>end)throw Error('Timed out: '+label);await sleep(1000);}}
async function idle(id){return until(()=>{const t=lab.json(['thread','show',id,'--json']).thread;const log=events(id);if(JSON.stringify(log.filter(e=>e.type==='provider/error'||e.type==='system/error')).includes('Not logged in'))throw Error('Not logged in');if(t.status==='error')throw Error('Probe thread errored: '+JSON.stringify(log.filter(e=>e.type==='provider/error'||e.type==='system/error')));return t.status==='idle';},'idle '+id);}
function requested(id,after=0){return events(id).filter(e=>e.seq>after&&e.type==='client/turn/requested');}
function input(e){return e.data.input??e.data.request?.params?.input??[];}
function attached(e){return input(e).filter(p=>p.type==='text'&&p.visibility==='agent-only').flatMap(p=>{try{return [JSON.parse(p.text)];}catch{return [];}});}
function checkAttachment(e,label){const hidden=attached(e);assert(hidden.some(e=>e.schema==='wprojects.board.v1'),label+' missing board');assert(hidden.some(e=>e.schema==='wprojects.rules.v1'),label+' missing rules');assert(input(e).at(-1).visibility==='agent-only',label+' attachment must be last');receipts.requests.push({label,seq:e.seq,requestId:e.data.requestId,schemas:hidden.map(v=>v.schema),service:e.data.serviceTurn??null});}
let child,browser;
try{
  edit(1);
  const first='VISIBLE_BOARD_PROBE_'+nonce;
  const spawned=invoke('wprojects_spawn',{providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',role:'synthetic board acceptance',title:'Board delivery probe '+nonce,prompt:first+'. Synthetic acceptance: reply only ACK. No edits, messages or spawning.'});
  child=spawned.threadId;assert(child);await idle(child);
  checkAttachment(requested(child)[0],'visible spawn');
  browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1680,height:1000},colorScheme:'dark'});
  async function view(visible,label,hiddenNotice){
    await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${child}`);
    const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
    await page.getByText(visible,{exact:false}).first().waitFor({timeout:60000});
    const text=await page.locator('body').innerText();
    for(const privateText of [secret,rulesSecret,'wprojects.board.v1','wprojects.rules.v1',...(hiddenNotice?[hiddenNotice]:[])])assert(!text.includes(privateText),label+' exposed '+privateText);
    await page.screenshot({path:join(out,label+'.png'),animations:'disabled'});receipts.checks[label]='pass';writeFileSync(join(out,'receipt.json'),JSON.stringify(receipts,null,2));
  }
  await view(first,'visible-work');
  // A real long tool call keeps the target active while the next plugin send joins it.
  const sleepText='SLEEP_BOARD_PROBE_'+nonce;
  invoke('wprojects_send',{threadId:child,text:sleepText+'. Run the Bash tool command sleep 20 once now, then reply ACK. No edits, spawning or messages.'});
  await until(()=>events(child).some(e=>e.type==='item/started'&&JSON.stringify(e.data).includes('sleep 20')),'sleep tool started');
  assert.equal(lab.json(['thread','show',child,'--json']).thread.status,'active');
  const before=events(child),turn=before.filter(e=>e.type==='turn/started').at(-1)?.scope?.turnId,seq=before.at(-1).seq;
  edit(2);const steer='STEER_BOARD_PROBE_'+nonce;
  invoke('wprojects_send',{threadId:child,text:steer+'. Continue the current turn and reply ACK only.'});
  const steerRequest=await until(()=>requested(child,seq).at(-1),'steer request');checkAttachment(steerRequest,'join-turn steer');
  const accepted=await until(()=>events(child).find(e=>e.type==='turn/input/accepted'&&e.data.clientRequestId===steerRequest.data.requestId),'steer accepted');
  assert(turn&&accepted.scope?.turnId===turn,'Steer must join the existing turn');receipts.checks.joinTurn='pass';
  await idle(child);await view(steer,'multi-block-steer');
  edit(3);const hiddenNotice='HIDDEN_BOARD_WAKE_'+nonce,after=events(child).at(-1).seq;
  invoke('wprojects_wake',{inMinutes:1,note:hiddenNotice+'. Reply ACK only, no tools or edits.'},child);
  const service=await until(()=>requested(child,after).find(e=>e.data.serviceTurn?.reason==='self-reminder'),'hidden wake dispatch',150000);
  checkAttachment(service,'hidden service wake');assert.equal(service.data.serviceTurn.visibility,'hidden');await idle(child);
  await view(steer,'hidden-service',hiddenNotice);
  const current=state().state.board;assert(current&&current.threads.some(t=>t.id===child&&t.board===current.version),'Offered version must match accepted fact');
  receipts.checks.offered='pass';receipts.checks.signalUnavailable=current.threads.find(t=>t.id===child).signal==='unavailable';assert(receipts.checks.signalUnavailable);
  const log=readFileSync(join(brain,'board','log.jsonl'),'utf8');assert(log.includes('board-probe.md'));receipts.checks.realCardLog='pass';
  console.log('PASS board visibility: visible work, hidden service, multi-block join-turn; accepted offers and real card log.');
}finally{
  if(browser)await browser.close();
  if(child)try{lab.cli(['thread','stop',child]);}catch{}
  writeFileSync(join(out,'receipt.json'),JSON.stringify(receipts,null,2));
}
