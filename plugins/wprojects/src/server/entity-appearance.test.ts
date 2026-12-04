import { expect, it, vi } from 'vitest';
import { AppearanceStore } from './entity-appearance';
import { DEFAULT_APPEARANCE } from '../shell-contract';
import type { ServerAdapter } from '../types';
function fixture() {
  const values = new Map<string, unknown>();
  const adapter = {kvGet:vi.fn(async (key:string)=>values.get(key)),kvSet:vi.fn(async(key:string,value:unknown)=>{values.set(key,value);}),publishStateChanged:vi.fn()} as unknown as ServerAdapter;
  const legacy=vi.fn(async()=>({presentation:DEFAULT_APPEARANCE,presentationVersion:'legacy'}));
  return {values,adapter,legacy,store:new AppearanceStore(adapter,legacy)};
}
it('uses legacy until first explicit save, retains legacy and rejects stale writes',async()=>{
  const f=fixture();const entity={kind:'project' as const,id:'proj_one'};
  expect(await f.store.read(entity)).toMatchObject({revision:'legacy',visual:{kind:'icon',icon:'Folder'},color:'stone'});
  const saved=await f.store.write(entity,'legacy',{visual:{kind:'emoji',emoji:'🧚'},color:'teal'});
  expect(saved.revision).not.toBe('legacy');
  expect(await f.store.read(entity)).toEqual(saved);
  await expect(f.store.write(entity,'legacy',{visual:{kind:'default'},color:'rose'})).rejects.toThrow('changed');
  expect(f.legacy).toHaveBeenCalledTimes(2);
});
it('does not revive v1 or permit writes over corrupt v2',async()=>{
  const f=fixture();const entity={kind:'project' as const,id:'proj_one'};
  f.values.set('appearance:v2:project:proj_one',{version:2,revision:'bad',visual:{kind:'image',data:'bad'}});
  await expect(f.store.read(entity)).rejects.toThrow('load appearance');
  await expect(f.store.write(entity,'bad',{visual:{kind:'default'}})).rejects.toThrow();
  expect(f.legacy).not.toHaveBeenCalled();expect(f.adapter.kvSet).not.toHaveBeenCalled();
});
it('keeps thread identities independent of project membership and forks default',async()=>{
  const f=fixture();const entity={kind:'thread' as const,id:'thr_one'};
  expect(await f.store.read(entity)).toMatchObject({revision:'absent',visual:{kind:'default'}});
  await f.store.write(entity,'absent',{visual:{kind:'emoji',emoji:'🇺🇸'}});
  expect(await new AppearanceStore(f.adapter,f.legacy).read(entity)).toMatchObject({visual:{kind:'emoji'}});
  expect(await f.store.read({kind:'thread',id:'thr_fork'})).toMatchObject({visual:{kind:'default'}});
  await expect(f.store.write({kind:'thread',id:'thr_fork'},'absent',{visual:{kind:'default'},color:'rose'})).rejects.toThrow();
});
it('validates normalized image signature, dimensions, bytes, base64 and animation',async()=>{
 const {validatePng}=await import('./entity-appearance');
 const good='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==';
 expect(()=>validatePng(good)).not.toThrow();
 for(const data of ['data:image/png;base64,AAAA',good+'=',good.replace('data:image/png','data:image/jpeg')])expect(()=>validatePng(data)).toThrow();
 const wide=Buffer.from(good.split(',')[1]!,'base64');wide.writeUInt32BE(97,16);expect(()=>validatePng('data:image/png;base64,'+wide.toString('base64'))).toThrow();
 const animated=Buffer.from(good.split(',')[1]!,'base64');animated.write('acTL',37);expect(()=>validatePng('data:image/png;base64,'+animated.toString('base64'))).toThrow();
});
it('stores optional independent thread accents with the same revision guard',async()=>{
 const f=fixture(),entity={kind:'thread' as const,id:'thr_accent'};
 expect((await f.store.read(entity)).accent).toBeUndefined();
 let saved=await f.store.write(entity,'absent',{visual:{kind:'emoji',emoji:'🌈'},accent:'plum'});
 expect((await f.store.read(entity)).accent).toBe('plum');
 await expect(f.store.write(entity,'absent',{visual:{kind:'default'},accent:'neutral'})).rejects.toThrow('changed');
 saved=await f.store.write(entity,saved.revision,{visual:{kind:'default'},accent:'neutral'});
 expect(saved.accent).toBe('neutral');
 saved=await f.store.write(entity,saved.revision,{visual:{kind:'default'}});
 expect(saved.accent).toBeUndefined();
 await expect(f.store.write({kind:'project',id:'proj_one'},'legacy',{visual:{kind:'default'},color:'teal',accent:'plum'})).rejects.toThrow();
});
