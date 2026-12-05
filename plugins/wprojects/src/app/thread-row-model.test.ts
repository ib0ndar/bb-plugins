import {expect,it} from 'vitest';
import {rowSteps,rowProgress} from './thread-row-model';
import type {ThreadPlanView} from './thread-plans';
import {makeThread} from './test-utils';
const plan=(id:string,status:'completed'|'in_progress'|'failed'='in_progress'):ThreadPlanView=>({threadId:id,revision:1,current:{sourceSeq:1,updatedAt:1,items:[{id:'s',text:id,status,interactionIds:[]}]},previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]});
it('counts each displayed root item and helper once, with globally unique identities',()=>{
 const rows=rowSteps([makeThread({id:'root'}),makeThread({id:'review'})],{root:plan('root','completed'),review:plan('review','failed')},{});
 expect(rows).toHaveLength(2);expect(new Set(rows.map(s=>s.id)).size).toBe(2);expect(rows.map(s=>s.status)).toEqual(['completed','failed']);
});
it('uses the explicit root even when the helper is returned first',()=>{
 const helper=makeThread({id:'review',parentId:'root'}),root=makeThread({id:'root',archivedAt:1});
 const rows=rowSteps([helper,root],{root:plan('root','completed'),review:plan('review')},{},{},root.id);
 expect(rows.map(({threadId,helper,status})=>({threadId,helper,status}))).toEqual([
  {threadId:'root',helper:false,status:'completed'},
  {threadId:'review',helper:true,status:'skipped'},
 ]);
});
it.each(['idle','error','pending'] as const)('does not animate a saved active step when its thread is %s',status=>{
 expect(rowSteps([makeThread({id:'root',status})],{root:plan('root')},{})[0]!.status).toBe(status==='error'?'failed':'pending');
});
it('uses each actual executor, rather than another running member or the actor label',()=>{
 const rows=rowSteps([makeThread({id:'root',status:'idle'}),makeThread({id:'review',status:'active'})],{root:plan('root'),review:plan('review')},{});
 expect(rows.map(s=>s.status)).toEqual(['pending','in_progress']);
});
it('projects own input/failure and closed helpers consistently',()=>{
 const p=plan('root');p.ownAttention='needs_input';
 expect(rowSteps([makeThread({id:'root'})],{root:p},{})[0]!.status).toBe('needs_input');
 expect(rowSteps([makeThread({id:'root'}),makeThread({id:'review',status:'error'})],{root:p},{review:true})[1]!.status).toBe('failed');
});

it('never revives stale failed or active steps as current work',()=>{
 const p=plan('root','failed');p.current!.staleSince=2;
 expect(rowSteps([makeThread({id:'root',status:'active'})],{root:p},{})[0]!.status).toBe('pending');
});

it.each(['needs_input','failed'] as const)('retains current native %s on the relevant stale root step only',attention=>{
 const p=plan('root');p.current!.staleSince=2;p.ownAttention=attention;
 if(attention==='needs_input'){p.current!.items[0]!.status='needs_input';p.current!.items[0]!.interactionIds=['q'];p.attentionInteractionIds=['q'];}
 p.current!.items=[{id:'done',text:'Done',status:'completed',interactionIds:[]},...p.current!.items,{id:'old',text:'Old failure',status:'failed',interactionIds:[]}];
 const before=JSON.stringify(p);
 expect(rowSteps([makeThread({id:'root',status:attention==='failed'?'error':'idle'})],{root:p},{}).map(s=>s.status)).toEqual(['completed',attention,'pending']);
 expect(JSON.stringify(p)).toBe(before);
});

it.each(['mark','archive'] as const)('preserves failed helper facts after %s closure',closure=>{
 const helper=makeThread({id:'review',status:'error',...(closure==='archive'?{archivedAt:1}:{})});
 const rows=rowSteps([makeThread({id:'root'}),helper],{review:plan('review','completed')},closure==='mark'?{review:true}:{});
 expect(rows[0]!.status).toBe('failed');
});
it('does not turn closed failed root plan items into successful completion',()=>{
 const p=plan('root','failed');
 expect(rowSteps([makeThread({id:'root',status:'error'})],{root:p},{root:true})[0]!.status).toBe('failed');
});

it('closed stale failed helper plans remain failed references',()=>{
 const p=plan('review','failed');p.current!.staleSince=2;
 expect(rowSteps([makeThread({id:'root'}),makeThread({id:'review',archivedAt:1})],{review:p},{})[0]!.status).toBe('failed');
});

it.each(['idle','active','error'] as const)('does not infer closed helper completion without its plan, retaining known %s runtime',status=>{
 const rows=rowSteps([makeThread({id:'root'}),makeThread({id:'helper',status})],{},{helper:true});
 // Idle: skipped history (native-helper-row-closure), not completion and not open work.
 expect(rows[0]!.status).toBe(status==='error'?'failed':status==='active'?'in_progress':'skipped');
});

it.each(['result','failure'] as const)('closes a delivered idle helper %s despite missing plan completion',kind=>{
 const members=[makeThread({id:'root'}),makeThread({id:'review'})];
 expect(rowSteps(members,{root:plan('root'),review:plan('review')},{},{review:kind}).map(s=>s.status)).toEqual(['pending',kind==='result'?'completed':'failed']);
});
it('keeps parallel running work active despite an old delivered result',()=>{
 expect(rowSteps([makeThread({id:'root',status:'active'}),makeThread({id:'review',status:'active'})],{root:plan('root'),review:plan('review')},{},{review:'result'}).map(s=>s.status)).toEqual(['in_progress','in_progress']);
});
it.each(['mark','archive'] as const)('closes unfinished root leftovers after %s closure without claiming success',closure=>{
 const p=plan('root');p.current!.items=[{id:'d',text:'Done',status:'completed',interactionIds:[]},...p.current!.items,{id:'p',text:'Abandoned',status:'pending',interactionIds:[]}];
 const before=JSON.stringify(p);
 expect(rowSteps([makeThread({id:'root',...(closure==='archive'?{archivedAt:1}:{})})],{root:p},closure==='mark'?{root:true}:{}).map(s=>s.status)).toEqual(['completed','skipped','skipped']);
 expect(JSON.stringify(p)).toBe(before);
});

