import {afterEach,expect,it,vi} from 'vitest';
import {createFakePluginHost,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attentionRuntime,bindBoardDelivery,continuationSender,createServerAdapter,serverRuntime} from '../bb-adapter-server';
import {BoardDelivery} from './board-attach';
import type {BrainStore} from './brain';
import {deliveryDescriptor,descriptorPart,isDescriptorPart} from './delivery-descriptor';
import {admissionRefusal} from './attention/admission';
import {createSdkHost} from './attention/host';
import {createAttention} from './attention/watcher';
import {PAUSED_KEY, RECORD_PREFIX, readRecord, writePaused, type Kv} from './attention/store';
import stockOwnerReply from './attention/fixtures/stock-owner-reply.json';
const cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const job of cleanup.splice(0).reverse())await job();});
const seed=JSON.stringify({schema:'wprojects.restart/1',handoff:{path:'/brain/handoff/test.md',sha256:'a'.repeat(64),bytes:1}});
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'board-carriers-'));cleanup.push(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'memory'));await writeFile(join(root,'instructions.md'),'RULES');await writeFile(join(root,'memory','MEMORY.md'),'INDEX');
  await writeFile(join(root,'memory','fact.md'),'---\nname: Fact\ntype: state\nscope: project\n---\nFACT');
  const records=new Map(['coord','child','spawned'].map(id=>[id,makeThreadResponse({id,projectId:'proj_test',parentThreadId:id==='coord'?null:'coord',environmentId:'env',status:'idle'})]));
  const metadata=new Map<string,any>([['coord',{coordinator:true}],['child',{projectChild:true,coordinatorThreadId:'coord'}]]);
  const sends:any[]=[],services:any[]=[],queue:any[]=[],events:any[]=[];
  let response:any={delivery:'sent'},refusal:Error|undefined,hostSend=async(_args:any):Promise<any>=>{if(refusal)throw refusal;return response;};
  const f=createFakePluginHost({pluginId:'wprojects',dataDir:root,sdk:{threads:{
    get:async({threadId})=>records.get(threadId)!,list:async()=>[...records.values()],
    getPluginMetadata:async({threadId})=>metadata.get(threadId)??{},
    updatePluginMetadata:async({threadId,set,remove})=>{const m={...metadata.get(threadId),...set};for(const k of remove??[])delete m[k];metadata.set(threadId,m);return m;},
    queuedMessages:{list:async()=>queue},events:{list:async()=>events},
    // Plugin deliveries carry the agent-only descriptor; they are listed apart as `services` with its reason and delivery id.
    send:async(args:any)=>{const d=deliveryDescriptor({originPluginId:'wprojects',input:args.input});if(d)services.push({...args,...d});else sends.push(args);return hostSend(args);},
    clearContext:async()=>({ok:true}),stop:async()=>({ok:true}),
    defaultExecutionOptions:async()=>({model:'test',reasoningLevel:'low',permissionMode:'full',serviceTier:'default',source:'client/thread/start'}) as any,
  }}});
  cleanup.push(()=>f.harness.lifecycle.dispose());
  const a=createServerAdapter(f.bb),brain={path:()=>root,isEnabled:()=>true,read:async()=>({coordinatorThreadId:'coord'}),cachedConfig:()=>({coordinatorThreadId:'coord'})} as unknown as BrainStore;
  const board=new BoardDelivery(a,brain);bindBoardDelivery(f.bb,board);
  return {...f,a,board,root,records,metadata,sends,services,events,queue,setResponse:(value:any)=>{response=value;},refuse:(error:Error)=>{refusal=error;},host:(send:(args:any)=>Promise<any>)=>{hostSend=send;}};
}
const schemas=(input:any[])=>input.slice(1).filter(b=>b.type==='text'&&b.visibility==='agent-only'&&!isDescriptorPart(b)).map(b=>{try{return JSON.parse(b.text).schema;}catch{return null;}});
it('logs SDK start, host enqueue and plugin board spans without delivery content',async()=>{
  const f=await fixture(),log=vi.spyOn(f.bb.log,'info').mockImplementation(()=>{});
  cleanup.push(async()=>{log.mockRestore();});
  const stages=()=>log.mock.calls.filter(([line])=>line.startsWith('wprojects-delivery-stage ')).map(([line])=>JSON.parse(line.slice('wprojects-delivery-stage '.length)));
  let release!:()=>void;
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  let entered!:()=>void;
  const hostEntered=new Promise<void>(resolve=>{entered=resolve;});
  f.host(async()=>{
    entered();
    await waiting;
    return {delivery:'queued',queuedMessage:{id:'queued',createdAt:123456}};
  });
  const promise=f.a.onceDelivery.send({key:'batch',projectId:'proj_test',target:'coord',reason:'direction-result',payload:'PRIVATE DIGEST',sender:'child'} as any,async()=>{});
  // Hold the host call after all real board preparation; the start row must
  // already be observable while the SDK promise is still unresolved.
  await hostEntered;
  const beforeResponse=stages();
  release();await expect(promise).resolves.toEqual({queuedId:'queued'});
  expect(beforeResponse).toContainEqual(expect.objectContaining({stage:'sdk-send',phase:'start',batchId:'batch'}));
  expect(beforeResponse.some(s=>s.stage==='sdk-send'&&s.phase==='end')).toBe(false);
  expect(stages()).toEqual(expect.arrayContaining(['send-order','send-ready','board-prepare','sdk-send','board-accepted'].flatMap(stage=>[
    expect.objectContaining({stage,phase:'start',batchId:'batch',target:'coord'}),expect.objectContaining({stage,phase:'end',status:'ok'})])));
  expect(stages()).toContainEqual(expect.objectContaining({stage:'sdk-send',phase:'end',queuedId:'queued',enqueuedAt:123456,ms:expect.any(Number)}));
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE DIGEST|RULES|FACT|wprojects\.board/);
});
it('an SDK error closes its stage without logging the error body or changing delivery certainty',async()=>{
  const f=await fixture(),log=vi.spyOn(f.bb.log,'info').mockImplementation(()=>{});
  cleanup.push(async()=>{log.mockRestore();});
  const error=Error('PRIVATE HOST ERROR');f.refuse(error);
  await expect(f.a.onceDelivery.send({key:'batch',target:'coord',reason:'direction-result',payload:'PRIVATE DIGEST'} as any,async()=>{})).rejects.toBe(error);
  const rows=log.mock.calls.filter(([line])=>line.startsWith('wprojects-delivery-stage ')).map(([line])=>JSON.parse(line.slice('wprojects-delivery-stage '.length)));
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE/);
  expect(rows).toContainEqual(expect.objectContaining({stage:'sdk-send',phase:'end',status:'error'}));
  expect(JSON.stringify(rows)).not.toMatch(/PRIVATE/);
});
it('rechecks the continuation after board preparation, catching an owner reply received in the meantime',async()=>{
  const f=await fixture(),prepare=f.board.prepare.bind(f.board);
  let entered!:()=>void,release!:()=>void;
  const preparing=new Promise<void>(resolve=>{entered=resolve;});
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  vi.spyOn(f.board,'prepare').mockImplementation(async id=>{
    entered();
    await waiting;
    return prepare(id);
  });
  f.events.push(...stockOwnerReply.filter(row=>row.seq<37));
  const host=createSdkHost({
    threads:attentionRuntime(f.bb), send:continuationSender(f.bb),
    kv:{get:key=>f.a.kvGet(key),set:(key,value)=>f.a.kvSet(key,value),delete:key=>f.a.kvDelete(key),list:prefix=>f.a.kvList(prefix??'')},
    settings:{get:async()=>({enabled:true})}, ownPluginId:'wprojects',log(){},
  });
  const nudge={...(await host.observe('coord'))!,state:'pending'} as const;
  expect(nudge).toMatchObject({status:'idle',ownerReplied:false,excluded:null});
  const pending=host.send({
    threadId:'coord',text:'please continue',deliveryId:'attention:coord:ending',
    revoked:()=>null,
    admit:async()=>admissionRefusal({
      nudge,cursor:await host.observe('coord'),attempt:{threadId:'coord',status:'idle',attempt:'start-turn'},
      enabled:true,paused:false,
    }),
  });
  await preparing;
  f.events.push(stockOwnerReply.find(row=>row.seq===37)!);
  release();
  await expect(pending).resolves.toEqual({sent:false,gate:'owner-replied',reason:'an owner reply was observed'});
  expect(f.services).toHaveLength(0);
});
it.each([
  ['engine disposed during board preparation','service-closed'],
  ['engine disposed after asynchronous admission','service-closed'],
  ['global setting switched off after asynchronous admission','controls-changed'],
  ['thread switched off during history','controls-changed'],
  ['global setting switched off during history','controls-changed'],
  ['global pause changed during history','controls-changed'],
  ['owner submitted seq 37 during the pause read','owner-replied'],
  ['explicit true during global disable','sent'],
  ['override became unreadable','controls-unavailable'],
  ['override is malformed','controls-unavailable'],
  ['pause became unreadable','controls-unavailable'],
  ['pause is malformed','controls-unavailable'],
] as const)('does not call the SDK when %s',async(scenario,gate)=>{
  const f=await fixture(),threadId='coord',recordKey=RECORD_PREFIX+threadId;
  const threads=attentionRuntime(f.bb),listEvents=threads.listEvents,prepare=f.board.prepare.bind(f.board);
  f.events.push(...stockOwnerReply.filter(row=>row.seq<37));
  let unavailable:string|undefined,globalEnabled=true;
  const kv:Kv={
    get:<T,>(key:string)=>key===unavailable?Promise.reject(Error('KV unavailable')):f.a.kvGet<T>(key),
    set:(key,value)=>f.a.kvSet(key,value),delete:key=>f.a.kvDelete(key),list:prefix=>f.a.kvList(prefix??''),
  };
  const host=createSdkHost({threads,send:continuationSender(f.bb),kv,settings:{get:async()=>({enabled:globalEnabled})},ownPluginId:'wprojects',log(){}});
  let fire!:()=>void,entered!:()=>void,release!:()=>void;
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  const enteredHold=new Promise<void>(resolve=>{entered=resolve;});
  const sender=vi.spyOn(host,'send');
  host.after=(_ms,run)=>{fire=run;return()=>{};};
  const engine=createAttention({host,judge:()=>({id:'stub',async classify(){
    return {model:'stub',latencyMs:1,usage:{inputTokens:null,outputTokens:null,cost:null},classification:'continue',confidence:1,questions:{}};
  }})});
  expect(await engine.observe((await host.observe(threadId))!)).toMatchObject({action:'nudge'});
  if(scenario==='explicit true during global disable')await engine.setEnabled(threadId,true);
  const duringHistory=scenario.endsWith('during history');
  const afterAdmission=scenario.endsWith('after asynchronous admission');
  if(scenario==='owner submitted seq 37 during the pause read'){
    const read=host.paused.bind(host);
    host.paused=async()=>{entered();await waiting;return read();};
  } else if (duringHistory) threads.listEvents=async args=>{entered();await waiting;return listEvents(args);};
  else if (afterAdmission || scenario==='explicit true during global disable') {
    const log=vi.spyOn(f.bb.log,'info').mockImplementation(line=>{
      if(!line.includes('"stage":"send-ready"')||!line.includes('"phase":"end"'))return;
      if(scenario==='engine disposed after asynchronous admission')void engine.dispose();
      else {globalEnabled=false;engine.settingsChanged();}
    });
    cleanup.push(async()=>{log.mockRestore();});
  } else vi.spyOn(f.board,'prepare').mockImplementation(async id=>{entered();await waiting;return prepare(id);});
  fire();
  if(!afterAdmission && scenario!=='explicit true during global disable') {
    await enteredHold;
    if(scenario==='owner submitted seq 37 during the pause read')f.events.push(stockOwnerReply.find(row=>row.seq===37)!);
    if(scenario==='engine disposed during board preparation') await engine.dispose();
    if(scenario==='thread switched off during history') await engine.setEnabled(threadId,false);
    if(scenario==='global setting switched off during history') {globalEnabled=false;engine.settingsChanged();}
    if(scenario==='global pause changed during history') await writePaused(kv,true);
    if(scenario==='override became unreadable') {
      await kv.set(recordKey,{...await readRecord(kv,threadId),autoContinue:false});
      unavailable=recordKey;
    }
    if(scenario==='pause became unreadable') unavailable=PAUSED_KEY;
    if(scenario==='override is malformed') await kv.set(recordKey,null);
    if(scenario==='pause is malformed') await kv.set(PAUSED_KEY,0);
    release();
  }
  if(gate==='sent'){
    await expect(sender.mock.results[0]!.value).resolves.toMatchObject({sent:true});
    expect(f.services).toHaveLength(1);
    return;
  }
  await expect(sender.mock.results[0]!.value).resolves.toMatchObject({sent:false,gate});
  expect(f.services).toHaveLength(0);
  if(scenario==='override is malformed') expect(await kv.get(recordKey)).toBeNull();
  if(scenario==='override became unreadable') {
    await new Promise<void>(resolve=>setImmediate(resolve));
    unavailable=undefined;
    expect(await readRecord(kv,threadId)).toMatchObject({lastState:'pending',autoContinue:false});
  }
});
it('a broken diagnostic sink cannot refuse or repeat an accepted service send',async()=>{
  const f=await fixture(),log=vi.spyOn(f.bb.log,'info').mockImplementation(()=>{throw Error('logger unavailable');});
  cleanup.push(async()=>{log.mockRestore();});
  f.setResponse({delivery:'queued',queuedMessage:{id:'q'}});
  await expect(f.a.onceDelivery.send({key:'batch',target:'coord',reason:'direction-result',payload:'DIGEST'} as any,async()=>{})).resolves.toEqual({queuedId:'q'});
  expect(f.services).toHaveLength(1);
  expect(await f.bb.storage.kv.get('board-seen:coord')).toHaveProperty('pending.q');
});
it.each(['visible','forward','digest','wake','reminder'] as const)('one composition boundary carries hidden rules and board on %s',async carrier=>{
  const f=await fixture();
  if(carrier==='visible')await f.a.sendUserMessage('child','work','coord');
  if(carrier==='forward')await f.a.forwardToChild('child','work','coord');
  if(carrier==='digest')await f.a.sendUserMessage('coord','digest','child','direction-result');
  if(carrier==='wake')await f.a.sendUserMessage('child','wake','child','self-reminder');
  if(carrier==='reminder')await f.a.scheduleSend('child','wake',Date.now()+1000,'child');
  const sent=[...f.sends,...f.services];expect(sent).toHaveLength(1);
  expect(schemas(sent[0].input)).toEqual(expect.arrayContaining(['wprojects.rules.v1','wprojects.board.v1']));
  expect(JSON.parse(sent[0].input.at(-1).text).schema).toBe('wprojects.board.v1');
  const seen=await f.bb.storage.kv.get<any>('board-seen:'+(carrier==='digest'?'coord':'child'));expect(seen.board).toBe(1);
});
it.each(['coord','child'])('restart/rotation clear %s invalidates in the same step and reoffers once',async id=>{
  const f=await fixture();await f.a.sendUserMessage(id,'initial','coord');expect((await f.board.prepare(id)).blocks).toHaveLength(0);
  await f.a.restartCoordinator(id,seed);
  const restart=f.services.at(-1);expect(schemas(restart.input)).toEqual(['wprojects.rules.v1','wprojects.board.v1']);
  expect(JSON.parse(restart.input.at(-1).text).mode).toBe('snapshot');
  const seen=await f.bb.storage.kv.get<any>('board-seen:'+id);expect(seen.epoch).toBe(1);expect(seen.board).toBe(1);
  await f.board.invalidate(id,1);expect((await f.board.prepare(id)).blocks).toHaveLength(0);
  await f.board.invalidate(id,2);expect((await f.board.prepare(id)).blocks).toHaveLength(2);
});
it('bootstrap clear invalidates before the bootstrap seed',async()=>{
  const f=await fixture();await f.a.sendUserMessage('coord','initial');
  f.metadata.set('coord',{coordinator:true,coordinatorAttemptId:'attempt'});
  f.events.push({type:'turn/completed',seq:1,createdAt:1,data:{status:'completed'},scope:{kind:'turn',turnId:'t'}});
  await f.a.releaseCoordinator('coord','bootstrap');
  expect(f.harness.inspection.sdk.callsTo('threads.clearContext')).toHaveLength(1);
  expect(schemas(f.services.at(-1).input)).toEqual(['wprojects.rules.v1','wprojects.board.v1']);
  expect(await f.bb.storage.kv.get('board-seen:coord')).toMatchObject({epoch:1,board:1});
});
it('scan failure never refuses an existing send or writes memory',async()=>{
  const f=await fixture(),text=await readFile(join(f.root,'memory','fact.md'),'utf8');
  vi.spyOn(f.board.store,'scan').mockRejectedValue(new Error('unreadable'));
  await f.a.sendUserMessage('child','keep going','coord');expect(f.sends).toHaveLength(1);expect(f.sends[0].input).toHaveLength(1);
  expect(await readFile(join(f.root,'memory','fact.md'),'utf8')).toBe(text);
});
it.each([30,1000])('a direction digest avoids project-wide scans at %i live and archived rows',async count=>{
  const f=await fixture();
  for(let i=f.records.size;i<count;i++){
    const id=`unrelated-${i}`;
    f.records.set(id,makeThreadResponse({id,projectId:'proj_test',parentThreadId:'coord',status:'idle',archivedAt:i%2?123:null}));
    f.metadata.set(id,{projectChild:true,coordinatorThreadId:'coord',resolved:true});
  }
  f.harness.inspection.sdk.stub('threads.list',async({archived=false,offset=0,limit=200})=>[...f.records.values()].filter(t=>!!t.archivedAt===archived).slice(offset,offset+limit));
  await f.a.sendUserMessage('coord','digest','child','direction-result');
  expect(f.services).toHaveLength(1);
  expect(f.harness.inspection.sdk.callsTo('threads.get').length).toBeLessThanOrEqual(4);
  expect(f.harness.inspection.sdk.callsTo('threads.defaultExecutionOptions').length).toBeLessThanOrEqual(1);
  expect(f.harness.inspection.sdk.callsTo('threads.events.list').length).toBeLessThanOrEqual(1);
  expect(f.harness.inspection.sdk.callsTo('threads.getPluginMetadata').length).toBeLessThanOrEqual(1);
  expect(f.harness.inspection.sdk.callsTo('threads.experimental_listPluginMetadata')).toHaveLength(0);
  expect(f.harness.inspection.sdk.callsTo('threads.list')).toHaveLength(0);
});
it('queue acceptance waits for dispatched; cancel/deletion preserve custody and reoffer',async()=>{
  const f=await fixture();f.setResponse({delivery:'queued',queuedMessage:{id:'q'}});
  await f.a.sendUserMessage('child','work','coord');expect(await f.bb.storage.kv.get('board-seen:child')).not.toHaveProperty('board');
  await f.harness.behavior.emitThreadEvent('message.dispatched',{entry:{id:'q',threadId:'child'}} as any);
  expect(await f.bb.storage.kv.get('board-seen:child')).toMatchObject({board:1});
  await f.board.invalidate('child');await f.a.sendUserMessage('child','work','coord');
  await f.harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'q',threadId:'child'}} as any);
  expect((await f.board.prepare('child')).blocks).toHaveLength(2);
  await f.a.sendUserMessage('child','work','coord');await f.harness.behavior.emitThreadEvent('thread.deleted',{thread:f.records.get('child')} as any);
  expect(await f.bb.storage.kv.get('board-seen:child')).toMatchObject({pending:{}});
});
it('owner-conversation-active refusal never records an offer',async()=>{
  const f=await fixture();f.refuse(Object.assign(new Error('owner-conversation-active'),{code:'owner-conversation-active'}));
  await expect(f.a.sendUserMessage('child','work','coord')).rejects.toThrow('owner-conversation-active');
  expect(await f.bb.storage.kv.get('board-seen:child')).toBeUndefined();expect((await f.board.prepare('child')).blocks).toHaveLength(2);
});
it('dispatch classification and bootstrap guard do not depend on trailing attachments',async()=>{
  const f=await fixture(),observed:any[]=[],guard=vi.fn(async()=> 'wait' as const);
  f.a.onChildInput(async event=>{observed.push(event);});f.a.guardCoordinatorDispatch(guard);
  const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
  const extra=(await f.board.prepare('child')).blocks;
  for(const row of [
    {initiator:'agent',senderThreadId:'coord',originPluginId:'wprojects',kind:'work',parts:[]},
    // A self-delivery: stock drops a sender equal to the target; the descriptor names it.
    {initiator:'user',senderThreadId:null,originPluginId:'wprojects',kind:'wake',parts:[descriptorPart({reason:'self-reminder'})]},
    {initiator:'system',senderThreadId:null,originPluginId:'wprojects',kind:'internal',parts:[]},
  ])for(const suffix of [[],extra]){
    const text='Work forwarded by coordinator',{parts,...fields}=row;
    await hook({thread:f.records.get('child'),project:{id:'proj_test'},attempt:'dispatch',input:{text},queuedMessages:[{...fields,id:'q',threadId:'child',content:[{type:'text',text,mentions:[]},...parts,...suffix]}]} as any);
    expect(observed.at(-1).kind).toBe(row.kind);
  }
  f.metadata.set('coord',{coordinatorAttemptId:'attempt',coordinatorBootstrapToken:'token'});
  for(const suffix of [[],extra])expect(await hook({thread:f.records.get('coord'),project:{id:'proj_test'},input:{text:'bootstrap'},queuedMessages:[{originPluginId:'wprojects',content:[{type:'text',text:'bootstrap',visibility:'agent-only'},descriptorPart({reason:'coordinator-background',deliveryId:'token'}),...suffix]}]} as any)).toMatchObject({action:'wait'});
  expect(guard).toHaveBeenCalledTimes(2);
});

