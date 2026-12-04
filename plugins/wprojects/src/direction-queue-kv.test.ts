import {it,expect,vi} from 'vitest';
import {comparePluginKv,DIRECTION_QUEUE_MUTABLE_PREFIXES} from '../e2e/upgrade-observations';
import {CompletionEvents} from './server/completion-events';
const rows=[{key:'stable:x',value:'{"schema":1}',updated_at:1}];
it('compares immutable bytes, permits additions, refuses removals and queue writes before use',()=>{
 expect(()=>comparePluginKv(rows,rows,[])).not.toThrow();
 expect(()=>comparePluginKv(rows,[...rows,{key:'new:x',value:'1',updated_at:2}],[])).not.toThrow();
 expect(()=>comparePluginKv(rows,[{...rows[0]!,value:'{}'}],[])).toThrow('stable:x');
 expect(()=>comparePluginKv(rows,[],[])).toThrow('stable:x');
 expect(()=>comparePluginKv(rows,[...rows,{key:'dq:p:q',value:'{}',updated_at:2}],[])).toThrow('dq:p:q');
 expect(()=>comparePluginKv(rows,[{...rows[0]!,value:'{}'}],[{prefix:'stable:',reason:'observed normal mutation',readable:()=>true}])).not.toThrow();
 expect(()=>comparePluginKv(rows,[{...rows[0]!,value:'{}'}],[{prefix:'stable:',reason:'observed normal mutation',readable:()=>false}])).toThrow('stable:x');
});

it('accepts measured native cursor progress that the unchanged ab2cf2e7 reader can consume',async()=>{
 const before={seq:33,since:1794058181709,items:[],epoch:0};
 const after={...before,seq:48};
 const row=(value:unknown)=>({key:'route-event:thr_native',value:JSON.stringify(value),updated_at:1});
 expect(()=>comparePluginKv([row(before)],[{...row(after),updated_at:2}])).not.toThrow();
 // CompletionEvents and its private cursorSchema are byte-identical to the baseline.
 for(const cursor of [before,after,{...after,expectedClear:{epoch:1,afterSeq:48}}]){
  const events=vi.fn().mockResolvedValue([]),diagnostic=vi.fn();
  const reader=new CompletionEvents({get:async()=>cursor,set:async()=>{},latest:async()=>48,events,running:async()=>false,consumed:async()=>false,diagnostic},{deliver:async()=>'accepted'});
  await reader.activate([{id:'thr_native',projectId:'proj_native',providerId:'claude-code'}]);
  expect(diagnostic).not.toHaveBeenCalled();
  expect(events).toHaveBeenCalledWith('thr_native',cursor.seq,expect.any(Array),100);
 }
});

it('rejects unreadable or removed cursors and keeps non-cursor rows immutable',()=>{
 expect(DIRECTION_QUEUE_MUTABLE_PREFIXES.map(rule=>rule.prefix)).toEqual(['route-event:','route-outcome-observed:host/','route-outcome-observed:activity/']);
 const before={key:'route-event:thr_native',value:JSON.stringify({seq:33,since:1,items:[],epoch:0}),updated_at:1};
 for(const value of [{seq:'48',since:1,items:[],epoch:0},{seq:48,since:1,items:[42],epoch:0},{seq:48,since:1,items:[],epoch:0,expectedClear:{epoch:1}}])
  expect(()=>comparePluginKv([before],[{...before,value:JSON.stringify(value)}])).toThrow('Previous reader cannot read');
 expect(()=>comparePluginKv([before],[])).toThrow('Removed KV row');
 for(const key of ['memory-redirect:proj_native','board:proj_native','route-retry:thr_native'])
  expect(()=>comparePluginKv([{...before,key}],[{...before,key,value:'null'}])).toThrow('Changed immutable KV row');
});

