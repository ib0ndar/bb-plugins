// P13 "brain and rules arrive once": the pointer counts attached copies as read, and a burst of brain file events
// coalesces into at most two refreshes.
import {expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore,brainPointer} from './brain';
import type {ServerAdapter} from '../types';
const watchState=vi.hoisted(()=>({listeners:[] as Array<()=>void>}));
vi.mock('node:fs',async original=>({...await original<typeof import('node:fs')>(),watch:(_path:string,listener:()=>void)=>{watchState.listeners.push(listener);return Object.assign(new EventEmitter(),{close:vi.fn(),unref:()=>{}});}}));

it('pointer counts the attached rules and board snapshot as read, keeping the file read for threads without them',()=>{
  const text=brainPointer('/lab/projects/proj_test');
  for(const fragment of['Attached copies count as read','wprojects.rules.v1 = instructions.md','snapshot index = MEMORY.md','read only what a copy omits, or the file if none.','Read at the start of every thread, in this order:'])expect(text).toContain(fragment);
  expect(text.indexOf('goal.md')).toBeLessThan(text.indexOf('instructions.md'));
  expect(text.indexOf('instructions.md')).toBeLessThan(text.indexOf('memory/MEMORY.md'));
});

it('a burst of brain file events and concurrent callers costs at most two refresh reads',async()=>{
  const root=await mkdtemp(join(tmpdir(),'brain-once-')),kv=new Map();
  const b=new BrainStore(root,{kvGet:async(k:string)=>kv.get(k),kvSet:async(k:string,v:unknown)=>{kv.set(k,v);},publishStateChanged:()=>{}} as unknown as ServerAdapter);
  try{
    await b.init();await b.enable('proj_test',{providerId:'codex',model:'m',effort:'low'});
    const listener=watchState.listeners.at(-1)!;expect(listener).toBeDefined();
    const read=vi.spyOn(b,'read');
    // Events before the first refresh starts join it; events while it runs join one follow-up.
    for(let i=0;i<20;i++)listener();
    const first=b.refresh('proj_test');
    await vi.waitFor(()=>expect(read).toHaveBeenCalledTimes(1));
    for(let i=0;i<20;i++)listener();
    await Promise.all([first,...Array.from({length:5},()=>b.refresh('proj_test'))]);
    expect(read).toHaveBeenCalledTimes(2);
    // A refresh requested after the burst settled still reads afresh.
    await b.refresh('proj_test');expect(read).toHaveBeenCalledTimes(3);
  }finally{b.dispose();await rm(root,{recursive:true,force:true});}
});

it('a change made while a refresh is reading is picked up by the follow-up, not lost to the running read',async()=>{
  const root=await mkdtemp(join(tmpdir(),'brain-once-')),kv=new Map();
  const b=new BrainStore(root,{kvGet:async(k:string)=>kv.get(k),kvSet:async(k:string,v:unknown)=>{kv.set(k,v);},publishStateChanged:()=>{}} as unknown as ServerAdapter);
  try{
    await b.init();await b.enable('proj_test',{providerId:'codex',model:'m',effort:'low'});
    const listener=watchState.listeners.at(-1)!,file=join(b.path('proj_test'),'project.json');
    const original=b.read.bind(b);let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
    const read=vi.spyOn(b,'read').mockImplementationOnce(async(...args)=>{const value=await original(...args);await gate;return value;});
    const running=b.refresh('proj_test');
    await vi.waitFor(()=>expect(read).toHaveBeenCalledTimes(1));
    const config=JSON.parse(await readFile(file,'utf8'));expect(config.paused).toBe(false);
    config.paused=true;await writeFile(file,JSON.stringify(config));
    listener();const followUp=b.refresh('proj_test');
    release();await Promise.all([running,followUp]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(b.cachedConfig('proj_test')?.paused).toBe(true);
  }finally{b.dispose();await rm(root,{recursive:true,force:true});}
});