it('coordinator idle builds the snapshot; executor idle, sends and elapsed time do not scan',async()=>{
  const f=await fixture(),scan=vi.spyOn(f.board.store,'scan');
  await f.harness.behavior.emitThreadEvent('thread.idle',{thread:f.records.get('child'),lastAssistantText:'done'} as any);expect(scan).not.toHaveBeenCalled();
  await f.harness.behavior.emitThreadEvent('thread.idle',{thread:f.records.get('coord'),lastAssistantText:'done'} as any);expect(scan).toHaveBeenCalledTimes(1);
  await f.a.sendUserMessage('coord','first digest','child','direction-result');
  await writeFile(join(f.root,'memory','fact.md'),'---\nname: Fact\ntype: state\nscope: project\n---\nCHANGED');
  const before=scan.mock.calls.length;await f.a.sendUserMessage('coord','next digest','child','direction-result');
  expect(scan.mock.calls.length).toBe(before);
  await f.harness.behavior.emitThreadEvent('thread.idle',{thread:f.records.get('coord'),lastAssistantText:'done'} as any);
  expect(scan.mock.calls.length).toBeGreaterThan(before);expect(await f.bb.storage.kv.get('board:proj_test')).toMatchObject({version:2});
  expect(schemas(f.services.at(-1).input)).not.toContain('wprojects.board.v1');
  scan.mockClear();vi.useFakeTimers();try{await vi.advanceTimersByTimeAsync(3600000);expect(scan).not.toHaveBeenCalled();}finally{vi.useRealTimers();}
});
it.each(['sent','queued'])('spawn brief uses the same composition and records actual %s custody',async delivery=>{
  const f=await fixture();
  f.harness.inspection.sdk.stub('environments.get',async()=>({hostId:'host'}) as any);
  f.harness.inspection.sdk.stub('providers.list',async()=>[{id:'codex',available:true,serviceTiers:[{id:'default'}]}] as any);
  let spawned:any;
  f.harness.inspection.sdk.stub('threads.spawn',async(args:any)=>{
    spawned=args;f.metadata.set('spawned',args.pluginMetadata);
    if(delivery==='queued')f.queue.push({id:'spawn-q',threadId:'spawned',content:args.input});
    else f.events.push({type:'client/turn/requested',seq:1,data:{requestId:'r'}});
    return f.records.get('spawned')!;
  });
  await f.a.spawnChild({projectId:'proj_test',coordinatorThreadId:'coord',title:'New task',prompt:'FIRST BRIEF',providerId:'codex',model:'test',effort:'low',metadata:{projectChild:true,coordinatorThreadId:'coord'}});
  expect(schemas(spawned.input)).toEqual(['wprojects.rules.v1','wprojects.board.v1']);expect(spawned.input[0].text).toBe('FIRST BRIEF');
  const seen=await f.bb.storage.kv.get<any>('board-seen:spawned');
  if(delivery==='sent')expect(seen.board).toBe(1);
  else{expect(seen.board).toBeUndefined();expect(seen.pending['spawn-q']).toMatchObject({board:1});await f.harness.behavior.emitThreadEvent('message.dispatched',{entry:{id:'spawn-q',threadId:'spawned'}} as any);expect(await f.bb.storage.kv.get('board-seen:spawned')).toMatchObject({board:1});}
});
it('new coordinator bootstrap carries rules and board in the spawn\'s agent-only first input',async()=>{
  const f=await fixture();let spawned:any;
  f.harness.inspection.sdk.stub('projects.get',async()=>({sources:[{isDefault:true,hostId:'host'}]}) as any);
  f.harness.inspection.sdk.stub('providers.list',async()=>[{id:'codex',available:true,serviceTiers:[{id:'default'}]}] as any);
  f.harness.inspection.sdk.stub('threads.spawn',async(args:any)=>{spawned=args;f.metadata.set('coord',args.pluginMetadata);f.events.push({type:'client/turn/requested',seq:1,data:{requestId:'r'}});return f.records.get('coord')!;});
  const choice={providerId:'codex',model:'test',effort:'low',permissionMode:'full'};
  await serverRuntime(f.bb).createCoordinator({version:1,projectId:'proj_test',coordinator:choice,threads:choice,coordinatorThreadId:null,paused:false,caps:{maxSpawns:10}} as any,'BOOTSTRAP FIRST','attempt');
  expect(spawned.input[0].text).toBe('BOOTSTRAP FIRST');expect(spawned.input.every((p:any)=>p.visibility==='agent-only')).toBe(true);
  expect(deliveryDescriptor({originPluginId:'wprojects',input:spawned.input})).toEqual({version:1,reason:'coordinator-background',deliveryId:spawned.pluginMetadata.coordinatorBootstrapToken});
  expect(schemas(spawned.input)).toEqual(['wprojects.rules.v1','wprojects.board.v1']);expect(await f.bb.storage.kv.get('board-seen:coord')).toMatchObject({board:1});
  expect(f.services).toHaveLength(0);
});

