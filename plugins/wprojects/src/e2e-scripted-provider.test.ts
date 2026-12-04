import {afterEach, beforeEach, expect, it} from 'vitest';
import {experimental_captureBridgeJsonRpcOutput as capture,experimental_runBridgeConformance as conformance,experimental_createBridgeDeltaEventCollector as collector} from '@get-bb/plugin-sdk/provider-bridge/testing';
import {interactionRequestPayloadSchema} from '@get-bb/plugin-sdk/provider-bridge';
import {z} from 'zod';
import {createScriptedBridge, scriptPrompt} from '../e2e/scripted-provider/bridge';

let output:ReturnType<typeof capture>;
beforeEach(()=>{output=capture();});
afterEach(()=>output.restore());
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
async function start(text:string) {
  const bridge=createScriptedBridge();
  bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:1,method:'thread/start',params:{threadId:'thr_scripted',cwd:'/fixture',instructionMode:'append',options:{permissionMode:'full',permissionScope:'full',approvalReviewer:null,permissionEscalation:null},input:[{type:'text',text,mentions:[]}],dynamicTools:['wprojects_outcome','bb_ask_question'].map(name=>({name,description:name,inputSchema:{type:'object'}}))}}));
  await flush();return bridge;
}
const requests=(messages:Record<string,any>[])=>messages.filter(m=>m.method==='item/tool/call');
it('keeps a real provider question pending until the host interaction response, without a qst tool call',async()=>{
  const host=collector('wprojects-e2e-scripted');
  const bridge=await start(scriptPrompt({kind:'provider-question',prompt:'Choose synthetic fixture colour?'}));
  const messages=output.takeMessages();
  for(const message of messages)host.assembleMessage(message);
  expect(requests(messages)).toEqual([]);
  const request=messages.find(m=>m.method==='interaction/request');expect(request).toBeDefined();
  const params=z.object({threadId:z.string(),turnId:z.string(),payload:interactionRequestPayloadSchema}).parse(request!.params);
  expect(params.payload).toMatchObject({kind:'user_question',questions:[{id:'colour',prompt:'Choose synthetic fixture colour?',options:[{value:'blue',label:'Blue'},{value:'green',label:'Green'}]}]});
  expect(host.assembler.getBbTurnId(params.threadId!,params.turnId!)).toBeDefined();
  expect(messages.flatMap((m:any)=>m.params?.deltas??[]).some((d:any)=>d.kind==='turn.boundary')).toBe(false);
  bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:request!.id,result:{kind:'user_answer',answers:{colour:{selected:['blue']}}}}));await flush();
  expect(output.takeMessages().flatMap((m:any)=>m.params?.deltas??[])).toContainEqual({kind:'turn.boundary',providerTurnId:params.turnId,status:'completed'});
});
it('vouches every native call through a provider turn mapped by the public host assembler',async()=>{
  const host=collector('wprojects-e2e-scripted');
  const bridge=await start(scriptPrompt({kind:'duplicate',prompt:'Exact originating provider turn?'}));
  let mapped:string|undefined;
  for(let i=0;i<2;i++){
    const messages=output.takeMessages();
    for(const message of messages)host.assembleMessage(message);
    const [call]=requests(messages);expect(call).toBeDefined();
    expect(typeof call!.params.turnId).toBe('string');
    const native=host.assembler.getBbTurnId(call!.params.threadId,call!.params.turnId);
    expect(native).toBeDefined();
    if(mapped)expect(native).toBe(mapped);else mapped=native;
    bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:call!.id,result:{success:true,contentItems:[{type:'inputText',text:'{"ok":true}'}]}}));await flush();
  }
  const events=output.takeMessages().flatMap(message=>host.assembleMessage(message));
  expect(events).toContainEqual(expect.objectContaining({type:'turn/completed',scope:expect.objectContaining({turnId:mapped})}));
});
it('keeps the entire 200-code-point prompt and rejects an over-budget fixture before native publication',async()=>{
  const prompt='😀'.repeat(200);
  await start(scriptPrompt({kind:'card',prompt}));
  const [call]=requests(output.takeMessages());
  expect(call!.params.arguments.questions[0].prompt).toBe(prompt);
  // One question, two short option labels, no body/materials/descriptions: the
  // maximum fixture fits the frozen 1000-point total as well as field budgets.
  expect([...prompt+'Approve'+'Revise'].length).toBeLessThanOrEqual(1000);
  expect(()=>scriptPrompt({kind:'card',prompt:prompt+'x'})).toThrow('200 code points');
});
it('waits for actual host responses before each native call and preserves full duplicate prompts',async()=>{
  const prompt='Approve the complete fixture prompt?';
  const bridge=await start(scriptPrompt({kind:'duplicate',prompt}));
  const first=requests(output.takeMessages());
  expect(first).toHaveLength(1);expect(first[0]!.params).toMatchObject({threadId:'thr_scripted',tool:'wprojects_outcome',turnId:expect.any(String),arguments:{kind:'question',question:prompt}});
  bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:first[0]!.id,result:{contentItems:[{type:'inputText',text:'{"ok":true}'}],success:true}}));await flush();
  const next=requests(output.takeMessages());expect(next).toHaveLength(1);expect(next[0]!.params.tool).toBe('bb_ask_question');expect(next[0]!.params.arguments.questions[0].prompt).toBe(prompt);
  bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:next[0]!.id,result:{contentItems:[{type:'inputText',text:'{"id":"qst_actual"}'}],success:true}}));await flush();
  expect(output.takeMessages().flatMap((m:any)=>m.params?.deltas??[])).toContainEqual({kind:'turn.boundary',providerTurnId:first[0]!.params.turnId,status:'completed'});
});
it('stops on native refusal instead of publishing a fabricated success',async()=>{
  const bridge=await start(scriptPrompt({kind:'duplicate',prompt:'Approve?'}));
  const [call]=requests(output.takeMessages());
  bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:call!.id,result:{contentItems:[{type:'inputText',text:'{"ok":false,"refusal":"no-running-turn"}'}],success:true}}));await flush();
  const messages=output.takeMessages();expect(requests(messages)).toEqual([]);
  expect(messages.flatMap((m:any)=>m.params?.deltas??[])).toContainEqual({kind:'turn.boundary',providerTurnId:call!.params.turnId,status:'failed'});
});
it('ordinary input stays offline and makes no tool calls',async()=>{
  await start('A real owner answer was delivered.');
  const messages=output.takeMessages();expect(requests(messages)).toEqual([]);
  expect(messages.flatMap((m:any)=>m.params?.deltas??[])).toContainEqual({kind:'turn.boundary',providerTurnId:expect.any(String),status:'completed'});
});
it('passes public protocol conformance including lifecycle and restart identity',async()=>{
  const bridge=createScriptedBridge();
  const report=await conformance({transport:{send:bridge.handleLine,takeMessages:output.takeMessages},providerId:'wprojects-e2e-scripted',session:{cwd:'/fixture',promptInput:[{type:'text',text:'offline',mentions:[]}],zeroWorkPromptInput:[{type:'text',text:'/noop',mentions:[]}]},timeoutMs:5000});
  expect(report.passed,JSON.stringify(report.results)).toBe(true);
});
it('publishes 201 actual cards before reporting a duplicate of the oldest',async()=>{
  const bridge=await start(scriptPrompt({kind:'history',prompt:'Oldest still-open decision?'}));
  const tools:string[]=[],prompts:string[]=[];
  for(let i=0;i<202;i++) {
    const [call]=requests(output.takeMessages());expect(call).toBeDefined();tools.push(call!.params.tool);
    if(call!.params.tool==='bb_ask_question')prompts.push(call!.params.arguments.questions[0].prompt);
    bridge.handleLine(JSON.stringify({jsonrpc:'2.0',id:call!.id,result:{success:true,contentItems:[{type:'inputText',text:'{"ok":true}'}]}}));
  }
  expect(tools.filter(t=>t==='bb_ask_question')).toHaveLength(201);expect(tools.at(-1)).toBe('wprojects_outcome');expect(prompts[0]).toBe('Oldest still-open decision?');
});
