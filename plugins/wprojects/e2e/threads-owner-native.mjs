// Real lab RPC and native descendants: no synthetic read interception.
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync} from 'node:fs';
const lab=upgradeLab(), out=process.argv[2];mkdirSync(out,{recursive:true});
const project=process.env.WPROJECTS_E2E_PROJECT;lab.project(project);
const s=lab.json(['wprojects','state',project,'--json']);const coordinator=s.config.coordinatorThreadId;
const child=process.env.REUSE_CHILD || lab.json(['thread','spawn','--project',project,'--environment',lab.data+'/repo-e','--parent-thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--permission-mode','accept-edits','--title','Native review — completed','--prompt',`Read ${lab.data}/projects/${project}/goal.md and reply READABLE. Do not modify files.`,...(process.env.LIVE_BRAIN ? [] : ['--send-at','7d']),'--json']).id;
for(const q of lab.json(['thread','queue','list',child,'--json']))lab.cli(['thread','queue','delete',child,q.id]);
if(process.env.LIVE_BRAIN)lab.cli(['thread','wait',child,'--status','idle','--timeout','60s']);
const browser=await chromium.launch({headless:true});
try{for(const [width,height] of [[1680,1000],[390,844]]){
const page=await browser.newPage({viewport:{width,height},colorScheme:'dark'});
const rpc=async(method,data)=>(await page.request.post(process.env.BB_SERVER_URL+'/api/v1/plugins/wprojects/rpc/'+method,{data})).json();
const before=await rpc('state',{threadId:coordinator});writeFileSync(out+'/unresolved-state.json',JSON.stringify(before,null,2));
if(!process.env.NATIVE_UNRESOLVED)await rpc('setResolved',{threadId:child,resolved:true});
const state=await rpc('state',{threadId:coordinator});writeFileSync(out+'/state.json',JSON.stringify({child,state},null,2));
await page.goto(`${process.env.BB_SERVER_URL}/projects/${project}/threads/${coordinator}`);
const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(page.getByRole('button',{name:/^Tasks/}).first()).first().waitFor();if(await skip.isVisible())await skip.click();
if(!await page.getByTestId('overview').isVisible())await page.getByRole('button',{name:/^Tasks/}).first().click();
await page.getByTestId('overview').waitFor();await page.waitForTimeout(2500);
const panel=page.getByTestId('overview');const text=await panel.innerText();
if(process.env.EXPECT_FIXED){if(state.result.outcomes[child].taskManaged!==false)throw Error('Native eligibility lost over RPC');if(text.includes('Status unavailable')||text.includes('brain may be unreadable'))throw Error('Native panel regression');if(await panel.getByRole('button',{name:'Retry',exact:true}).count()>1)throw Error('Duplicate Retry');}
writeFileSync(out+`/panel-${width}.txt`,text);
await page.screenshot({path:out+`/native-dark-${width}x${height}.png`});await page.close();
}}finally{await browser.close();}
