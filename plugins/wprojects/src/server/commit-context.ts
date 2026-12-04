import {AsyncLocalStorage} from 'node:async_hooks';

/** A commit is a scheduler-keyed job (claim, plain run or finalizer). Inside it
 * only KV records, brain/local files, in-memory registries and the authority
 * fence may be used. Host reads belong to preparation before the commit, host
 * writes to the unkeyed effect after it. `held` is false once the job settled,
 * so detached work that merely inherited the context is not a violation. */
interface Commit {label:string;keys:readonly string[];held:()=>boolean;}
const commits=new AsyncLocalStorage<Commit>();

/** Commits not yet split into prepare → commit → effect (R2 inventory). Their
 * host calls are counted, not refused. This list may only shrink; the source
 * test pins it. Every other label refuses host I/O with `HostIoInCommit`. */
export const HOST_IO_DEBT:ReadonlySet<string>=new Set([
 'catalog-write',
 'direction-queue',
 'mutation',
 'profile-write',
 'rotation',
 'rotation-legacy',
 'thread-input',
 'thread-mutation',
 'wprojects_decide',
 'wprojects_pause',
 'wprojects_queue',
 'wprojects_remember',
 'wprojects_restart',
 'wprojects_resume',
 'wprojects_wake',
]);
const debt=new Map<string,number>();
/** Debt host calls per commit label since load (diagnostics and H0). */
export function hostIoDebt():Record<string,number>{return Object.fromEntries(debt);}

export class HostIoInCommit extends Error {
 override readonly name='HostIoInCommit';
 constructor(readonly port:string,readonly label:string,readonly keys:readonly string[]){
  super(`Host call ${port} inside commit ${label} (${keys.join(',')}): read before the commit, write after it`);
 }
}
export function runCommit<T>(label:string,keys:readonly string[],held:()=>boolean,run:()=>T):T{return commits.run({label,keys,held},run);}
/** The active commit, if its keys are still held. */
export function activeCommit():Commit|undefined{const commit=commits.getStore();return commit?.held()?commit:undefined;}
const family=(label:string)=>label.replace(/:final$/,'');
/** Strict (tests, H0): an unlisted label throws. Production logs the first
 * violation of each label with its stack and proceeds: a missed migration is
 * counted debt, never an outage. The ratchet, source and H0 tests keep the
 * rule enforced. */
let strict=!!process.env.VITEST;
/** Sets the mode and returns the previous one (tests). */
export function hostIoStrict(value:boolean):boolean{const was=strict;strict=value;return was;}
const reported=new Set<string>();
/** Every host port boundary calls this before issuing host I/O. Returns the
 * label of the commit the call was counted against, if any. */
export function assertHostIo(port:string,report?:(error:HostIoInCommit)=>void):string|undefined{
 const commit=activeCommit();if(!commit)return;
 const label=family(commit.label);
 if(!HOST_IO_DEBT.has(label)){
  const error=new HostIoInCommit(port,commit.label,commit.keys);
  if(strict)throw error;
  if(!reported.has(label)){reported.add(label);try{report?.(error);}catch{/* Diagnostics cannot fail the call. */}}
  debt.set('unlisted:'+label,(debt.get('unlisted:'+label)??0)+1);return label;
 }
 debt.set(label,(debt.get(label)??0)+1);return label;
}

/** Wraps a host API object so every call through it passes the gate. `allow`
 * names top-level namespaces that are local I/O (files, KV). Identity is stable. */
export function gateHost<T extends object>(root:T,allow:readonly string[]=[],prefix='',report?:(error:HostIoInCommit)=>void):T{
 const cache=new WeakMap<object,object>();
 const wrap=<O extends object>(target:O,path:string):O=>{
  const known=cache.get(target);if(known)return known as O;
  const proxy=new Proxy(target,{get(t,key,receiver){
   const value=Reflect.get(t,key,receiver);
   if(typeof key!=='string'||path===prefix&&allow.includes(key))return value;
   const name=path?path+'.'+key:key;
   if(typeof value==='function')return function(this:unknown,...args:unknown[]){assertHostIo(name,report);return Reflect.apply(value,t,args);};
   return value&&typeof value==='object'?wrap(value,name):value;
  }});
  cache.set(target,proxy);return proxy;
 };
 return wrap(root,prefix);
}

/** The server adapter's host boundary (one stable proxy per host object, so
 * identity-keyed adapter state agrees across entry points): SDK namespaces (brain/local `files`
 * excepted) and the experimental thread API. `storage.kv`, events and logs pass. */
const boundaries=new WeakMap<object,object>(),raw=new WeakSet<object>();
export function hostBoundary<T extends object>(bb:T):T{
 if(raw.has(bb))return bb;
 const known=boundaries.get(bb);if(known)return known as T;
 const gated=new WeakMap<object,object>();
 const log=(bb as {log?:{error?:(message:string)=>void}}).log;
 const report=(error:HostIoInCommit)=>log?.error?.(`wprojects-host-io-in-commit label=${error.label} port=${error.port} keys=${error.keys.join(',')}\n${error.stack??''}`);
 const proxy=new Proxy(bb,{get(target,key,receiver){
  const value=Reflect.get(target,key,receiver);
  if(key!=='sdk'||!value||typeof value!=='object')return value;
  if(!gated.has(value))gated.set(value,gateHost(value,['files'],key,report));
  return gated.get(value);
 }});
 boundaries.set(bb,proxy);raw.add(proxy);return proxy;
}
