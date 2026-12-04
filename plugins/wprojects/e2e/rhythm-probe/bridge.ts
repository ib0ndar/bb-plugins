// Lab-only provider for coordinator-rhythm task 1.2. A turn follows the first
// RHYTHM_PROBE= line of its input: reply with text, hold the turn open, or call
// the probe tool once. The final message names how many probe lines the turn
// received, so a merged turn is visible in its own reply.
import {
  createBridgeIo, decodeToolCallResponsePayload, experimental_defineProviderBridge,
  initializeParamsSchema, modelListParamsSchema, threadStartParamsSchema,
  threadResumeParamsSchema, turnStartParamsSchema, threadStopParamsSchema, providerMaintenanceParamsSchema,
  BRIDGE_REQUEST_METHODS as M, BRIDGE_INBOUND_REQUEST_METHODS as IN,
  BRIDGE_NOTIFICATION_METHODS as N, PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_NOTIFICATION_METHOD,
  runBridgeRequest, type ThreadDelta, type PromptInput, type DynamicTool,
} from '@get-bb/plugin-sdk/provider-bridge';
import {randomUUID} from 'node:crypto';

export const PROVIDER='rhythm-probe';
export const MODEL={id:'probe',displayName:'Rhythm probe',description:'Fixed turns without a model',isDefault:true,
  supportedReasoningEfforts:[{reasoningEffort:'low',description:'Fixed turns'}],defaultReasoningEffort:'low'};
const MARK='RHYTHM_PROBE=';
type Script={k:'reply'|'hold'|'post'|'fail';text?:string;ms?:number};
type Session={threadId:string;providerThreadId:string;tools:Map<string,DynamicTool>;turn?:Turn};
type Turn={session:Session;providerTurnId:string;text:string;callId?:string;timer?:NodeJS.Timeout};

function scripts(input:readonly PromptInput[]):Script[] {
  const text=input.filter(i=>i.type==='text').map(i=>(i as {text:string}).text).join('\n');
  return text.split('\n').flatMap(line=>{const i=line.indexOf(MARK);if(i<0)return [];try{return [JSON.parse(line.slice(i+MARK.length)) as Script];}catch{return [];}});
}

