import { z } from 'zod';
import type { BrainStore } from './brain';
import type { ServerAdapter } from '../types';
import { isDirection } from './direction-role';
import { BoardStore, type BoardSnapshot } from './board';
import { threadRow } from './thread-row';

const cardSchema=z.object({file:z.string(),name:z.string(),operation:z.enum(['add','update','delete']),text:z.string().optional()});
export const boardEnvelopeSchema=z.object({schema:z.literal('wprojects.board.v1'),version:z.number().int().nonnegative(),mode:z.enum(['snapshot','delta']),index:z.string().optional(),cards:z.array(cardSchema),omitted:z.array(cardSchema),omittedCount:z.number().int().nonnegative()});
export const rulesEnvelopeSchema=z.object({schema:z.literal('wprojects.rules.v1'),version:z.string(),text:z.string().max(16000),omittedChars:z.number().int().nonnegative()});
export type BoardBlock={type:'text';text:string;visibility:'agent-only';mentions:[]};
type Offer={board:number;rules:string;epoch:number;at:number};
type Seen=Partial<Offer>&{epoch:number;unknown?:boolean;baseline?:{board:number;rules:string};pending?:Record<string,Offer>};
export type PreparedBoard={blocks:BoardBlock[];offer?:Offer};
const key=(id:string)=>'board-seen:'+id;
const hidden=(value:unknown):BoardBlock=>({type:'text',text:JSON.stringify(value),visibility:'agent-only',mentions:[]});
type Snapshot={config:Awaited<ReturnType<BrainStore['read']>>;board:BoardSnapshot};
export class BoardDelivery {
  readonly store:BoardStore;
  // Offers are composed from the last computed snapshot. It is recomputed on change (activation, brain refresh, a
  // project thread going idle), never on the send path; the first offer of a project waits for its first snapshot.
  private latest=new Map<string,Snapshot>();
  private waiting=new Map<string,Promise<void>>();
  private running=new Map<string,Promise<void>>();
  private async compute(projectId:string):Promise<Snapshot>{
    const value={config:await this.brain.read(projectId,false),board:await this.store.scan(projectId)};
    const previous=this.latest.get(projectId);
    this.latest.set(projectId,value);
    if(previous&&(previous.board.version!==value.board.version||previous.board.rules!==value.board.rules))this.a.publishStateChanged(projectId);
    return value;
  }
  async current(projectId:string):Promise<Snapshot>{await this.initializing.get(projectId);return this.latest.get(projectId)??this.compute(projectId);}
  /** Coalesced recompute: one running and at most one waiting per project. It settles after a recompute that
   * started after this call; a failed recompute keeps the previous snapshot. */
  refresh(projectId:string):Promise<void>{
    if(this.closing||!this.brain.isEnabled(projectId))return Promise.resolve();
    const waiting=this.waiting.get(projectId);if(waiting)return waiting;
    const run:Promise<void>=(this.running.get(projectId)??Promise.resolve()).then(async()=>{
      this.waiting.delete(projectId);this.running.set(projectId,run);
      try{if(!this.closing)await this.compute(projectId);}catch(error){console.warn('WProjects board: snapshot refresh failed',error);}
      finally{if(this.running.get(projectId)===run)this.running.delete(projectId);}
    });
    this.waiting.set(projectId,run);return run;
  }
  private tail:Promise<unknown>=Promise.resolve();
  // A host can report a queued row dispatched/cancelled before send returns its id.
  // These short-lived receipts close that race; persisted pending offers survive reload.
  private earlyQueueEvents=new Map<string,boolean>();
  constructor(private a:ServerAdapter,private brain:BrainStore){this.store=new BoardStore({kvGet:a.kvGet,kvSet:a.kvSet,root:id=>brain.path(id)});}
  private serial<T>(job:()=>Promise<T>):Promise<T>{const next=this.tail.catch(()=>{}).then(job);this.tail=next;return next;}
  private async writeSeen(id:string,value:Seen){
    if(JSON.stringify(await this.seen(id))===JSON.stringify(value))return;
    const row=await threadRow(this.a,id);
    await this.a.kvSet(key(id),value);
    if(row)this.a.publishStateChanged(row.projectId);
  }
  private async seen(id:string):Promise<Seen>{return await this.a.kvGet<Seen>(key(id))??{epoch:0};}
  private initializing=new Map<string,Promise<void>>();
  initialize(projectId:string,waitForThreads=true):Promise<void>{
    const scan=this.store.scan(projectId).then(async board=>{
      try{this.latest.set(projectId,{config:await this.brain.read(projectId,false),board});}catch{/* The first offer computes it. */}
      return board;
    });
    const work=scan.then(async snapshot=>{if(snapshot.initial)await this.initializeThreads(projectId,snapshot);});
    this.initializing.set(projectId,work);void work.catch(()=>{});
    return waitForThreads?work:scan.then(()=>{});
  }
  private closing=false;
  async close(){this.closing=true;this.earlyQueueEvents.clear();await Promise.allSettled([this.store.close(),...this.initializing.values()]);await this.tail.catch(()=>{});}
  private async initializeThreads(projectId:string,snapshot:{version:number;rules:string}){
    for(const t of await this.a.threadGraph(projectId)){
      if(this.closing)return;
      const config=await this.brain.read(projectId,false),meta=await this.a.getMetadata(t.id);
      if(t.id!==config.coordinatorThreadId&&!isDirection(t,meta))continue;
      await this.serial(async()=>{if(this.closing)return;if(!await this.a.kvGet(key(t.id)))await this.a.kvSet(key(t.id),{epoch:0,unknown:true,baseline:{board:snapshot.version,rules:snapshot.rules}});});
    }
  }
  async prepare(id:string):Promise<PreparedBoard>{
    const t=await threadRow(this.a,id);if(!t)return {blocks:[]};
    return this.prepareFor(t.projectId,id,t.title??'',t.parentThreadId,await this.a.getMetadata(id),!!t.archivedAt);
  }
  async prepareFor(projectId:string,id:string,title:string,parent:string|null,meta:{projectChild?:boolean;coordinator?:boolean;coordinatorThreadId?:string|null;parentRole?:string;resolved?:boolean},archived=false):Promise<PreparedBoard>{
    await this.initializing.get(projectId);
    if(!this.brain.isEnabled(projectId)||archived||meta.resolved)return {blocks:[]};
    const memo=await this.current(projectId),config=memo.config;
    const coordinator=id===config.coordinatorThreadId||meta.coordinator===true;
    if(!coordinator&&!isDirection({parentThreadId:parent},meta))return {blocks:[]};
    const s=memo.board,seen=await this.seen(id);
    if(s.errors.length)return {blocks:[]};
    if(seen.unknown&&seen.baseline?.rules===s.rules&&(coordinator||seen.baseline.board===s.version))return {blocks:[]};
    const refresh=seen.rules!==s.rules||seen.board===undefined||seen.unknown===true;
    if(coordinator&&!refresh)return {blocks:[]};
    if(!refresh&&seen.board===s.version)return {blocks:[]};
    const from=seen.board??0,log=!refresh&&s.version-from<=20?await this.store.delta(projectId,from):[],versions=new Set(log.map(e=>e.version));
    const complete=s.version-from<=20&&Array.from({length:Math.max(0,s.version-from)},(_,i)=>from+i+1).every(v=>versions.has(v));
    const snapshot=refresh||!complete;
    const scope=(c:{kind?:string;scope:string[]})=>["rule","state","lesson","reference"].includes(c.kind??"")&&c.scope.some(v=>v==='project'||v===id||v===title);
    const cards: z.infer<typeof cardSchema>[]=[],omitted:z.infer<typeof cardSchema>[]=[];
    let index=snapshot?s.index:undefined;
    const limit=snapshot?(config.board?.startReadChars??20000):6000;
    let used=index?.length??0;
    if(used>limit){index=index!.slice(0,limit);omitted.push({file:'memory/MEMORY.md',name:'MEMORY.md (index remainder)',operation:'update'});used=limit;}
    const changes=new Map<string,{version:number;operation:'add'|'update'|'delete';card:{name:string;kind?:string;scope:string[]}}>();
    if(snapshot){for(const [file,c]of Object.entries(s.cards))changes.set(file,{version:c.version,operation:'add',card:c});}
    else for(const e of log.filter(e=>e.version>(seen.board??0)))changes.set(e.file,{version:e.version,operation:e.operation,card:e.card});
    for(const [file,change]of [...changes].sort((a,b)=>b[1].version-a[1].version||a[0].localeCompare(b[0]))){
      if(!scope(change.card))continue;
      const entry={file:'memory/'+file,name:change.card.name,operation:change.operation};
      const text=change.operation==='delete'?undefined:s.cards[file]?.text;
      if(text!==undefined&&used+text.length>limit)omitted.push(entry);
      else{cards.push({...entry,...(text===undefined?{}:{text})});used+=text?.length??0;}
    }
    const blocks:BoardBlock[]=[];
    if(refresh)blocks.push(hidden(rulesEnvelopeSchema.parse({schema:'wprojects.rules.v1',version:s.rules,text:s.rulesText.slice(0,16000),omittedChars:Math.max(0,s.rulesText.length-16000)})));
    blocks.push(hidden(boardEnvelopeSchema.parse({schema:'wprojects.board.v1',version:s.version,mode:snapshot?'snapshot':'delta',...(index===undefined?{}:{index}),cards,omitted,omittedCount:omitted.length})));
    return {blocks,offer:{board:s.version,rules:s.rules,epoch:seen.epoch,at:Date.now()}};
  }
  accepted(id:string,prepared:PreparedBoard,result:{delivery:string;queuedMessage?:{id:string}}){return this.serial(async()=>{
    if(!prepared.offer)return;const seen=await this.seen(id),offer=prepared.offer;
    if(seen.epoch!==offer.epoch)return;
    if(result.delivery==='sent'&&offer.board>=(seen.board??0)&&offer.at>=(seen.at??0))await this.writeSeen(id,{...seen,...offer,unknown:false});
    else if(result.queuedMessage){
      const queuedId=result.queuedMessage.id,eventKey=id+':'+queuedId,event=this.earlyQueueEvents.get(eventKey);
      this.earlyQueueEvents.delete(eventKey);
      const next={...seen,pending:{...seen.pending,[queuedId]:offer}};
      await this.writeSeen(id,event===undefined?next:this.applyQueued(next,queuedId,event));
    }
  });}
  private applyQueued(seen:Seen,queuedId:string,dispatched:boolean):Seen{
    const offer=seen.pending?.[queuedId],pending={...seen.pending};delete pending[queuedId];
    return {...seen,...(dispatched&&offer?.epoch===seen.epoch&&offer.board>=(seen.board??0)&&offer.at>=(seen.at??0)?{...offer,unknown:false}:{}),pending};
  }
  queued(id:string,queuedId:string,dispatched:boolean){return this.serial(async()=>{
    const seen=await this.seen(id);
    if(!seen.pending?.[queuedId]){
      this.earlyQueueEvents.set(id+':'+queuedId,dispatched);
      if(this.earlyQueueEvents.size>200)this.earlyQueueEvents.delete(this.earlyQueueEvents.keys().next().value!);
      return;
    }
    await this.writeSeen(id,this.applyQueued(seen,queuedId,dispatched));
  });}
  invalidate(id:string,epoch?:number){return this.serial(async()=>{
    const seen=await this.seen(id),next=epoch??seen.epoch+1;if(next<=seen.epoch)return;
    await this.writeSeen(id,{epoch:next});
  });}
  /** The Project chat going idle recomputes the snapshot (its turn may have changed board files). Any idle thread
   * drops pending offers whose queued rows are gone. */
  async idle(projectId:string,id:string,queue:()=>Promise<string[]>){
    if(this.brain.isEnabled(projectId)&&(await this.brain.read(projectId,false)).coordinatorThreadId===id)await this.refresh(projectId);
    const seen=await this.seen(id);
    if(seen.pending&&Object.keys(seen.pending).length)await this.reconcilePending(id,await queue());
  }
  reconcilePending(id:string,liveIds:string[]){return this.serial(async()=>{
    const seen=await this.seen(id);if(!seen.pending)return;
    const pending=Object.fromEntries(Object.entries(seen.pending).filter(([queuedId])=>liveIds.includes(queuedId)));
    if(Object.keys(pending).length!==Object.keys(seen.pending).length)await this.writeSeen(id,{...seen,pending});
  });}
  dropPending(id:string){return this.serial(async()=>{const seen=await this.seen(id);if(Object.keys(seen.pending??{}).length)await this.writeSeen(id,{...seen,pending:{}});});}
  async read(projectId:string,ids:string[]){
    const s=await this.a.kvGet<{version:number;rules:string}>('board:'+projectId);
    if(!s)return undefined;
    return {version:s.version,rules:s.rules,threads:await Promise.all(ids.map(async id=>{const seen=await this.seen(id);return {id,board:seen.board??null,rules:seen.rules??null,behind:seen.board===undefined?null:Math.max(0,s.version-seen.board),signal:'unavailable' as const};}))};
  }
}