it.each([
 {seq:32}, {seq:33}, {seq:48,epoch:1}, {seq:48,since:2},
 {seq:48,items:['replayed']}, {seq:48,expectedClear:{epoch:1,afterSeq:48}}, {seq:48,extra:'changed'},
])('rejects native cursor changes beyond measured seq progress: %j',patch=>{
 const cursor={seq:33,since:1,items:[],epoch:0};
 const before={key:'route-event:thr_native',value:JSON.stringify(cursor),updated_at:1};
 expect(()=>comparePluginKv([before],[{...before,value:JSON.stringify({...cursor,...patch}),updated_at:2}])).toThrow('Unmeasured mutable KV change');
});

it('rejects removal of a cursor field even when seq increases',()=>{
 const cursor={seq:33,since:1,items:[],epoch:0,expectedClear:{epoch:0,afterSeq:33}};
 const before={key:'route-event:thr_native',value:JSON.stringify(cursor),updated_at:1};
 const {expectedClear:_,...after}=cursor;
 expect(()=>comparePluginKv([before],[{...before,value:JSON.stringify({...after,seq:48}),updated_at:2}])).toThrow('Unmeasured mutable KV change');
});

const hostBefore={seq:10,requests:{r:{kind:'owner',seq:1}},turns:[{id:'t',kind:'owner',seq:1,running:true,requestId:'r'}],ownerEpisode:{requestId:'r',seq:1,turnId:'t',closed:false},active:{id:'t',kind:'owner',seq:1,running:true,requestId:'r'},latest:{id:'t',kind:'owner',seq:1,running:true,requestId:'r'},latestWork:{id:'t',kind:'owner',seq:1,running:true,requestId:'r'}};
const settled={...hostBefore.turns[0],running:false,endedAt:20};
const retry={id:'retry',kind:'internal',seq:12,running:true,requestId:'retry-r'};
const hostAfter={seq:15,requests:{...hostBefore.requests,'retry-r':{kind:'internal',seq:12}},turns:[settled,retry],ownerEpisode:{...hostBefore.ownerEpisode,closed:true},active:retry,latest:retry,latestWork:settled};
function compareObserved(kind:string,before:unknown,after:unknown){
 const row=(value:unknown,at:number)=>({key:`route-outcome-observed:${kind}/thr_live`,value:JSON.stringify(value),updated_at:at});
 return ()=>comparePluginKv([row(before,1)],[row(after,2)]);
}
it('D123 accepts only monotonic outcome progress with preserved requests and settled/appended turns',()=>{
 expect(compareObserved('host',hostBefore,hostAfter)).not.toThrow();
 expect(compareObserved('activity',{updatedAt:10,status:'active'},{updatedAt:20,status:'active'})).not.toThrow();
});
it.each([
 {...hostAfter,seq:9}, {...hostAfter,seq:10}, {...hostAfter,requests:{}},
 {...hostAfter,requests:{...hostAfter.requests,r:{kind:'internal',seq:1}}},
 {...hostAfter,turns:[retry]}, {...hostAfter,turns:[retry,settled]},
 {...hostAfter,turns:[{...settled,kind:'internal'},retry]},
 {...hostAfter,turns:[{...settled,running:true},retry]},
 {...hostAfter,latestWork:{...settled,endedAt:999}},
 {...hostAfter,ownerEpisode:{...hostAfter.ownerEpisode,requestId:'foreign'}},
 {...hostAfter,extra:'unexpected'},
])('D123 rejects outcome rollback or unrelated edits %#',after=>{
 expect(compareObserved('host',hostBefore,after)).toThrow();
});
it('D123 cannot rewrite a settled turn or reopen its owner episode',()=>{
 expect(compareObserved('host',hostAfter,{...hostAfter,seq:16,turns:[{...settled,endedAt:21},retry]})).toThrow();
 expect(compareObserved('host',hostAfter,{...hostAfter,seq:16,ownerEpisode:{...hostAfter.ownerEpisode,closed:false}})).toThrow();
});
it.each([{updatedAt:10,status:'active'},{updatedAt:9,status:'active'},{updatedAt:20,status:'idle'},{updatedAt:20,status:'active',extra:true}])('D123 rejects activity rollback or other field changes: %j',after=>{
 expect(compareObserved('activity',{updatedAt:10,status:'active'},after)).toThrow();
});
