// S3.10: run only after lifecycle-verified setup; mutations cannot reach daily.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {modelsFixture} from './models-fixture.ts';
const f=modelsFixture(),out=process.argv[2];assert(out);mkdirSync(out,{recursive:true});
const project=f.project(process.env.WPROJECTS_E2E_PROJECT);
const coordinator=f.json(['wprojects','state',project,'--json'],project).config.coordinatorThreadId;
const receipt={scenarios:{}};
const pass=(name,data)=>{receipt.scenarios[name]={result:'PASS',...data};writeFileSync(join(out,'receipt.json'),JSON.stringify(receipt,null,2));console.log('PASS '+name);};
const failures=[];
const scenario=async(name,run)=>{
 try {await run();}
 catch(error) {
  failures.push(name);receipt.scenarios[name]={result:'FAIL',error:String(error.stack??error)};
  writeFileSync(join(out,'receipt.json'),JSON.stringify(receipt,null,2));console.error('FAIL '+name, error);
  // Provider rate limits end this task; never continue or retry them.
  if(/\b429\b/.test(String(error.stderr??'')+String(error.stdout??'')+String(error)))throw error;
 }
};
await f.adopted();
await scenario('card and ACP custom spawn',async()=>{
execFileSync(process.execPath,['--experimental-strip-types',new URL('./any-provider-spawn.mjs',import.meta.url).pathname,join(out,'acp')],{stdio:'inherit',env:{...process.env,WPROJECTS_MODELS_CUTOVER:'1'},timeout:15*60_000});
pass('card and ACP custom spawn',{});
});
const invoke=()=>{
 try{return f.json(['wprojects','invoke','wprojects_spawn',JSON.stringify({profile:'cutover-card',role:'echo',prompt:'Must refuse without Models'})],project,coordinator);}
 catch(error){if(error.stdout)return JSON.parse(String(error.stdout));throw error;}
};
await scenario('Models missing refusal',async()=>{
f.cli(['plugin','disable','models']);
try {
 const result=invoke();assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.refusal,'failed');assert.equal(result.transient,true);
 assert.ok(result.message.startsWith('catalog-unavailable: the Models plugin is not running (bb plugin list)'),result.message);
 pass('Models missing refusal',{response:result});
} finally {f.cli(['plugin','enable','models']);f.cli(['plugin','reload','wprojects']);}
});
await f.adopted();
const previous=join(f.data,'previous/plugins/projects');
if(existsSync(previous)) {
 await scenario('rollback and forward',async()=>{
 const source=f.rpc('importPreview'),before=source.fingerprint;
 f.cli(['plugin','install',previous,'--yes']);
 f.release();assert.equal(f.rpc('revision').mode,'mirror');
 assert.equal(f.rpc('importPreview').fingerprint,before,'Rollback/release changed source files');
 const view=f.json(['wprojects','profiles',project,'list','--json'],project);assert(Array.isArray(view.profiles));
 pass('rollback and authority release',{fingerprint:before,profiles:view.profiles.length});
 f.importCatalog();
 f.cli(['plugin','install',join(f.data,'tree/plugins/projects'),'--yes']);
 await f.adopted();
 assert.equal(f.rpc('importPreview').fingerprint,before,'Forward changed source files');
 pass('forward re-import and adopt',{fingerprint:before});
 });
} else console.log('SKIP rollback: --upgrade-from is required');
assert.equal(failures.length,0,'Failed cutover scenarios: '+failures.join(', '));
