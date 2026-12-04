// @vitest-environment jsdom
import {act,renderHook,cleanup} from '@testing-library/react';
import {afterEach,expect,it} from 'vitest';
import {useInteractionPlacement} from './interaction-placement';
afterEach(cleanup);
const row=(id:string,group='today',status='idle')=>({thread:{id},group,status});
it('updates status immediately while holding known order and date groups during interaction',()=>{
 const a=row('a','yesterday'),b=row('b');
 const view=renderHook(({rows})=>useInteractionPlacement(rows,r=>r.group),{initialProps:{rows:[a,b]}});
 act(()=>view.result.current.handlers.onPointerEnter());
 const active=row('a','today','active');view.rerender({rows:[b,active,row('new')]});
 expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['a','b','new']);
 expect(view.result.current.rows[0]?.status).toBe('active');expect(view.result.current.groupOf(active)).toBe('yesterday');
 act(()=>view.result.current.handlers.onPointerLeave());
 expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['b','a','new']);expect(view.result.current.groupOf(active)).toBe('today');
});
it('holds placement for keyboard focus after the pointer leaves and removes deleted rows',()=>{
 const view=renderHook(({rows})=>useInteractionPlacement(rows,r=>r.group),{initialProps:{rows:[row('a'),row('b')]}});
 act(()=>{view.result.current.handlers.onPointerEnter();view.result.current.handlers.onFocusCapture();});
 act(()=>view.result.current.handlers.onPointerLeave());view.rerender({rows:[row('b'),row('a')]});
 expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['a','b']);
 view.rerender({rows:[row('b')]});expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['b']);
 const container=document.createElement('div');act(()=>view.result.current.handlers.onBlurCapture({currentTarget:container,relatedTarget:null}));
 expect(view.result.current.rows.map(r=>r.thread.id)).toEqual(['b']);
});
