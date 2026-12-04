// @vitest-environment jsdom
// Task Board v1.2 slice 3: the adapter's git read (two keyed batch reads of builtin plugins) and its mapping to GitFacts.
import {createElement} from 'react';
import {act,cleanup,renderHook} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
// Like the host's keyed reader: rows are returned from its cache whether or not the read is enabled, and a re-read can be held open.
const sdk=vi.hoisted(()=>({options:[] as {pluginId:string;method:string;keys:readonly string[];enabled:boolean}[],data:{} as Record<string,Record<string,unknown>|undefined>,
 error:null as unknown,refetched:[] as string[],hold:null as Promise<void>|null}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 experimental_useRpcKeyedQuery:(options:{pluginId:string;method:string;keys:readonly string[];enabled:boolean})=>{sdk.options.push(options);
  const refetchKeys=async(keys:readonly string[])=>{sdk.refetched.push(options.pluginId.replace('bb--','')+':'+keys.join());await sdk.hold;};
  return {data:sdk.data[options.pluginId],error:options.pluginId==='bb--git'?sdk.error:null,refetchKeys};},
}));
import {appAdapter,gitStatus,githubPrStatus,toGitFacts,toProjectThread} from './bb-adapter-app';
import {TasksReadProvider} from './app/tasks-read-policy';
afterEach(()=>{cleanup();sdk.options=[];sdk.data={};sdk.error=null;sdk.refetched=[];sdk.hold=null;});
const tree=(over:{dirty?:boolean;files?:number;ahead?:number;unmerged?:boolean;noBase?:boolean;baseRef?:string|null}={})=>({outcome:'available' as const,workspace:{workingTree:{hasUncommittedChanges:over.dirty??false,fileCount:over.files??0},mergeBase:over.noBase?null:{baseRef:over.baseRef===undefined?'origin/main':over.baseRef,aheadCount:over.ahead??0,hasCommittedUnmergedChanges:over.unmerged??false}}});
const pull=(over:Record<string,unknown>={},checks:{state:string;failedCount?:number}={state:'none'})=>({outcome:'available' as const,pullRequest:{number:7,url:'https://example.invalid/pull/7',state:'open' as const,checks,...over}});

describe('toGitFacts',()=>{
 it('maps an available working tree and merge base',()=>{
  expect(toGitFacts(tree({dirty:true,files:3,ahead:2,unmerged:true}),{outcome:'absent'})).toEqual({known:true,branch:{uncommitted:true,files:3,ahead:2,unmerged:true}});
 });
 // The host reports zero commits ahead when it has no merge base branch or cannot resolve the base ref: no evidence of anything landed.
 it('a working tree the host could not compare with a base is unknown, and still claims an available pull request',()=>{
  expect(toGitFacts(tree({noBase:true}),undefined)).toEqual({known:false});
  expect(toGitFacts(tree({baseRef:null,dirty:true,files:2}),{outcome:'absent'})).toEqual({known:false});
  expect(toGitFacts(tree({baseRef:null}),pull())).toMatchObject({known:false,pr:{number:7}});
 });
 it('a non-git environment is known with nothing to land',()=>{
  expect(toGitFacts({outcome:'not_applicable'},{outcome:'absent'})).toEqual({known:true});
 });
 it('a missing, unavailable or failed branch row is unknown',()=>{
  for(const git of [undefined,{outcome:'unavailable' as const},{outcome:'failed' as const}])expect(toGitFacts(git,{outcome:'absent'})).toEqual({known:false});
 });
 it('claims a pull request only from an available row, and maps checks, failures and conflicts',()=>{
  expect(toGitFacts(tree(),{outcome:'unavailable',message:'no token'}).pr).toBeUndefined();
  expect(toGitFacts(tree(),{outcome:'absent'}).pr).toBeUndefined();
  expect(toGitFacts(tree(),pull({},{state:'failing',failedCount:2})).pr).toEqual({number:7,url:'https://example.invalid/pull/7',state:'open',checks:'failing',failed:2,conflicts:false});
  expect(toGitFacts(tree(),pull({state:'merged'},{state:'passing'})).pr).toMatchObject({state:'merged',checks:'passing',failed:0});
  expect(toGitFacts(tree(),pull({mergeability:{state:'conflicts'}},{state:'pending'})).pr).toMatchObject({checks:'pending',conflicts:true});
  // An unrecognised checks state is no claim about CI.
  expect(toGitFacts(tree(),pull({},{state:'success'})).pr!.checks).toBe('none');
  // A PR row never makes an unknown branch state known.
  expect(toGitFacts({outcome:'failed'},pull()).known).toBe(false);
 });
});

