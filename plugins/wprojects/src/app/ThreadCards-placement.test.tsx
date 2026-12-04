// @vitest-environment jsdom
import {afterEach,expect,it} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {ThreadCards} from './ThreadCards';
import {makeAdapter,makeWorld,makeThread,withAdapter} from './test-utils';
import {uiStore} from './store';
import type {ThreadPlansResult} from './thread-plans';
afterEach(()=>{cleanup();uiStore.reset();});
it('holds ordinary task order during pointer and keyboard interaction, but surfaces failure immediately',()=>{
 const a=makeThread({id:'a',title:'Alpha'}),b=makeThread({id:'b',title:'Beta'});
 const {adapter}=makeAdapter(makeWorld({threads:[a,b]}));
 const plans:ThreadPlansResult={status:'ready',plans:{},errors:{},requestedThreadIds:[],loadedThreadIds:[],refresh:async()=>{}};
 const content=(threads:typeof a[])=>withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={threads} plans={plans} marks={{}}/>);
 const view=render(content([a,b]));const board=screen.getByTestId('group-finished').parentElement!;
 const order=()=>screen.getAllByTestId('thread-card').map(e=>e.getAttribute('data-thread-id'));
 fireEvent.pointerEnter(board);fireEvent.focus(screen.getByRole('button',{name:'Alpha'}));
 view.rerender(content([b,{...a,title:'Alpha updated'}]));expect(order()).toEqual(['a','b']);expect(screen.getByRole('button',{name:'Alpha updated'})).toBeTruthy();
 fireEvent.pointerLeave(board);expect(order()).toEqual(['a','b']);
 fireEvent.blur(board,{relatedTarget:null});expect(order()).toEqual(['b','a']);
 fireEvent.pointerEnter(board);view.rerender(content([{...a,status:'error'},b]));
 expect(screen.getByTestId('group-failed').querySelector('[data-thread-id="a"]')).toBeTruthy();
 expect(screen.getByTestId('group-finished').querySelector('[data-thread-id="b"]')).toBeTruthy();
});
it('keeps current native Pinned order and membership while holding ordinary task order',()=>{
 const a=makeThread({id:'a',title:'Alpha'}),b=makeThread({id:'b',title:'Beta'}),p=makeThread({id:'p',title:'Pinned first',pinnedAt:20}),q=makeThread({id:'q',title:'Pinned second',pinnedAt:10});
 const {adapter}=makeAdapter(makeWorld({threads:[a,b,p,q]}));
 const plans:ThreadPlansResult={status:'ready',plans:{},errors:{},requestedThreadIds:[],loadedThreadIds:[],refresh:async()=>{}};
 const content=(threads:typeof a[])=>withAdapter(adapter,<ThreadCards coordinatorId="coord" threads={threads} plans={plans} marks={{}}/>);
 const view=render(content([a,b,p,q]));const board=screen.getByTestId('group-finished').parentElement!;
 const order=(group:string)=>Array.from(screen.getByTestId('group-'+group).querySelectorAll('[data-testid="thread-card"]')).map(e=>e.getAttribute('data-thread-id'));
 expect(order('pinned')).toEqual(['p','q']);fireEvent.pointerEnter(board);
 view.rerender(content([b,a,p,{...q,pinnedAt:30,status:'active'}]));
 expect(order('finished')).toEqual(['a','b']);expect(order('pinned')).toEqual(['q','p']);
 expect(screen.getByRole('button',{name:'Pinned second'}).closest('[data-testid="thread-card"]')?.className).toContain('working');
 view.rerender(content([b,a,{...p,pinnedAt:null,status:'error'},q]));
 expect(order('pinned')).toEqual(['q']);expect(order('failed')).toEqual(['p']);expect(order('finished')).toEqual(['a','b']);
 fireEvent.pointerLeave(board);expect(order('finished')).toEqual(['b','a']);
});
