import {expect,it} from 'vitest';
import {createFakePluginHost,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {createServerAdapter} from '../bb-adapter-server';
import {ResolutionService} from './resolution';
import {authorityFence} from './authority-fence';
import type {BrainStore} from './brain';

it('D2: mark preserves real adapter metadata including clearing reopenPending',async()=>{
 const metadata=new Map<string,Record<string,unknown>>();
 const {bb}=createFakePluginHost({pluginId:'wprojects',sdk:{threads:{
  get:async({threadId})=>makeThreadResponse({id:threadId,projectId:'proj_test'}),
  getPluginMetadata:async({threadId})=>metadata.get(threadId)??{},
  updatePluginMetadata:async({threadId,set,remove})=>{
   const next={...metadata.get(threadId),...set};for(const key of remove??[])delete next[key];metadata.set(threadId,next);return next;
  },
 }}});
 const adapter=createServerAdapter(bb),service=new ResolutionService(adapter,{} as BrainStore);
 const initial={reopenPending:true,reopenRequestId:'old',reopenedBy:'tool',reopenedAt:1,verifiedCloseId:'old-close'};
 metadata.set('direct',{...initial});metadata.set('wrapped',{...initial});
 const extra={closeReason:'quiet' as const,closedAt:7,verifiedCloseId:'close'};
 await adapter.markResolved('direct',true,'tool',extra);await service.mark('wrapped',true,'tool',extra);
 expect(metadata.get('wrapped')).toEqual({...metadata.get('direct'),resolvedAt:expect.any(Number)});
 expect(metadata.get('wrapped')).not.toHaveProperty('reopenPending');
 expect(metadata.get('wrapped')).not.toHaveProperty('reopenRequestId');
 await service.mark('wrapped',{resolved:true,reopenPending:true});expect(metadata.get('wrapped')).toMatchObject({reopenPending:true,verifiedCloseId:'close'});
 await service.mark('wrapped',true);expect(metadata.get('wrapped')).not.toHaveProperty('reopenPending');expect(metadata.get('wrapped')).not.toHaveProperty('verifiedCloseId');
});

it('D2: observed archive/delete invalidates only the affected thread synchronously',()=>{
 const authority=authorityFence({}),affected=authority.capture('p',['target']),other=authority.capture('p',['other']);
 authority.observed('target');expect(affected()).toBe(false);expect(other()).toBe(true);expect(authority.capture('p',['target'])()).toBe(true);
});
