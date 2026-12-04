import {expect,it} from 'vitest';
import {coveredPlans, displayPlans, threadGraph, todoPlanView} from './thread-plans';
import type {ThreadPlansResult,ThreadPlanView} from './thread-plans';
const plan=(threadId:string,ownAttention:ThreadPlanView['ownAttention']='none'):ThreadPlanView=>({threadId,revision:2,current:null,previousPlans:[],historyTruncated:false,ownAttention,attentionInteractionIds:ownAttention==='needs_input'?['q1','q2']:[],unboundInteractionIds:[]});
const result=(plans:ThreadPlanView[]):ThreadPlansResult=>({status:'ready',requestedThreadIds:plans.map(p=>p.threadId),loadedThreadIds:plans.map(p=>p.threadId),plans:Object.fromEntries(plans.map(p=>[p.threadId,p])),errors:{},refresh:async()=>{}});
it('deduplicates graph and includes collapsed descendants, excludes foreign roots',()=>{
 expect(threadGraph('c',[{id:'a',parentId:'c'},{id:'b',parentId:'a'},{id:'a',parentId:'c'},{id:'foreign',parentId:'x'}]).map(t=>t.id)).toEqual(['a','b']);
});
it('requires exact requested coverage, nonfailed members and valid monotonic revisions',()=>{
 const r=result([plan('c'),plan('a')]);expect(coveredPlans(['c','a'],r,{})).toBe(true);
 expect(coveredPlans(['c','a','b'],r,{})).toBe(false);
 expect(coveredPlans(['c','a'],{...r,loadedThreadIds:['c']},{})).toBe(false);
 expect(coveredPlans(['c','a'],{...r,errors:{a:'failed'}},{})).toBe(false);
 expect(coveredPlans(['c','a'],r,{a:3})).toBe(false);
 for(const status of ['loading','error','unavailable'] as const)expect(coveredPlans(['c','a'],{...r,status},{})).toBe(false);
});
it('maps stock pendingTodos and pending interactions to a plan view without history',()=>{
 const view=todoPlanView('t',{items:[{id:'1',status:'in_progress',text:'Build'}],sourceSeq:7,updatedAt:5},['q']);
 expect(view).toEqual({threadId:'t',revision:7,current:{sourceSeq:7,updatedAt:5,items:[{id:'1',status:'in_progress',text:'Build',interactionIds:[]}]},previousPlans:[],historyTruncated:false,ownAttention:'needs_input',attentionInteractionIds:['q'],unboundInteractionIds:['q']});
 expect(todoPlanView('t',null,[])).toMatchObject({revision:0,current:null,ownAttention:'none'});
});

it('reuses already valid native DTOs for display during refresh, without declaring the read fresh',()=>{
 const r={...result([plan('a'),plan('c')]),status:'loading' as const,loadedThreadIds:[]};
 expect(coveredPlans(['a','c'],r)).toBe(false);expect(coveredPlans(['a','c'],displayPlans(['a','c'],r))).toBe(true);
 for(const broken of [{...r,plans:{a:plan('a')}},{...r,errors:{c:'failed'}},{...r,status:'error' as const},{...r,status:'unavailable' as const}])expect(displayPlans(['a','c'],broken)).toBe(broken);
});
