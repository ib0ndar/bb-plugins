import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm,writeFile,readFile,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scriptedQuestions} from '../e2e/scripted-questions';

afterEach(()=>vi.unstubAllEnvs());
it('creates and adopts a fresh project on rerun without changing historical coordinator custody',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'wprojects-scripted-rerun-'));
  const root=join(dir,'thr_fixture'),data=join(root,'data'),source=join(dir,'e2e/scripted-provider');
  await mkdir(data,{recursive:true});await mkdir(join(dir,'src'),{recursive:true});await mkdir(join(dir,'node_modules'),{recursive:true});await mkdir(source,{recursive:true});
  await writeFile(join(source,'package.json'),JSON.stringify({bb:{server:'./server.ts',host:'./host.ts'}}));
  for(const [key,value] of Object.entries({BB_SERVER_URL:'http://127.0.0.1:38970',BB_HOST_DAEMON_PORT:'38971',WPROJECTS_LAB_THREAD:'thr_fixture',WPROJECTS_LAB_ROOT:root,WPROJECTS_LAB_DATA:data,WPROJECTS_LAB_UNIT:'bb-lab-thr_fixture.service',WPROJECTS_LAB_CLI:join(data,'bin/bbl')}))vi.stubEnv(key,value);
  const projects=new Map<string,{id:string;coordinator?:string}>(),roots:string[]=[];
  let serial=0;
  const json=(args:string[],_caller?:string,project?:string):any=>{
    if(args[0]==='project'&&args[1]==='create'){
      const path=args[args.indexOf('--root')+1]!;roots.push(path);
      if(!projects.has(path))projects.set(path,{id:`proj_run${projects.size+1}`});
      return {id:projects.get(path)!.id};
    }
    const [path,row]=[...projects].find(([,p])=>p.id===(project??args[2]))!;
    if(args[0]==='project')return {id:row.id,sources:[{type:'local_path',path}]};
    if(args[0]==='thread'&&args[1]==='spawn')return {id:`thr_coord${++serial}`};
    if(args[0]==='thread'&&args[1]==='show')return {thread:{environmentId:'env_fixture'}};
    return {config:{coordinatorThreadId:row.coordinator}};
  };
  const command=vi.fn((args:string[],_caller?:string,project?:string)=>{
    if(args[0]==='wprojects'&&args[1]==='coordinator'){
      const row=[...projects.values()].find(p=>p.id===project)!;
      if(row.coordinator)throw Error('Project chat already assigned');
      row.coordinator=args[args.indexOf('--thread')+1];
    }
    return '';
  });
  try{
    const first=await scriptedQuestions({data,root:dir,command,json,idle:async()=>{},turn:()=>0});first.cleanup();
    // Preserve the first attempt exactly as the lifecycle owner does. Host
    // project identity still remembers the original source path after rename.
    for(const [from,to] of [[roots[0]!,join(data,'historical-repo')],[join(data,'scripted-question-plugin'),join(data,'historical-plugin')],[join(data,'scripted-question-consumer.json'),join(data,'historical-manifest.json')]] as const)await rename(from,to);
    command.mockClear();
    const second=await scriptedQuestions({data,root:dir,command,json,idle:async()=>{},turn:()=>0});
    expect(roots[0]).not.toBe(roots[1]);expect(second.project).not.toBe(first.project);
    expect([...projects.values()][0]!.coordinator).toBe(first.coordinator);
    second.cleanup();
    expect(command.mock.calls.some(([args])=>args[0]==='thread'&&args[1]==='stop'&&args[2]===first.coordinator)).toBe(false);
    expect(command.mock.calls.some(([args])=>args[0]==='wprojects'&&args[1]==='disable'&&args[2]===first.project)).toBe(false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
it('stops a coordinator committed before setup failed and disables only its fixture project',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'wprojects-scripted-setup-'));
  const root=join(dir,'thr_fixture'),data=join(root,'data');await mkdir(data,{recursive:true});await mkdir(join(dir,'src'),{recursive:true});await mkdir(join(dir,'node_modules'),{recursive:true});
  await mkdir(join(dir,'e2e/scripted-provider/dist'),{recursive:true});
  await writeFile(join(dir,'e2e/scripted-provider/package.json'),JSON.stringify({bb:{server:'./server.ts',host:'./host.ts'}}));
  for(const file of ['server.js','host.js'])await writeFile(join(dir,'e2e/scripted-provider/dist',file),'export {};');
  for(const [key,value] of Object.entries({BB_SERVER_URL:'http://127.0.0.1:38970',BB_HOST_DAEMON_PORT:'38971',WPROJECTS_LAB_THREAD:'thr_fixture',WPROJECTS_LAB_ROOT:root,WPROJECTS_LAB_DATA:data,WPROJECTS_LAB_UNIT:'bb-lab-thr_fixture.service',WPROJECTS_LAB_CLI:join(data,'bin/bbl')}))vi.stubEnv(key,value);
  let repo='';
  const command=vi.fn((_args:string[],_caller?:string,_project?:string,_failure?:boolean)=>''),json=vi.fn((args:string[])=>{
    if(args[0]==='thread'&&args[1]==='spawn')return {id:'coord_created'};
    if(args[0]==='project'&&args[1]==='create'){repo=args[args.indexOf('--root')+1]!;return {id:'proj_fixture'};}
    if(args[0]==='project')return {id:'proj_fixture',sources:[{type:'local_path',path:repo}]};
    return {brainPath:data,config:{coordinatorThreadId:'coord_historical'}};
  });
  try {
    await expect(scriptedQuestions({data,root:dir,command,json,idle:async()=>{throw Error('setup failed after creation');},turn:()=>0})).rejects.toThrow('setup failed after creation');
    expect(command).toHaveBeenCalledWith(['thread','stop','coord_created'],undefined,'proj_fixture',true);
    expect(command).toHaveBeenCalledWith(['wprojects','disable','proj_fixture'],undefined,'proj_fixture',true);
    expect(command.mock.calls.filter(([args])=>args[0]==='wprojects'&&args[1]==='disable')).toHaveLength(1);
    expect(command.mock.calls.some(([args])=>args[0]==='thread'&&args[1]==='stop'&&args[2]==='coord_historical')).toBe(false);
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('installs confined sources and adopts native workers independently of the product catalog',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'wprojects-scripted-native-'));
  const root=join(dir,'thr_fixture'),data=join(root,'data'),source=join(dir,'e2e/scripted-provider');
  await mkdir(data,{recursive:true});await mkdir(join(dir,'src'),{recursive:true});await mkdir(join(dir,'node_modules'),{recursive:true});await mkdir(join(source,'dist'),{recursive:true});
  await writeFile(join(source,'package.json'),JSON.stringify({bb:{server:'./server.ts',host:'./host.ts'}}));
  for(const file of ['server.js','host.js'])await writeFile(join(source,'dist',file),'export {};');
  for(const [key,value] of Object.entries({BB_SERVER_URL:'http://127.0.0.1:38970',BB_HOST_DAEMON_PORT:'38971',WPROJECTS_LAB_THREAD:'thr_fixture',WPROJECTS_LAB_ROOT:root,WPROJECTS_LAB_DATA:data,WPROJECTS_LAB_UNIT:'bb-lab-thr_fixture.service',WPROJECTS_LAB_CLI:join(data,'bin/bbl')}))vi.stubEnv(key,value);
  const command=vi.fn((_args:string[])=>''),idle=vi.fn(async()=>{}),api=vi.fn(async()=>({id:'thr_worker',projectId:'proj_fixture'}));
  let repo='';
  const json=vi.fn((args:string[])=>{
    if(args[0]==='project'&&args[1]==='create'){repo=args[args.indexOf('--root')+1]!;return {id:'proj_fixture'};}
    if(args[0]==='project')return {id:'proj_fixture',sources:[{type:'local_path',path:repo}]};
    if(args[0]==='thread'&&args[1]==='spawn')return {id:'thr_coord'};
    if(args[0]==='thread'&&args[1]==='queue')return [];
    if(args[0]==='thread'&&args[1]==='show')return {thread:{environmentId:'env_fixture'}};
    if(args[0]==='wprojects'&&args[1]==='invoke')throw Error('Product catalog must not be used by native fixture');
    return {config:{coordinatorThreadId:'thr_coord'}};
  });
  try{
    const fixture=await scriptedQuestions({data,root:dir,command,json,idle,turn:()=>0,api});
    expect(JSON.parse(await readFile(join(data,'scripted-question-plugin/package.json'),'utf8')).bb).toEqual({server:'./e2e/scripted-provider/server.ts',host:'./e2e/scripted-provider/host.ts'});
    expect(await readFile(join(data,'scripted-question-plugin/e2e/scripted-provider/dist/server.js'),'utf8')).toBe('export {};');
    expect(command).toHaveBeenCalledWith(['wprojects','coordinator','proj_fixture','--thread','thr_coord'],undefined,'proj_fixture');
    expect(await fixture.child('duplicate','Exact full prompt')).toBe('thr_worker');
    expect(api).toHaveBeenCalledWith('/threads',expect.objectContaining({origin:'plugin',originPluginId:'wprojects',providerId:'wprojects-e2e-scripted',input:[{type:'text',text:expect.stringContaining('Exact full prompt'),mentions:[]}],parentThreadId:'thr_coord',environment:{type:'reuse',environmentId:'env_fixture'},pluginMetadata:{projectChild:true,coordinatorThreadId:'thr_coord',role:'routing-probe'}}));
    expect(command).not.toHaveBeenCalledWith(['thread','tell','thr_worker',expect.anything()],undefined,'proj_fixture');
    expect(JSON.parse(await readFile(join(data,'scripted-question-consumer.json'),'utf8')).askers).toEqual([{threadId:'thr_worker',kind:'duplicate',prompt:'Exact full prompt'}]);
    command.mockImplementation(args=>{if(args[0]==='thread'&&args[1]==='tell')throw Error('stop after native sender setup');return '';});
    await expect(fixture.silent('Guard parked sender defaults')).rejects.toThrow('stop after native sender setup');
    const spawns=json.mock.calls.map(([args])=>args).filter(args=>args[0]==='thread'&&args[1]==='spawn');
    expect(spawns).toHaveLength(2);
    for(const args of spawns){
      expect(args[args.indexOf('--reasoning-level')+1]).toBe('low');
      expect(args[args.indexOf('--permission-mode')+1]).toBe('full');
    }
    expect(spawns[1]).toContain('--send-at');
    fixture.cleanup();
  }finally{await rm(dir,{recursive:true,force:true});}
});
