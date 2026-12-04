import {afterEach,expect,it,vi} from 'vitest';
import {AsyncLocalStorage} from 'node:async_hooks';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {authorityFence} from './authority-fence';
import {SendLane} from './send-lane';
import {beginToolCommit,withToolDeadline} from './tool-deadline';
import {TOOL_NAMES} from '../types';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
afterEach(async()=>{vi.useRealTimers();for(const job of cleanup.splice(0))await job();});
async function setup(){
 const f=await admissionFixture(true);f.a.markResolved=async(id,resolved)=>{f.metadata.set(id,{resolved});};const lane=new SendLane();
 const entered=deferred(),board=deferred();const sdk=vi.fn();
 f.a.forwardToChild=async(id,text,_sender,_reply,signal,fence)=>lane.run(id,async()=>{
  entered.resolve();await board.promise;
  if(signal?.aborted)throw Object.assign(Error('aborted'),{notSent:true});
  beginToolCommit(TOOL_NAMES.send);
  if(fence&&!fence())throw Object.assign(Error('revoked'),{notSent:true,code:'fenced'});
  sdk(id,text);return {delivery:'sent'};
 });
 const send=(id='d',extra={})=>f.p.invoke(TOOL_NAMES.send,{threadId:id,text:'work',...extra},f.ctx('c'));
 return {...f,entered,board,sdk,send};
}
it('actual send effect owns no project key; host.run snapshot reaches effect',async()=>{
 const f=await setup(),als=new AsyncLocalStorage<string>();
 f.a.prepareHostWrite=async()=>({validate:async()=>{},run:run=>als.run('snapshot',run)});
 const owners:unknown[]=[];
 f.a.forwardToChild=async()=>{owners.push(f.p.scheduler.owners(['project:proj_queue']));expect(als.getStore()).toBe('snapshot');return {delivery:'queued'};};
 expect(await f.send()).toMatchObject({ok:true,delivery:'queued'});expect(owners).toEqual([[]]);
});
it.each(['transition','resolve','tree','verified-close','caller'] as const)('claim then %s revocation prevents SDK and refunds',async kind=>{
 const f=await setup(),sending=f.send();await f.entered.promise;
 if(kind==='transition')await authorityFence(f.a).revoke('transition','proj_queue',async()=>{});
 else if(kind==='caller')await authorityFence(f.a).revoke('thread','c',async()=>{});
 else if(kind==='tree')await f.p.resolution.set('d',true,'proj_queue','c','tool');
 else if(kind==='verified-close')await f.p.resolution.set('d',true,'proj_queue','c','tool',{verifiedCloseId:'audit',closedAt:Date.now(),closeReason:'quiet'});
 else await f.p.resolution.mark('d',true);
 f.board.resolve();expect(await sending).toMatchObject({ok:false,delivery:'not-sent'});
 expect(f.sdk).not.toHaveBeenCalled();expect((await f.p.counters('proj_queue')).sendTimes).toEqual([]);
});
it('resolve between capture and claim end refuses before effect and refunds',async()=>{
 const f=await setup(),reserve=f.p.reserveSend.bind(f.p);
 vi.spyOn(f.p,'reserveSend').mockImplementation(async c=>{const slot=await reserve(c);await authorityFence(f.a).revoke('thread','d',async()=>{});return slot;});
 f.board.resolve();expect(await f.send()).toMatchObject({delivery:'not-sent'});expect(f.sdk).not.toHaveBeenCalled();
 expect((await f.p.counters('proj_queue')).sendTimes).toEqual([]);
});
it('abort after claim refunds; throwing effect closes group and finalizes after dispose',async()=>{
 const f=await setup(),controller=new AbortController();
 const send=f.p.invoke(TOOL_NAMES.send,{threadId:'d',text:'work'},{...f.ctx('c'),signal:controller.signal});await f.entered.promise;
 controller.abort();const disposing=f.p.dispose();f.board.resolve();
 expect(await send).toMatchObject({delivery:'not-sent'});await disposing;
 expect((await f.p.counters('proj_queue')).sendTimes).toEqual([]);
});
it('second reply in flight conflicts and claim failure clears exclusivity',async()=>{
 const f=await setup();vi.spyOn(f.p.router,'replyAssociation').mockResolvedValue();vi.spyOn(f.p.router,'reserveReply').mockResolvedValue({outcomeId:'q',token:'t'});vi.spyOn(f.p.router,'finishReply').mockResolvedValue();
 const first=f.send('d',{replyToOutcomeId:'q'});await f.entered.promise;
 const second=f.send('d',{replyToOutcomeId:'q'});
 const result=await Promise.race([second,new Promise(resolve=>setTimeout(()=>resolve('blocked'),100))]);
 f.board.resolve();await first;await second;
 expect(result).toMatchObject({refusal:'conflict'});expect(f.sdk).toHaveBeenCalledTimes(1);
});
it('different targets overlap while spawn admits; same target preserves lane order',async()=>{
 const f=await setup(),first=f.send();await f.entered.promise;
 const second=f.send('d2');const spawn=f.p.invoke(TOOL_NAMES.spawn,{role:'builder',prompt:'work'},f.ctx('c'));
 const result=await Promise.race([spawn,new Promise(resolve=>setTimeout(()=>resolve('blocked'),100))]);
 const third=f.send('d');f.board.resolve();await Promise.all([first,second,third,spawn]);
 expect(result).toMatchObject({ok:true});expect(f.sdk.mock.calls.map(c=>c[0])).toEqual(['d','d2','d']);
});
it('ten concurrent claims keep cap and refund counter consistent',async()=>{
 const f=await setup(),config=await f.brain.read('proj_queue');config.caps.sendsPerWindow=9;await f.brain.save(config);
 let n=0;f.a.forwardToChild=async()=>{if(++n===1)throw Object.assign(Error('rejected'),{notSent:true});return {delivery:'sent'};};
 const results=await Promise.all(Array.from({length:10},()=>f.send()));
 expect(results.filter(r=>r.ok)).toHaveLength(8);expect(results.filter(r=>!r.ok&&r.refusal==='cap-reached')).toHaveLength(1);
 expect((await f.p.counters('proj_queue')).sendTimes).toHaveLength(8);
});
it('deadline during lane wait is proven unsent and cannot send later; final refunds after deadline',async()=>{
 const f=await setup();vi.useFakeTimers();
 const first=f.send();await f.entered.promise;
 const second=withToolDeadline(TOOL_NAMES.send,f.ctx('c'),ctx=>f.p.invoke(TOOL_NAMES.send,{threadId:'d',text:'late'},ctx),40);
 const observed=second.catch(e=>e);await vi.advanceTimersByTimeAsync(2100);
 const error=String(await observed);
 f.board.resolve();await first;await f.p.scheduler.dispose();
 expect(error).toContain('Nothing was sent');
 expect(f.sdk).toHaveBeenCalledTimes(1);expect((await f.p.counters('proj_queue')).sendTimes).toHaveLength(1);
});
it('registered send pre-commit expiry returns typed not-sent and its final refunds',async()=>{
 const f=await setup();
 const {createFakePluginHost}=await import('@get-bb/plugin-sdk/testing');
 const {createServerAdapter}=await import('../bb-adapter-server');
 const {bb}=createFakePluginHost({pluginId:'wprojects'});
 const registered=vi.spyOn(bb.agents,'registerTool');
 createServerAdapter(bb).registerTool({name:TOOL_NAMES.send,description:'probe',parameters:{},execute:async(args,ctx)=>JSON.stringify(await f.p.invoke(TOOL_NAMES.send,args,ctx))});
 const def=registered.mock.calls[0]![0];
 vi.useFakeTimers();const first=f.send();await f.entered.promise;
 const second=def.execute({threadId:'d',text:'late'},f.ctx('c') as never);
 await vi.advanceTimersByTimeAsync(8100);
 const result=await second;f.board.resolve();await first;await f.p.scheduler.dispose();
 expect(typeof result).toBe('string');expect(JSON.parse(result as string)).toMatchObject({ok:false,delivery:'not-sent',phase:'send'});
 expect(f.sdk).toHaveBeenCalledTimes(1);expect((await f.p.counters('proj_queue')).sendTimes).toHaveLength(1);
});
it('claim rollback clears a reply mark after successful reserve; rework decisions remain first-writer-wins',async()=>{
 const f=await setup();vi.spyOn(f.p.router,'replyAssociation').mockResolvedValue();vi.spyOn(f.p.router,'reserveReply').mockResolvedValue({outcomeId:'q',token:'t'});vi.spyOn(f.p.router,'finishReply').mockResolvedValue();
 const reserve=f.p.reserveSend.bind(f.p);vi.spyOn(f.p,'reserveSend').mockImplementationOnce(async c=>{const slot=await reserve(c);await authorityFence(f.a).revoke('thread','d',async()=>{});return slot;});
 f.board.resolve();expect(await f.send('d',{replyToOutcomeId:'q'})).toMatchObject({delivery:'not-sent'});
 expect(await f.send('d',{replyToOutcomeId:'q'})).toMatchObject({ok:true});
 expect((await f.p.counters('proj_queue')).sendTimes).toHaveLength(1);
});
it('decide during two rework effects wins without second decision or warnings',async()=>{
 const f=await setup();
 const reported=await f.p.invoke(TOOL_NAMES.outcome,{kind:'result',summary:'ready'},f.ctx('d')) as unknown as {outcomeId:string};
 const id=reported.outcomeId;
 const first=f.send('d',{reworksOutcomeId:id});await f.entered.promise;
 const second=f.send('d',{reworksOutcomeId:id});
 const decision=await f.p.router.outcomes.decide(id,'noted','c','Already handled');
 f.board.resolve();const results=await Promise.all([first,second]);
 expect(results.every(r=>r.ok&&!('warnings' in r))).toBe(true);
 expect(await f.p.router.outcomes.decide(id,'reworked','c')).toEqual(decision);expect(f.sdk).toHaveBeenCalledTimes(2);
});
it('real forwardToChild passes its fence to the adapter pre-SDK boundary',async()=>{
 const {createFakePluginHost}=await import('@get-bb/plugin-sdk/testing');const {createServerAdapter}=await import('../bb-adapter-server');
 const sdk=vi.fn(async()=>({delivery:'sent' as const}));
 const {bb}=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{send:sdk}}});
 await expect(createServerAdapter(bb).forwardToChild('d','work','c',undefined,undefined,()=>false)).rejects.toMatchObject({notSent:true,code:'fenced'});
 expect(sdk).not.toHaveBeenCalled();
});
