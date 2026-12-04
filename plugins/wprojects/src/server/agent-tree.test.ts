import {describe,it,expect} from 'vitest';
import {buildAgentTree,visibleNodes} from './agent-tree';
import type {ModelNode} from './direction-model';
const node=(id:string,parentId='coord',extra:Partial<ModelNode>={}):ModelNode=>({id,parentId,title:id,activityAt:100,managed:true,status:'idle',pending:false,queued:'none',backgroundWork:false,archived:false,resolved:false,...extra});
describe('agent tree',()=>{
 it('starts collapsed and preserves three levels',()=>{const tree=buildAgentTree('coord',[node('a'),node('b','a'),node('c','b')],{now:100});expect(visibleNodes(tree,new Set()).map(n=>n.id)).toEqual(['a']);expect(visibleNodes(tree,new Set(['a','b'])).map(n=>n.depth)).toEqual([1,2,3]);});
 it('forces a pending path, counts on every ancestor, then respects owner choices',()=>{const nodes=[node('a'),node('b','a'),node('c','b',{pending:true}),node('d','a',{status:'active'})];const tree=buildAgentTree('coord',nodes,{now:100});expect(tree[0]!.counts).toMatchObject({needsYou:1,working:1});expect(tree[0]!.children[0]!.counts.needsYou).toBe(1);expect(visibleNodes(tree,new Set()).map(n=>n.id)).toEqual(['a','b','c','d']);nodes[2]!.pending=false;expect(visibleNodes(buildAgentTree('coord',nodes,{now:100}),new Set()).map(n=>n.id)).toEqual(['a']);});
 it('keeps earlier ancestry and ignores cycles or unreachable nodes',()=>{const tree=buildAgentTree('coord',[node('a','coord',{managed:false}),node('b','a'),node('cycle','cycle')],{now:100});expect(tree).toHaveLength(1);expect(tree[0]!.children[0]!.role).toBe('earlier');});
 it('shows own state rather than rolled up working',()=>{const tree=buildAgentTree('coord',[node('a'),node('b','a',{status:'active'})],{now:100});expect(tree[0]!.state).toBe('ready');expect(tree[0]!.counts.working).toBe(1);});
});

it('retains current nested result previews and rejects historical results during new work',()=>{
 const child=node('child','root',{lastResult:'Old result',turnOutcome:{running:false,state:'outcome',hasAnyOutcome:true,latestWorkTurn:'turn',outcome:{outcomeId:'result',threadId:'child',kind:'result',summary:'Checked nested work',createdAt:100}}});
 const build=()=>buildAgentTree('coord',[node('root'),child],{now:100})[0]!.children[0]!;
 expect(build().row.resultLine).toBe('Checked nested work');
 child.turnOutcome={running:true,state:'none',hasAnyOutcome:true,latestWorkTurn:'new-turn'};
 expect(build().row.resultLine).toBeUndefined();
 child.turnOutcome={running:false,state:'none',hasAnyOutcome:false};
 expect(build().row.resultLine).toBe('Old result');
});
it('keeps the native question text on the nested row',()=>{
 const tree=buildAgentTree('coord',[node('root'),node('child','root',{pending:true,nativeQuestion:{kind:'user_question',text:'Which baseline?',createdAt:100}})],{now:100});
 expect(tree[0]!.children[0]!.question).toBe('Which baseline?');
});