export function createProbeBridge() {
  const io=createBridgeIo<{jsonrpc:'2.0'}&Record<string,unknown>>();
  const sessions=new Map<string,Session>(),pending=new Map<string,Turn>();
  const emit=(threadId:string,deltas:ThreadDelta[])=>io.send({jsonrpc:'2.0',method:THREAD_DELTA_NOTIFICATION_METHOD,params:{threadId,deltas}});
  const finish=(turn:Turn,failed=false)=>{
    if(turn.session.turn!==turn)return;
    turn.session.turn=undefined;if(turn.timer)clearTimeout(turn.timer);
    const key={providerItemId:randomUUID()};
    emit(turn.session.threadId,[{kind:'item.open',providerTurnId:turn.providerTurnId,key,item:{type:'agentMessage',text:''}},{kind:'item.textClose',providerTurnId:turn.providerTurnId,key,channel:'agentMessage',text:turn.text},{kind:'turn.boundary',providerTurnId:turn.providerTurnId,status:failed?'failed':'completed'}]);
  };
  const startTurn=(session:Session,input:readonly PromptInput[],clientRequestId?:string)=>{
    if(session.turn)throw Error('Concurrent probe turn');
    const providerTurnId=randomUUID();
    emit(session.threadId,[{kind:'turn.open',providerTurnId},...(clientRequestId?[{kind:'input.accepted' as const,clientRequestId,providerTurnId}]:[])]);
    const list=scripts(input),s=list[0];
    const turn:Turn={session,providerTurnId,text:`PROBE_FINAL lines=${list.length} first=${s?.text??'none'}`};
    session.turn=turn;
    if(!s||s.k==='reply'){finish(turn);return;}
    if(s.k==='fail'){finish(turn,true);return;}
    if(s.k==='hold'){turn.timer=setTimeout(()=>finish(turn),s.ms??60000);return;}
    const tool=session.tools.get('rhythm_probe_post');
    if(!tool){turn.text+=' (no probe tool)';finish(turn,true);return;}
    const id=randomUUID();turn.callId=id;pending.set(id,turn);
    const args={text:s.text??'probe post'};
    emit(session.threadId,[{kind:'item.open',providerTurnId,key:{providerItemId:id},item:{type:'tool',tool:'rhythm_probe_post',server:'bb',args},...(tool.presentation?{presentation:tool.presentation}:{})}]);
    io.send({jsonrpc:'2.0',id,method:IN.toolCall,params:{providerThreadId:session.providerThreadId,threadId:session.threadId,turnId:providerTurnId,callId:id,tool:'rhythm_probe_post',arguments:args}});
  };
  const open=(data:{threadId:string;dynamicTools?:DynamicTool[]},providerThreadId:string)=>{
    const session:Session={threadId:data.threadId,providerThreadId,tools:new Map((data.dynamicTools??[]).map(t=>[t.name,t]))};
    sessions.set(data.threadId,session);
    io.send({jsonrpc:'2.0',method:N.threadIdentity,params:{threadId:data.threadId,providerThreadId}});
    emit(data.threadId,[{kind:'session.reset'}]);return session;
  };
  const handlers:Record<string,(id:string|number,params:unknown)=>void>={
    [M.initialize]:(id,params)=>{initializeParamsSchema.parse(params);io.sendResult(id,{protocolVersion:PROVIDER_BRIDGE_PROTOCOL_VERSION,capabilities:{grammarVersions:[THREAD_DELTA_GRAMMAR_V3,THREAD_DELTA_GRAMMAR_V3],sessionRestore:true,threadArchive:false,threadRename:false,threadGoalClear:false,fork:'none',approvalEnforcedBy:'runtime',steerMode:'queue'}});},
    [M.modelList]:(id,params)=>{modelListParamsSchema.parse(params);io.sendResult(id,{models:[{...MODEL,model:MODEL.id}],selectedOnlyModels:[]});},
    [M.providerHealth]:(id,params)=>{providerMaintenanceParamsSchema.parse(params);io.sendResult(id,{supported:true,health:{status:'ready',statusMessage:null,accountEmail:null,planLabel:null,installedVersion:null,minimumSupportedVersion:null,canInstall:false,canUpdate:false,loginCommand:null}});},
    [M.threadStart]:(id,params)=>{const data=threadStartParamsSchema.parse(params),session=open(data,`probe_${randomUUID()}`);io.sendResult(id,{providerThreadId:session.providerThreadId,sessionRestorable:true});if(data.input?.length)startTurn(session,data.input);},
    [M.threadResume]:(id,params)=>{const data=threadResumeParamsSchema.parse(params);open(data,data.providerThreadId);io.sendResult(id,{providerThreadId:data.providerThreadId,sessionRestorable:true});},
    [M.turnStart]:(id,params)=>{const data=turnStartParamsSchema.parse(params),session=sessions.get(data.threadId);if(!session)throw Error('Unknown probe session');io.sendResult(id,{});startTurn(session,data.input,data.clientRequestId);},
    [M.threadStop]:(id,params)=>{const data=threadStopParamsSchema.parse(params),session=sessions.get(data.threadId);if(session?.turn){if(session.turn.callId)pending.delete(session.turn.callId);if(data.intent==='interrupt')finish(session.turn,true);}sessions.delete(data.threadId);io.sendResult(id,{});},
  };
  function handleLine(line:string) {
    let message:Record<string,unknown>;
    try{message=JSON.parse(line);if(!message||typeof message!=='object'||Array.isArray(message))return;}catch{return;}
    const {id,method,params}=message;
    if(typeof method==='string'&&(typeof id==='string'||typeof id==='number')) {
      const handler=handlers[method];if(!handler){io.sendError(id,-32601,`Unknown method ${method}`);return;}
      runBridgeRequest({request:{id,method,params},sendError:io.sendError,handleRequest:async request=>{
        try{handler(request.id,request.params);}catch(error){io.sendError(request.id,-32602,String(error));}
      }});return;
    }
    if(typeof id!=='string')return;
    const turn=pending.get(id);if(!turn)return;pending.delete(id);
    const decoded=message.error?{content:JSON.stringify(message.error),isError:true}:decodeToolCallResponsePayload(message.result);
    emit(turn.session.threadId,[{kind:'item.close',providerTurnId:turn.providerTurnId,key:{providerItemId:id},status:decoded.isError?'failed':'completed',item:{type:'tool',tool:'rhythm_probe_post',server:'bb',args:{},...(decoded.isError?{error:decoded.content}:{result:decoded.content})}}]);
    finish(turn);
  }
  return {handleLine};
}
export const experimental_providerBridge=experimental_defineProviderBridge(createProbeBridge());