it('multi-part owner rows join visible text while excluding hidden attachments',async()=>{
  const f=await fixture(),observed:any[]=[];f.a.onChildInput(async e=>{observed.push(e);});f.a.guardCoordinatorDispatch(async()=> 'proceed');
  const hook=f.harness.inspection.registrations.hooks['message.dispatch']!;
  await hook({thread:f.records.get('child'),project:{id:'proj_test'},attempt:'join-turn',input:{text:'First\nSecond'},queuedMessages:[{initiator:'user',senderThreadId:null,originPluginId:null,origin:'app',content:[{type:'text',text:'First'},{type:'image'},{type:'text',text:'Second'},...(await f.board.prepare('child')).blocks]}]} as any);
  expect(observed).toHaveLength(1);expect(observed[0]).toMatchObject({kind:'owner',texts:['First\nSecond'],ownerInput:true,turn:'join'});
});

it.each(['service','visible','reminder'] as const)('S2a: %s fence runs after board preparation and refuses before the SDK call',async kind=>{
 const f=await fixture(),prepare=f.board.prepare.bind(f.board),order:string[]=[];let valid=true;
 vi.spyOn(f.board,'prepare').mockImplementation(async id=>{const offer=await prepare(id);valid=false;order.push('prepared');return offer;});
 const fence=()=>{order.push('fence');return valid;};
 const send=kind==='reminder'?f.a.sendOutcomeReminder('child','t1',fence):kind==='service'
  ? (f.a.onceDelivery.send as (state:any,before:()=>Promise<void>,fence:()=>boolean)=>Promise<unknown>)({key:'batch',projectId:'proj_test',target:'coord',reason:'direction-result',payload:'fixture'},async()=>{},fence)
  : (f.a.sendUserMessage as (id:string,text:string,sender:undefined,reason:undefined,fence:()=>boolean)=>Promise<unknown>)('coord','fixture',undefined,undefined,fence);
 await expect(send).rejects.toMatchObject({notSent:true,code:'fenced'});
 expect(order).toEqual(['prepared','fence']);expect(f.sends).toHaveLength(0);expect(f.services).toHaveLength(0);
});
it.each(['service','visible'] as const)('S2a: %s fence has no suspension before the SDK call',async kind=>{
 const f=await fixture(),seen:boolean[]=[];let valid=true;
 const sdk=async()=>{seen.push(valid);return {delivery:'sent' as const};};
 f.host(sdk);
 // Each fence call re-arms validity; only a suspension after the last call can expose the SDK to a revoked fence.
 const fence=()=>{valid=true;queueMicrotask(()=>{valid=false;});return true;};
 if(kind==='service')await (f.a.onceDelivery.send as (state:any,before:()=>Promise<void>,fence:()=>boolean)=>Promise<unknown>)({key:'batch',target:'coord',reason:'direction-result',payload:'fixture'},async()=>{},fence);
 else await (f.a.sendUserMessage as (id:string,text:string,sender:undefined,reason:undefined,fence:()=>boolean)=>Promise<unknown>)('coord','fixture',undefined,undefined,fence);
 expect(seen).toEqual([true]);expect(valid).toBe(false);
});
it('publishes changed board/seen facts, with no unchanged scan, repeated epoch or failed-write notification',async()=>{
 const f=await fixture();await f.board.prepare('child');
 const notify=vi.spyOn(f.a,'publishStateChanged');
 await f.board.refresh('proj_test');expect(notify).not.toHaveBeenCalled();
 await writeFile(join(f.root,'memory','fact.md'),'---\nname: Fact\ntype: state\nscope: project\n---\nCHANGED');
 await f.board.refresh('proj_test');expect(notify).toHaveBeenCalledTimes(1);
 await f.board.invalidate('child',1);expect(notify).toHaveBeenCalledTimes(2);
 await f.board.invalidate('child',1);await f.board.dropPending('child');expect(notify).toHaveBeenCalledTimes(2);
 vi.spyOn(f.a,'kvSet').mockRejectedValueOnce(Error('disk failure'));
 await expect(f.board.invalidate('child',2)).rejects.toThrow('disk failure');expect(notify).toHaveBeenCalledTimes(2);
});
