import {expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrainStore} from './brain';
import type {ServerAdapter} from '../types';
it('serializes the enabled registry across different project locks',async()=>{
 const root=await mkdtemp(join(tmpdir(),'brain-registry-'));const kv=new Map<string,unknown>();
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>{release=r;}),first=new Promise<void>(r=>{entered=r;});
 const kvSet=vi.fn(async(k:string,v:unknown)=>{if(kvSet.mock.calls.length===1){entered();await gate;}kv.set(k,structuredClone(v));});
 const brain=new BrainStore(root,{kvGet:async(k:string)=>kv.get(k),kvSet,publishStateChanged:()=>{}} as unknown as ServerAdapter);
 try{
  await brain.init();const defaults={providerId:'codex',model:'m',effort:'low'};
  const a=brain.enable('proj_a',defaults);await first;const b=brain.enable('proj_b',defaults);
  // Both project files may be prepared, but the singleton registry cannot overlap.
  await new Promise(r=>setTimeout(r,30));expect(kvSet).toHaveBeenCalledTimes(1);
  release();await Promise.all([a,b]);expect(kv.get('enabled-projects')).toEqual(['proj_a','proj_b']);
 }finally{release();brain.dispose();await rm(root,{recursive:true,force:true});}
});
