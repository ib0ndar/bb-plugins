import {expect,it,vi} from 'vitest';
import {createSdkHost,type EventRow} from './attention/host';
import {emptyRecord,RECORD_PREFIX} from './attention/store';
import {taskRpc} from './rpc-tasks';
import type {ServerCtx} from './server-context';

it('ignores hidden and own-plugin roots before clocks, history and invalid KV while returning a visible request',async()=>{
  const visible='thr_visible', hidden='thr_hidden', own='thr_own';
  const current={runId:'run',messageId:'message',messageRevision:2};
  const stored={...emptyRecord(visible),lastEnding:current,lastState:'withheld',lastGate:'obstacle',
    lastVerdict:{classification:'permission',confidence:1,action:'report',gate:'obstacle',at:3,waitsOn:'operator'}};
  const get=vi.fn(async (key:string)=> {
    if(key!==RECORD_PREFIX+visible)throw Error('unreadable KV');
    return stored;
  });
  const scope={kind:'turn',turnId:current.runId};
  const history:EventRow[]=[
    {seq:1,createdAt:1,type:'turn/started',scope,data:{}},
    {seq:2,createdAt:2,type:'item/completed',scope,data:{item:{type:'agentMessage',id:current.messageId,text:'Checkout is read-only.'}}},
    {seq:3,createdAt:3,type:'turn/completed',scope,data:{status:'completed'}},
    {seq:4,createdAt:4,type:'client/turn/requested',scope,data:{initiator:'user',requestId:'rejected'}},
    {seq:5,createdAt:5,type:'client/turn/rejected',scope,data:{requestId:'rejected'}},
  ];
  const historyRead=vi.fn(async ({threadId}:{threadId:string})=>{
    if(threadId!==visible)throw Error('unreadable excluded history');
    return history;
  });
  const attentionHost=createSdkHost({
    threads:{
      async get({threadId}) {
        return {id:threadId,status:'idle',visibility:threadId===hidden?'hidden':'visible',
          originPluginId:threadId===own?'wprojects':null,parentThreadId:null,archivedAt:null,deletedAt:null,
          latestAttentionAt:threadId===own?null:5};
      },
      listEvents:historyRead,async listChildren(){return [];},
    },
    send:async()=>({sent:true}),settings:{async get(){return {};}},ownPluginId:'wprojects',log:()=>{},
    kv:{async get<T>(key:string){return await get(key) as T;},async list(){return [hidden,own,visible].map(id=>RECORD_PREFIX+id);},async set(){},async delete(){}},
  });
  const ctx={bb:{sdk:{threads:{}}},attentionHost} as unknown as ServerCtx;
  expect(await taskRpc(ctx).judgedEndings({threadIds:[hidden,visible,own]})).toEqual({
    facts:{[visible]:{kind:'request',permissionRequired:true,attentionAt:5,messageAt:2,summary:'Checkout is read-only.'}},
    unavailable:[],
  });
  expect(historyRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({threadId:visible}));
  expect(get).toHaveBeenCalledExactlyOnceWith(RECORD_PREFIX+visible);
  // A write commits after the history read, without either native clock changing.
  stored.lastEnding={...current,messageRevision:6};
  const input={threadIds:[visible],expectedClocks:{[visible]:{attentionAt:5}}};
  await expect(taskRpc(ctx).judgedEndings(input)).resolves.toEqual({facts:{},unavailable:[visible]});
  history.push({seq:6,createdAt:6,type:'item/completed',scope,data:{item:{id:current.messageId,type:'agentMessage',text:'New request'}}},
    {seq:7,createdAt:7,type:'turn/completed',scope,data:{status:'completed'}});
  await expect(taskRpc(ctx).judgedEndings(input)).resolves.toMatchObject({facts:{[visible]:{kind:'request',summary:'New request'}},unavailable:[]});
});

it('cannot clear a request using an empty observation from a different row clock',async()=>{
  let attentionAt=8, statusChangedAt=10;
  const observation=async()=>({status:'ready',threadStatus:'idle',manualStop:false,ending:null,attentionAt,statusChangedAt});
  const ctx={bb:{},attentionHost:{observeDisplay:observation,kv:{list:async()=>[]}}} as unknown as ServerCtx;
  const input={threadIds:['root'],expectedClocks:{root:{attentionAt:9,statusChangedAt:11}}};
  await expect(taskRpc(ctx).judgedEndings(input)).resolves.toEqual({facts:{},unavailable:['root']});
  attentionAt=9;
  await expect(taskRpc(ctx).judgedEndings(input)).resolves.toEqual({facts:{},unavailable:['root']});
  statusChangedAt=11;
  await expect(taskRpc(ctx).judgedEndings(input)).resolves.toEqual({facts:{},unavailable:[]});
});

it('observes threads eight at a time and answers each in request order',async()=>{
  let inFlight=0, peak=0;
  const ids=Array.from({length:20},(_,i)=>`thr_${i}`);
  const observeDisplay=vi.fn(async(id:string)=>{
    inFlight++; peak=Math.max(peak,inFlight);
    await new Promise(resolve=>setTimeout(resolve,Number(id.slice(4))%3));
    inFlight--;
    return Number(id.slice(4))%2?{status:'unavailable' as const}:{status:'excluded' as const,reason:'hidden'};
  });
  const ctx={bb:{},attentionHost:{observeDisplay,kv:{list:async()=>[]}}} as unknown as ServerCtx;
  const result=await taskRpc(ctx).judgedEndings({threadIds:[...ids,ids[0]!]});
  expect(peak).toBe(8);
  expect(observeDisplay).toHaveBeenCalledTimes(20);
  expect(result).toEqual({facts:{},unavailable:ids.filter((_,i)=>i%2)});
});
