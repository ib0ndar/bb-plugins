import { expect, it } from 'vitest';
import { rowIndicator, projectIndicator, subtreeIndicator } from './thread-signal';
import type { ProjectThread } from '../types';
const thread=(over:Partial<ProjectThread>={}):ProjectThread=>({id:'t',parentId:null,status:'idle',hasPendingInteraction:false,isUnread:false,...over} as ProjectThread);
it.each([
 [{},null], [{indicator:"waiting-for-input",status:"active"},"needsYou"], [{hasPendingInteraction:true},'needsYou'], [{status:'active'},'working'],
 [{indicator:'unread-error',isUnread:true},'failed'], [{queuedWork:'waiting'},'waiting'],
 [{isUnread:true},null], [{hasPendingInteraction:true,status:'error'},'needsYou'],
] as const)('native facts %j give %s',(facts,state)=>expect(rowIndicator(thread(facts as Partial<ProjectThread>))).toBe(state));
it('resolution and archive suppress marks',()=>{expect(rowIndicator(thread({hasPendingInteraction:true}),undefined,true)).toBeNull();expect(rowIndicator(thread({archivedAt:1,status:'active'}))).toBeNull();});
it('highest state wins independently of input order',()=>{expect(projectIndicator([thread({status:'active'}),thread({indicator:'unread-error',isUnread:true}),thread({hasPendingInteraction:true})])).toBe('needsYou');});
it('scheduled sends wait and execution takes precedence',()=>{const outcome={route:{sendAt:Date.now()+60_000}} as never;expect(rowIndicator(thread(),outcome)).toBe('waiting');expect(rowIndicator(thread({status:'active'}),outcome)).toBe('working');});

it('suppresses persistent question indicators for closed rows',()=>{const q=thread({indicator:'waiting-for-input'});expect(rowIndicator(q,undefined,true)).toBeNull();expect(rowIndicator({...q,archivedAt:1})).toBeNull();});

it.each([
 ['a working descendant lifts an idle root',{},[{status:'active'}],'working'],
 ['a descendant waiting for the owner beats a working root',{status:'active'},[{hasPendingInteraction:true}],'needsYou'],
 ['the root failure stays above descendant work',{indicator:'unread-error',isUnread:true},[{status:'active'}],'failed'],
 ['descendant failure, unread and queued sends stay their own',{},[{indicator:'unread-error',isUnread:true},{queuedWork:'waiting'},{isUnread:true}],null],
 ['an archived descendant contributes nothing',{},[{status:'active',archivedAt:1}],null],
 ['a resolved idle root still shows live descendant work',{},[{status:'active'}],'working'],
] as const)('subtree: %s',(_name,root,descendants,state)=>expect(subtreeIndicator(thread(root as Partial<ProjectThread>),descendants.map(d=>thread(d as Partial<ProjectThread>)),_name.startsWith('a resolved'))).toBe(state));
