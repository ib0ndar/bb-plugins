import {expect,it} from 'vitest';
import {P4_FIXTURE_ID,requireP4Fixture,provisionP4Environments,type P4FixtureIdentity} from '../../e2e/p4-fixture';
import {completedP4TimerPass,sameP4Custody,retainedP4Thread,reopenedP4Thread,heldP4Manifest} from '../../e2e/p4-archive-observations';
const root='/isolated/p4/thr_fixture';
const env={BB_SERVER_URL:'http://127.0.0.1:41200',BB_HOST_DAEMON_PORT:'41201',WPROJECTS_LAB_THREAD:'thr_fixture',WPROJECTS_LAB_ROOT:root,WPROJECTS_LAB_DATA:root+'/data',WPROJECTS_LAB_UNIT:'bb-lab-thr_fixture.service',WPROJECTS_LAB_CLI:root+'/data/bin/bbl'};
const identity:P4FixtureIdentity={fixture:P4_FIXTURE_ID,projectId:'proj_fixture',environmentId:'env_fixture',pluginSha:'a'.repeat(40),coreSha:'b'.repeat(40),harnessSha:'c'.repeat(40),runtimeSha256:'d'.repeat(64)};
it('P4 provisions only its parked members and reads native bindings after warmup settles',()=>{
 const ids=['thr_owner','thr_quiet','thr_history'],calls:string[]=[],ready=new Set<string>();
 const bindings=provisionP4Environments({
  cli(args,project){expect(project).toBe('proj_fixture');const id=args[2]!;expect(ids).toContain(id);calls.push(`${args[1]}:${id}`);if(args[1]==='tell')expect(args.slice(-2)).toEqual(['--model','fixture-model']);if(args[1]==='wait')ready.add(id);return '';},
  json(args,project){expect(project).toBe('proj_fixture');const id=args[2]!;calls.push(`show:${id}`);return {thread:{status:'idle',environmentId:ready.has(id)?'env_'+id.replace('thr_',''):null}};},
 },'proj_fixture',ids,'fixture-model');
 expect(bindings).toEqual(ids.map(threadId=>({threadId,environmentId:'env_'+threadId.replace('thr_','')})));
 expect(calls).toEqual(ids.flatMap(id=>[`tell:${id}`,`wait:${id}`,`show:${id}`]));
});
it.each([undefined,'gpt-5.6-luna'])('P4 initial dispatch of a deferred row without stored execution uses explicit model %s',model=>{
 const row={status:'pending',environmentId:null as string|null};let storedModel:string|undefined;
 // Native contract after removing the deferred start queue: no execution model
 // survives, and the spawn's explicit environment path has not provisioned it.
 const lab={
  cli(args:string[]){
   if(args[1]==='tell'){
    const index=args.indexOf('--model'),selected=index<0?storedModel:args[index+1];
    if(!selected)throw Error('Thread thr_deferred has no stored execution model');
    expect(selected).toBe(model);storedModel=selected;
   }else if(args[1]==='wait'){
    expect(storedModel).toBe(model);row.status='idle';row.environmentId='env_deferred';
   }
   return '';
  },
  json(){return {thread:row};},
 };
 const warmup=()=>provisionP4Environments(lab,'proj_fixture',['thr_deferred'],model!);
 if(model)expect(warmup()).toEqual([{threadId:'thr_deferred',environmentId:'env_deferred'}]);
 else{expect(warmup).toThrow('no stored execution model');expect(row).toEqual({status:'pending',environmentId:null});}
});
it.each([null,'','invented','env_valid'])('P4 refuses unprovisioned or unfinished readback %s before custody freeze',environmentId=>{
 expect(()=>provisionP4Environments({cli(){return '';},json(){return {thread:{status:environmentId==='env_valid'?'active':'idle',environmentId}};}},'proj_fixture',['thr_owner'],'gpt-5.6-luna')).toThrow();
});
it.each([38900,38901,38910,38911])('P4 fixture refuses protected endpoint %s before a controller can act',port=>{
 expect(()=>requireP4Fixture({...env,BB_SERVER_URL:`http://127.0.0.1:${port}`,BB_HOST_DAEMON_PORT:String(port+1)},identity,identity)).toThrow();
});
it.each(['pluginSha','coreSha','harnessSha','runtimeSha256','environmentId','projectId','fixture'] as const)('P4 fixture refuses stale readback %s',key=>{
 expect(()=>requireP4Fixture(env,identity,{...identity,[key]:'changed'})).toThrow(/mismatch/);
});
it('admits only identified synthetic fixture observations, never grants execution authority',()=>{
 expect(()=>requireP4Fixture(env,identity,{...identity})).not.toThrow();
 expect(()=>requireP4Fixture({...env,WPROJECTS_LAB_CLI:undefined},identity,identity)).toThrow();
 expect(()=>requireP4Fixture(env,{...identity,coreSha:''},identity)).toThrow();
});
it('P4 timer evidence requires a fresh completed cycle, not first activation, retry or give-up',()=>{
 const before={startedAt:1,lastAt:2,lastDeliveredAt:2},done={startedAt:1,lastAt:10,lastDeliveredAt:10};
 expect(completedP4TimerPass(done,before,10)).toBe(true);
 for(const state of [undefined,before,{...done,lastAt:9,lastDeliveredAt:9},{...done,startedAt:10},{...done,cycle:{at:10,tries:1}},{...done,lastError:'give-up'},{...done,lastDeliveredAt:2}])expect(completedP4TimerPass(state,before,10)).toBe(false);
});
it.each(['kv','metadata','queues'] as const)('P4 discovery comparator rejects changed or lost %s bytes, including journal replay',key=>{
 const before={kv:[{key:'route-outcome-observed:host/thr_fixture',value:'old',updated_at:1}],metadata:[{thread_id:'thr_fixture',metadata_json:'{"resolved":true}'}],queues:[{id:'qmsg_fixture',input:'review debt',state:'scheduled'}]};
 sameP4Custody(before,structuredClone(before));
 expect(()=>sameP4Custody(before,{...before,[key]:[]})).toThrow();
 expect(()=>sameP4Custody(before,{...before,[key]:[...before[key],{unapproved:'mutation'}]})).toThrow();
});
it('P4 owner and plugin resolution expectations reject archived rows or erased historical bindings',()=>{
 for(const expected of [{resolved:true,resolvedBy:'app',resolvedAt:1},{resolved:true,resolvedAt:1,closeReason:'quiet',closedAt:1,verifiedCloseId:'historical'}]){
  retainedP4Thread({archivedAt:null},expected,expected);
  expect(()=>retainedP4Thread({archivedAt:2},expected,expected)).toThrow();
  expect(()=>retainedP4Thread({archivedAt:null},{resolved:true},expected)).toThrow();
 }
});
it('P4 owner reopen clears close binding while keeping other custody exact',()=>{
 const before={resolved:true,resolvedAt:1,closeReason:'quiet',closedAt:1,verifiedCloseId:'old',projectChild:true};
 reopenedP4Thread({archivedAt:null},{resolved:false,reopenedAt:10,projectChild:true},before,10);
 expect(()=>reopenedP4Thread({archivedAt:null},{resolved:false,reopenedAt:10,projectChild:false},before,10)).toThrow();
 expect(()=>reopenedP4Thread({archivedAt:null},{resolved:false,reopenedAt:9,projectChild:true},before,10)).toThrow();
});
it('P4 fixture refuses diagnostic-as-admission or missing custody coverage',()=>{
 const archive={authority:'discovery-only',execution:{enabled:false},native:{status:'held',diagnostic:{execution:'held'}},incomplete:['native-runtime-admission','native-closure','source-exclusion','environment-users','owner-confirmation','durable-effects','review-custody','recovery'],rows:[{disposition:'retained'}]};
 heldP4Manifest({ok:true,archive});
 expect(()=>heldP4Manifest({ok:true,archive:{...archive,execution:{enabled:true}}})).toThrow();
 expect(()=>heldP4Manifest({ok:true,archive:{...archive,incomplete:[]}})).toThrow();
});
