import { randomUUID } from 'node:crypto';
import { appearanceRecordSchema, appearanceValueSchema, entitySchema, type Appearance, type AppearanceRecord, type AppearanceValue, type Entity } from '../appearance-contract';
import type { ServerAdapter } from '../types';

type Legacy = {presentation:Appearance;presentationVersion:string;presentationNotice?:string};
const key = (entity:Entity) => `appearance:v2:${entity.kind}:${entity.id}`;
/** Native KV is the only new writer. Call writes under the corresponding explicit write owner. No entity lifecycle side effects. */
export class AppearanceStore {
  constructor(private adapter:Pick<ServerAdapter,'kvGet'|'kvSet'|'publishStateChanged'>, private legacy:(id:string)=>Promise<Legacy>) {}
  async read(entity:Entity):Promise<AppearanceRecord> {
    entitySchema.parse(entity);
    try {
      const raw=await this.adapter.kvGet(key(entity));
      if(raw!==undefined && raw!==null) return appearanceRecordSchema.parse(raw);
      if(entity.kind==='thread') return {version:2,revision:'absent',visual:{kind:'default'}};
      const old=await this.legacy(entity.id);
      if(old.presentationNotice || old.presentationVersion==='unavailable') throw Error('unreadable');
      return {version:2,revision:old.presentationVersion,visual:{kind:'icon',icon:old.presentation.icon},color:old.presentation.color};
    } catch {throw Error('Could not load appearance.');}
  }
  async write(entity:Entity,base:string,input:AppearanceValue):Promise<AppearanceRecord> {
    entitySchema.parse(entity);const value=appearanceValueSchema.parse(input);
    if(entity.kind==='thread' && value.color!==undefined) throw Error('Thread colour is not supported');
    if(entity.kind==='project' && value.accent!==undefined) throw Error('Project accent is not supported');
    if(entity.kind==='project' && value.color===undefined) throw Error('Project colour is required');
    if(value.visual.kind==='image') validatePng(value.visual.data);
    const before=await this.read(entity);
    if(before.revision!==base) throw Error('Appearance changed. Reload to continue.');
    const record:AppearanceRecord={...value,version:2,revision:randomUUID()};
    await this.adapter.kvSet(key(entity),record);
    this.adapter.publishStateChanged(entity.kind==='project'?entity.id:'');return record;
  }
}
export function validatePng(data:string) {
  const encoded=data.slice('data:image/png;base64,'.length);const bytes=Buffer.from(encoded,'base64');
  if(!data.startsWith('data:image/png;base64,') || bytes.toString('base64')!==encoded || bytes.length>32768 || bytes.length<45
    || bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a' || bytes.readUInt32BE(8)!==13 || bytes.subarray(12,16).toString()!=='IHDR'
    || bytes.readUInt32BE(16)<1 || bytes.readUInt32BE(16)>96 || bytes.readUInt32BE(20)<1 || bytes.readUInt32BE(20)>96) throw Error('Invalid normalized image');
  let offset=8;let image=false;let end=false;
  while(offset+12<=bytes.length) {
    const size=bytes.readUInt32BE(offset);const type=bytes.subarray(offset+4,offset+8).toString();
    if(offset+12+size>bytes.length || type==='acTL') throw Error('Invalid normalized image');
    if(type==='IDAT') image=true;
    offset+=size+12;
    if(type==='IEND'){end=size===0 && offset===bytes.length;break;}
  }
  if(!image || !end) throw Error('Invalid normalized image');
}
