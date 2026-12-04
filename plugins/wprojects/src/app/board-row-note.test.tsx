// @vitest-environment jsdom
import {afterEach,expect,it} from 'vitest';
import {cleanup,render,screen,within} from '@testing-library/react';
import {ThreadCards} from './ThreadCards';
import {makeAdapter,makeWorld,makeThread,withAdapter} from './test-utils';
import type {OutcomeView} from '../types';
afterEach(cleanup);
// stopped-turn-note: the owner sees a delivery note on the Task Board row, under its line, never instead of it.
// Stock bb has no service turns, so only "delivery failed" remains (loss L1).
const route=(over:object={})=>({loop:false,retrying:false,retried:false,failedTwice:false,deliveryFailed:false,...over});
const plans={status:'ready' as const,plans:{},errors:{},requestedThreadIds:[],loadedThreadIds:[],refresh:async()=>{}};
it('shows "delivery failed" on its row under the age line, and clears the note after the next delivery',()=>{
 const at=Date.now()-120000;
 const threads=['failed','plain'].map(id=>makeThread({id,title:'Task '+id,parentId:'coord',latestAttentionAt:at}));
 const {adapter}=makeAdapter(makeWorld({threads}));
 const view=(outcomes:Record<string,OutcomeView>)=>withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={threads} plans={plans} marks={{}} outcomes={outcomes} lastResults={{}}/>);
 const card=(id:string)=>screen.getAllByTestId('thread-card').find(c=>c.dataset.threadId===id)!;
 const {rerender}=render(view({failed:{since:1,taskManaged:true,route:route({deliveryFailed:true})},plain:{since:1,taskManaged:true,route:route()}}));
 expect(within(card('failed')).getByTestId('row-note').textContent).toBe('delivery failed');
 expect(within(card('plain')).queryByTestId('row-note')).toBeNull();
 expect(within(card('failed')).getByText('2m ago')).toBeTruthy();
 rerender(view({failed:{since:2,taskManaged:true,route:route()},plain:{since:1,taskManaged:true,route:route()}}));
 expect(within(card('failed')).queryByTestId('row-note')).toBeNull();
});
