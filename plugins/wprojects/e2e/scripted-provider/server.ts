import {defineRpcContract,type BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import {createServerAdapter} from '../../src/bb-adapter-server';
import {PROVIDER,MODEL} from './bridge';
export default function plugin(bb:BbPluginApi) {
  // Lab-only access to the exact production readers, not a second selector.
  const adapter=createServerAdapter(bb);
  const input=z.object({projectId:z.string().regex(/^proj_[a-zA-Z0-9]+$/),threadId:z.string().regex(/^thr_[a-zA-Z0-9]+$/)}).strict();
  const read=(method:'pendingOwnerPrompts'|'pendingQuestion'|'ownerActivity')=>async({projectId,threadId}:z.infer<typeof input>)=>{
    const thread=await adapter.getThreadIdentity?.(threadId);
    if(!thread||thread.projectId!==projectId)throw Error('Foreign consumer fixture thread');
    return await adapter[method]!(threadId) ?? null;
  };
  bb.rpc.register(defineRpcContract({ownerPrompts:{input,output:z.unknown()},ownerStatus:{input,output:z.unknown()},ownerActivity:{input,output:z.unknown()}}),{
    ownerPrompts:read('pendingOwnerPrompts'),ownerStatus:read('pendingQuestion'),ownerActivity:read('ownerActivity'),
  });
  bb.providers.register({id:PROVIDER,displayName:'WProjects scripted lab',icon:'TestTube',
    composerActions:[],
    maintenance:{health:true,usage:false,installation:false},
    capabilities:{supportsServiceTier:false,supportsNativeUserQuestion:false,fork:'none',supportsManualCompaction:false,supportsThreadArchive:false,supportsThreadRename:false,permissionModes:['full'],reasoningLevels:['low']},
    models:{fallback:[MODEL]}});
}