describe('host thread environment',()=>{
 // The host list carries `environment: null` for a thread without one; the Board reads that as nothing to land, not as unknown.
 it('maps a thread without an environment to a null id, and one with an environment to its id',()=>{
  const row=(environment:unknown)=>toProjectThread({id:'t',displayTitle:'T',status:'idle',runtimeStatus:'idle',parentThreadId:null,archivedAt:null,pinnedAt:null,updatedAt:1,activity:{backgroundCommands:0,backgroundAgents:0},environment} as unknown as Parameters<typeof toProjectThread>[0]);
  expect(row(null).environmentId).toBeNull();
  expect(row({id:'env_a',branchName:'bb/x'}).environmentId).toBe('env_a');
 });
});

describe('read contracts',()=>{
 // The host shares one keyed reader per plugin method; whichever consumer mounts first supplies its tags.
 it('declare the owning plugins\' own per-key invalidation tags',()=>{
  expect(gitStatus.status.keyTags!('env_a',{outcome:'failed'})).toEqual(['status:env_a']);
  expect(githubPrStatus.pullRequests.keyTags!('env_a',{outcome:'absent'})).toEqual(['environment:env_a']);
 });
 it('a row outside the documented shape is unknown and claims no pull request',()=>{
  expect(toGitFacts({outcome:'available',workspace:{}},{outcome:'available',pullRequest:{number:7}})).toEqual({known:false});
  expect(toGitFacts('nonsense',null)).toEqual({known:false});
 });
});

