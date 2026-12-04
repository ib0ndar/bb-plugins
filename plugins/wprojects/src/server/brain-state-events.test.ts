import {expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore} from './brain';
import type {ServerAdapter} from '../types';
const watchState=vi.hoisted(()=>({watches:[] as any[],fail:false}));
vi.mock('node:fs',async original=>({...await original<typeof import('node:fs')>(),watch:()=>{if(watchState.fail)throw Error('unsupported watch');const w=Object.assign(new EventEmitter(),{close:vi.fn(),unref:()=>{}});watchState.watches.push(w);return w;}}));
it('publishes config/availability changes after refresh, including watch error and recovery, without probing',async()=>{
 const root=await mkdtemp(join(tmpdir(),'brain-events-')),kv=new Map(),publish=vi.fn();
 const b=new BrainStore(root,{kvGet:async(k:string)=>kv.get(k),kvSet:async(k:string,v:unknown)=>{kv.set(k,v);},publishStateChanged:publish} as unknown as ServerAdapter);
 try{
  await b.init();await b.enable('proj_test',{providerId:'codex',model:'m',effort:'low'});publish.mockClear();
  await b.refresh('proj_test');expect(publish).not.toHaveBeenCalled();
  const file=join(b.path('proj_test'),'project.json'),config=JSON.parse(await readFile(file,'utf8'));
  config.paused=true;await writeFile(file,JSON.stringify(config));await b.refresh('proj_test');expect(publish).toHaveBeenCalledTimes(1);
  await b.refresh('proj_test');expect(publish).toHaveBeenCalledTimes(1);
  watchState.watches.at(-1).emit('error',Error('watch unavailable'));expect(b.pointer('proj_test')).toContain('unavailable');expect(publish).toHaveBeenCalledTimes(2);
  await b.refresh('proj_test');expect(publish).toHaveBeenCalledTimes(3);
  await writeFile(file,'invalid');await b.refresh('proj_test');expect(publish).toHaveBeenCalledTimes(4);
  await b.refresh('proj_test');expect(publish).toHaveBeenCalledTimes(4);
  await writeFile(file,JSON.stringify(config));await b.refresh('proj_test');expect(publish).toHaveBeenCalledTimes(5);
  watchState.watches.at(-1).emit('error',Error('watch unavailable'));watchState.fail=true;publish.mockClear();
  await b.refresh('proj_test');await b.refresh('proj_test');expect(publish).not.toHaveBeenCalled();
  expect(b.cachedConfig('proj_test')?.paused).toBe(true);
 }finally{watchState.fail=false;b.dispose();await rm(root,{recursive:true,force:true});}
});
