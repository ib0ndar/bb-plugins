// Shared isolated-lab mechanics. Scenarios own only their product assertions.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {loadavg} from 'node:os';
import {mkdirSync,lstatSync,realpathSync,readFileSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import {resolve,join,relative,isAbsolute,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {requireLabEndpoints,requiredProject,requireFixtureProject} from '../safety.ts';
export const repo=resolve(import.meta.dirname,'../../../..');
export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export const quiet=load=>load[0]<10&&load[1]<10;
export const delay=ms=>new Promise(r=>setTimeout(r,ms));
export class QuietBudget {
 constructor({totalMs=3600000,load=loadavg,sleep=delay,now=()=>performance.now()}={}){Object.assign(this,{totalMs,load,sleep,now,spentMs:0});}
 async wait(maxMs){
  const start=this.now(),limitMs=Math.min(maxMs,this.totalMs-this.spentMs);let load;
  try{
   while(true){
    const elapsed=this.now()-start;load=this.load();
    if(elapsed>=limitMs)throw Error('INFRA-FAIL: quiet wait expired (load1/load5 < 10)');
    if(quiet(load))return {waitMs:elapsed,limitMs,load};
    await this.sleep(Math.min(1000,limitMs-elapsed));
   }
  }finally{this.spentMs+=this.now()-start;}
 }
}
// A never-started thread stores its execution settings in the queued start.
// Preserve those settings through the public host command before deleting it.
export function clearParkedSeed(lab,project,thread){
 const rows=lab.json(['thread','queue','list',thread,'--json'],project);
 assert.equal(rows.length,1,'Expected one parked fixture seed');
 const seed=rows[0];assert(seed.sendAt>Date.now(),'Seed must still be parked');
 assert(seed.model&&seed.reasoningLevel,'Seed execution settings required');
 const updated=lab.json(['thread','update',thread,'--model',seed.model,'--reasoning-level',seed.reasoningLevel,'--json'],project);
 assert.equal(updated.id,thread,'Wrong thread updated');
 lab.cli(['thread','queue','delete',thread,seed.id],project);
}
export async function until(fn,label,ms=30000){
 const end=Date.now()+ms;
 do{const result=await fn();if(result)return result;await delay(50);}while(Date.now()<end);
 throw Error('Timeout: '+label);
}
export function ownedDirectory(root,path){
 assert.equal(realpathSync(root),root,'Root must be canonical');
 const rel=relative(root,path);assert(rel&&!rel.startsWith('..')&&!isAbsolute(rel),'Directory must be inside root');
 // Verify ancestors before mkdir: never follow a fixture symlink on the way in.
 let parent=root;for(const part of rel.split('/')){
  parent=join(parent,part);if(!existsSync(parent))mkdirSync(parent,{mode:0o700});
  const st=lstatSync(parent);assert(st.isDirectory()&&!st.isSymbolicLink()&&st.uid===process.getuid(),'Owned real directory required');
  assert.equal(realpathSync(parent),parent);
 }
 return path;
}
export function assetFile(url,base,core,plugins={}){
 const address=new URL(url);assert.equal(address.origin,base,'Foreign asset');
 const path=decodeURIComponent(address.pathname);assert(!path.split('/').includes('..')&&!path.includes('\\'),'Unsafe asset path');
 if(path.startsWith('/api/v1/plugin-app-assets/')){assert(plugins[path],'Dynamic asset has no installed-plugin provenance: '+path);return plugins[path];}
 assert(!path.startsWith('/api/'),'Unexpected API asset');
 const file=resolve(core,'.'+path);assert(file.startsWith(core+'/'),'Asset outside package');return file;
}
// Host registry is authoritative: import() loads need no script DOM element.
export function installedAssets(installed,{roots}){
 const allowed=roots.map(root=>realpathSync(root)),assets={};
 for(const plugin of installed){
  const bundle=plugin.app?.bundle;if(!bundle)continue;
  const root=realpathSync(plugin.rootDir);assert(allowed.some(parent=>root===parent||root.startsWith(parent+'/')),'Plugin source outside admitted package/fixture');
  for(const [url,name]of [[bundle.jsUrl,'app.js'],[bundle.cssUrl,'app.css']]){
   if(!url)continue;
   assert.equal(url,`/api/v1/plugin-app-assets/${bundle.hash}/${name}`,'Bundle URL must match host registry hash');
   assert.match(bundle.hash,/^[a-f0-9]{16}$/);
   const file=realpathSync(join(root,'dist',name));assert(file.startsWith(root+'/'),'Plugin asset escaped its installed source');
   assert(!assets[url]||assets[url]===file,'Ambiguous plugin asset');assets[url]=file;
  }
 }
 return assets;
}
export async function verifyAssets(page,{base,core,plugins={}}){
 const urls=await page.locator('script[src],link[rel="modulepreload"][href]').evaluateAll(nodes=>nodes.map(n=>n.src||n.href));
 assert(urls.length,'No frontend entry assets');const receipt=[];
 for(const url of new Set([...urls,...Object.keys(plugins).map(path=>new URL(path,base).href)])){
  const file=assetFile(url,base,core,plugins),response=await page.request.get(url);assert(response.ok(),url);
  const expected=hash(readFileSync(file)),actual=hash(await response.body());assert.equal(actual,expected,'Served asset differs: '+url);
  receipt.push({url,file,sha256:actual,kind:new URL(url).pathname.startsWith('/api/')?'plugin':'core'});
 }
 return receipt;
}
export function assertZeroProviderTurns(db,{allowedProviders=[]}={}){
 const turns=db.prepare("SELECT events.id,events.thread_id,events.type,threads.provider_id FROM events LEFT JOIN threads ON threads.id=events.thread_id WHERE events.type IN ('client/turn/requested','server/turn/started')").all().filter(row=>!allowedProviders.includes(row.provider_id));
 assert.equal(turns.length,0,'Provider turns occurred (including scripted)');return turns;
}
export class LiveLab {
 constructor({out,modules,quietWaitMs=3600000,allowedProviders=[]}){
  assert(process.env.BB_THREAD_ID?.match(/^thr_[a-zA-Z0-9]+$/));
  this.out=resolve(out);mkdirSync(this.out,{recursive:true});
  assert(!existsSync(join(this.out,'receipt.json')),'Use a fresh receipt directory');
  this.env={...process.env,WPROJECTS_LAB_BB_MODULES:resolve(modules)};delete this.env.BB_CLI;
  this.allowedProviders=allowedProviders;this.quietWaitMs=quietWaitMs;this.admission=new QuietBudget();this.receipt={phases:[],status:'RUNNING'};this.save();
 }
 save(){writeFileSync(join(this.out,'receipt.json'),JSON.stringify(this.receipt,null,2)+'\n');}
 async command(name,argv,ms=120000,{guard=true}={}){
  assert(/^[a-z0-9-]+$/.test(name));assert(!this.receipt.phases.some(p=>p.name===name),'Duplicate stage');
  const load=loadavg(),phase={name,argv,load,startedAt:new Date().toISOString()};this.receipt.phases.push(phase);this.save();
  if(guard){
   try{phase.quiet=await this.admission.wait(900000);phase.load=phase.quiet.load;}
   catch(e){phase.error=String(e);throw e;}
   finally{this.receipt.quietWaitMs=this.admission.spentMs;this.save();}
  }
  const log=join(this.out,name+'.log');
  const result=await new Promise((done,reject)=>{
   const child=spawn('nice',['-n','19','ionice','-c3',...argv],{cwd:repo,env:this.env,detached:true,stdio:['ignore','pipe','pipe']});
   let output='';const append=b=>{output+=b;writeFileSync(log,output);};child.stdout.on('data',append);child.stderr.on('data',append);
   const kill=()=>{try{process.kill(-child.pid,'SIGTERM');}catch{}};
   const timer=setTimeout(kill,ms),hard=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}},ms+10000);
   const interrupt=()=>kill();process.once('SIGTERM',interrupt);process.once('SIGINT',interrupt);
   const clear=()=>{clearTimeout(timer);clearTimeout(hard);process.off('SIGTERM',interrupt);process.off('SIGINT',interrupt);};
   child.once('error',e=>{clear();reject(e);});child.once('close',(code,signal)=>{clear();done({code,signal,output});});
  });
  Object.assign(phase,{exit:result.code,signal:result.signal,endedAt:new Date().toISOString()});this.save();
  assert.equal(result.code,0,`${name} failed; see ${log}`);return result.output;
 }
 async up(){
  await this.command('status',[join(repo,'scripts/lab.sh'),'status'],120000,{guard:false});
  try{this.receipt.quiet=await this.admission.wait(this.quietWaitMs);}
  finally{this.receipt.quietWaitMs=this.admission.spentMs;this.save();}
  // Refuse retained roots; never purge another run as an implicit recovery.
  const root=resolve(this.env.WPROJECTS_LABS_ROOT??join(process.env.HOME,'.bb-labs'),this.env.BB_THREAD_ID);
  assert(!existsSync(root),'Retained lab root: inspect and explicitly down --purge before a fresh run');
  this.ownsAttempt=true;
  const raw=await this.command('up',[join(repo,'scripts/lab.sh'),'up'],360000);
  const identity=await this.command('identity',[join(repo,'scripts/lab.sh'),'env']);
  const env=Object.fromEntries(identity.trim().split('\n').filter(s=>s.includes('=')).map(s=>{const i=s.indexOf('=');return [s.slice(0,i),s.slice(i+1)];}));
  env.WPROJECTS_LAB_CLI=join(env.WPROJECTS_LAB_DATA,'bin/bbl');requireLabEndpoints(env);
  assert.equal(env.WPROJECTS_LAB_THREAD,this.env.BB_THREAD_ID);this.identity=env;Object.assign(this.env,env);
  this.receipt.identity=env;this.save();return env;
 }
 async installFixture(){
  requireLabEndpoints(this.env);requiredProject(this.env.WPROJECTS_E2E_PROJECT);
  const data=realpathSync(this.env.WPROJECTS_LAB_DATA),source=realpathSync(this.env.WPROJECTS_LIVE_FIXTURE);
  assert(source.startsWith(data+'/'),'Fixture install source must belong to this lab');
  // Cold core build-toolchain provisioning is preparation, not a product step.
  // Use the normal host installer and its completion response, without polling.
  const output=await this.command('install-fixture',['env','-u','BB_CLI','-u','BB_THREAD_ID','-u','BB_PROJECT_ID','-u','BB_ENVIRONMENT_ID',this.env.WPROJECTS_LAB_CLI,'plugin','install',source,'--yes','--json'],600000);
  const completion=JSON.parse(output);assert.equal(completion.ok,true);assert.equal(realpathSync(completion.plugin.rootDir),source);
  writeFileSync(join(this.out,'install-completion.json'),JSON.stringify(completion,null,2));return completion;
 }
 captureInstallDiagnostics(){
  const data=this.identity.WPROJECTS_LAB_DATA,toolchain=[],npm=[];
  const server=join(data,'logs/server.1.log');
  if(existsSync(server))for(const line of readFileSync(server,'utf8').split('\n')){
   try{const row=JSON.parse(line);if(/^downloading the plugin build toolchain|^plugin build toolchain ready in /.test(row.msg??''))toolchain.push({time:row.time,message:row.msg});}catch{}
  }
  const dir=join(data,'npm-cache/_logs');
  if(existsSync(dir))for(const file of readdirSync(dir).filter(file=>file.endsWith('.log'))){
   const fetches=[];
   for(const line of readFileSync(join(dir,file),'utf8').split('\n')){
    const match=/http fetch (GET|POST) (\d+) (https?:\/\/\S+) (\d+)ms/.exec(line);
    if(match){const url=new URL(match[3]);fetches.push({method:match[1],status:Number(match[2]),host:url.hostname,path:url.hostname==='registry.npmjs.org'?url.pathname:null,elapsedMs:Number(match[4])});}
   }
   npm.push({file,fetches});
  }
  writeFileSync(join(this.out,'install-diagnostics.json'),JSON.stringify({toolchain,npm},null,2));
 }
 async down(){await this.command('down',[join(repo,'scripts/lab.sh'),'down'],120000,{guard:false});}
 async run(fn){
  let error;
  try{await this.up();await fn(this);this.receipt.status='PASS';}catch(e){error=e;this.receipt.status='FAIL';this.receipt.error=String(e.stack??e);}
  finally{
   if(this.identity){try{this.captureInstallDiagnostics();}catch(e){this.receipt.diagnosticsError=String(e);}
   try{await this.command('provider-turns',['node','--experimental-strip-types',join(import.meta.dirname,'provider-turns.mjs'),join(this.out,'provider-turns.json'),JSON.stringify(this.allowedProviders)],60000,{guard:false});}catch(e){this.receipt.providerError=String(e);this.receipt.status='FAIL';error??=e;}}
   else this.receipt.providerTurns='MISSING: lab identity not established';
   try{if(this.ownsAttempt)await this.down();}catch(e){this.receipt.cleanupError=String(e);this.receipt.status='FAIL';error??=e;}this.save();}
  if(error)throw error;
 }
}
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
export function setupFixture(env,modules){
 requireLabEndpoints(env);const data=realpathSync(env.WPROJECTS_LAB_DATA);assert.equal(data,env.WPROJECTS_LAB_DATA);
 const cli=env.WPROJECTS_LAB_CLI;ownedDirectory(data,dirname(cli));
 const script='#!/usr/bin/env bash\nset -euo pipefail\n[[ ${BB_SERVER_URL:-} == '+quote(env.BB_SERVER_URL)+' && ${BB_HOST_DAEMON_PORT:-} == '+quote(env.BB_HOST_DAEMON_PORT)+' ]] || exit 1\nexec env -u BB_CLI -u BB_ENVIRONMENT_ID '+quote(join(modules,'.bin/bb'))+' "$@"\n';
 if(existsSync(cli)){assert(!lstatSync(cli).isSymbolicLink());assert.equal(readFileSync(cli,'utf8'),script,'Existing wrapper differs');}
 else writeFileSync(cli,script,{mode:0o700,flag:'wx'});
 const clean={...process.env,...env};for(const key of ['BB_CLI','BB_THREAD_ID','BB_PROJECT_ID','BB_ENVIRONMENT_ID'])delete clean[key];
 const call=args=>execFileSync(cli,args,{env:clean,encoding:'utf8',timeout:60000});
 assert(call(['status']).split('\n').includes('Data dir: '+data));
 const root=ownedDirectory(data,join(data,'repo-live'));
 if(!existsSync(join(root,'.git'))){execFileSync('git',['-C',root,'init','-q','-b','main']);execFileSync('git',['-C',root,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-q','--allow-empty','-m','Synthetic live fixture']);}
 const record=join(data,'live-fixture.json');let project;
 if(existsSync(record))project=JSON.parse(readFileSync(record)).project;
 else{project=JSON.parse(call(['project','create','--name','Live synthetic fixture','--root',root,'--json'])).id;writeFileSync(record,JSON.stringify({project}),{flag:'wx'});}
 requiredProject(project);requireFixtureProject(JSON.parse(call(['project','show',project,'--json'])),project,data);
 return {...env,WPROJECTS_E2E_PROJECT:project};
}
