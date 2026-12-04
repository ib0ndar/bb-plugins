#!/usr/bin/env node
// Test-support CLI. Runs one committed H0 scenario against two pinned runtime trees.
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,symlinkSync,existsSync,rmdirSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const options={};
for(let i=2;i<process.argv.length;i+=2){const key=process.argv[i];if(!['--before','--after','--out','--s2b-ref'].includes(key)||!process.argv[i+1])throw Error('Usage: node replay.mjs --before <ref> --after <ref> --out <new-absolute-directory> [--s2b-ref <legacy-receipts-ref>]');options[key.slice(2)]=process.argv[i+1];}
if(!options.before||!options.after||!options.out)throw Error('before, after and a new output directory are required');
if(!options.out.startsWith('/'))throw Error('Output must be an absolute durable directory');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const root=git('rev-parse','--show-toplevel'),harnessSha=git('rev-parse','HEAD');
const refs={before:git('rev-parse','--verify',options.before+'^{commit}'),after:git('rev-parse','--verify',options.after+'^{commit}')};
const support=['src/server/tool-concurrency.test.ts','src/server/admission-simulation-fixture.ts','src/server/tool-concurrency/config.ts','src/server/tool-concurrency/harness.ts','src/server/tool-concurrency/virtual-runtime.ts','src/server/tool-concurrency/registered-tools.ts'];
const snapshot=support.map(path=>({path,content:execFileSync('git',['show',`${harnessSha}:plugins/projects/${path}`])}));
const dependencies=join(root,'plugins/projects/node_modules');
if(!existsSync(join(dependencies,'vitest/vitest.mjs')))throw Error('Prepare this clone dependencies first; the replay does not install packages');
mkdirSync(options.out); // Refuse existing output; never replace previous receipts.
const scratch=mkdtempSync(join(tmpdir(),'h0-replay-')),active=[];
const manifest={harnessSha,runtimes:refs,seed:0x5eed,durationMs:600000,runs:3,status:'running',receipts:{},legacyS2b:{},scenario:'H0 registered-tool six-call workload; not the legacy one-hour S2b workload'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
try {
 const legacyRef=options['s2b-ref']??options.after;
 for(const side of ['before','after'])for(let n=1;n<=3;n++){
  const path=`openspec/changes/send-outside-project-ownership/${side}-${n}.json`;
  try{const bytes=execFileSync('git',['show',`${legacyRef}:${path}`]);const data=JSON.parse(bytes);manifest.legacyS2b[`${side}-${n}`]={sha256:hash(bytes),seed:data.seed,durationMs:data.durationMs,refused:data.refused,attribution:data.attribution};}catch{throw Error(`Legacy S2b receipt missing: ${legacyRef}:${path}; use --s2b-ref`);}
 }
 for(const [side,sha] of Object.entries(refs)){
  const tree=join(scratch,side);git('worktree','add','--detach',tree,sha);active.push(tree);
  const project=join(tree,'plugins/projects');
  for(const {path,content} of snapshot){mkdirSync(dirname(join(project,path)),{recursive:true});writeFileSync(join(project,path),content);}
  symlinkSync(dependencies,join(project,'node_modules'),'dir');
  for(let n=1;n<=3;n++){
   const receipt=join(options.out,`${side}-${n}.json`);
   const run=spawnSync(process.execPath,[join(dependencies,'vitest/vitest.mjs'),'run','src/server/tool-concurrency.test.ts','--testNamePattern=valid targets and actual commit boundary positive controls|GREEN baseline:|attributes refusals through scheduler ownerDetails'],{
    cwd:project,env:{...process.env,H0_STRICT:'',H0_RECEIPT:receipt},encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024,
   });
   writeFileSync(join(options.out,`${side}-${n}.log`),(run.stdout??'')+(run.stderr??''));
   if(run.status!==0||!existsSync(receipt))throw Error(`Positive controls failed: ${side}-${n}; see replay log (exit ${run.status})`);
   manifest.receipts[`${side}-${n}`]=hash(readFileSync(receipt));
  }
  const hashes=Object.entries(manifest.receipts).filter(([key])=>key.startsWith(side)).map(([,value])=>value);
  if(new Set(hashes).size!==1)throw Error(`${side}: three runs differ`);
 }
 const before=JSON.parse(readFileSync(join(options.out,'before-1.json'))),after=JSON.parse(readFileSync(join(options.out,'after-1.json')));
 if(JSON.stringify(before.arrivals)!==JSON.stringify(after.arrivals))throw Error('Arrival schedules differ');
 manifest.comparison={before:{tools:before.tools,holders:before.holders},after:{tools:after.tools,holders:after.holders}};
 manifest.status='checked';
 console.log(JSON.stringify({harnessSha,runtimes:refs,status:manifest.status,output:options.out}));
} finally {
 writeFileSync(join(options.out,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
 for(const tree of active.reverse())git('worktree','remove','--force',tree);
 rmdirSync(scratch);
}
