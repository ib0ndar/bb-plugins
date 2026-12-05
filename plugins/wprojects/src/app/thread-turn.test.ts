import {expect,it} from 'vitest';
import {eligibleJudgedThreadIds,projectTurns,threadTurn,type JudgedEnding} from '../thread-turn';
import {makeThread,makeState} from './test-utils';

it('reads a result, reviews a requested result, and leaves a later ordinary message unread',()=>{
  const thread=makeThread({id:'root',isUnread:true,lastReadAt:10,latestAttentionAt:20});
  const judged:JudgedEnding={kind:'finished',messageAt:19,attentionAt:20};
  expect(threadTurn(thread,undefined,judged)).toMatchObject({group:'Finished',mark:'finished'});
  const state=makeState({turnOutcomes:{root:{state:'outcome',latestWorkTurn:'run',running:false,hasAnyOutcome:true,outcome:{
    outcomeId:'r',threadId:'root',kind:'result',next:'owner',summary:'Review this result',createdAt:19,
  }}}});
  expect(threadTurn(thread,state,judged)).toMatchObject({group:'Your turn',mark:'needsYou'});
  expect(threadTurn(thread).mark).toBe('unread');
  thread.lastReadAt=21;thread.isUnread=false;
  expect(threadTurn(thread,undefined,judged)).toMatchObject({group:'Finished',mark:null});
  thread.latestAttentionAt=22;thread.isUnread=true;
  expect(threadTurn(thread,undefined,judged).mark).toBe('unread');
  expect(threadTurn(thread,undefined,{...judged,attentionAt:22}).mark).toBe('unread');
});
it('keeps child unread ordinary without a confirmed result and gives requests precedence',()=>{
  const child=makeThread({isUnread:true,status:'idle'});
  expect(threadTurn(child).mark).toBe('unread');
  expect(threadTurn({...child,status:'error'}).mark).toBe('failed');
  expect(threadTurn({...child,status:'active'}).mark).toBe('working');
  expect(threadTurn({...child,status:'error',hasPendingInteraction:true}).mark).toBe('needsYou');
});

it('keeps a stock idle error distinct from unread and lets a new run replace it',()=>{
  const thread=makeThread({status:'idle',isUnread:true,indicator:'unread-error',indicatorLabel:'Execution failed'});
  expect(threadTurn(thread)).toMatchObject({group:'Your turn',mark:'failed',reason:'Failed · Execution failed'});
  expect(threadTurn({...thread,status:'active'})).toMatchObject({mark:'working'});
});

it('puts the known failure beside a higher-priority owner question',()=>{
  const thread=makeThread({id:'root',status:'idle',hasPendingInteraction:true,indicator:'unread-error'});
  const state=makeState({questions:{root:{kind:'user_question',text:'Which design?'}},turnOutcomes:{root:{
    state:'outcome',latestWorkTurn:'run',running:false,hasAnyOutcome:true,outcome:{
      outcomeId:'r',threadId:'root',kind:'failure',summary:'Contrast check failed',createdAt:19,
    },
  }}});
  expect(threadTurn(thread,state)).toMatchObject({mark:'needsYou',reason:'Which design?',details:['Failed · Contrast check failed']});
});

it('keeps a failure after native read when the host still reports a current failure',()=>{
  expect(threadTurn(makeThread({status:'idle',isUnread:false,indicator:'none',hasCurrentFailure:true}))).toMatchObject({mark:'failed'});
});

it('says what action is needed and carries transition details independently of primary state',()=>{
  const thread=makeThread({status:'idle',latestAttentionAt:20});
  const ending:JudgedEnding={kind:'request',messageAt:19,attentionAt:20,summary:'Write access needed for the release checkout'};
  expect(threadTurn(thread,undefined,ending)).toMatchObject({mark:'needsYou',reason:ending.summary});
  expect(threadTurn(thread,undefined,{...ending,kind:'blocked'})).toMatchObject({
    group:'On hold',mark:null,reason:'Blocked · No next step reported',details:[ending.summary],
  });
  expect(threadTurn(thread,undefined,{...ending,kind:'onHold'})).toMatchObject({group:'On hold',reason:'Paused · Write access needed for the release checkout'});
  expect(threadTurn({...thread,status:'active'},undefined,{...ending,kind:'resumed'})).toMatchObject({mark:'working',reason:'Resumed'});
  expect(threadTurn({...thread,status:'active'},undefined,{...ending,kind:'transition',details:['Skipped · A newer turn started']})).toMatchObject({mark:'working',reason:'Working',details:['Skipped · A newer turn started']});
});

it('only suppresses a helper failure as primary attention while the parent is active, independent of member order',()=>{
  const root=makeThread({id:'root',status:'idle',latestAttentionAt:20});
  const helper=makeThread({id:'helper',parentId:'root',status:'error'});
  const endings:Record<string,JudgedEnding>={root:{kind:'onHold',attentionAt:20,messageAt:19}};
  for(const threads of [[helper,root],[root,helper]]) {
    const rows=projectTurns(threads,'coord',undefined,endings,{});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({thread:root,group:'Your turn',members:[root,helper]});
  }
  const active={...root,status:'active'} as const;
  expect(projectTurns([helper,active],'coord',undefined,endings,{})[0]).toMatchObject({
    group:'Continuing without you',details:expect.arrayContaining([expect.objectContaining({thread:helper,fact:expect.objectContaining({mark:'failed'})})]),
  });
});

it('reads transitions for visible roots only, including active and error states',()=>{
  expect(eligibleJudgedThreadIds([
    makeThread({id:'working',parentId:null,status:'active'}),
    makeThread({id:'error',parentId:null,status:'error'}),
    makeThread({id:'idle',parentId:null,status:'idle'}),
    makeThread({id:'child',parentId:'idle'}),
    makeThread({id:'archive',parentId:null,archivedAt:1}),
    makeThread({id:'idle',parentId:null,status:'idle'}),
  ])).toEqual(['error','idle','working']);
});

it('holds a known permission request across an observation gap without promoting unrelated unread',()=>{
  const thread=makeThread({status:'idle',isUnread:true,lastReadAt:10,latestAttentionAt:21});
  const known={messageAt:19,attentionAt:20,lastKnown:true};
  expect(threadTurn(thread,undefined,{...known,kind:'request',summary:'Write access needed'})).toMatchObject({
    mark:'needsYou',reason:'Write access needed',
  });
  expect(threadTurn(thread,undefined,{...known,kind:'finished'})).toMatchObject({mark:'unread'});
});

it('retains skipped details when the idle row would otherwise be omitted',()=>{
  const root=makeThread({id:'root',latestAttentionAt:20,parentId:null});
  const child=makeThread({id:'child',parentId:'root',status:'active'});
  const endings:Record<string,JudgedEnding>={root:{
    kind:'transition',attentionAt:20,messageAt:19,details:['Skipped · The answer changed'],
  }};
  const details=expect.arrayContaining([expect.objectContaining({
    thread:root,fact:expect.objectContaining({details:endings.root!.details}),
  })]);
  expect(projectTurns([root],'root',undefined,endings,{},20)[0]?.details).toEqual(details);
  expect(projectTurns([child,root],'coord',undefined,endings,{},20)[0]?.details).toEqual(details);
});
