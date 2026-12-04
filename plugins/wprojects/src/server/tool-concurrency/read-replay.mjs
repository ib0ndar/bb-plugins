#!/usr/bin/env node
// Same public H0 harness over two complete, pinned runtime archives; no installs.
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const args=process.argv.slice(2);
if(args.length!==3)throw Error('Usage: node read-replay.mjs <before-ref> <after-ref> <new-absolute-output>');
const git=(...a)=>execFileSync('git',a),ref=s=>git('rev-parse','--verify',s+'^{commit}').toString().trim();
const root=git('rev-parse','--show-toplevel').toString().trim(),harnessSha=ref(args[1]),out=args[2];
if(!out.startsWith('/'))throw Error('Output must be absolute durable storage');
mkdirSync(out); // Refuse replacement of previous evidence.
const runtimes={before:ref(args[0]),after:ref(args[1])},deps=join(root,'plugins/projects/node_modules');
const files=['tool-concurrency-daily.test.ts','tool-concurrency-supplementary.test.ts','tool-concurrency.test.ts','admission-simulation-fixture.ts',...['config.ts','harness.ts','virtual-runtime.ts','registered-tools.ts'].map(f=>'tool-concurrency/'+f)];
const support=files.map(file=>({file,bytes:git('show',`${harnessSha}:plugins/projects/src/server/${file}`)}));
const hash=b=>createHash('sha256').update(b).digest('hex');
const manifest={harnessSha,runtimes,harnessFiles:Object.fromEntries(support.map(s=>[s.file,hash(s.bytes)])),status:'running',receipts:{},failures:[]};
const scratch=mkdtempSync(join(tmpdir(),'h0-public-reads-'));
const stats=values=>{const v=values.sort((a,b)=>a-b);return {count:v.length,min:v[0]??null,p95:v[Math.ceil(v.length*.95)-1]??null,max:v.at(-1)??null};};
const metrics=r=>Object.fromEntries(Object.keys(r.tools).map(name=>{
 const calls=r.calls.filter(c=>c.tool+(c.section?':'+c.section:'')===name);
 return [name,{response:r.tools[name].nonProvider,deadlineErrors:r.tools[name].activeErrors,
  completed:stats(calls.map(c=>c.settled-c.at)),hostCharges:r.tools[name].hostReads,
  namedChunks:stats(calls.map(c=>c.namedRowChunks?.length??0)),namedIds:stats(calls.map(c=>new Set(c.namedRowIds).size)),
  perCall:calls.map(c=>({id:c.id,hostCharges:c.hostReads,namedChunks:c.namedRowChunks??[],namedIds:new Set(c.namedRowIds).size,observed:c.observation}))}];
}));
try {
 for(const [side,sha] of Object.entries(runtimes)){
  const tree=join(scratch,side);mkdirSync(tree);
  const archive=join(scratch,side+'.tar');git('archive','--output='+archive,sha);
  execFileSync('tar',['-xf',archive,'-C',tree]);
  const project=join(tree,'plugins/projects');
  for(const s of support){const dest=join(project,'src/server',s.file);mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,s.bytes);}
  symlinkSync(deps,join(project,'node_modules'),'dir');
  const paths=Object.fromEntries(['daily','frozen','supplementary'].map(k=>[k,join(out,`${side}-${k}.json`)]));
  paths.dailyLarge=paths.daily+'.large.json';
  const run=spawnSync(process.execPath,[join(deps,'vitest/vitest.mjs'),'run',...files.filter(f=>f.startsWith('tool-concurrency-')||f==='tool-concurrency.test.ts').map(f=>'src/server/'+f)],{
   cwd:project,env:{...process.env,H0_BEFORE:side==='before'?'1':'',H0_RECEIPT:paths.frozen,H0_DAILY:paths.daily,H0_SUPPLEMENTARY:paths.supplementary},encoding:'utf8',timeout:240000,maxBuffer:4*1024*1024,
  });
  writeFileSync(join(out,`${side}.log`),(run.stdout??'')+(run.stderr??''));
  if(run.status!==0)throw Error(`${side} tests failed: exit ${run.status}; inspect log`);
  manifest.receipts[side]=Object.fromEntries(Object.entries(paths).map(([k,p])=>[k,{sha256:hash(readFileSync(p)),metrics:metrics(JSON.parse(readFileSync(p)))}]));
 }
 for(const kind of ['daily','dailyLarge','frozen','supplementary']){
  const receiptPath=side=>join(out,kind==='dailyLarge'?`${side}-daily.json.large.json`:`${side}-${kind}.json`);
  const before=JSON.parse(readFileSync(receiptPath('before'))),after=JSON.parse(readFileSync(receiptPath('after')));
  if(JSON.stringify(before.arrivals)!==JSON.stringify(after.arrivals))manifest.failures.push(kind+': arrivals differ');
  const b=metrics(before),a=metrics(after);
  for(const name of Object.keys(b)){
   if(!a[name]){manifest.failures.push(kind+': missing '+name);continue;}
   for(const key of ['p95','max'])if(a[name].completed[key]>b[name].completed[key])manifest.failures.push(`${kind}/${name}: completed ${key} increased`);
   if(a[name].deadlineErrors>b[name].deadlineErrors)manifest.failures.push(`${kind}/${name}: errors increased`);
   for(const [port,count] of Object.entries(a[name].hostCharges))if(count>(b[name].hostCharges[port]??0))manifest.failures.push(`${kind}/${name}: ${port} host charges increased`);
   // Check individual calls too: aggregates cannot conceal a heavier call.
   for(let i=0;i<a[name].perCall.length;i++){
    const x=a[name].perCall[i],y=b[name].perCall[i];
    if(!y||x.id!==y.id)throw Error('Unpaired calls');
    for(const [port,count] of Object.entries(x.hostCharges??{}))if(count>(y.hostCharges?.[port]??0))manifest.failures.push(`${kind}/${name}/${x.id}: ${port} charges increased`);
   }
  }
 }
 manifest.status=manifest.failures.length?'regression':'checked-non-regression';
 if(manifest.failures.length)process.exitCode=1;
 console.log(JSON.stringify({status:manifest.status,harnessSha,runtimes,out,failures:manifest.failures}));
} finally {
 writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
 rmSync(scratch,{recursive:true,force:true});
}
