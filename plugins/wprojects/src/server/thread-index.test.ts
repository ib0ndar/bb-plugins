import {describe,expect,it,vi} from 'vitest';
import {ThreadIndex,type IndexedRow,type ThreadIndexHost} from './thread-index';

const row=(id:string,over:Partial<IndexedRow>={}):IndexedRow=>({id,projectId:'p',parentThreadId:null,title:id,status:'idle',environmentId:'env',createdAt:1,updatedAt:1,archivedAt:null,...over} as IndexedRow);
function setup(rows:IndexedRow[],meta:Record<string,Record<string,unknown>>={}){
 const db=new Map(rows.map(r=>[r.id,r]));
 const host={
  list:vi.fn(async(projectId:string,archived?:true)=>[...db.values()].filter(r=>r.projectId===projectId&&(archived?r.archivedAt!=null:true))),
  get:vi.fn(async(id:string)=>db.get(id)??null),
  metadata:vi.fn(async(id:string)=>meta[id]??{}),
  metadataBatch:vi.fn(async(ids:string[])=>Object.fromEntries(ids.filter(id=>meta[id]).map(id=>[id,meta[id]!]))),
 } satisfies ThreadIndexHost;
 return {index:new ThreadIndex(host),host,db,meta};
}

describe('ThreadIndex',()=>{
 it('reads an unknown id once, joins concurrent readers, and remembers absence',async()=>{
  const {index,host}=setup([row('a')]);
  const [x,y]=await Promise.all([index.row('a'),index.row('a')]);
  expect(x).toMatchObject({id:'a'});expect(y).toEqual(x);expect(host.get).toHaveBeenCalledTimes(1);
  expect(await index.row('a')).toEqual(x);expect(await index.row('missing')).toBeNull();expect(await index.row('missing')).toBeNull();
  expect(host.get).toHaveBeenCalledTimes(2);
 });
 it('applies host rows in updatedAt order; a tombstone hides the row and a late older event cannot revive it',async()=>{
  const {index}=setup([]);
  index.apply(row('a',{updatedAt:5,title:'new'}));index.apply(row('a',{updatedAt:4,title:'old'}));
  expect(index.peek('a')?.title).toBe('new');
  index.apply(row('a',{updatedAt:6,deleted:true}));index.apply(row('a',{updatedAt:5}));
  expect(index.peek('a')).toBeUndefined();expect(await index.row('a')).toBeNull();
  index.apply(row('b',{deleted:false}));expect(index.peek('b')).not.toHaveProperty('deleted');
 });
 it('builds a project once with one listing and one metadata batch; a failed build is retried',async()=>{
  const {index,host}=setup([row('c'),row('k',{parentThreadId:'c'}),row('o',{projectId:'q'})],{k:{projectChild:true}});
  host.list.mockRejectedValueOnce(Error('down'));
  await expect(index.project('p')).rejects.toThrow('down');
  await Promise.all([index.project('p'),index.project('p')]);
  expect(host.list).toHaveBeenCalledTimes(2);expect(host.metadataBatch).toHaveBeenCalledTimes(1);expect(host.metadataBatch).toHaveBeenCalledWith(['c','k']);
  expect(await index.metadata('k')).toEqual({projectChild:true});expect(await index.metadata('c')).toEqual({});expect(host.metadata).not.toHaveBeenCalled();
 });
 it('lists unarchived descendants of a root from the index, following reparent events',async()=>{
  const {index,host}=setup([row('c'),row('k',{parentThreadId:'c'}),row('g',{parentThreadId:'k'}),row('z',{parentThreadId:'c',archivedAt:9}),row('x')]);
  expect((await index.children('c')).map(t=>t.id).sort()).toEqual(['g','k']);
  index.apply(row('g',{parentThreadId:'x',updatedAt:2}));
  expect((await index.children('c')).map(t=>t.id)).toEqual(['k']);expect((await index.children('x')).map(t=>t.id)).toEqual(['g']);
  expect(host.list).toHaveBeenCalledTimes(1);
 });
 it('serves the full project graph, archived included, from one warm build kept current by events',async()=>{
  const {index,host}=setup([row('c'),row('k',{parentThreadId:'c'}),row('z',{parentThreadId:'c',archivedAt:9}),row('o',{projectId:'q'})]);
  host.list.mockImplementation(async(projectId:string,archived?:true)=>[row('c'),row('k',{parentThreadId:'c'}),row('z',{parentThreadId:'c',archivedAt:9})].filter(r=>r.projectId===projectId&&(!archived||r.archivedAt!=null)&&(archived||r.archivedAt==null)));
  await index.warm('p');
  expect((await index.graph('p')).map(t=>t.id).sort()).toEqual(['c','k','z']);
  index.apply(row('k',{archivedAt:10,updatedAt:2}));index.apply(row('n',{parentThreadId:'k',updatedAt:2}));index.apply(row('z',{deleted:true,updatedAt:2}));
  expect((await index.graph('p')).map(t=>[t.id,t.archivedAt])).toEqual([['c',null],['k',10],['n',null]]);
  expect(host.list.mock.calls).toEqual([['p'],['p',true]]);
 });
 it('falls back to coordinator metadata when the root row is gone',async()=>{
  const {index}=setup([row('k',{parentThreadId:'gone'}),row('g',{parentThreadId:'k'}),row('s')],{k:{projectChild:true,coordinatorThreadId:'gone'}});
  expect((await index.children('gone','p')).map(t=>t.id).sort()).toEqual(['g','k']);
  expect(await index.children('gone')).toEqual([]);
 });
 it('answers descendant queries within one project and survives cycles',async()=>{
  const {index}=setup([row('c'),row('k',{parentThreadId:'c'}),row('g',{parentThreadId:'k'}),row('far',{parentThreadId:'c',projectId:'q'}),row('l1',{parentThreadId:'l2'}),row('l2',{parentThreadId:'l1'})]);
  expect(await index.isDescendant('g','c')).toBe(true);expect(await index.isDescendant('c','g')).toBe(false);
  expect(await index.isDescendant('far','c')).toBe(false);expect(await index.isDescendant('l1','c')).toBe(false);
 });
 it('a metadata read that started before a plugin write cannot overwrite it; deltas apply in any reply order',async()=>{
  const {index,host}=setup([],{a:{x:1}});
  let release!:(v:Record<string,unknown>)=>void;host.metadata.mockImplementationOnce(()=>new Promise(r=>{release=r;}));
  const stale=index.metadata('a');
  index.writing('a');index.patched('a',{y:2},[],{x:1,y:2});
  release({x:1});expect(await stale).toEqual({x:1,y:2});expect(await index.metadata('a')).toEqual({x:1,y:2});
  index.writing('a');index.writing('a');
  index.patched('a',{z:3},[],{x:1,y:2,z:3});index.patched('a',{},['x'],{y:2});
  expect(await index.metadata('a')).toEqual({y:2,z:3});
 });
 it('a tombstone is replaced only by a strictly newer row; an equal-timestamp event cannot revive it',async()=>{
  const {index}=setup([]);
  index.apply(row('a',{updatedAt:6,deleted:true}));index.apply(row('a',{updatedAt:6}));
  expect(index.peek('a')).toBeUndefined();expect(await index.row('a')).toBeNull();
  index.apply(row('a',{updatedAt:7}));expect(index.peek('a')).toMatchObject({id:'a'});
 });
 it('after an uncertain write a new reader never joins the read that started before it',async()=>{
  const {index,host,meta}=setup([],{a:{resolved:false}});
  let release!:(v:Record<string,unknown>)=>void;host.metadata.mockImplementationOnce(()=>new Promise(r=>{release=r;}));
  const stale=index.metadata('a');
  meta.a={resolved:true};index.forget('a');
  const fresh=index.metadata('a');release({resolved:false});
  await stale;expect(await fresh).toEqual({resolved:true});expect(host.metadata).toHaveBeenCalledTimes(2);
  expect(await index.metadata('a')).toEqual({resolved:true});
 });
 it('captures the authority chain synchronously and reports authority changes of known rows only',()=>{
  const {index}=setup([]),changed:string[]=[];index.changed=id=>changed.push(id);
  for(const r of [row('c'),row('k',{parentThreadId:'c'}),row('h',{parentThreadId:'k'}),row('x',{projectId:'q',parentThreadId:'c'})])index.apply(r);
  expect(index.chain('p',['h','c'])).toEqual([{id:'h',projectId:'p',parentThreadId:'k',archived:false},{id:'k',projectId:'p',parentThreadId:'c',archived:false},{id:'c',projectId:'p',parentThreadId:null,archived:false}]);
  expect(index.chain('p',['x','unknown'])).toEqual([]);
  index.apply(row('k',{parentThreadId:'c',status:'active',updatedAt:2}));expect(changed).toEqual([]);
  index.apply(row('k',{parentThreadId:null,updatedAt:3}));index.apply(row('h',{archivedAt:4,parentThreadId:'k',updatedAt:4}));index.apply(row('c',{deleted:true,updatedAt:5}));
  expect(changed).toEqual(['k','h','c']);
 });
 it('forgets metadata after an uncertain write so the next read asks the host',async()=>{
  const {index,host,meta}=setup([],{a:{x:1}});
  expect(await index.metadata('a')).toEqual({x:1});meta.a={x:2};index.forget('a');
  expect(await index.metadata('a')).toEqual({x:2});expect(host.metadata).toHaveBeenCalledTimes(2);
 });
 it('batch reads only unknown ids and stores omitted ids as empty',async()=>{
  const {index,host}=setup([],{a:{x:1}});
  expect(await index.metadataBatch(['a','b'])).toEqual({a:{x:1},b:{}});
  expect(await index.metadataBatch(['a','b'])).toEqual({a:{x:1},b:{}});
  expect(host.metadataBatch).toHaveBeenCalledTimes(1);
 });
});
