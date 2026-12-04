// Lab fixture only. Native calls cross the public provider bridge; the host owns
// turn identity, publication, policy and receipts. No private endpoints or DB writes.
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
import {z} from 'zod';

export const PROVIDER='wprojects-e2e-scripted';
export const MODEL={id:'scripted',displayName:'Scripted lab fixture',description:'Fixed native calls without a model',isDefault:true,
  supportedReasoningEfforts:[{reasoningEffort:'low',description:'Fixed native calls'}],defaultReasoningEffort:'low'};
// The frozen core budgets question prompts in Unicode code points. Reject an
// invalid fixture before spawning; never truncate the identity used for dedup.
const scriptSchema=z.strictObject({kind:z.enum(['duplicate','card','history','provider-question','result','failure','owner-hold','fail']),prompt:z.string().min(1).refine(text=>[...text].length<=200,'Fixture prompt exceeds 200 code points')});
type Script=z.infer<typeof scriptSchema>;
const marker='WPROJECTS_E2E_SCRIPT_V1=';
export const scriptPrompt=(script:Script)=>marker+JSON.stringify(scriptSchema.parse(script));
type Call={tool:string;arguments:Record<string,unknown>};
type Session={threadId:string;providerThreadId:string;tools:Map<string,DynamicTool>;turn?:Turn};
type Turn={session:Session;providerTurnId:string;calls:Call[];index:number;key?:{providerItemId:string};requestId?:string;label?:string};

function publication(prompt:string):Call {
  return {tool:'bb_ask_question',arguments:{questions:[{id:'decision',prompt,multiSelect:false,allowFreeText:true,options:[{value:'approve',label:'Approve'},{value:'revise',label:'Revise'}]}]}};
}
// Coordinator rhythm e2e: record summaries carry `rhythm-e2e:<tag>` into a service envelope. The tags label the
// final reply (so the owner timeline tells which turn was shown), a tag with `post` makes one wprojects_post, and a
// tag with `hold` keeps a coordinator batch turn (never a child or slot turn) running for HOLD_MS, so a visible batch
// can arrive while it runs.
const HOLD_MS=120000;
const rhythmTags=(text:string)=>[...new Set([...text.matchAll(/rhythm-e2e:([a-z0-9-]+)/g)].map(m=>m[1]!))];
function calls(input:readonly PromptInput[]):Call[] {
  const text=input.filter(i=>i.type==='text').map(i=>i.text).join('\n');
  const line=text.split('\n').find(line=>line.startsWith(marker));
  if(!line){const tags=rhythmTags(text);return tags.some(t=>t.includes('post'))?[{tool:'wprojects_post',arguments:{text:`Rhythm post ${tags.join(',')}`}}]:[];}
  const script=scriptSchema.parse(JSON.parse(line.slice(marker.length)));
  if(script.kind==='result'||script.kind==='failure')return [{tool:'wprojects_outcome',arguments:{kind:script.kind,summary:script.prompt}}];
  const outcome:Call={tool:'wprojects_outcome',arguments:{kind:'question',summary:'Owner decision',question:script.prompt}};
  if(script.kind==='duplicate')return [outcome,publication(script.prompt)];
  if(script.kind==='history')return [publication(script.prompt),...Array.from({length:200},(_,i)=>publication(`Newer fixture card ${i+1}`)),outcome];
  return [publication(script.prompt)];
}

