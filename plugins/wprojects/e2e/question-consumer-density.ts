// Test-only consumer acceptance. No install, lifecycle, count or UI implementation.
import assert from 'node:assert/strict';
import {z} from 'zod';
import {requireLabEndpoints} from './safety.ts';
// Fork question cards (gone on stock bb, loss L6): the probe keeps its own record of the old read shape.
export interface OwnerCard {id:string;threadId:string;revision:number;status:'open';createdAt:number;prompts:readonly string[]}
export interface OwnerQuestionRead {coverage:string;prompts:readonly string[];cards:readonly OwnerCard[];question?:{text?:string;createdAt?:number}}

export interface ConsumerManifest {
  version:1;projectId:string;coordinatorThreadId:string;
  askers:{threadId:string;kind:'duplicate'|'history';prompt:string}[];
}
export const consumerManifestSchema=z.object({version:z.literal(1),projectId:z.string().regex(/^proj_[a-zA-Z0-9]+$/),
  coordinatorThreadId:z.string().regex(/^thr_[a-zA-Z0-9]+$/),askers:z.array(z.object({threadId:z.string().regex(/^thr_[a-zA-Z0-9]+$/),kind:z.enum(['duplicate','history']),prompt:z.string().min(1)})).min(2)}).strict();

/** Same 8s read budget as the product; a timeout is recorded as a failure. */
export async function labJson(path:string,body?:unknown):Promise<any>{
  requireLabEndpoints(process.env);
  assert(path.startsWith('/')&&!path.startsWith('//'));
  const response=await fetch(process.env.BB_SERVER_URL+'/api/v1'+path,{method:body===undefined?'GET':'POST',
    headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(8000)});
  const value=await response.json();assert(response.ok,`HTTP ${response.status} ${path}: ${JSON.stringify(value).slice(0,300)}`);return value;
}
export async function consumerRpc(plugin:string,method:string,input:unknown){
  const response=await labJson(`/plugins/${plugin}/rpc/${method}`,input);
  assert.equal(response.ok,true,JSON.stringify(response).slice(0,300));return response.result;
}
export async function ownerConsumerRead(projectId:string,threadId:string,method:'ownerPrompts'|'ownerStatus'):Promise<OwnerQuestionRead>{
  return consumerRpc('wprojects-e2e-scripted',method,{projectId,threadId});
}
export async function consumerTool(manifest:ConsumerManifest,name:string,args:object){
  const response=await labJson('/plugins/wprojects/cli',{argv:['invoke',`wprojects_${name}`,JSON.stringify(args)],
    projectId:manifest.projectId,threadId:manifest.coordinatorThreadId});
  assert.equal(response.exitCode,0,String(response.stderr));
  const value=JSON.parse(response.stdout);assert.equal(value.ok,true,JSON.stringify(value).slice(0,300));return value;
}

/** Reuses runtime-qst-live.mts: native plugin-origin input:[] drafts, eight workers, no provider request. */
export async function seedConsumerDensity(manifest:ConsumerManifest,environmentId:string,api=labJson){
  requireLabEndpoints(process.env);
  const project=manifest.projectId,before=await api(`/threads/count?projectId=${project}`),ids:string[]=[];
  assert(Number.isInteger(before.total));let index=before.total,failed:unknown;
  const create=async()=>{
    while(index<1314&&!failed){
      const n=index++;
      try{
        const thread=await api('/threads',{projectId:project,origin:'plugin',originPluginId:'wprojects',providerId:'claude-code',
          model:'claude-haiku-5-5',reasoningLevel:'low',permissionMode:'full',environment:{type:'reuse',environmentId},input:[],
          title:`Question consumer density ${n}`,parentThreadId:manifest.coordinatorThreadId,parentNotifications:'off',
          pluginMetadata:{projectChild:true,coordinatorThreadId:manifest.coordinatorThreadId,role:'acceptance density'}});
        assert.equal(thread.projectId,project);assert.match(thread.id,/^thr_/);ids.push(thread.id);
      }catch(error){failed=error;}
    }
  };
  await Promise.allSettled(Array.from({length:8},create));if(failed)throw failed;
  const count=await api(`/threads/count?projectId=${project}`);assert(count.total>=1314);
  const listed:string[]=[];
  for(let offset=0;;){
    const page=await api(`/threads?projectId=${project}&archived=false&limit=200&offset=${offset}`);
    assert(Array.isArray(page));if(!page.length)break;
    listed.push(...page.map((t:any)=>t.id));offset+=page.length;assert(offset<=count.total,'Visible inventory must terminate without duplicates');
  }
  assert.equal(new Set(listed).size,count.total);assert.equal(listed.length,count.total);
  return {before:before.total,total:count.total,created:ids.length,first:ids[0],last:ids.at(-1),listed:listed.length};
}

