// coordinator-rhythm task 2.1: project.json keeps the raw `rhythm` block; only `readRhythm` judges it.
import {expect,it} from 'vitest';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore} from './brain';
import {readRhythm} from './rhythm';
import type {ServerAdapter} from '../types';

async function store(){
  const root=await mkdtemp(join(tmpdir(),'brain-rhythm-')),kv=new Map();
  const b=new BrainStore(root,{kvGet:async(k:string)=>kv.get(k),kvSet:async(k:string,v:unknown)=>{kv.set(k,v);},publishStateChanged:()=>{}} as unknown as ServerAdapter);
  await b.init();await b.enable('proj_test',{providerId:'codex',model:'m',effort:'low'});
  const file=join(b.path('proj_test'),'project.json');
  const write=async(rhythm:unknown)=>{const c=JSON.parse(await readFile(file,'utf8'));if(rhythm===undefined)delete c.rhythm;else c.rhythm=rhythm;await writeFile(file,JSON.stringify(c));};
  return {b,file,write,done:async()=>{b.dispose();await rm(root,{recursive:true,force:true});}};
}

it('a project without the block reads as before and rhythm is off',async()=>{
  const s=await store();
  try{const c=await s.b.read('proj_test',false);expect('rhythm' in c).toBe(false);expect(readRhythm(c.rhythm)).toEqual({state:'off'});}finally{await s.done();}
});
it('an invalid block never fails the config read; rhythm is off with the field named',async()=>{
  const s=await store();
  try{
    await s.write({timezone:'Mars/Olympus',slots:['25:00']});
    const c=await s.b.read('proj_test',false);
    expect(c.projectId).toBe('proj_test');
    expect(readRhythm(c.rhythm)).toMatchObject({state:'invalid',error:expect.stringContaining('rhythm.')});
  }finally{await s.done();}
});
it('save keeps the block as written, valid or not, and removing it turns rhythm off',async()=>{
  const s=await store();
  try{
    const block={timezone:'Europe/Moscow',urgentCeiling:10,future:'kept'};
    await s.write(block);
    const c=await s.b.read('proj_test',false);
    await s.b.save({...c,paused:true});
    expect(JSON.parse(await readFile(s.file,'utf8')).rhythm).toEqual(block);
    await s.write(undefined);
    expect(readRhythm((await s.b.read('proj_test',false)).rhythm)).toEqual({state:'off'});
  }finally{await s.done();}
});
