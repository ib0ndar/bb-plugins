import assert from 'node:assert/strict';
import {cp,mkdir,mkdtemp,readFile,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {PROVIDER,scriptPrompt} from './scripted-provider/bridge.ts';
import {requireLabEndpoints,requireFixtureProject} from './safety.ts';
import {labJson,ownerConsumerRead,type ConsumerManifest} from './question-consumer-density.ts';

interface Ports {
  data:string;root:string;
  command(args:string[],caller?:string,project?:string,allowFailure?:boolean):string;
  json(args:string[],caller?:string,project?:string,allowFailure?:boolean):any;
  idle(id:string,deny?:boolean,after?:number):Promise<void>;
  turn(id:string):number;
  api?:typeof labJson;
}
/** Own disposable project. The main suite keeps its real provider and profiles. */
export async function scriptedQuestions(p:Ports) {
  requireLabEndpoints(process.env);
  // Native project identity is keyed by source path even after a directory is
  // renamed. A fresh path preserves all previous coordinators and custody.
  const repo=await mkdtemp(join(p.data,'scripted-question-repo-'));
  const init=spawnSync('git',['init','-q','-b','main',repo],{encoding:'utf8'});assert.equal(init.status,0,init.stderr);
  const commit=spawnSync('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','init'],{encoding:'utf8'});assert.equal(commit.status,0,commit.stderr);
  // Install a self-contained source root: the exact production adapter and
  // its dependencies remain inside the host's plugin source boundary.
  const fixtureSource=join(p.root,'e2e/scripted-provider'),fixtureRoot=join(p.data,'scripted-question-plugin');
  await mkdir(fixtureRoot);
  await cp(join(p.root,'src'),join(fixtureRoot,'src'),{recursive:true});
  await cp(fixtureSource,join(fixtureRoot,'e2e/scripted-provider'),{recursive:true});
  await symlink(join(p.root,'node_modules'),join(fixtureRoot,'node_modules'),'dir');
  const fixturePackage=JSON.parse(await readFile(join(fixtureSource,'package.json'),'utf8'));
  fixturePackage.bb.server='./e2e/scripted-provider/server.ts';fixturePackage.bb.host='./e2e/scripted-provider/host.ts';
  await writeFile(join(fixtureRoot,'package.json'),JSON.stringify(fixturePackage,null,2));
  p.command(['plugin','install',fixtureRoot,'--yes']);
  const created=p.json(['project','create','--name','Scripted question acceptance','--root',repo,'--json']);
  const project=created.project?.id??created.id;
  assert.equal(typeof project,'string');
  const shown=p.json(['project','show',project,'--json']);requireFixtureProject(shown,project,p.data);
  assert.deepEqual(shown.sources.map((s:any)=>({type:s.type,path:s.path})),[{type:'local_path',path:repo}],'Project must own this run\'s exact fresh source');
  const threads:string[]=[];
  const cleanup=()=>{
    // Only stop native threads whose creation this run observed. A discovered
    // coordinator could belong to a preserved run and is never ours to stop.
    for(const id of threads)p.command(['thread','stop',id],undefined,project,true);
    p.command(['wprojects','disable',project],undefined,project,true);
  };
  try {
  p.command(['wprojects','enable',project],undefined,project);
  // WProjects intentionally catalogs only Codex/Claude. The native fixture uses
  // the host provider catalog and the supported initial coordinator adoption.
  const coordinator=p.json(['thread','spawn','--project',project,'--provider',PROVIDER,'--model','scripted','--reasoning-level','low','--permission-mode','full','--prompt','Scripted fixture coordinator','--json'],undefined,project).id;
  assert(coordinator);
  threads.push(coordinator);
  await p.idle(coordinator);
  p.command(['wprojects','coordinator',project,'--thread',coordinator],undefined,project);
  assert.equal(p.json(['wprojects','state',project],undefined,project).config.coordinatorThreadId,coordinator);
  const environmentId=p.json(['thread','show',coordinator,'--json'],undefined,project).thread.environmentId;
  assert(environmentId);
  const manifest:ConsumerManifest={version:1,projectId:project,coordinatorThreadId:coordinator,askers:[]};
  const save=()=>writeFile(join(p.data,'scripted-question-consumer.json'),JSON.stringify(manifest,null,2));
  await save();
  const open=(id:string)=>p.json(['thread','questions','list',id,'--open','--limit','200','--json'],undefined,project);
  const get=(id:string,qid:string)=>p.json(['thread','questions','show',qid,id,'--json'],undefined,project);
  const invoke=(name:string,args:object,caller=coordinator)=>p.json(['wprojects','invoke',`wprojects_${name}`,JSON.stringify(args)],caller,project,true);
  const answer=async(id:string,card:any)=>{
    const file=join(p.data,'scripted-answer.json');await writeFile(file,JSON.stringify({revision:card.revision,answers:{decision:{selected:['approve']}}}));
    const before=p.turn(id);
    p.command(['thread','questions','answer',card.id,id,'--file',file,'--json'],undefined,project);
    assert.equal(get(id,card.id).status,'answered');await p.idle(id,false,before);
  };
  return {project,coordinator,environmentId,threads,open,get,invoke,command:(args:string[],allowFailure=false)=>p.command(args,undefined,project,allowFailure),
    ownerHold() { p.command(['thread','tell',coordinator,scriptPrompt({kind:'owner-hold',prompt:'Owner activity fixture'})],undefined,project); },

    async child(kind:'duplicate'|'history'|'result'|'failure'|'fail',prompt:string,settle=true) {
      // Native plugin-origin fixture; no direct KV writes or alternate outcome path. Real native tools still
      // publish both the question outcome and the persistent card through the provider bridge. Stock bb refuses
      // an empty first input, so the script is the child's first, plugin-origin request (a work turn, as a spawn).
      const child=await (p.api??labJson)('/threads',{projectId:project,origin:'plugin',originPluginId:'wprojects',providerId:PROVIDER,
        model:'scripted',reasoningLevel:'low',permissionMode:'full',environment:{type:'reuse',environmentId},
        input:[{type:'text',text:scriptPrompt({kind,prompt}),mentions:[]}],
        title:'Scripted question worker',parentThreadId:coordinator,parentNotifications:'off',
        pluginMetadata:{projectChild:true,coordinatorThreadId:coordinator,role:'routing-probe'}});
      assert.equal(child.projectId,project);assert.match(child.id,/^thr_/);threads.push(child.id);
      if(settle)await p.idle(child.id,false,0);
      if(kind==='duplicate'||kind==='history'){manifest.askers.push({threadId:child.id,kind,prompt});await save();}
      return child.id as string;
    },
    async silent(prompt:string) {
      const sender=p.json(['thread','spawn','--project',project,'--provider',PROVIDER,'--model','scripted','--reasoning-level','low','--permission-mode','full','--prompt','Parked sender','--send-at','7d','--json'],undefined,project).id;
      threads.push(sender);
      for(const message of p.json(['thread','queue','list',sender,'--json'],undefined,project))p.command(['thread','queue','delete',sender,message.id],undefined,project);
      const before=p.turn(coordinator);
      p.command(['thread','tell',coordinator,scriptPrompt({kind:'card',prompt}),'--mode','auto'],sender,project);
      await p.idle(coordinator,false,before);
      const page=open(coordinator),card=page.questions.find((q:any)=>q.publication.questions[0]?.prompt===prompt);
      assert(card,'persistent question missing in the silent Project chat');assert.equal(card.threadId,coordinator);assert.equal(card.status,'open');
      const detail=get(coordinator,card.id);assert.deepEqual(detail.publication.questions[0].options.map((o:any)=>o.value),['approve','revise']);
      const observed=await ownerConsumerRead(project,coordinator,'ownerStatus');
      assert.equal(observed.coverage,'complete');
      assert(observed.cards.some(target=>target.threadId===coordinator&&target.id===card.id),'reader must retain the original card reference');
      assert(observed.prompts.includes(prompt));assert(observed.question,'silent card must retain its input preview');
      await answer(coordinator,card);
      const after=await ownerConsumerRead(project,coordinator,'ownerStatus');
      assert.equal(after.coverage,'complete');assert(!after.cards.some(target=>target.id===card.id),'answered card leaves the actual reader');
      assert(!after.prompts.includes(prompt));assert.equal(after.question,undefined);
      return card;
    },
    cleanup,
  };
  } catch(error) {try{cleanup();}catch{}throw error;}
}