export async function nativeConsumerCards(manifest:ConsumerManifest):Promise<Map<string,OwnerCard[]>>{
  const result=new Map<string,OwnerCard[]>();
  for(const {threadId} of manifest.askers){
    const cards:OwnerCard[]=[];let cursor:string|undefined,revision:string|undefined,total=0;
    do{
      const page=await labJson(`/threads/${threadId}/questions/open?limit=200${cursor?'&cursor='+encodeURIComponent(cursor):''}`);
      revision??=page.readRevision;assert.equal(page.readRevision,revision);total=page.total;
      cards.push(...page.questions.map((card:any)=>({id:card.id,threadId:card.threadId,revision:card.revision,status:card.status,
        createdAt:card.createdAt,prompts:card.publication.questions.map((q:any)=>q.prompt)})));
      cursor=page.nextCursor??undefined;
    }while(cursor);
    assert.equal(cards.length,total);assert.equal(new Set(cards.map(c=>c.id)).size,total);result.set(threadId,cards);
  }
  return result;
}
const ordered=(cards:readonly OwnerCard[])=>[...cards].sort((a,b)=>a.createdAt-b.createdAt||a.id.localeCompare(b.id));
export function assertOwnerConsumer(read:OwnerQuestionRead,cards:readonly OwnerCard[],status:boolean){
  assert.equal(read.coverage,'complete','Reader must never substitute unavailable, incomplete or timeout-empty coverage');
  assert.deepEqual(ordered(read.cards),ordered(cards),'Original IDs, revisions, owner threads and full prompts must survive the consumer read');
  assert.deepEqual([...read.prompts].sort(),cards.flatMap(c=>c.prompts).sort());
  if(status){
    const oldest=ordered(cards)[0];
    if(oldest)assert.deepEqual(read.question,{kind:'plugin',text:oldest.prompts[0]?.split('\n')[0]?.trim().slice(0,120),createdAt:oldest.createdAt});
    else assert.equal(read.question,undefined);
  }
}

export interface ConsumerSurface {name:string;read():Promise<unknown>;check(value:any):void}
export interface ConsumerMetric {name:string;samples:{ms:number;error?:string}[];p95:number;max:number;failures:number}
/** Fixed 20 samples, never retry-until-green. Preserve every error/slow sample. */
export async function measureConsumers(surfaces:ConsumerSurface[],sampleCount=20,clock=()=>performance.now(),saved:(metric:ConsumerMetric)=>void=()=>{}):Promise<ConsumerMetric[]>{
  assert(Number.isInteger(sampleCount)&&sampleCount>0);
  const metrics:ConsumerMetric[]=[];
  for(const surface of surfaces){
    const samples:ConsumerMetric['samples']=[];
    for(let n=0;n<sampleCount;n++){
      const began=clock();let error:string|undefined;
      try{surface.check(await surface.read());}catch(failure){error=String(failure).slice(0,500);}
      samples.push({ms:clock()-began,...(error?{error}:{})});
    }
    const durations=samples.map(s=>s.ms).sort((a,b)=>a-b);
    const metric={name:surface.name,samples,p95:durations[Math.ceil(sampleCount*.95)-1]!,max:durations.at(-1)!,failures:samples.filter(s=>s.error).length};
    metrics.push(metric);saved(metric);
  }
  return metrics;
}
export function consumerFindings(metrics:ConsumerMetric[]){
  return metrics.filter(m=>m.failures||m.max>2000).map(m=>`${m.name}: ${m.failures} failed reads, p95=${m.p95.toFixed(1)}ms, max=${m.max.toFixed(1)}ms`);
}

export function consumerSurfaces(manifest:ConsumerManifest,expected:Map<string,OwnerCard[]>):ConsumerSurface[]{
  const pending=[...expected].filter(([,cards])=>cards.length).map(([id])=>id).sort();
  const surfaces:ConsumerSurface[]=manifest.askers.flatMap(({threadId})=>(['ownerPrompts','ownerStatus'] as const).map(method=>({
    name:`${method}:${threadId}`,read:()=>ownerConsumerRead(manifest.projectId,threadId,method),
    check:(read:OwnerQuestionRead)=>assertOwnerConsumer(read,expected.get(threadId)!,method==='ownerStatus'),
  })));
  surfaces.push({name:'projectState/needs-you',read:()=>consumerRpc('wprojects','projectState',{projectId:manifest.projectId}),check:state=>{
    assert.equal(state.enabled,true);assert.equal(state.attentionCount,pending.length);
    assert.deepEqual(state.waiting.attention.filter((t:any)=>t.kind==='question').map((t:any)=>t.threadId).sort(),pending);
  }});
  // This digest lists original asking tasks from their current typed question
  // outcome. It is distinct from the parent consultation mailbox.
  surfaces.push({name:'coordination-digest/openQuestions',read:()=>consumerTool(manifest,'sweep',{section:'openQuestions'}),check:read=>{
    assert(!read.omitted?.includes('openQuestions'));assert.equal(read.sections.openQuestions.total,pending.length);
    assert.deepEqual(read.sections.openQuestions.rows.map((row:any)=>row.id).sort(),pending);
  }});
  surfaces.push({name:'tasksBoard/needs-you',read:()=>consumerTool(manifest,'sweep',{section:'tasksBoard',compact:true}),check:read=>{
    assert.equal(read.tasksBoard.status,'available');assert.equal(read.tasksBoard.counts.needsYou,pending.length);
  }});
  for(const {threadId} of manifest.askers)surfaces.push({name:`report:${threadId}`,read:()=>consumerTool(manifest,'report',{threadId}),check:read=>{
    assert.equal(read.threadId,threadId);assert.equal(read.tasksBoard.status,'available');
    assert.equal(read.consultations.total,0);assert.deepEqual(read.consultations.items,[]);
    const row=read.tasksBoard.rows.find((row:any)=>row.rowThreadId===threadId);assert(row);
    if(expected.get(threadId)!.length)assert.equal(row.group,'needsYou');else assert.notEqual(row.group,'needsYou');
  }});
  return surfaces;
}