export function createScriptedBridge() {
  const io=createBridgeIo<{jsonrpc:'2.0'}&Record<string,unknown>>();
  const sessions=new Map<string,Session>(),pending=new Map<string,Turn>(),interactions=new Map<string,Turn>();
  const emit=(threadId:string,deltas:ThreadDelta[])=>io.send({jsonrpc:'2.0',method:THREAD_DELTA_NOTIFICATION_METHOD,params:{threadId,deltas}});
  const finish=(turn:Turn,failed=false)=>{
    turn.session.turn=undefined;
    const key={providerItemId:randomUUID()},text=(failed?'SCRIPT_FAILED':'SCRIPT_OK')+(turn.label?` ${turn.label}`:'');
    emit(turn.session.threadId,[{kind:'item.open',providerTurnId:turn.providerTurnId,key,item:{type:'agentMessage',text:''}},{kind:'item.textClose',providerTurnId:turn.providerTurnId,key,channel:'agentMessage',text},{kind:'turn.boundary',providerTurnId:turn.providerTurnId,status:failed?'failed':'completed'}]);
  };
  const advance=(turn:Turn)=>{
    const call=turn.calls[turn.index];
    if(!call){finish(turn);return;}
    const tool=turn.session.tools.get(call.tool);
    if(!tool){finish(turn,true);return;}
    const id=randomUUID();turn.key={providerItemId:id};turn.requestId=id;
    pending.set(id,turn);
    emit(turn.session.threadId,[{kind:'item.open',providerTurnId:turn.providerTurnId,key:turn.key,item:{type:'tool',tool:call.tool,server:'bb',args:call.arguments},...(tool.presentation?{presentation:tool.presentation}:{})}]);
    io.send({jsonrpc:'2.0',id,method:IN.toolCall,params:{providerThreadId:turn.session.providerThreadId,threadId:turn.session.threadId,turnId:turn.providerTurnId,callId:id,tool:call.tool,arguments:call.arguments}});
  };
  const startTurn=(session:Session,input:readonly PromptInput[],clientRequestId?:string)=>{
    if(session.turn)throw Error('Concurrent fixture turn');
    if(input.some(i=>i.type==='text'&&i.text==='/noop')) {
      emit(session.threadId,[...(clientRequestId?[{kind:'input.accepted' as const,clientRequestId}]:[]),{kind:'turn.boundary',status:'completed',claimIfIdle:true}]);return;
    }
    // Provider-owned identity is vouched by turn.open before any tool request.
    // The host maps this namespace to its native turn; no principal is supplied.
    const providerTurnId=randomUUID();
    emit(session.threadId,[{kind:'turn.open',providerTurnId},...(clientRequestId?[{kind:'input.accepted' as const,clientRequestId,providerTurnId}]:[])]);
    try{
      const scriptLine=input.filter(i=>i.type==='text').map(i=>i.text).join('\n').split('\n').find(line=>line.startsWith(marker));
      const script=scriptLine?scriptSchema.parse(JSON.parse(scriptLine.slice(marker.length))):undefined;
      const turn:Turn={session,providerTurnId,calls:[],index:0};
      if(script?.kind==='fail'){
        // A provider failure ends the turn; `bb thread retry` then makes the host send its own retry request.
        session.turn=turn;finish(turn,true);
      }else if(script?.kind==='owner-hold'){
        session.turn=turn;setTimeout(()=>{if(session.turn===turn)finish(turn);},200000);
      }else if(script?.kind==='provider-question'){
        session.turn=turn;const id=randomUUID();turn.requestId=id;interactions.set(id,turn);
        io.send({jsonrpc:'2.0',id,method:IN.interactionRequest,params:{providerThreadId:session.providerThreadId,threadId:session.threadId,turnId:providerTurnId,payload:{kind:'user_question',questions:[{id:'colour',prompt:script.prompt,shortLabel:'Colour',multiSelect:false,allowFreeText:false,required:true,options:[{value:'blue',label:'Blue'},{value:'green',label:'Green'}]}]}}});
      }else{
        const text=input.filter(i=>i.type==='text').map(i=>i.text).join('\n'),tags=rhythmTags(text);if(tags.length)turn.label=tags.join(',');turn.calls=calls(input);session.turn=turn;
        if(!scriptLine&&!text.includes('wprojects.slot/1')&&tags.some(t=>t.includes('hold')))setTimeout(()=>{if(session.turn===turn)advance(turn);},HOLD_MS);else advance(turn);
      }
    }
    catch{finish({session,providerTurnId,calls:[],index:0},true);}
  };
  const open=(data:{threadId:string;cwd:string;dynamicTools?:DynamicTool[]},providerThreadId:string)=>{
    const session:Session={threadId:data.threadId,providerThreadId,tools:new Map((data.dynamicTools??[]).map(t=>[t.name,t]))};
    sessions.set(data.threadId,session);
    io.send({jsonrpc:'2.0',method:N.threadIdentity,params:{threadId:data.threadId,providerThreadId}});
    emit(data.threadId,[{kind:'session.reset'}]);return session;
  };
  const handlers:Record<string,(id:string|number,params:unknown)=>void>={
    [M.initialize]:(id,params)=>{initializeParamsSchema.parse(params);io.sendResult(id,{protocolVersion:PROVIDER_BRIDGE_PROTOCOL_VERSION,capabilities:{grammarVersions:[THREAD_DELTA_GRAMMAR_V3,THREAD_DELTA_GRAMMAR_V3],sessionRestore:true,threadArchive:false,threadRename:false,threadGoalClear:false,fork:'none',approvalEnforcedBy:'runtime',steerMode:'queue'}});},
    [M.modelList]:(id,params)=>{modelListParamsSchema.parse(params);io.sendResult(id,{models:[{...MODEL,model:MODEL.id}],selectedOnlyModels:[]});},
    [M.providerHealth]:(id,params)=>{providerMaintenanceParamsSchema.parse(params);io.sendResult(id,{supported:true,health:{status:'ready',statusMessage:null,accountEmail:null,planLabel:null,installedVersion:null,minimumSupportedVersion:null,canInstall:false,canUpdate:false,loginCommand:null}});},
    [M.threadStart]:(id,params)=>{const data=threadStartParamsSchema.parse(params),session=open(data,`scripted_${randomUUID()}`);io.sendResult(id,{providerThreadId:session.providerThreadId,sessionRestorable:true});if(data.input?.length)startTurn(session,data.input);},
    [M.threadResume]:(id,params)=>{const data=threadResumeParamsSchema.parse(params);open(data,data.providerThreadId);io.sendResult(id,{providerThreadId:data.providerThreadId,sessionRestorable:true});},
    [M.turnStart]:(id,params)=>{const data=turnStartParamsSchema.parse(params),session=sessions.get(data.threadId);if(!session)throw Error('Unknown fixture session');io.sendResult(id,{});startTurn(session,data.input,data.clientRequestId);},
    [M.threadStop]:(id,params)=>{const data=threadStopParamsSchema.parse(params),session=sessions.get(data.threadId);if(session?.turn){if(session.turn.requestId){pending.delete(session.turn.requestId);interactions.delete(session.turn.requestId);}if(data.intent==='interrupt')finish(session.turn,true);}sessions.delete(data.threadId);io.sendResult(id,{});},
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
    const interaction=interactions.get(id);
    if(interaction){interactions.delete(id);if(sessions.get(interaction.session.threadId)===interaction.session)finish(interaction,!!message.error);return;}
    const turn=pending.get(id);if(!turn)return;pending.delete(id);
    if(sessions.get(turn.session.threadId)!==turn.session)return;
    const decoded=message.error?{content:JSON.stringify(message.error),isError:true}:decodeToolCallResponsePayload(message.result);
    // Native tools may express a domain refusal inside a successful RPC envelope.
    let refused=false;try{refused=JSON.parse(decoded.content).ok===false;}catch{}
    const failed=decoded.isError||refused,call=turn.calls[turn.index]!;
    emit(turn.session.threadId,[{kind:'item.close',providerTurnId:turn.providerTurnId,key:turn.key!,status:failed?'failed':'completed',item:{type:'tool',tool:call.tool,server:'bb',args:call.arguments,...(failed?{error:decoded.content}:{result:decoded.content})}}]);
    if(failed){finish(turn,true);return;}turn.index++;advance(turn);
  }
  return {handleLine};
}
export const experimental_providerBridge=experimental_defineProviderBridge(createScriptedBridge());
