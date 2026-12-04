import {expect,it} from 'vitest';
import {buildDirectionModel,type ModelNode} from '../server/direction-model';
import {type ThreadPlanView} from './thread-plans';
import {rowSteps} from './thread-row-model';
import {makeThread} from './test-utils';
const route={loop:true,retrying:false,retried:false,failedTwice:false};
const node=(pending=false):ModelNode=>({id:'d',parentId:'c',title:'Task',managed:true,status:'active',pending,queued:'none',backgroundWork:false,resolved:false,archived:false,activityAt:1,route});
const plan:ThreadPlanView={threadId:'d',revision:2,current:{sourceSeq:1,updatedAt:1,items:[{id:'s',text:'Continue accepted work',status:'in_progress',interactionIds:[]}]},previousPlans:[],historyTruncated:false,ownAttention:'none',attentionInteractionIds:[],unboundInteractionIds:[]};
it('routing cap after an accepted result does not create owner attention in shared header/sidebar counts',()=>{
 const model=buildDirectionModel('c',[node()],{now:2,cutover:0});
 expect(model.agents).toMatchObject({needsYou:0,working:1});
 expect(model.working[0]?.chips).toContainEqual({kind:'looping'});
 expect(model.projection.attention).toEqual([]);
});
it('routing cap does not turn a running step into input',()=>{
 expect(rowSteps([makeThread({id:'d',status:'active'})],{d:plan},{})[0]?.status).toBe('in_progress');
});
it.each(['user_question','approval'] as const)('native %s retains priority while the same routing cap is present',kind=>{
 const asking={...node(true),nativeQuestion:{kind}};
 const model=buildDirectionModel('c',[asking],{now:2,cutover:0});
 expect(model.agents.needsYou).toBe(1);expect(model.projection.attention[0]?.kind).toBe('question');
});
it.each(['question','result'] as const)('a coordinator-only %s outcome does not become an owner question',kind=>{
 const task={...node(),status:'idle' as const,turnOutcome:{latestWorkTurn:'turn',running:false,state:'outcome' as const,hasAnyOutcome:true,outcome:{outcomeId:'outcome',threadId:'d',kind,summary:'Handled by coordinator',createdAt:1}}};
 const model=buildDirectionModel('c',[task],{now:2,cutover:0});
 expect(model.agents.needsYou).toBe(0);expect(model.projection.attention).toEqual([]);
 expect(model.ready[0]?.chips).toContainEqual({kind:'looping'});
});
