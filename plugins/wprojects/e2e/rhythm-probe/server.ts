// Lab-only probe server for coordinator-rhythm on stock bb: plain plugin sends
// that carry WProjects' agent-only delivery descriptor, and a tool that records
// the requests its running turn accepted. Stock gives a tool no turn id, so the
// turn is the thread's newest started turn.
import {defineRpcContract,type BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import {PROVIDER,MODEL} from './bridge';
import {descriptorPart,loadDeliveryKey,partsDescriptor} from '../../src/server/delivery-descriptor';
export default async function plugin(bb:BbPluginApi) {
  await loadDeliveryKey(bb.storage.kv); // its own key: WProjects never trusts this probe plugin's sends anyway
  const log:unknown[]=[];
  bb.providers.register({id:PROVIDER,displayName:'Rhythm probe',icon:'TestTube',composerActions:[],
    maintenance:{health:true,usage:false,installation:false},
    capabilities:{supportsServiceTier:false,supportsNativeUserQuestion:false,fork:'none',supportsManualCompaction:false,supportsThreadArchive:false,supportsThreadRename:false,permissionModes:['full'],reasoningLevels:['low']},
    models:{fallback:[MODEL]}});
  bb.agents.registerTool({name:'rhythm_probe_post',description:'Lab probe tool',parameters:z.object({text:z.string()}),
    execute:async(args,ctx)=>{
      const events=await bb.sdk.threads.events.list({threadId:ctx.threadId,order:'desc',limit:'100',types:['turn/started','turn/input/accepted','client/turn/requested']}) as any[];
      const turnId=events.find(e=>e.type==='turn/started')?.scope?.turnId??null;
      const accepted=events.filter(e=>e.type==='turn/input/accepted'&&e.scope?.kind==='turn'&&e.scope.turnId===turnId).map(e=>e.data.clientRequestId);
      const requests=events.filter(e=>e.type==='client/turn/requested'&&accepted.includes(e.data.requestId)).map(e=>{const d=partsDescriptor(e.data.input);return {requestId:e.data.requestId,reason:d?.reason??null,deliveryId:d?.deliveryId??null,initiator:e.data.initiator,originPluginId:e.data.originPluginId??null};});
      log.push({at:Date.now(),kind:'tool',args,ctx:{threadId:ctx.threadId,projectId:ctx.projectId,turnId},accepted,requests});
      return JSON.stringify({ok:true,turnId,requests});
    }});
  const send=z.object({threadId:z.string(),reason:z.string(),text:z.string(),deliveryId:z.string().optional(),sendAt:z.number().optional()}).strict();
  bb.rpc.register(defineRpcContract({send:{input:send,output:z.unknown()},manage:{input:z.object({threadId:z.string()}).strict(),output:z.unknown()},retry:{input:z.object({threadId:z.string(),turnRequestId:z.string(),sendAt:z.number()}).strict(),output:z.unknown()},log:{input:z.object({}).strict(),output:z.unknown()}}),{
    // The same shape WProjects' sendPlugin uses for a self-send: agent-only text plus the descriptor.
    send:async a=>await bb.sdk.threads.send({threadId:a.threadId,mode:'auto',input:[{type:'text',text:a.text,mentions:[],visibility:'agent-only'},descriptorPart({reason:a.reason,...(a.deliveryId?{deliveryId:a.deliveryId}:{})})],...(a.sendAt?{sendAt:a.sendAt}:{})}),
    manage:async a=>await bb.sdk.threads.updatePluginMetadata({threadId:a.threadId,set:{probe:true}}),
    // The same SDK call WProjects uses for its one automatic retry (bb-adapter-server retryTurn).
    retry:async a=>await bb.sdk.threads.retry({threadId:a.threadId,turnRequestId:a.turnRequestId,sendAt:a.sendAt,reason:'rhythm probe retry'}),
    log:async()=>log,
  });
}
