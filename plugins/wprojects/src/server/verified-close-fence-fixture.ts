import {vi} from 'vitest';
import {VerifiedClose} from './verified-close';
import {ResolutionService} from './resolution';
import type {ServerAdapter,ThreadInfo,ThreadMetadata,ToolContext} from '../types';
import type {BrainStore} from './brain';
import type {Router} from './router';
import type {DirectionQueueService} from './direction-queue';
const digest='a'.repeat(40);
const proof=()=>({outcomeId:'o',latestWorkTurn:'t',revision:'b'.repeat(64),subject:{kind:'git',digest},review:{status:'PASS',threadId:'reviewer',subject:digest,href:'/review.md'},gates:{class:'logic',receipts:['unit','typecheck','build'].map(name=>({name,status:'PASS',subject:digest,command:name,href:'/checks.log'}))},release:{required:false,reason:'Internal artifact; release not required by DoD'}});

export function closeFixture(sharedResolution?:ResolutionService,projectId='p'){
 const ctx:ToolContext={projectId,threadId:'c'};
 const rows:ThreadInfo[]=['d','h','reviewer'].map(id=>({id,projectId,parentThreadId:id==='h'?'d':'c',createdAt:2,title:id,status:'idle',providerId:'codex',model:null,permissionMode:null,environmentId:null,turn:null}));
 const meta=new Map<string,ThreadMetadata>(rows.map(t=>[t.id,{projectChild:true,coordinatorThreadId:'c',...(t.id==='d'?{reopenedAt:4}:{})}]));
 const kv=new Map<string,unknown>([['direction-cutover',{at:1}]]),order:string[]=[];
 const works=new Map(rows.map(t=>[t.id,{latestWorkTurn:t.id==='d'?'t':'helper-turn',running:false,state:'outcome',outcome:{outcomeId:t.id==='d'?'o':'helper-result',kind:'result',createdAt:3}}]));
 const a={
  getThread:vi.fn(async(id:string)=>structuredClone(rows.find(r=>r.id===id)??null)),
  rootThread:vi.fn(async(id:string)=>{const row=rows.find(r=>r.id===id);return row?{...structuredClone(row),pinned:false,archivedAt:null}:null;}),
  threadGraph:vi.fn(async()=>structuredClone(rows)),getMetadata:vi.fn(async(id:string)=>structuredClone(meta.get(id)??{})),
  isDescendant:vi.fn(async()=>true),kvGet:vi.fn(async(k:string)=>structuredClone(kv.get(k))),kvSet:vi.fn(async(k:string,v:unknown)=>{order.push('audit');kv.set(k,structuredClone(v));}),
  idleSignals:vi.fn(async()=>({pending:false,busy:false,queuedWork:'none',backgroundRunning:false})),pendingRequests:vi.fn(async()=>[]),outcomeHost:vi.fn(async()=>({seq:1})),
  markResolved:vi.fn(async(id:string,_resolved:boolean,_by:unknown,extra:object)=>{order.push(id);const m={...meta.get(id),resolved:true,...extra};delete m.reopenedAt;meta.set(id,m);}),publishStateChanged:vi.fn(),
  workOutcomes:{latestWorkOutcome:vi.fn(async(_p:string,id:string)=>structuredClone(works.get(id))),hasAnyOutcome:vi.fn(async()=>true),readOutcome:vi.fn(async(_p:string,id:string)=>({outcomeId:id,threadId:id==='o'?'d':'h',kind:'result',createdAt:3,summary:'done'}))},
 } as unknown as ServerAdapter;
 const instructions={text:'## Deviations from the workflow\n- `ui-no-review`: UI only\n## Owner\nx\n'};
 const brain={isEnabled:()=>true,read:async()=>({projectId,coordinatorThreadId:'c'}),readContext:async()=>({text:instructions.text,version:'v'})} as unknown as BrainStore;
 const router={outcomeDelivery:{snapshot:async()=>({view:()=>({queued:false,deliveryFailed:false})})},view:vi.fn(async()=>({})),outcomes:{consultations:async()=>({total:0}),turnRecords:async()=>[]}} as unknown as Router;
 const queues={queues:vi.fn(async()=>[])} as unknown as DirectionQueueService;
 const resolvedHook=vi.fn(async(_project:string,_thread:string,_by:string)=>{});
 const reload=()=>{const resolution=sharedResolution??new ResolutionService(a,brain);resolution.onResolved=resolvedHook;return new VerifiedClose({adapter:a,brain,router,queues,resolution,now:()=>10});};
 const service=reload();
 const request=async()=>({...proof(),...await service.binding(ctx,'d')});
 return {a,brain,router,queues,service,ctx,meta,kv,order,rows,works,request,reload,instructions,resolvedHook};
}