describe('useGitFacts',()=>{
 const state={active:true};
 const policy=({children}:{children:React.ReactNode})=>createElement(TasksReadProvider,{active:state.active,threadId:'coord',projectId:'proj',children});
 const read=(ids:readonly string[],active=true)=>{state.active=active;return renderHook(({ids})=>appAdapter.useGitFacts(ids),{wrapper:policy,initialProps:{ids}});};
 const settled=()=>act(async()=>{});
 const held=()=>{let release!:()=>void;sdk.hold=new Promise<void>(done=>{release=done;});return async()=>{release();await settled();};};
 const AHEAD={known:true,branch:{uncommitted:false,files:0,ahead:1,unmerged:true}};
 it('reads both builtin plugins with sorted, de-duplicated keys and maps each key',async()=>{
  sdk.data={'bb--git':{env_a:tree({dirty:true,files:1}),env_b:{outcome:'not_applicable'}},'bb--github-pr-status':{env_a:pull()}};
  const view=read(['env_b','env_a','env_b']);
  expect(sdk.options.slice(0,2).map(o=>[o.pluginId,o.method])).toEqual([['bb--git','status'],['bb--github-pr-status','pullRequests']]);
  expect(sdk.options.every(o=>o.enabled&&o.keys.join()==='env_a,env_b')).toBe(true);
  await settled();
  expect(view.result.current.env_a).toMatchObject({known:true,branch:{uncommitted:true,files:1},pr:{number:7}});
  expect(view.result.current.env_b).toEqual({known:true});
 });
 it('is disabled while the Board read policy is inactive, and with no keys: nothing is read and held rows are not known',async()=>{
  sdk.data={'bb--git':{env_a:tree()}};
  const parked=read(['env_a'],false);
  await settled();
  expect(sdk.options.every(o=>!o.enabled)).toBe(true);expect(sdk.refetched).toEqual([]);expect(parked.result.current.env_a!.known).toBe(false);
  sdk.options=[];
  const empty=read([]);
  await settled();
  expect(sdk.options.every(o=>!o.enabled&&o.keys.length===0)).toBe(true);expect(sdk.refetched).toEqual([]);expect(empty.result.current).toEqual({});
 });
 // The owning plugins invalidate only watched environments and the host keeps a row after its last reader has gone.
 it('re-reads both batches on every admission; until that settles a held row draws its icon but is not known',async()=>{
  sdk.data={'bb--git':{env_a:tree({ahead:1,unmerged:true})},'bb--github-pr-status':{env_a:{outcome:'absent'}}};
  let release=held();
  const view=read(['env_a']);
  expect(sdk.refetched).toEqual(['git:env_a','github-pr-status:env_a']);
  expect(view.result.current.env_a).toEqual({...AHEAD,known:false});
  await release();expect(view.result.current.env_a).toEqual(AHEAD);
  state.active=false;view.rerender({ids:['env_a']});
  expect(view.result.current.env_a!.known).toBe(false);expect(sdk.refetched).toHaveLength(2);
  release=held();
  state.active=true;view.rerender({ids:['env_a']});
  expect(sdk.refetched).toHaveLength(4);expect(view.result.current.env_a!.known).toBe(false);
  await release();expect(view.result.current.env_a!.known).toBe(true);
  view.rerender({ids:['env_a']});expect(sdk.refetched).toHaveLength(4);
 });
 it('re-reads only a key that enters the admitted set, including one that left and came back, and keeps the others known',async()=>{
  sdk.data={'bb--git':{env_a:tree(),env_b:tree({ahead:1,unmerged:true})},'bb--github-pr-status':{}};
  const view=read(['env_a']);
  await settled();expect(view.result.current.env_a!.known).toBe(true);
  let release=held();sdk.refetched=[];
  view.rerender({ids:['env_a','env_b']});
  expect(sdk.refetched).toEqual(['git:env_b','github-pr-status:env_b']);
  expect(view.result.current.env_a!.known).toBe(true);expect(view.result.current.env_b).toEqual({...AHEAD,known:false});
  await release();expect(view.result.current.env_b).toEqual(AHEAD);
  // env_b's root is resolved, then reopened: its held row may have gone stale meanwhile.
  view.rerender({ids:['env_a']});await settled();
  release=held();sdk.refetched=[];
  view.rerender({ids:['env_a','env_b']});
  expect(sdk.refetched).toEqual(['git:env_b','github-pr-status:env_b']);expect(view.result.current.env_b!.known).toBe(false);
  await release();expect(view.result.current.env_b!.known).toBe(true);
 });
 it('ignores a late answer to a re-read asked before the key left and came back',async()=>{
  sdk.data={'bb--git':{env_a:tree(),env_b:tree()},'bb--github-pr-status':{}};
  const first=held();
  const view=read(['env_a','env_b']);
  view.rerender({ids:['env_a']});
  const second=held();
  view.rerender({ids:['env_a','env_b']});
  await first();
  expect(view.result.current.env_a!.known).toBe(true);expect(view.result.current.env_b!.known).toBe(false);
  await second();expect(view.result.current.env_b!.known).toBe(true);
 });
 it('keeps the branch state unknown while the branch read is in error',async()=>{
  sdk.data={'bb--git':{env_a:tree()},'bb--github-pr-status':{}};sdk.error=new Error('offline');
  const view=read(['env_a']);
  await settled();
  expect(view.result.current.env_a).toEqual({known:false,branch:{uncommitted:false,files:0,ahead:0,unmerged:false}});
 });
 it('a failed or unavailable row, or a key the read has not answered, is unknown',async()=>{
  sdk.data={'bb--git':{env_a:{outcome:'failed'},env_b:{outcome:'unavailable'}},'bb--github-pr-status':{env_a:pull(),env_b:pull()}};
  const view=read(['env_a','env_b','env_c']);
  await settled();
  expect(view.result.current).toEqual({env_a:{known:false,pr:expect.anything()},env_b:{known:false,pr:expect.anything()},env_c:{known:false}});
 });
 it('caps the read at 200 environments; the rest have no entry',()=>{
  const ids=Array.from({length:201},(_,i)=>`env_${String(i).padStart(3,'0')}`);
  const view=read(ids);
  expect(sdk.options.every(o=>o.keys.length===200&&o.keys.at(-1)==='env_199')).toBe(true);
  expect(Object.keys(view.result.current)).toHaveLength(200);expect(view.result.current.env_200).toBeUndefined();
 });
});
