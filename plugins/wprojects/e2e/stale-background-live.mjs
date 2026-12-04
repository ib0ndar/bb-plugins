// Live lab cases of openspec/changes/stale-background-signal (design § Acceptance item 4), on an isolated lab only.
// A real Claude Haiku direction starts a tracked background `sleep` (Bash run_in_background) and ends its turn; the plugin's lab knob
// `route-stale-config` is seeded to 1/1 minutes. Evidence (KV episode, routing keys, coordinator messages) is written to the output dir.
// Since P3b (stale-background-retirement, 2026-11-21) commands-only work on claude-code waits for the plugin policy
// COMMAND_QUIET_POLICY_MS (135 min, not shortened by the lab knob). This run therefore asserts silence, but only after the
// thread spent the ordinary (knob) threshold at risk: an unbroken idle, commands-only span of at least afterMinutes + 1 minute,
// no non-null `route-stale:` episode and zero `Stale background:` lines; otherwise it exits 1.
// Usage (lab env from `scripts/lab.sh env` + fixture.env): node --experimental-strip-types e2e/stale-background-live.mjs <outDir> [sleepSeconds]
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {upgradeLab} from './upgrade-lab.ts';
const lab=upgradeLab();const out=process.argv[2];if(!out)throw Error('Output dir required');mkdirSync(out,{recursive:true});
const sleepSeconds=Number(process.argv[3]??900);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const db=new DatabaseSync(`${lab.data}/bb.db`);db.exec('PRAGMA busy_timeout=5000');
const kvGet=key=>{const r=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key);return r?JSON.parse(r.value):null;};
const kvPut=(key,value)=>db.prepare('INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES (?,?,?,?)').run('wprojects',key,JSON.stringify(value),Date.now());
const log=[];const note=(event,data={})=>{const row={at:new Date().toISOString(),event,...data};log.push(row);console.log(JSON.stringify(row));};

const repo=join(lab.data,'stale-live-'+Date.now());mkdirSync(repo,{recursive:true});execFileSync('git',['init','-q',repo]);
const project=lab.json(['project','create','--name','Stale background live '+Date.now(),'--root',repo,'--json']).id;lab.project(project);lab.cli(['wprojects','enable',project]);
const spawn=(title,prompt,parent,extra=[])=>lab.json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt',prompt,...extra,'--json']).id;
const coordinator=spawn('Stale live coordinator','Reply with the single word ready. Use no tools.',null,['--permission-mode','full']);
lab.cli(['thread','wait',coordinator,'--timeout','120']);
lab.cli(['wprojects','coordinator',project,'--thread',coordinator,'--provider','claude-code','--model','claude-haiku-5-5','--effort','low','--permission-mode','full']);
const afterMinutes=1;kvPut('route-stale-config',{afterMinutes,repeatMinutes:1});
note('setup',{project,coordinator});

const direction=spawn('Stale live direction',`Run exactly this Bash command with run_in_background set to true: sleep ${sleepSeconds}. Do not wait for it. Reply with the single word started and end your turn.`,coordinator,['--permission-mode','full']);
db.prepare('INSERT OR REPLACE INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,?,?)').run(direction,'wprojects',JSON.stringify({projectChild:true,coordinatorThreadId:coordinator,resolved:false,role:'stale live direction'}));
note('direction',{direction});

const counts=()=>{try{const t=lab.json(['thread','list','--project',project,'--json']).find?.(x=>x.id===direction)??null;return t?{status:t.status,commands:t.activity?.activeBackgroundCommandCount,agents:t.activity?.activeBackgroundAgentCount}:null;}catch{return null;}};
const snapshot=()=>{const keys=['route-hold:','route-returned:','route-loop:','route-wake:','route-retry:'].map(p=>[p,kvGet(p+direction)]);
  return {thread:counts(),stale:kvGet('route-stale:'+direction),routing:Object.fromEntries(keys.filter(([,v])=>v!==null))};};
// Positive control: the unmodified detector would alert inside such a span, so silence across it is evidence.
let spanFrom=null,span=0,episode=null;
const deadline=Date.now()+Number(process.env.STALE_LIVE_MINUTES??9)*60_000;let last='';
while(Date.now()<deadline){
  const s=snapshot();const text=JSON.stringify(s);
  if(text!==last){note('snapshot',s);last=text;}
  const atRisk=s.thread?.status==='idle'&&(s.thread.commands??0)>0&&s.thread.agents===0;
  spanFrom=atRisk?spanFrom??Date.now():null;if(spanFrom!==null)span=Math.max(span,Date.now()-spanFrom);if(s.stale)episode=s.stale;
  await sleep(10_000);
}
let show=null;try{show=lab.json(['thread','show',coordinator,'--json']);}catch(error){note('coordinator-show-failed',{message:String(error.message).slice(0,200)});}
writeFileSync(join(out,'log.jsonl'),log.map(r=>JSON.stringify(r)).join('\n')+'\n');
if(show)writeFileSync(join(out,'coordinator-show.json'),JSON.stringify(show,null,2));
let lines=null;
try{const text=lab.cli(['thread','log',coordinator]);writeFileSync(join(out,'coordinator-log.txt'),text);lines=(text.match(/Stale background:/g)??[]).length;note('coordinator-stale-lines',{count:lines});}catch(error){note('coordinator-log-failed',{message:String(error.message).slice(0,200)});}
const spanMinutes=Math.floor(span/6000)/10,covered=span>=(afterMinutes+1)*60_000;
const pass=covered&&!episode&&lines===0;
note('done',{out,pass,spanMinutes,covered,episode,lines});
writeFileSync(join(out,'log.jsonl'),log.map(r=>JSON.stringify(r)).join('\n')+'\n');
if(!pass)process.exit(1);
