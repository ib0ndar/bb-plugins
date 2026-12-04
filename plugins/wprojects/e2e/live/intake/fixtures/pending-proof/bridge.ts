// Synthetic provider fixture over the REAL public host bridge. Never fabricates DB
// events/receipts: core owns persistence, dispatch, rejection recovery and lineage.
import {randomUUID} from 'node:crypto';
import {createBridgeIo,experimental_defineProviderBridge,initializeParamsSchema,threadStartParamsSchema,threadResumeParamsSchema,turnStartParamsSchema,turnSteerParamsSchema,threadStopParamsSchema,BRIDGE_REQUEST_METHODS as M,BRIDGE_NOTIFICATION_METHODS as N,PROVIDER_BRIDGE_PROTOCOL_VERSION,THREAD_DELTA_GRAMMAR_V3,THREAD_DELTA_NOTIFICATION_METHOD} from '@get-bb/plugin-sdk/provider-bridge';
export const PROVIDER='pending-proof-scripted';
export const MODEL={id:'proof',model:'proof',displayName:'Pending proof synthetic provider',description:'Synthetic isolated protocol fixture; no external model',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low',description:'Synthetic protocol fixture'}],defaultReasoningEffort:'low'};
function create(){
 const io=createBridgeIo<any>(),sessions=new Map<string,{providerThreadId:string;turn?:string;timer?:ReturnType<typeof setTimeout>}>();
 const emit=(threadId:string,deltas:any[])=>io.send({jsonrpc:'2.0',method:THREAD_DELTA_NOTIFICATION_METHOD,params:{threadId,deltas}});
 const finish=(threadId:string,failed=false)=>{const session=sessions.get(threadId);if(!session?.turn)return;clearTimeout(session.timer);emit(threadId,[{kind:'turn.boundary',providerTurnId:session.turn,status:failed?'failed':'completed'}]);session.turn=undefined;};
 const start=(threadId:string,input:any[],request?:string)=>{
  const session=sessions.get(threadId);if(!session)throw Error('Unknown fixture session');if(session.turn)throw Error('Concurrent synthetic turn');
  session.turn=randomUUID();emit(threadId,[{kind:'turn.open',providerTurnId:session.turn},...(request?[{kind:'input.accepted',providerTurnId:session.turn,clientRequestId:request}]:[])]);
  const text=input.filter(i=>i.type==='text').map(i=>i.text).join('\n');
  session.timer=setTimeout(()=>finish(threadId,text.includes('pending-proof-provider:fail')),text.includes('pending-proof-provider:hold')?12000:50);
 };
 const open=(data:any,providerThreadId:string)=>{sessions.set(data.threadId,{providerThreadId});io.send({jsonrpc:'2.0',method:N.threadIdentity,params:{threadId:data.threadId,providerThreadId}});emit(data.threadId,[{kind:'session.reset'}]);};
 return {handleLine(line:string){
  let message:any;try{message=JSON.parse(line);}catch{return;}const {id,method,params}=message;if(id===undefined||!method)return;
  try{switch(method){
   case M.initialize:initializeParamsSchema.parse(params);io.sendResult(id,{protocolVersion:PROVIDER_BRIDGE_PROTOCOL_VERSION,capabilities:{grammarVersions:[THREAD_DELTA_GRAMMAR_V3,THREAD_DELTA_GRAMMAR_V3],sessionRestore:true,threadArchive:false,threadRename:false,threadGoalClear:false,fork:'none',approvalEnforcedBy:'runtime',steerMode:'inject'}});break;
   case M.modelList:io.sendResult(id,{models:[MODEL],selectedOnlyModels:[]});break;
   case M.providerHealth:io.sendResult(id,{supported:true,health:{status:'ready',statusMessage:null,accountEmail:null,planLabel:null,installedVersion:null,minimumSupportedVersion:null,canInstall:false,canUpdate:false,loginCommand:null}});break;
   case M.threadStart:{const data=threadStartParamsSchema.parse(params),providerThreadId='proof_'+randomUUID();open(data,providerThreadId);io.sendResult(id,{providerThreadId,sessionRestorable:true});if(data.input?.length)start(data.threadId,data.input);break;}
   case M.threadResume:{const data=threadResumeParamsSchema.parse(params);open(data,data.providerThreadId);io.sendResult(id,{providerThreadId:data.providerThreadId,sessionRestorable:true});break;}
   case M.turnStart:{const data=turnStartParamsSchema.parse(params);io.sendResult(id,{});start(data.threadId,data.input,data.clientRequestId);break;}
   case M.turnSteer:turnSteerParamsSchema.parse(params);io.send({jsonrpc:'2.0',id,error:{code:-32000,message:'Synthetic active turn refuses steering',data:{recovery:{kind:'turnBusy',retryable:false}}}});break;
   case M.threadStop:{const data=threadStopParamsSchema.parse(params);finish(data.threadId,true);sessions.delete(data.threadId);io.sendResult(id,{});break;}
   default:io.sendError(id,-32601,'Unsupported fixture method '+method);
  }}catch(error){io.sendError(id,-32602,String(error));}
 }};
}
export const experimental_providerBridge=experimental_defineProviderBridge(create());
