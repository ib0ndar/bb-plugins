// @vitest-environment jsdom
import {afterEach,expect,it} from 'vitest';
import {cleanup,render,screen} from '@testing-library/react';
import {ThreadCards} from './ThreadCards';
import {makeAdapter,makeWorld,makeThread,withAdapter} from './test-utils';
afterEach(cleanup);
it('moves a read row from Unread to Idle (Finished section) even when native activity timestamps are unchanged',()=>{
 const thread=makeThread({id:'unread',title:'Long task',isUnread:true,latestAttentionAt:Date.now()-120000});
 const {adapter}=makeAdapter(makeWorld({threads:[thread]}));
 const content=()=>withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={[thread]} plans={{status:'ready',plans:{},errors:{},requestedThreadIds:[],loadedThreadIds:[],refresh:async()=>{}}} marks={{}} outcomes={{unread:{since:0,role:'builder'}}} lastResults={{unread:'Result hidden'}}/>);
 const view=render(content());
 expect(screen.getByTestId('group-unread')).toBeTruthy();
 expect(screen.queryByText('builder')).toBeNull();expect(screen.queryByText('Result hidden')).toBeNull();
 expect(screen.getByRole('button',{name:'Long task'}).title).toBe('Long task');
 expect(screen.getByText('2m ago')).toBeTruthy();
 thread.isUnread=false;view.rerender(content());expect(screen.queryByTestId('group-unread')).toBeNull();expect(screen.getByTestId('group-finished')).toBeTruthy();
});

it('uses the canonical Unread total independently of the rendered row window',async()=>{
 const {groupTotals}=await import('./group-totals');
 expect(groupTotals({needsYou:0,failed:0,working:1,ready:2,waiting:0,resolved:20,unread:8})).toMatchObject({unread:8,idle:2});
});
it('keeps a single failure visible when compressing a hundred steps into ten segments',async()=>{
 const {progressSegments}=await import('./thread-row-model');
 const rows=Array.from({length:100},(_,i)=>({id:String(i),threadId:'t',helper:false,text:'Step '+i,status:i===99?'failed' as const:'completed' as const,interactionIds:[]}));
 expect(progressSegments(rows)).toHaveLength(10);
 expect(progressSegments(rows).some(s=>s.status==='failed')).toBe(true);
});

it('managed message cards use canonical Unread as their light view',async()=>{
 const {boardCardView}=await import('./card-state');
 expect(boardCardView('coord','u',[makeThread({id:'u',isUnread:true})],{plans:{},errors:{}},{})).toEqual({dot:'unread',wordKey:'rows.unread'});
});
it('does not compress ten or fewer segments and preserves activity and input in larger plans',async()=>{
 const {progressSegments,rowProgress}=await import('./thread-row-model');
 const rows=(statuses:import('./thread-row-model').RowStep['status'][])=>statuses.map((status,i)=>({id:String(i),threadId:'t',helper:false,text:String(i),status,interactionIds:[]}));
 const small=rows(['completed','failed','in_progress','needs_input','pending']);expect(progressSegments(small)).toEqual(small);
 for(const attention of ['failed','in_progress','needs_input'] as const){
  const sorted=rowProgress(rows([...Array(99).fill('completed'),attention])).segments;
  expect(progressSegments(sorted).map(s=>s.status)).toEqual([...Array(9).fill('completed'),attention]);
 }
});
