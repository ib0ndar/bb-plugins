// @vitest-environment jsdom
import * as viewModel from './views';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {arrangeTree,parseViewSettings} from './views';
import {buildAgentTree} from '../server/agent-tree';
import {toPanelNode} from './direction-panel';
import {makeAdapter,makeWorld,makeThread,withAdapter} from './test-utils';
afterEach(cleanup);
const roots=()=>buildAgentTree('coord',[
 makeThread({id:'root',title:'Release',parentId:'coord',status:'active'}),
 makeThread({id:'child',title:'Check screenshots',parentId:'root',status:'active'}),
 makeThread({id:'fail',title:'Error helper',parentId:'child',status:'error'}),
 makeThread({id:'ask',title:'Pick baseline',parentId:'coord',hasPendingInteraction:true}),
].map(t=>toPanelNode(t,false,undefined,undefined)),{now:Date.now()});
it('defaults independently for absent and unknown values',()=>{
 expect(parseViewSettings()).toEqual({layout:'tree',grouping:'grouped'});
 expect(parseViewSettings({viewLayout:'future',viewGrouping:'tags'})).toEqual({layout:'tree',grouping:'tags'});
 expect(parseViewSettings({viewLayout:'table',viewGrouping:'future'})).toEqual({layout:'table',grouping:'grouped'});
});
it('sorts urgency, filters own states with ancestors and preserves hidden failure counts and paths',()=>{
 const tree=roots();expect(arrangeTree(tree).roots[0]!.id).toBe('ask');
 const working=arrangeTree(tree,{tab:'working'});expect(working.roots.map(n=>n.id)).toEqual(['root']);
 expect(working.roots[0]!.counts.failed).toBe(1);
 const failed=arrangeTree(tree,{tab:'failed'});expect([...failed.dimmed]).toEqual(['child','root']);
 expect(failed.roots[0]!.children[0]!.children[0]!.id).toBe('fail');
 const flat=arrangeTree(tree,{flat:true});expect(flat.roots.map(n=>n.id)).toEqual(['ask','fail','child','root']);expect(flat.paths.get('fail')).toBe('Release › Check screenshots');
});
it('flat arrangement excludes resolved descendants',()=>{
 const nodes=roots();const root=nodes.find(n=>n.id==='root')!;
 root.children.push({...root,id:'done',state:'resolved',children:[]});
 expect(arrangeTree(nodes,{flat:true}).roots.map(n=>n.id)).not.toContain('done');
});

it('flat arrangement retains unresolved descendants of a resolved ancestor',()=>{
 const nodes=roots();nodes.find(n=>n.id==='root')!.state='resolved';
 const ids=arrangeTree(nodes,{flat:true}).roots.map(n=>n.id);
 expect(ids).not.toContain('root');expect(ids).toContain('child');expect(ids).toContain('fail');
});