it.each([{queuedWork:'waiting' as const},{backgroundCommands:1},{backgroundAgents:1},{hasPendingInteraction:true}])('does not close a helper when fresh work facts invalidate a terminal proof: %j',patch=>{
 expect(rowSteps([makeThread({id:'root'}),makeThread({id:'h',...patch})],{h:plan('h')},{},{h:'result'}).at(-1)!.status).toBe('pending');
});

it.each(['mark','archive'] as const)('skips abandoned idle helper refs under a %s closed root, preserving failed and running work',closure=>{
 const root=makeThread({id:'root',...(closure==='archive'?{archivedAt:1}:{})});
 const members=[root,makeThread({id:'unfinished'}),makeThread({id:'unplanned'}),makeThread({id:'failed',status:'error'}),makeThread({id:'running',status:'active'}),makeThread({id:'delivered'}),makeThread({id:'done'})];
 const plans={unfinished:plan('unfinished'),failed:plan('failed'),running:plan('running'),done:plan('done','completed')};
 expect(rowSteps(members,plans,closure==='mark'?{root:true}:{},{delivered:'result'}).map(s=>s.status)).toEqual(['skipped','skipped','failed','in_progress','completed','completed']);
 expect(rowSteps([makeThread({id:'root'}),...members.slice(1)],plans,{},{delivered:'result'}).map(s=>s.status)).toEqual(['pending','pending','failed','in_progress','completed','completed']);
});

it('shares filtered counts and segments without inferring cancelled text',()=>{
 const p=plan('root');p.current!.items=[
  {id:'done',text:'Done',status:'completed',interactionIds:[]},
  {id:'todo',text:'Cancelled? No native cancellation fact',status:'pending',interactionIds:[]},
  {id:'fail',text:'Failure',status:'failed',interactionIds:[]},
 ];
 const open=rowProgress(rowSteps([makeThread({id:'root'})],{root:p},{}));
 expect(open.done).toBe(1);expect(open.total).toBe(3);
 expect(open.segments.map(s=>s.status)).toEqual(['completed','failed','pending']);
 const closed=rowProgress(rowSteps([makeThread({id:'root'})],{root:p},{root:true}));
 expect(closed.done).toBe(1);expect(closed.total).toBe(2);
 expect(closed.segments.map(s=>s.status)).toEqual(['completed','failed']);
 p.current!.items=p.current!.items.filter(s=>s.id!=='todo');
 expect(rowProgress(rowSteps([makeThread({id:'root'})],{root:p},{})).total).toBe(2);
});

it('gives skipped-only and empty progress no weight',()=>{
 const skipped=rowSteps([makeThread({id:'root'})],{root:plan('root')},{root:true});
 expect(rowProgress(skipped)).toEqual({done:0,total:0,segments:[]});
 expect(rowProgress([])).toEqual({done:0,total:0,segments:[]});
});

it('makes the real-shaped 5/9 root/helper bar monotonic without mutating expanded order',()=>{
 const root=plan('root');root.current!.items=['completed','completed','completed','in_progress','pending','pending'].map((status,i)=>({id:String(i),text:'Root '+i,status:status as 'completed'|'in_progress'|'pending',interactionIds:[]}));
 const items=rowSteps([makeThread({id:'root',status:'active'}),makeThread({id:'builder',status:'active'}),makeThread({id:'designer'}),makeThread({id:'reviewer'})],{root,builder:plan('builder'),designer:plan('designer','completed'),reviewer:plan('reviewer','completed')},{});
 const before=JSON.stringify(items),progress=rowProgress(items);
 expect(progress.done).toBe(5);expect(progress.total).toBe(9);
 expect(progress.segments.map(s=>s.status)).toEqual(['completed','completed','completed','completed','completed','in_progress','in_progress','pending','pending']);
 expect(progress.segments.slice(0,5).map(s=>s.id)).toEqual(['root:0','root:1','root:2','helper:designer','helper:reviewer']);
 expect(JSON.stringify(items)).toBe(before);
});
it('keeps failures red after completion, active/input together before pending, and skips out',()=>{
 const items=['pending','in_progress','completed','needs_input','failed','completed','skipped','pending','in_progress'].map((status,i)=>({id:String(i),threadId:'root',helper:i%2===1,text:String(i),status:status as import('./thread-row-model').RowStep['status'],interactionIds:[]}));
 const progress=rowProgress(items);
 expect(progress.segments.map(s=>s.id)).toEqual(['2','5','4','1','3','8','0','7']);
 expect(progress.done).toBe(2);expect(progress.total).toBe(8);
});

it.each(['mark','archive'] as const)('skips a %s closed helper without a readable plan under an open root, never pending',closure=>{
 const members=[makeThread({id:'root'}),makeThread({id:'gone',...(closure==='archive'?{archivedAt:1}:{})}),makeThread({id:'planned',...(closure==='archive'?{archivedAt:1}:{})})];
 const marks:Record<string,boolean>=closure==='mark'?{gone:true,planned:true}:{};
 expect(rowSteps(members,{planned:plan('planned')},marks).map(s=>s.status)).toEqual(['skipped','completed']);
 expect(rowSteps(members,{},marks,{gone:'result'}).map(s=>s.status)).toEqual(['completed','skipped']);
});
