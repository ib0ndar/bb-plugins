import {ownerActivityFromEvents} from './server/owner-activity';
import { serviceInput } from './server/service-input';
import {collectStateBoundary} from './server/state-boundary';
import {STATE_READ_CALLERS,STATE_RECOVERY_CAUSES} from './state-read-caller';
import {createStateDirtyCounts,STATE_DIRTY_WINDOW_MS} from './server/state-dirty';
import {threadHref} from './thread-href';
import {BOARD_ARCHIVE_MAX,STATE_SECTIONS} from './types';
import {SingleFlight} from './server/single-flight';
import {SendLane} from './server/send-lane';
import {operationLabel} from './server/operation-scheduler';
import { nativeOwnerPrompts } from './server/native-owner-question';
import {readOwnerQuestions} from './server/owner-question-observation';
import {deliveryDescriptor,descriptorPart} from './server/delivery-descriptor';
import { readStatusFields } from './server/read-status';
import { CoalescedTrigger } from './server/coalesced-trigger';
import { deliverySpan, deliveryStep } from './server/delivery-timing';
import { toolSignal, withToolDeadline, waitForToolOwner, beginToolCommit, toolStage, TOOL_TIMEOUT_MS } from './server/tool-deadline';
import { RESULT_PREVIEW_MAX } from './server/report-message';
import {createArchiveClose} from './server/archive-close';
import { spawnFailureMessage } from "./server/spawn-error";
import { AsyncLocalStorage } from "node:async_hooks";
import type { CatalogProvider } from "./profiles-types";
import type { CompletionHost, CompletionEvent, CompletionThread } from "./server/completion-events";
import type { BoardDelivery, PreparedBoard } from "./server/board-attach";
import { ThreadIndex, sameHop, type IndexedRow } from "./server/thread-index";
import { authorityFence, type Fence } from "./server/authority-fence";
import {isOwnerRequest,NativeReplayIncomplete,reduceOutcomeEvents,ReplayAhead,type HostJournal,type OutcomeEvent} from "./server/outcome-host";
import {OUTCOME_PREFIXES,outcomeKey} from "./server/outcomes";
import {TOOL_NAMES} from "./types";
import type {OnceProbe,OnceState} from "./server/once-delivery";
import {nativeQuestion,waitingSchema,questionSchema} from './server/waiting';
import {latestWorkSchema} from './server/work-outcome-view';
import { t as viewText } from "./app/strings";
import { activityFromEvents, createActivityReader } from './server/agent-activity';
import { routeViewSchema, waitingStateFields, agentCountsSchema, runningSlotsSchema } from "./shell-contract";
import { readBatches } from "./server/read-batches";
import { createPlanCache, PLAN_NEUTRAL_CHANGES } from "./server/plan-cache";
import { recoveryCheckpoint } from "./server/maintenance";
import { BACKGROUND_QUIET_WINDOW_MS, BackgroundActivityTracker, hasFreshBackgroundWork } from './background-activity';
import { RpcRefusal, jsonResult } from './server/rpc-refusal';
import { experimental_PluginRpcCallError, experimental_PluginRpcRefusal, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { MODELS_PLUGIN, ModelsRpcError } from "./server/catalog-contract";
import { hostBoundary } from "./server/commit-context";
import { shellRpcFields, ProjectCreateRejected } from "./shell-contract";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { CLOSE_KEYS, parseCompletionEnvelope, parseWakeEnvelope, parseRestartEnvelope, INVALID_SENDER, STATE_CHANNEL, KV_KEYS, REPORT_MAX_CHARS, type AgentThreadContext, type CreateServerAdapter, type IdleSignals, type ModelChoice, type NativePlanResponse, type ProjectConfig, type RecentInput, type RootThread, type ServerAdapter, type SpawnChildArgs, type ThreadInfo, type ThreadMetadata } from "./types";

import { UPWARD_REFUSAL } from './server/router';
import { cliHelp } from "./server/strings";
import { reportAtTurn, type ReportEvent } from "./server/report-history";
import { dropDenyRules, mergeAutoMemoryDirectory, SETTINGS_RELATIVE, type SettingsFile } from "./server/memory-redirect";
import { sourceGuardRuleMatcher } from "./server/source-guard";
import { collectCustody, matchTokens, type CustodyIO } from "./server/close-custody";
import { brainRefs, readBounded, realPath, repoRefs, scanUnits, unitDirs } from "./server/custody-local";
import { SettledReads } from "./server/settled-reads";
import { todoPlanView } from "./app/thread-plans";
import { toolStageSettlement } from "./server/project-state-stages";
import { readStalledTurn } from "./server/stalled-turn";

const input = (text: string) => [{ type: "text" as const, text, mentions: [] }];
const metadataSchema = z.object({ directionQueue: z.object({queueId:z.string(),itemId:z.string(),claimId:z.string()}).optional(), serviceTier: z.string().optional(), coordinatorAttemptId: z.string().optional(), coordinatorBootstrapToken: z.string().optional(), coordinatorBootstrapReleased: z.boolean().optional(), coordinator: z.boolean().optional(), projectChild: z.boolean().optional(), resolved: z.boolean().optional(), resolvedAt: z.number().optional(), autoArchivedAt: z.number().optional(), archiveBlockedReason: z.string().optional(), archiveBlockedAt: z.number().optional(), archiveNotifiedReason: z.string().optional(), reopenPending: z.boolean().optional(), reopenRequestId: z.string().optional(), role: z.string().optional(), coordinatorThreadId: z.string().optional(), parentRole: z.enum(['direction','reviewer']).optional(), directionThreadId: z.string().optional(), reviewFor: z.string().max(128).optional(), createdBy: z.literal('owner').optional(), resolvedBy: z.enum(['app','cli','tool','unknown']).optional(), reopenedBy: z.enum(['app','cli','tool','unknown']).optional(), reopenedAt: z.number().optional(), closeReason: z.literal('quiet').optional(), closedAt: z.number().optional(), verifiedCloseId: z.string().max(128).optional(), closeCustodyId: z.string().max(300).optional(), forwarded: z.boolean().optional(), profileId: z.string().optional(), providerId: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), fallbackFrom: z.string().optional(), spawnAttemptId: z.string().optional() });
const limitValue = z.object({used:z.number(),cap:z.number().optional()});
const limitsSchema = z.object({spawns:limitValue,children:limitValue,perProvider:z.array(z.object({provider:z.string(),used:z.number(),cap:z.number()}))});
const stateBoundaryFields={nextChangeInMs:z.number().positive().optional(),nextChangeKey:z.string().optional()};
const sectionVersionsSchema=z.object(Object.fromEntries(STATE_SECTIONS.map(name=>[name,z.string()])) as Record<import('./types').StateSection,z.ZodString>);
const stateVersionFields={version:z.string().optional(),sectionVersions:sectionVersionsSchema.optional()};
const rotationSchema = z.object({status:z.enum(['ready','unavailable']),usedTokens:z.number().optional(),lastRotatedAt:z.number().optional(),lastHandoff:z.string().optional(),rotations7d:z.number(),samples7d:z.number(),contextP50:z.number().optional(),contextP90:z.number().optional()});
const enabledStateSchema = z.object({...stateBoundaryFields,...waitingStateFields, readSemantics:readStatusFields.readSemantics.optional(),tasksBoard:readStatusFields.tasksBoard.optional(), queues:z.custom<import("./types").QueuesView>().optional(),lastResults:z.record(z.string(),z.string().max(RESULT_PREVIEW_MAX)).optional(), board:z.object({version:z.number(),rules:z.string(),threads:z.array(z.object({id:z.string(),board:z.number().nullable(),rules:z.string().nullable(),behind:z.number().nullable(),signal:z.enum(["available","unavailable","unknown"])}))}).optional(), outcomes:z.record(z.string(),z.object({since:z.number(),route:routeViewSchema.optional(),role:z.string().optional(),taskManaged:z.boolean().optional(),taskStatus:z.enum(["needs-you","working","needs-attention","blocked","ready","done","queued","error"]).optional(),taskReason:z.string().optional(),nextActor:z.string().nullable().optional(),reopenedAt:z.number().optional()})).optional(), helperProgress:z.record(z.string(),z.enum(['result','failure'])).optional(), rotation:rotationSchema.optional(), agents:agentCountsSchema.optional(),running:runningSlotsSchema.optional(),attentionCount:z.number().optional(),rows:z.record(z.string(),z.number()).optional(),directionCutover:z.number().optional(), enabled: z.literal(true), limits: limitsSchema.optional(), next: z.string().nullable(), coordinatorStatus: z.enum(["none", "ready", "missing", "unavailable"]).optional(), message: z.string().optional(), implicitProfile: z.boolean().optional(), rateWindows: z.object({ spawn: z.object({ used: z.number(), cap: z.number(), nextAt: z.number().nullable() }),  }).optional(), reachedCaps: z.array(z.object({ counter: z.string(), used: z.number(), cap: z.number(), path: z.string() })).optional(), projectId: z.string(), coordinatorThreadId: z.string().nullable(), paused: z.boolean(), spawnsUsed: z.number(), brainPath: z.string(), claudeAcceptEditsInPlay: z.boolean(), profilesExcluded: z.number().optional(),memoryRedirectUnavailable: z.array(z.string()).optional(), configurationErrors: z.array(z.string()).optional(), configurationNotices: z.array(z.string()).optional(), ...stateVersionFields });
const stateSchema = z.discriminatedUnion("enabled", [enabledStateSchema, z.object({...stateBoundaryFields, enabled: z.literal(false), projectId: z.string(), next: z.string() })]);
// Versioned answers (README § Versioned state): a caller that sent `known` gets the differing sections or `unchanged`.
const stateDeltaSchema = enabledStateSchema.partial().extend({ enabled: z.literal(true), projectId: z.string(), delta: z.literal(true), changed: z.array(z.enum(STATE_SECTIONS)), settledOutcomes: enabledStateSchema.shape.outcomes, version: z.string(), sectionVersions: sectionVersionsSchema });
const stateUnchangedSchema = z.object({ ...stateBoundaryFields, enabled: z.literal(true), projectId: z.string(), unchanged: z.literal(true), version: z.string(), sectionVersions: sectionVersionsSchema });
const stateAnswerSchema = z.union([stateDeltaSchema, stateUnchangedSchema, stateSchema]);
/** What the state RPCs deliver for one enabled build: versions hash this shape, so a field the schema strips moves no version. */
export const stateWire = (state: import('./types').EnabledProjectState): import('./types').EnabledProjectState | undefined => {
  const parsed = enabledStateSchema.safeParse(state);
  return parsed.success ? parsed.data as import('./types').EnabledProjectState : undefined;// an invalid build is sent unsplit and fails the host's output check, as before
};
const knownSchema = z.object(Object.fromEntries(STATE_SECTIONS.map(name => [name, z.string().max(64).optional()])) as Record<import('./types').StateSection, z.ZodOptional<z.ZodString>>).strict();
export const rpcContract = defineRpcContract({
  ...shellRpcFields,
  boardArchive: {input:z.object({coordinatorId:z.string(),offset:z.number().int().min(0).max(BOARD_ARCHIVE_MAX),limit:z.number().int().min(1).max(BOARD_ARCHIVE_MAX)}).strict(),output:z.object({rows:z.array(z.custom<import('./types').ProjectThread>())})},
  createDirection: {input:z.object({coordinatorId:z.string(),result:z.string(),task:z.string(),profile:z.string().optional()}).strict(),output:z.object({ok:z.literal(true),threadId:z.string()})},
  coordinatorIdentity: { input: z.object({ threadId: z.string() }).strict(), output: z.object({ isCoordinator: z.boolean() }) },
  cardTarget: { input: z.object({ threadId: z.string(), targetId: z.string() }).strict(), output: z.enum(["ready", "missing", "foreign", "malformed"]) },
  childAccess: { input: z.object({ threadId: z.string(), targetId: z.string() }).strict(), output: z.enum(["ready", "missing", "foreign", "malformed"]) },
  projectState: { input: z.object({projectId:z.string().regex(/^proj_[a-zA-Z0-9]+$/),fresh:z.boolean().optional(),caller:z.enum(STATE_READ_CALLERS).optional(),recovery:z.enum(STATE_RECOVERY_CAUSES).optional(),known:knownSchema.optional()}).strict(), output: stateAnswerSchema },
  state: { input: z.object({ threadId: z.string(), fresh: z.boolean().optional(), caller: z.enum(STATE_READ_CALLERS).optional(),recovery:z.enum(STATE_RECOVERY_CAUSES).optional(),known:knownSchema.optional() }).strict(), output: stateAnswerSchema.nullable() },
  setPaused: { input: z.object({ threadId: z.string(), paused: z.boolean() }).strict(), output: stateSchema },
  restart: { input: z.object({ threadId: z.string() }).strict(), output: z.object({ ok: z.literal(true) }) },
});

type PluginSend = {threadId:string;input:Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["input"];reason:string;senderThreadId?:string;sendAt?:number;deliveryId?:string;
/** A continuation is meant to be seen by the owner, not only by the agent: the transcript keeps its text. */
visible?:boolean};
/** A send to the thread itself is user-authored on stock bb (sender == target is dropped), so it goes as agent-only
 * input: the agent reads it, the transcript does not show it. A send to another thread is an agent message. */
const selfSend=(args:{threadId:string;senderThreadId?:string})=>!args.senderThreadId||args.senderThreadId===args.threadId;
const agentOnly=(parts:PluginSend["input"]):PluginSend["input"]=>parts.map(part=>({...part,visibility:"agent-only" as const}));
// One composition boundary for visible work and hidden typed service turns.
const boardDeliveries=new WeakMap<object,BoardDelivery>();
const threadIndexes=new WeakMap<object,ThreadIndex>();
// Every plugin KV access in the server goes through `pluginKv`, so settled reads (README § Settled reads) see each write.
const settledReads=new WeakMap<object,SettledReads>(),settledKv=new WeakMap<object,BbPluginApi["storage"]["kv"]>();
function settledReadsOf(bb:BbPluginApi):SettledReads{
  const kv=bb.storage.kv;let reads=settledReads.get(kv);
  if(!reads)settledReads.set(kv,reads=new SettledReads());
  return reads;
}
/** The only plugin path to `threads.stop` (guarded by a test). */
async function pluginStop(bb:BbPluginApi,threadId:string):Promise<void>{await bb.sdk.threads.stop({threadId});}
function pluginKv(bb:BbPluginApi):BbPluginApi["storage"]["kv"]{
  const kv=bb.storage.kv;let wrapped=settledKv.get(kv);
  if(!wrapped){
    const reads=settledReadsOf(bb);
    wrapped={
      // Unpaced by design: a read-modify-write over KV settles without an event-loop turn inside it. Long walks turn
      // the loop between their units (recoveryCheckpoint), never here (kv-port-atomicity.test.ts).
      get:<T,>(key:string)=>reads.get<T>(key,()=>kv.get<T>(key)),
      set:(key,value)=>reads.write(key,()=>kv.set(key,value),value),
      delete:key=>reads.write(key,()=>kv.delete(key)),
      list:prefix=>reads.list(prefix??'',()=>kv.list(prefix)),
    };
    settledKv.set(kv,wrapped);
  }
  return wrapped;
}
const preparationReuse=(bb:BbPluginApi,dependency:string)=>(joined:boolean)=>{
  bb.log.info('wprojects-host-read '+JSON.stringify({stage:'host.prepare',dependency,reuse:joined?'join':'miss'}));
};
class HostPreparationRefusal extends Error {
  readonly hostPreparationRefusal=true;
  readonly notSent=true;
  constructor(readonly dependency:string,readonly reason:'error'|'identity'|'unloading'){
    super(`Host preparation unavailable (${dependency}, ${reason}). The operation did not begin.`);
  }
}
export function bindBoardDelivery(bb:BbPluginApi,board:BoardDelivery){
  bb=hostBoundary(bb);
  boardDeliveries.set(bb,board);
  bb.onDispose(()=>{boardDeliveries.delete(bb);});
  // Pending-offer cleanup needs the queue; it runs when the thread goes idle, never before a send.
  bb.events.on("thread.idle",({thread})=>board.idle(thread.projectId,thread.id,async()=>(await bb.sdk.threads.queuedMessages.list({threadId:thread.id})).map(row=>row.id)).catch(e=>bb.log.error(String(e))));
  bb.events.on("message.dispatched",({entry})=>board.queued(entry.threadId,entry.id,true).catch(e=>bb.log.error(String(e))));
  bb.events.on("thread.deleted",({thread})=>board.dropPending(thread.id).catch(e=>bb.log.error(String(e))));
  bb.events.on("message.cancelled",({entry})=>board.queued(entry.threadId,entry.id,false).catch(e=>bb.log.error(String(e))));
}
async function boardPrepare(bb:BbPluginApi,id:string):Promise<PreparedBoard>{
  try{return await boardDeliveries.get(bb)?.prepare(id)??{blocks:[]};}catch(error){bb.log.error("Board composition failed: "+String(error));return {blocks:[]};}
}
/** Drops one thread's indexed plugin metadata so the next read asks the host. The index assumes this adapter is
 * the only metadata writer; a test fixture that edits host metadata directly says so through this call. */
export function forgetThreadMetadata(bb:BbPluginApi,id:string):void{threadIndexes.get(hostBoundary(bb))?.forget(id);}
const notFound=(error:unknown)=>error instanceof Error&&/not found|HTTP 404/i.test(error.message);
type HostThread=Pick<Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>,"id"|"projectId"|"parentThreadId"|"title"|"providerId"|"status"|"environmentId"|"archivedAt"|"updatedAt"|"createdAt"|"latestAttentionAt"|"lastReadAt"|"pinnedAt">&{deletedAt?:number|null};
// The raw host status rides along where threadFacts normalises it: the Tasks board shows a failed service turn as Failed.
const indexedRow=(t:HostThread):IndexedRow=>{const facts=threadFacts(t);return {...facts,...(facts.status!==t.status?{hostStatus:t.status}:{}),...(t.deletedAt?{deleted:true}:{})};};
async function hostRow(bb:BbPluginApi,id:string):Promise<IndexedRow|null>{
  try{return indexedRow(await bb.sdk.threads.get({threadId:id}));}catch(error){if(notFound(error))return null;throw error;}
}
/** Resolution actions carry the project shown at click time. Read stock identity
 * directly before each mutation, including writes to a resolved root's children. */
export async function verifyResolutionProject(bb:BbPluginApi, rootId:string, targetId:string, projectId:string):Promise<void> {
  bb = hostBoundary(bb);
  const ids = rootId === targetId ? [targetId] : [rootId,targetId];
  const rows = await Promise.all(ids.map(threadId => bb.sdk.threads.get({threadId})));
  if (rows.some((row,i) => row.id!==ids[i] || row.projectId!==projectId || row.deletedAt!=null)) {
    throw new RpcRefusal('conflict','Thread project changed. Refresh the board.');
  }
}
// Fresh host authority between an index-served claim and its host write, with no scheduler key held: one parallel
// `threads.get` per row the claim decided on (the target and its ancestors up to the caller and the Project chat).
// Every row must still match the claim's capture, never the live index; the fresh rows heal the index either way.
async function verifyAuthority(bb:BbPluginApi,target:string,fence:Fence,environmentId?:string|null):Promise<void>{
  if(!fence())throw Object.assign(Error('Authority revoked before send'),{notSent:true,code:'fenced'});
  const index=threadIndexes.get(hostBoundary(bb)),chain=fence.chain??[],ids=[...new Set([target,...chain.map(hop=>hop.id)])];
  // A failed identity read happens before the host call: nothing was sent, so the caller refunds.
  const rows=await toolStage('host.identity',()=>Promise.all(ids.map(id=>hostRow(bb,id)))).catch((error:unknown)=>{throw Object.assign(error instanceof Error?error:Error(String(error)),{notSent:true});});
  rows.forEach((row,i)=>{if(row)index?.apply(row);else index?.drop(ids[i]!);});
  const fresh=new Map(rows.flatMap(row=>row&&!row.deleted?[[row.id,row] as const]:[]));
  if(ids.some(id=>!fresh.has(id))||chain.some(hop=>!sameHop(hop,fresh.get(hop.id)!))||(environmentId!==undefined&&fresh.get(target)!.environmentId!==environmentId))
    throw Object.assign(Error('Thread identity changed before the host call; nothing was sent. Retry.'),{notSent:true,code:'fenced'});
}
async function boardAccepted(bb:BbPluginApi,id:string,offer:PreparedBoard,result:{delivery:string;queuedMessage?:{id:string}}){
  try{await boardDeliveries.get(bb)?.accepted(id,offer,result);}catch(error){bb.log.error("Board receipt failed: "+String(error));}
}
async function boardClear(bb:BbPluginApi,id:string){await boardDeliveries.get(bb)?.invalidate(id);}
const sendChains=new WeakMap<object,SendLane>();
async function sendInOrder<T>(bb:BbPluginApi,id:string,send:()=>Promise<T>):Promise<T> {
 let lane=sendChains.get(bb);
 if(!lane){lane=new SendLane(()=>performance.now(),(label,waitMs,holdMs)=>{bb.log.info('wprojects-lane '+JSON.stringify({label,key:'thread',waitMs,holdMs}));});sendChains.set(bb,lane);}
 return lane.run(id,send,operationLabel());
}
/** A spawn is not a sent receipt: the board on its first input is accepted once that input is queued or requested. */
async function spawnBoardReceipt(bb:BbPluginApi,threadId:string,offer:PreparedBoard){
  if(!offer.offer)return;
  const queued=await bb.sdk.threads.queuedMessages.list({threadId});
  const pending=queued.find(row=>offer.blocks.every(block=>row.content.some(part=>part.type==='text'&&part.text===block.text)));
  if(pending)return boardAccepted(bb,threadId,offer,{delivery:'queued',queuedMessage:{id:pending.id}});
  const requested=await bb.sdk.threads.events.list({threadId,types:['client/turn/requested'],limit:'1'});
  if(requested.some(e=>e.type==='client/turn/requested'))await boardAccepted(bb,threadId,offer,{delivery:'sent'});
}
/** Plugin deliveries (results, reminders, restarts, rhythm) as ordinary stock sends, queued behind a running turn
 * (`auto` would follow the user's Enter setting and may steer). Their reason and delivery id travel as an agent-only
 * descriptor part (`server/delivery-descriptor.ts`); once-delivery storage de-duplicates. */
async function sendPlugin(bb:BbPluginApi,args:PluginSend,beforeSend?:()=>Promise<void>,fence?:()=>boolean,beforeDispatch?:()=>void) {
  // Anything thrown before the host call proves nothing was sent.
  const notSent=(error:unknown)=>{throw Object.assign(error instanceof Error?error:Error(String(error)),{notSent:true});};
  const trace={target:args.threadId,...(args.deliveryId?{batchId:args.deliveryId}:{}),log:(message:string)=>bb.log.info(message)};
  const ordered=deliverySpan('send-order',trace),self=selfSend(args);
  return sendInOrder(bb,args.threadId,async()=>{
    ordered('ok');
    let offer:Awaited<ReturnType<typeof boardPrepare>>;
    try{offer=await deliveryStep('board-prepare',trace,()=>boardPrepare(bb,args.threadId));if(fence)await verifyAuthority(bb,args.threadId,fence);await deliveryStep('send-ready',trace,async()=>{await beforeSend?.();});}catch(error){return notSent(error);}
    try {
      const end=deliverySpan('sdk-send',trace);
      let result:Awaited<ReturnType<BbPluginApi['sdk']['threads']['send']>>;
      try{
        if(fence&&!fence())throw Object.assign(Error('Authority revoked before send'),{notSent:true,code:'fenced'});
        const parts=[...args.input,descriptorPart({reason:args.reason,...(args.deliveryId?{deliveryId:args.deliveryId}:{})}),...offer.blocks];
        beforeDispatch?.();
        result=await bb.sdk.threads.send({threadId:args.threadId,input:self&&!args.visible?agentOnly(parts):parts,mode:'queue-if-active',...(self?{}:{senderThreadId:args.senderThreadId}),...(args.sendAt!==undefined?{sendAt:args.sendAt}:{})});
        end('ok',result.delivery==='queued'?{queuedId:result.queuedMessage.id,...(typeof result.queuedMessage.createdAt==='number'?{enqueuedAt:result.queuedMessage.createdAt}:{})}:undefined);
      }catch(error){end('error');throw error;}
      await deliveryStep('board-accepted',trace,()=>boardAccepted(bb,args.threadId,offer,result));return result;
    }
    catch (error) {
      if (error instanceof Error && error.message === "HTTP 400: Sender thread is invalid") throw Object.assign(error,{code:INVALID_SENDER});
      throw error;
    }
  });
}
async function sendOwnerVisible(bb:BbPluginApi,args:Parameters<BbPluginApi['sdk']['threads']['send']>[0],signal?:AbortSignal,fence?:()=>boolean) {
  return sendInOrder(bb,args.threadId,async()=>{
    try {
      const offer=await boardPrepare(bb,args.threadId);
      if(fence)await verifyAuthority(bb,args.threadId,fence);
      // The host answers an abandoned call at once and drops its result; after the wait and the board read, nothing may still send.
      if(signal?.aborted)throw Object.assign(Error('Send aborted by the caller before the host call'),{name:'AbortError',notSent:true});
      try { beginToolCommit(TOOL_NAMES.send); }
      catch (error) { throw Object.assign(error instanceof Error ? error : Error('Send cancelled before the host call'), { notSent: true }); }
      if(fence&&!fence())throw Object.assign(Error('Authority revoked before send'),{notSent:true,code:'fenced'});
      const result=await bb.sdk.threads.send({...args,input:[...args.input,...offer.blocks]});
      await boardAccepted(bb,args.threadId,offer,result);return result;
    }
    catch(error) {
      if(error instanceof Error && error.message==='HTTP 400: Sender thread is invalid')throw Object.assign(error,{code:INVALID_SENDER});
      throw error;
    }
  });
}

const RESTART_SEED_PREFIX=KV_KEYS.restartSeedPrefix;
const restartSeedSchema=z.object({threadId:z.string(),projectId:z.string(),envelope:z.unknown(),deliveryId:z.string(),cleared:z.boolean()});
const restarting=new Map<string,Promise<void>>();
async function resumeRestartSeed(bb:BbPluginApi,pending:z.infer<typeof restartSeedSchema>):Promise<void> {
  const active=restarting.get(pending.threadId);if(active)return active;
  const run=(async()=>{
    const id=pending.threadId,key=RESTART_SEED_PREFIX+id;
    // Activation may only deliver a seed for an already-cleared context. Never restart later.
    if(!pending.cleared){await pluginKv(bb).delete(key);return;}
    let thread;
    try {thread=await bb.sdk.threads.get({threadId:id});}
    catch(error){if(error instanceof Error && /HTTP 404\b/.test(error.message)){await pluginKv(bb).delete(key);return;}throw error;}
    if(thread.archivedAt!=null){await pluginKv(bb).delete(key);return;}
    let envelope;
    try {envelope=parseRestartEnvelope(pending.envelope);}
    catch(error){await pluginKv(bb).delete(key);throw error;}
    // The durable request is the receipt if a process died after send but before clearing pending.
    let beforeSeq:string|undefined,delivered=false;
    for(;;) {
      const events=await bb.sdk.threads.events.list({threadId:id,types:['client/turn/requested'],order:'desc',limit:'100',...(beforeSeq?{beforeSeq}:{})});
      if(events.some(e=>e.type==='client/turn/requested'&&deliveryDescriptor(e.data)?.deliveryId===pending.deliveryId)){delivered=true;break;}
      if(events.length<100)break;beforeSeq=String(events[events.length-1]!.seq);
    }
    if(!delivered)await sendPlugin(bb,{threadId:id,input:input(JSON.stringify(envelope)),reason:'context-restart',deliveryId:pending.deliveryId});
    await pluginKv(bb).delete(RESTART_SEED_PREFIX+id);
  })();restarting.set(pending.threadId,run);
  try{await run;}finally{restarting.delete(pending.threadId);}
}


// Persisted event sequence is the turn key, rather than status/updatedAt or text.
// It survives context clearing and distinguishes two turns with identical output.
async function completedTurn(bb: BbPluginApi, id: string): Promise<number | null> {
  const events = await bb.sdk.threads.events.list({ threadId: id, types: ["turn/completed"], order: "desc", limit: "1" });
  const event = events[0];
  return event?.type === "turn/completed" && event.data.status === "completed" ? event.seq : null;
}
export async function threadExecutionDetails(bb: BbPluginApi, id: string) {
  const options = await bb.sdk.threads.defaultExecutionOptions({threadId:id}).catch(() => null);
  return options ? {model:options.model, effort:options.reasoningLevel, serviceTier:options.serviceTier} : null;
}
// Direct and aggregate reads share the facts used by eligibility and revision guards.
function threadFacts(thread: Pick<Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>,
  "id"|"projectId"|"parentThreadId"|"title"|"providerId"|"status"|"environmentId"|"archivedAt"|"updatedAt"|"createdAt"|"latestAttentionAt"|"lastReadAt"|"pinnedAt">) {
  return {id:thread.id,projectId:thread.projectId,parentThreadId:thread.parentThreadId,title:thread.title,providerId:thread.providerId,
    status:thread.status,
    environmentId:thread.environmentId,archivedAt:thread.archivedAt,updatedAt:thread.updatedAt,
    createdAt:thread.createdAt,latestAttentionAt:thread.latestAttentionAt,isUnread:(thread.lastReadAt??0)<thread.latestAttentionAt,pinned:!!thread.pinnedAt};
}
async function threadInfo(bb: BbPluginApi, id: string): Promise<ThreadInfo> {
  const thread = await bb.sdk.threads.get({ threadId: id });
  const [options, turn] = await Promise.all([
    bb.sdk.threads.defaultExecutionOptions({ threadId: id }),
    completedTurn(bb, id),
  ]);
  return {...threadFacts(thread),model:options?.model??null,effort:options?.reasoningLevel??null,
    permissionMode:options?.permissionMode??null,serviceTier:options?.serviceTier,turn};
}

// Owner-approved rebuildable directories only; trailing slashes exclude similarly named files.
const ARCHIVE_REBUILDABLE_DIRS = [".codegraph/", "plugins/projects/dist/", "plugins/projects/node_modules/"] as const;

const execGit = promisify(execFile);
/** Read-only git query in a bb-managed worktree; rejects on failure, on `signal` or after 15 s. */
const gitOutput = async (args: string[], signal?: AbortSignal) => (await execGit("git", args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal })).stdout;
const WORKTREE_BASE = "refs/heads/main";
/** Why a worktree at `path` holds work that archive would lose, or null; rejects when git cannot read it. */
async function unlandedWork(path: string, signal?: AbortSignal): Promise<{ reason: string; commits?: true } | null> {
  const git = (...args: string[]) => gitOutput(["-C", path, ...args], signal);
  // The plugin's own auto-memory redirect file (project-memory) is plumbing, not work: it never blocks an archive.
  const plumbing = ["--", ".", `:(exclude)${SETTINGS_RELATIVE}`];
  // List files: --directory can collapse allowed output into an unallowlisted parent (plugins/).
  const ignored = await git("ls-files", "--others", "--ignored", "--exclude-standard", "-z", ...plumbing);
  if (ignored.split("\0").some(file => file && !ARCHIVE_REBUILDABLE_DIRS.some(dir => file.startsWith(dir)))) return { reason: "its worktree contains ignored files that would be deleted" };
  if ((await git("status", "--porcelain", "--untracked-files=normal", ...plumbing)).trim()) return { reason: "its worktree has uncommitted changes" };
  if ((await git("rev-list", "--count", `${WORKTREE_BASE}..HEAD`)).trim() !== "0") return { reason: `its branch has commits not merged into ${WORKTREE_BASE}`, commits: true };
  return null;
}

function rootThreadRow(t: { id: string; projectId: string; parentThreadId: string | null; status: RootThread["status"]; updatedAt: number; pinnedAt: number | null; archivedAt: number | null; activeBackgroundAgentCount?: number; providerId?: string }): RootThread {
  return { id: t.id, projectId: t.projectId, parentThreadId: t.parentThreadId, status: t.status, updatedAt: t.updatedAt, pinned: !!t.pinnedAt, archivedAt: t.archivedAt, backgroundAgents: t.activeBackgroundAgentCount, providerId: t.providerId };
}

const EVENT_PAGE_SIZE = 100;
const RECENT_INPUT_HEAD = 200;
const RECENT_INPUT_WINDOW = 20;
const SENDER_WRAPPER = /^\[bb message from thread:[^\]]*\]\s*/;
const PUBLISH_WINDOW_MS = 250;

async function* reportEvents(bb: BbPluginApi, threadId: string, target: number): AsyncGenerator<ReportEvent> {
  let cursor = 0;
  for (;;) {
    const page = await bb.sdk.threads.events.list({threadId, afterSeq:String(cursor), order:'asc', limit:String(EVENT_PAGE_SIZE), types:['turn/started','item/completed','turn/completed']});
    const before = cursor;
    for (const event of page) {
      if (event.seq <= cursor) continue;
      cursor = event.seq;
      if (cursor > target) return;
      if ('parentToolCallId' in event.data && event.data.parentToolCallId) continue;
      const turn = event.scope.kind === 'turn' ? event.scope.turnId : 'thread';
      if (event.type === 'turn/started') yield {seq:event.seq,kind:'start',turn};
      if (event.type === 'item/completed' && event.data.item.type === 'agentMessage' && !event.data.item.parentToolCallId)
        yield {seq:event.seq,kind:'message',turn,text:event.data.item.text};
      if (event.type === 'turn/completed') yield {seq:event.seq,kind:'end',turn,status:event.data.status};
    }
    if (page.length < EVENT_PAGE_SIZE || cursor === before || cursor >= target) return;
  }
}

async function stopFailedChild(bb: BbPluginApi, id: string, cause: unknown): Promise<never> {
  let stopped = false;
  try { await pluginStop(bb, id); stopped = true; } catch { /* Preserve identity even if stop fails. */ }
  const message = spawnFailureMessage(cause);
  bb.log.warn(`WProjects failed spawn created child ${id}; stopped=${stopped}; cause=${message}`);
  throw Object.assign(new Error(message, { cause }), { createdThreadId: id });
}

// A spawn response can fail after persistence. Correlate the preassigned receipt before retrying.
async function recoverThrownSpawn(bb: BbPluginApi, args: SpawnChildArgs, attempt: string, cause: unknown): Promise<never> {
  let found: string | undefined;
  try {
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.threads.list({ projectId: args.projectId, includeHidden: true, offset, limit: 200 });
      for (const t of page) if (t.parentThreadId === args.coordinatorThreadId) {
        const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: t.id });
        if (metadata.spawnAttemptId === attempt) { found = t.id; break; }
      }
      if (found || page.length < 200) break;
    }
  } catch {
    // Failed readback cannot establish absence; do not risk a duplicate spawn.
    throw Object.assign(new Error("Spawn outcome could not be established", { cause }), { spawnOutcomeUnknown: true });
  }
  if (found) return stopFailedChild(bb, found, cause);
  throw cause;
}

// Omitting this SDK field lets the host select remembered execution defaults.
async function spawnTier(bb: BbPluginApi, providerId: string, tier?: string, profileId?: string, preparedProviders?:Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["list"]>>): Promise<{serviceTier?: string}> {
  if (tier !== undefined) {
    if (tier !== "default" && (await bb.sdk.system.config()).generalSettings.allowFastServiceTier === false) {
      const target = profileId ? `profile ${profileId}` : "the requested configuration";
      throw Object.assign(new Error(`Fast service tier is disabled in bb settings (Allow Fast Service Tier); enable it or remove serviceTier from ${target}`), {spawnPreflightRefusal:true as const});
    }
    return {serviceTier:tier};
  }
  const provider = (preparedProviders??await bb.sdk.providers.list()).find(p => p.id === providerId);
  if (!provider) throw new Error(`Provider ${providerId} is unavailable`);
  if (!provider.serviceTiers?.length) return {};
  if (!provider.serviceTiers.some(t => t.id === "default")) throw new Error(`Provider ${providerId} has no explicit default service tier`);
  return {serviceTier:"default"};
}

type ProviderRow = Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["list"]>>[number];
type ModelsRead = () => ReturnType<BbPluginApi["sdk"]["providers"]["models"]>;
const PERMISSION_RANK = ["accept-edits", "auto", "full"];
/** One provider's catalog entry from bb's list row and its one model read (any-provider-spawn D1–D2). A read that throws
 * is `models-failed:failed`; `selectedOnlyModels` are agent models outside the configured list, which the host accepts on
 * create (`thread-create.ts`), so they count as listed. */
export async function catalogEntry(p: ProviderRow, read: ModelsRead | undefined): Promise<CatalogProvider> {
  const base = { id: p.id, available: p.available, scope: p.capabilities.modelCatalogScope,
    ...(p.reasoningLevels?.length ? { reasoningLevels: p.reasoningLevels.map(l => l.id) } : {}),
    ...(p.family === "acp" ? { permissionEnforcement: "agent-enforced" as const } : {}),
    serviceTiers: p.serviceTiers?.map(t => ({ id: t.id, label: t.label })) };
  if (!read) return { ...base, state: "unavailable", permissionModes: [], models: [] };
  let options: Awaited<ReturnType<ModelsRead>>;
  try { options = await read(); }
  catch { return { ...base, state: "models-failed", loadError: { code: "failed", message: "provider model read failed" }, permissionModes: [], models: [] }; }
  if (options.modelLoadError) {
    const detail = (options.modelLoadError.detail ?? options.modelLoadError.code).replace(/\s+/g, " ").trim();
    return { ...base, state: "models-failed", loadError: { code: options.modelLoadError.code, message: detail.length > 200 ? detail.slice(0, 199) + "…" : detail }, permissionModes: [], models: [] };
  }
  const permissionModes = p.capabilities.permissionModes.filter(mode => PERMISSION_RANK.indexOf(mode) <= PERMISSION_RANK.indexOf(options.permissionCeiling));
  const models = [...options.models, ...options.selectedOnlyModels.filter(m => !options.models.some(x => x.model === m.model))].map(m => ({
    model: m.model, isDefault: m.isDefault, defaultReasoningEffort: m.defaultReasoningEffort, reasoningDiscovery: m.reasoningDiscovery,
    supportedReasoningEfforts: m.supportedReasoningEfforts.map(e => ({ reasoningEffort: e.reasoningEffort, description: e.description })) }));
  return { ...base, state: "ready", permissionModes, models };
}

// Only a leaf (spawned under a direction) asks for the native notice; a direction and the coordinator chat stay "off".
// A leaf reports through the stock parent notice; a direction reports with its outcome, so its notice stays off.
export function buildChildSpawn(args: SpawnChildArgs, hostId: string) {
  return { projectId: args.projectId,
    environment: { type: "host" as const, hostId, workspace: { type: "managed-worktree" as const,
      baseBranch: args.baseBranch ? { kind: "named" as const, name: args.baseBranch } : { kind: "default" as const } } },
    parentThreadId: args.directionThreadId ?? args.coordinatorThreadId, parentNotifications: args.directionThreadId ? "auto" as const : "off" as const,
    ...(args.ownerPrompt ? {} : { senderThreadId: args.senderThreadId ?? args.coordinatorThreadId }),
    title: args.title, prompt: args.prompt, providerId: args.providerId, model: args.model,
    ...(args.effort !== null ? { reasoningLevel: args.effort } : {}), ...(args.serviceTier !== undefined ? {serviceTier:args.serviceTier} : {}), ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
    pluginMetadata: { ...args.metadata } };
}

// Cached thread reads: enrichment, identity, ancestry and idle signals. Only aggregate reads reuse enrichment.
function createThreadReads(bb: BbPluginApi) {
  const backgroundActivity = new BackgroundActivityTracker();
  type ListRow = Awaited<ReturnType<typeof bb.sdk.threads.list>>[number];
  const projects = new Map<string, string>();
  const settled = settledReadsOf(bb);
  const listPages = async (projectId: string, archived?: false) => {
    const rows: ListRow[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.threads.list({ projectId, limit: 200, offset, includeHidden: true, ...(archived === false ? { archived } : {}) });
      rows.push(...page);
      if (page.length < 200) break;
    }
    return rows;
  };
  const listAll = (projectId: string) => listPages(projectId);
  // One read pass (a project-state build) lists each project once; consumers share the rows. A pass is closed when its build
  // ends, and a closed pass is never read: work that inherited the store (serial jobs, timers) lists afresh.
  // A row pass (`rowPass`) adds the rows of named threads, read with `threadIds` instead of listing the project.
  // Inside a project display build (`SettledReads.display`) every pass shares the build's listing, which reads live threads
  // only (README § Settled reads): the display observation opens its own pass, and it lists nothing again.
  type Pass = { open: boolean; build?: object; rows: Map<string, Promise<ListRow[]>>; byId?: { projectId: string; rows: Map<string, Promise<ListRow | undefined>> } };
  const builds = new WeakMap<object, Map<string, Promise<ListRow[]>>>();
  const listingsOf = (pass: Pass) => { if (!pass.build) return pass.rows; let rows = builds.get(pass.build); if (!rows) builds.set(pass.build, rows = new Map()); return rows; };
  const passes = new AsyncLocalStorage<Pass>();
  const livePass = (): Pass | undefined => { const pass = passes.getStore(); return pass?.open ? pass : undefined; };
  const listingPass = async <T>(job: () => Promise<T>): Promise<T> => {
    if (livePass()) return job();
    const pass: Pass = { open: true, build: settled.displayBuild(), rows: new Map() };
    try { return await passes.run(pass, job); } finally { pass.open = false; pass.rows.clear(); }
  };
  // Starts work that outlives the build (reconcile, outcome scans, their timers) without the pass in its async context.
  // It also leaves a display build: its listings are not settled.
  const outsideListingPass = <T>(job: () => T): T => passes.exit(() => settled.outsideDisplay(job));
  // The display observation opens its own pass but stays in its display build.
  const observationPass = <T>(job: () => T): T => passes.exit(job);
  const listProject = (projectId: string): Promise<ListRow[]> => {
    const pass = livePass();
    if (!pass) return listAll(projectId);
    const listings = listingsOf(pass);
    let rows = listings.get(projectId);
    if (!rows) {
      const read = rows = pass.build ? settledListing(projectId) : listAll(projectId);
      listings.set(projectId, read);
      read.catch(() => { if (listings.get(projectId) === read) listings.delete(projectId); });
    }
    return rows;
  };
  // bb-core's project listing order (db `buildActiveProjectThreadOrderBy`): pinned rows by pin key and id, then newest first.
  // A display build's rows follow it whether they came from one listing or from live rows plus kept archived ones.
  const pinned = (t: ListRow) => t.pinnedAt != null, text = (x: string, y: string) => x < y ? -1 : x > y ? 1 : 0;
  const listingOrder = (a: ListRow, b: ListRow) => pinned(a) !== pinned(b) ? (pinned(a) ? -1 : 1)
    : pinned(a) ? text(a.pinSortKey ?? '', b.pinSortKey ?? '') || text(a.id, b.id)
    : b.createdAt - a.createdAt || text(b.id, a.id);
  const keepRow = (t: ListRow, mark: number) => { const epoch = settled.epoch(t.id); if (epoch <= mark) settled.keepFact('row', t.id, '', epoch, t); };
  // Rows a build took from the kept facts instead of the host. They are fit to display, never to prove anything about
  // the host now (a display stamp needs a row this build read: `displayOutcomeHost`).
  const snapshots = new WeakSet<ListRow>();
  // Live rows are read fresh; archived rows come from the kept facts. An archived id without a kept row (a host event
  // dropped it) and a live id that left the live listing (archived, moved, deleted) are read by name. Without usable
  // membership (cold, expired, refresh) the whole project is listed and seeds it. Same rows, in the listing's order.
  // Host events that arrive while the build reads are carried into the membership it keeps (`membershipRead`).
  const settledListing = async (projectId: string): Promise<ListRow[]> => {
    const kept = settled.membership(projectId), mark = settled.mark(), read = settled.membershipRead(projectId);
    try {
      if (!kept) {
        const rows = await listAll(projectId);
        // Every row read heals the index, as a named read does.
        for (const t of rows) { index.apply(indexedRow(t)); if (t.archivedAt != null) keepRow(t, mark); }
        settled.keepMembership(read, rows.flatMap(t => t.archivedAt != null ? [t.id] : []), rows.flatMap(t => t.archivedAt == null ? [t.id] : []), true);
        return rows.sort(listingOrder);
      }
      const live = await listPages(projectId, false), liveIds = new Set(live.map(t => t.id));
      const archived = new Map<string, ListRow>(), unknown: string[] = [];
      for (const id of kept.archived) if (!liveIds.has(id)) {
        const hit = settled.fact('row', id, '');
        if (hit) { const t = hit.value as ListRow; snapshots.add(t); archived.set(id, t); } else unknown.push(id);
      }
      for (const id of kept.live) if (!liveIds.has(id)) unknown.push(id);
      for (const t of unknown.length ? await readNamed(projectId, unknown) : []) {
        if (liveIds.has(t.id)) continue;
        if (t.archivedAt != null) { archived.set(t.id, t); keepRow(t, mark); } else { live.push(t); liveIds.add(t.id); }
      }
      settled.keepMembership(read, archived.keys(), liveIds, false);
      for (const t of live) index.apply(indexedRow(t));
      return [...live, ...archived.values()].sort(listingOrder);
    } finally { settled.abandonMembership(read); }
  };
  // One `threads.list` per 200 named ids: the full list rows (signals included), not a project listing. The host leaves
  // unknown and deleted ids out; rows outside the asked ids are ignored. Every row read heals the index.
  const readNamed = async (projectId: string, ids: readonly string[]): Promise<ListRow[]> => {
    const asked = new Set(ids);
    const chunks = Array.from({ length: Math.ceil(ids.length / 200) }, (_, i) => ids.slice(i * 200, i * 200 + 200));
    const rows = (await readBatches(chunks, threadIds => bb.sdk.threads.list({ projectId, threadIds, includeHidden: true, offset: 0, limit: threadIds.length }), NAMED_ROW_CONCURRENCY)).flat().filter(t => asked.has(t.id));
    for (const t of rows) index.apply(indexedRow(t));
    return rows;
  };
  const passRows = (named: NonNullable<Pass['byId']>, ids: readonly string[]): Promise<Map<string, ListRow>> => {
    const missing = [...new Set(ids)].filter(id => !named.rows.has(id));
    if (missing.length) {
      const read = readNamed(named.projectId, missing);
      for (const id of missing) named.rows.set(id, read.then(rows => rows.find(t => t.id === id)));
      read.catch(() => { for (const id of missing) named.rows.delete(id); });
    }
    return Promise.all(ids.map(async id => [id, await named.rows.get(id)] as const)).then(rows => new Map(rows.flatMap(([id, t]) => t ? [[id, t] as const] : [])));
  };
  // Reads the named threads of one project once, applies them to the index and runs `job` in a listing pass whose
  // idle signals for that project come from these rows (an id not named yet costs one more named read, never a listing).
  const rowPass = <T>(projectId: string, ids: readonly string[], job: () => Promise<T>): Promise<T> => listingPass(async () => {
    const pass = livePass()!;
    if (pass.byId?.projectId !== projectId) pass.byId = { projectId, rows: new Map() };
    // A display build's listing is its fresh row read: named rows come from it, and only ids it lacks are read by name.
    const listed = pass.build ? listingsOf(pass).get(projectId) : undefined;
    if (listed) for (const t of await listed) if (!pass.byId.rows.has(t.id)) pass.byId.rows.set(t.id, Promise.resolve(t));
    // A failed read fails the job: the report built on those rows would show false signals (a hidden question) as complete.
    await toolStage('rows.read', () => passRows(pass.byId!, ids));
    return job();
  });
  type Execution = Awaited<ReturnType<typeof bb.sdk.threads.defaultExecutionOptions>>;
  const execution = new Map<string, {key:string;at:number;read:Promise<Execution>}>();
  const turns = new Map<string, {key:string;read:Promise<number|null>}>();
  const invalidate = (id:string) => { execution.delete(id); turns.delete(id); };
  // Active output changes updatedAt constantly; a completion can change only after a turn ends.
  // Idle updatedAt catches a full active->idle cycle between polls. It is never the turn id. No TTL: thread.idle/active drop it.
  const turnOf = (t: Pick<ThreadInfo,'id'|'status'|'updatedAt'>): Promise<number|null> => {
    const turnKey = JSON.stringify([t.status,t.status === "idle" || t.status === "error" ? t.updatedAt : null]);
    let completion = turns.get(t.id);
    if (!completion || completion.key !== turnKey) {
      completion = {key:turnKey,read:completedTurn(bb,t.id)};
      turns.set(t.id,completion);
      const entry = completion;
      void completion.read.catch(() => { if (turns.get(t.id) === entry) turns.delete(t.id); });
    }
    return completion.read;
  };
  const enrich = async (t: ListRow): Promise<ThreadInfo> => {
    projects.set(t.id,t.projectId);
    // Row changes invalidate choices; TTL also catches inherited host default changes.
    const key = JSON.stringify([t.providerId,t.status,t.updatedAt,t.archivedAt]);
    // A display build keeps an archived thread's options with its row (README § Settled reads): no TTL, a host event drops them.
    const frozen = t.archivedAt != null && livePass()?.build !== undefined, epoch = settled.epoch(t.id);
    const hit = frozen ? settled.fact('options', t.id, key) : undefined;
    if (hit) return hit.value as ThreadInfo;
    let options = execution.get(t.id);
    // A miss keeps what the host says now: never options read before the event or refresh that caused the miss.
    if (frozen || !options || options.key !== key || Date.now()-options.at >= 60_000) {
      options = {key,at:Date.now(),read:bb.sdk.threads.defaultExecutionOptions({threadId:t.id})};
      execution.set(t.id,options);
      const entry = options;
      void options.read.catch(() => { if (execution.get(t.id) === entry) execution.delete(t.id); });
    }
    const [o,turn] = await Promise.all([options.read,turnOf(t)]);
    const info: ThreadInfo = {...threadFacts(t),model:o?.model ?? null,
      effort:o?.reasoningLevel ?? null,permissionMode:o?.permissionMode ?? null,serviceTier:o?.serviceTier,turn};
    if (frozen) settled.keepFact('options', t.id, key, epoch, info);
    return info;
  };
  // Events cover a rapid active->idle cycle even with identical row timestamps.
  bb.events.on("thread.idle", ({thread}) => { invalidate(thread.id); });
  bb.events.on("thread.active", ({thread}) => { invalidate(thread.id); });
  bb.onDispose(() => { execution.clear(); turns.clear(); projects.clear(); });
  const getThread = async (id: string) => {
    // Only an actual absent thread is null; permission/transport errors stay errors.
    try { return await threadInfo(bb, id); }
    catch (error) { if (error instanceof Error && /not found|HTTP 404/i.test(error.message)) return null; throw error; }
  };
  // Rows, ancestry and plugin metadata for authority come from the plugin-owned index (see README § Thread index).
  const index = new ThreadIndex({
    // Built inside a listing pass, the index shares that pass's project listing. The archived listing is read once, for the
    // full project graph only.
    list: async (projectId, archived) => {
      if (!archived) return (await listProject(projectId)).map(indexedRow);
      const rows: IndexedRow[] = [];
      for (let offset = 0; ; offset += 200) {
        const page = await bb.sdk.threads.list({ projectId, archived, offset, limit: 200, includeHidden: true });
        rows.push(...page.map(indexedRow));
        if (page.length < 200) return rows;
      }
    },
    get: id => hostRow(bb, id),
    metadata: threadId => bb.sdk.threads.getPluginMetadata({ threadId }),
    metadataBatch: async ids => {
      // SDK accepts 1–200 IDs per call.
      const rows: Record<string, Record<string, unknown>> = {};
      for (let offset = 0; offset < ids.length; offset += 200)
        for (const row of (await bb.sdk.threads.experimental_listPluginMetadata({threadIds:ids.slice(offset,offset+200)})).threads) rows[row.threadId] = row.metadata;
      return rows;
    },
  });
  threadIndexes.set(bb, index);
  const indexThread = ({thread}: {thread: HostThread}) => { index.apply(indexedRow(thread)); };
  for (const name of ["thread.created","thread.active","thread.idle","thread.failed","thread.archived","thread.unarchived","experimental_thread.parentChanged","experimental_thread.events"] as const) bb.events.on(name, indexThread);
  bb.events.on("thread.deleted", ({thread}) => { index.apply({...indexedRow(thread), deleted: true}); });
  // Any host event for a thread can change its native plan (revision, attention, queue failure): drop its settled plan.
  for (const name of ["thread.created","thread.active","thread.idle","thread.failed","thread.archived","thread.unarchived","experimental_thread.parentChanged","experimental_thread.events","interaction.pending"] as const) bb.events.on(name, ({thread}) => { settled.threadChanged(thread.id, thread.projectId); });
  bb.events.on("thread.deleted", ({thread}) => { settled.threadGone(thread.id); });
  for (const name of ["message.queued","message.dispatched","message.cancelled"] as const) bb.events.on(name, ({entry}) => { settled.threadChanged(entry.threadId); });
  bb.onDispose(() => { threadIndexes.delete(bb); index.clear(); settled.clear(); });
  const getThreadIdentity = async (id:string) => {
    const t = await index.row(id);
    return t ? {id:t.id,projectId:t.projectId,parentThreadId:t.parentThreadId} : null;
  };
  const threadRow = (id:string) => index.row(id);
  const isDescendant = (id: string, ancestor: string) => index.isDescendant(id, ancestor);
  const childRows = async (id: string, projectId?: string, known?: ThreadInfo) => {
    const parent = known ?? await getThreadIdentity(id);
    if (!parent && !projectId) return [];
    const all = await listProject(parent?.projectId ?? projectId!);
    const ids = new Set([id]);
    if (!parent) for (const t of all) {
      const meta = await bb.sdk.threads.getPluginMetadata({ threadId: t.id });
      if (meta.projectChild === true && meta.coordinatorThreadId === id) ids.add(t.id);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of all) if (t.parentThreadId && ids.has(t.parentThreadId) && !ids.has(t.id)) { ids.add(t.id); changed = true; }
    }
    const members = all.filter(t => t.id !== id && ids.has(t.id));
    // Prune removed/reparented rows; cache lifetime is the adapter lifetime.
    const listed = new Set(all.map(t => t.id));
    for (const t of all) projects.set(t.id,t.projectId);
    for (const [threadId, project] of projects) if (project === (parent?.projectId ?? projectId) && !listed.has(threadId)) {
      projects.delete(threadId); invalidate(threadId);
    }
    return members;
  };
  const listChildFacts = async (id: string, projectId?: string): Promise<ThreadInfo[]> =>
    (await toolStage('listChildren.index',()=>index.children(id,projectId))).map(t=>({...t,model:null,permissionMode:null,turn:null}));
  const listChildren = async (id: string, projectId?: string, known?: ThreadInfo) => {
    const members = await toolStage('listChildren.pages',()=>childRows(id,projectId,known));
    return toolStage('listChildren.enrich',async()=>{
      const result: ThreadInfo[] = [];
      // Bound cold-start pressure instead of launching 80 loopback calls at once.
      for (let offset=0;offset<members.length;offset+=8) result.push(...await Promise.all(members.slice(offset,offset+8).map(enrich)));
      return result;
    });
  };
  async function readIdleSignals(ids: string[], inspectQueues: boolean | 'workspace' = true) {
    const result: Record<string,IdleSignals> = {};
    const grouped = new Map<string,string[]>();
    for (const id of ids) {
      result[id] = {pending:false,busy:true};
      try { const projectId = projects.get(id) ?? (await index.row(id))?.projectId; if (!projectId) continue; grouped.set(projectId,[...(grouped.get(projectId) ?? []),id]); } catch { /* Conservative pause for this row. */ }
    }
    // Board helper proofs need service rows too: queuedWork excludes them.
    // Keep only candidate presence, never unrelated prompt payloads or a cache.
    const queuedIds = new Set<string>();
    if (inspectQueues === 'workspace') {
      try {
        const candidates = new Set(ids);
        for (const row of await bb.sdk.threads.queue.list()) if (candidates.has(row.threadId)) queuedIds.add(row.threadId);
      } catch { return result; } // Every candidate stays busy on an unreadable batch.
    }
    for (const [projectId, members] of grouped) {
      try {
        const named = livePass()?.byId;
        const rows = named?.projectId === projectId ? await passRows(named, members) : new Map((await listProject(projectId)).map(t => [t.id, t] as const));
        await readBatches(members, async id => {
          const t = rows.get(id); if (!t) return;
          try {
            const hasLiveQueueRow = inspectQueues === 'workspace' ? queuedIds.has(id) : inspectQueues && (await bb.sdk.threads.queuedMessages.list({threadId:id})).length > 0;
            const evaluatedAt=Date.now();
            const commands=t.activity.activeBackgroundCommandCount, agents=t.activity.activeBackgroundAgentCount, since=backgroundActivity.observe(t.id,commands,agents,t.updatedAt,evaluatedAt);
            if(t.status==='idle'&&commands+agents>0)collectStateBoundary('background-quiet',t.id,Math.max(t.updatedAt,since)+BACKGROUND_QUIET_WINDOW_MS,evaluatedAt);
            result[id] = {...(commands+agents>0?{background:{commands,agents,since}}:{}),backgroundRunning:hasFreshBackgroundWork({backgroundCommands:commands,backgroundAgents:agents,updatedAt:t.updatedAt,backgroundActivityAt:since},evaluatedAt),pending:t.hasPendingInteraction,queuedWork:t.queuedWork,busy:t.queuedWork !== 'none' || hasLiveQueueRow || t.activity.activeBackgroundCommandCount > 0 || t.activity.activeBackgroundAgentCount > 0};
          } catch { /* One unavailable queue cannot break the project read model. */ }
        });
      } catch (error) { if(livePass()?.byId?.projectId===projectId)throw error; /* Legacy listing readers retain conservative pause. */ }
    }
    return result;
  }
  const passRow=(id:string)=>livePass()?.byId?.rows.get(id);
  // The pass's row unless it is a kept snapshot; then the host's row, read by name once and kept in the pass.
  const freshPassRow=async(id:string):Promise<ListRow|undefined>=>{
    const named=livePass()?.byId, row=await named?.rows.get(id);
    if(!named||!row||!snapshots.has(row))return row;
    // The host's row replaces the kept snapshot, so the next build reuses what this one proved.
    const epoch=settled.epoch(id),read=readNamed(named.projectId,[id]).then(rows=>{const t=rows.find(t=>t.id===id);if(t?.archivedAt!=null)settled.keepFact('row',id,'',epoch,t);return t;});
    named.rows.set(id,read);return read;
  };
  // A config change can alter every member's inherited execution settings: the next build re-reads them.
  const clearExecutionDefaults=()=>execution.clear();
  return { index, getThread, getThreadIdentity, threadRow, isDescendant, listChildren, listChildFacts, readIdleSignals, listingPass, outsideListingPass, observationPass, rowPass, passRow, freshPassRow, isSnapshot: (row: ListRow) => snapshots.has(row), completedTurn: turnOf, clearExecutionDefaults };
}

// Coalesces bursts of state-change signals into one extra round per window.
type CatalogSignal=import('./types').CatalogSignal;
/** The plan cache's side of the state bridge: the same host signals drop kept plans; a working bridge enables keeping. */
type PlanSignals={invalidate(threadId:string):void;enable():void};
function createStatePublisher(bb: BbPluginApi, enabled:(id:string)=>boolean, row:(id:string,fresh?:boolean)=>Promise<{projectId:string}|null|undefined>,projects:()=>readonly string[],catalogChanged?:(kind:CatalogSignal)=>void,catalogOpen:()=>boolean=()=>true,onHint?:(kind:CatalogSignal)=>void,plans?:PlanSignals) {
  const dirty=createStateDirtyCounts(line=>bb.log.info(line));
  const dirtyTimer=setInterval(()=>dirty.flush(),STATE_DIRTY_WINDOW_MS);dirtyTimer.unref?.();
  bb.onDispose(()=>clearInterval(dirtyTimer));
  // Every open view answers each signal with a round of reads, so a burst of mutations must not become a burst of rounds.
  const publishWindows = new Map<string, { again: boolean; timer: ReturnType<typeof setTimeout> }>();
  const publishNow = (projectId: string) => { try { bb.realtime.publish(STATE_CHANNEL, { projectId }); dirty.count(projectId,'realtime'); } catch { /* unloading */ } };
  const openPublishWindow = (projectId: string) => {
    const window = { again: false, timer: setTimeout(() => {
      publishWindows.delete(projectId);
      if (window.again) { publishNow(projectId); openPublishWindow(projectId); }
    }, PUBLISH_WINDOW_MS) };
    window.timer.unref?.();
    publishWindows.set(projectId, window);
  };
  // Kept display state (README § Kept display state): every signal is a new generation of its project ('' = every project).
  const generations=new Map<string,number>();let everyProject=0;
  const publishStateChanged = (projectId: string, source:'publish'|'interaction'='publish',kind?:import('./server/state-dirty').StateChangeKind) => {
    if(projectId)generations.set(projectId,(generations.get(projectId)??0)+1);else everyProject++;
    dirty.count(projectId,source,kind);
    const open = publishWindows.get(projectId);
    if (open) { open.again = true; return; }
    publishNow(projectId); openPublishWindow(projectId);
  };
  let active=true;
  const signal=(id:string,kind:import('./server/state-dirty').StateChangeKind)=>{if(active&&enabled(id))publishStateChanged(id,kind==='interaction'?'interaction':'publish',kind);};
  const signalThread=(id:string,kind:import('./server/state-dirty').StateChangeKind,fresh=false)=>{void row(id,fresh).then(thread=>{if(thread)signal(thread.projectId,kind);}).catch(()=>bb.log.debug('WProjects state signal: thread unavailable'));};
  for(const [event,kind] of [['thread.created','created'],['thread.active','active'],['thread.idle','idle'],['thread.failed','failed'],['thread.archived','archived'],['thread.unarchived','unarchived'],['thread.deleted','deleted'],['experimental_thread.parentChanged','parent']] as const)
    bb.events.on(event,({thread})=>{plans?.invalidate(thread.id);signal(thread.projectId,kind);});
  for(const [event,kind] of [['message.queued','queued'],['message.dispatched','dispatched'],['message.cancelled','cancelled']] as const)
    bb.events.on(event,({entry})=>signalThread(entry.threadId,kind));
  bb.events.on('interaction.pending',({thread})=>{plans?.invalidate(thread.id);signal(thread.projectId,'interaction');});
  const stops:Array<()=>void>=[];
  try {stops.push(bb.sdk.subscribe({event:'thread:changed',callback:event=>{
    // Filter the high-volume appended-event stream before any identity lookup; a plan only drops its own kept view.
    if(!event.id)return;
    if(event.changes.some(kind=>!PLAN_NEUTRAL_CHANGES.has(kind)))plans?.invalidate(event.id);
    const readState=event.changes.includes('read-state-changed');
    const changedRow=readState||event.changes.includes('title-changed')||event.changes.includes('environment-changed');
    if(event.changes.includes('interactions-changed'))signalThread(event.id,'interaction',changedRow);
    else if(event.changes.includes('title-changed'))signalThread(event.id,'title',true);
    else if(event.changes.includes('environment-changed'))signalThread(event.id,'environment',true);
    else if(readState)signalThread(event.id,'read-state',true);
  }}));plans?.enable();}catch{bb.log.warn('wprojects-state-bridge unavailable kind=thread-changed');}
  // The receiver unloads before this adapter's dispose hook runs (hooks run in reverse): `catalogOpen` ends host lookups then.
  const live=()=>active&&catalogOpen();
  const hints=(kind:CatalogSignal)=>{if(!live())return;onHint?.(kind);if(catalogChanged){catalogChanged(kind);return;}for(const id of projects())if(enabled(id))publishStateChanged(id);};
  // Provider availability and the permission ceiling have no own host signal; core reports both, and also provisioning
  // progress and log lines, as `host-connected`. A host counts as changed when its status or `maxPermissionMode`
  // differs from the last one seen (unknown or unreadable counts as changed). Per host one lookup runs and at most
  // one trailing lookup follows it, however many hints arrive; nothing runs or signals after unload.
  const hostState=new Map<string,string>(),hostReads=new Map<string,{again:boolean}>();
  const lookup=(id:string)=>{
    if(!live())return;const running=hostReads.get(id);if(running){running.again=true;return;}
    const entry={again:false};hostReads.set(id,entry);
    void (async()=>{
      do{
        entry.again=false;
        const state=await bb.sdk.hosts.get({hostId:id}).then(h=>h.status+':'+h.maxPermissionMode,()=>undefined);
        if(!live())return;
        if(state!==undefined&&hostState.get(id)===state)continue;
        if(state===undefined)hostState.delete(id);else hostState.set(id,state);
        hints('catalog');
      }while(entry.again&&live());
    })().catch(()=>bb.log.debug('WProjects host lookup failed')).finally(()=>hostReads.delete(id));
  };
  const hostChanged=(event:{id?:string;changes:readonly string[]})=>{
    if(event.changes.includes('provider-model-catalog-changed')){hints('catalog');return;}
    if(!event.changes.includes('host-connected')&&!event.changes.includes('host-disconnected'))return;
    if(event.id===undefined)hints('catalog');else lookup(event.id);
  };
  try {
    stops.push(bb.sdk.subscribe({event:'host:changed',callback:hostChanged}));
    stops.push(bb.sdk.subscribe({event:'system:config-changed',callback:()=>hints('config')}));
  }catch{bb.log.warn('wprojects-state-bridge unavailable kind=catalog-config');}
  for(const name of ['thread.archived','thread.unarchived','thread.deleted','experimental_thread.parentChanged'] as const) bb.events.on(name,({thread})=>bb.realtime.publish('board-archive',{projectId:thread.projectId}));
  bb.onDispose(()=>{active=false;for(const stop of stops)stop();});
  bb.onDispose(() => { for (const window of publishWindows.values()) clearTimeout(window.timer); publishWindows.clear(); });
  return Object.assign(publishStateChanged,{
    generation:(projectId:string)=>everyProject+(generations.get(projectId)??0),
    // A kept state replaced by a newer one: views re-read; no new generation, so the re-read is served kept.
    announce:(projectId:string)=>{const open=publishWindows.get(projectId);if(open){open.again=true;return;}publishNow(projectId);openPublishWindow(projectId);},
  });
}

type OpsKeys = "withProviderCatalog" | "prepareHostWrite" | "providerCatalog" | "models" | "spawnChild" | "threadGraph" | "threadStorageSupported" | "threadStorageRoot" | "listRootThreads" | "rootThread" | "listLiveThreads";

// Thread lifecycle operations. Source rows come from the thread index; environment and providers are host reads.
function createThreadOps(bb: BbPluginApi, index: ThreadIndex, { getThread, sendToThread }: Pick<ServerAdapter, "getThread" | "sendToThread">): Pick<ServerAdapter, OpsKeys> {
  const environments=new SingleFlight<string,Awaited<ReturnType<BbPluginApi['sdk']['environments']['get']>>>(preparationReuse(bb,'environment'));
  const providerReads=new SingleFlight<string,Awaited<ReturnType<BbPluginApi['sdk']['providers']['list']>>>(preparationReuse(bb,'providers'));
  let closed=false;
  bb.onDispose(()=>{closed=true;environments.close();providerReads.close();});
  // Send preparation reads nothing: the board offer is composed from the memoized snapshot and indexed rows.
  // Spawn reads its environment and the provider list; the Project chat row comes from the index and is
  // re-checked by the identity read before the host call.
  const prepare=async(projectId:string,coordinatorId:string,spawn:boolean)=>{
    const signal=toolSignal();
    const read=<T>(name:string,load:()=>Promise<T>)=>toolStage('host.prepare.'+name,async()=>{
      try{signal?.throwIfAborted();if(closed)throw new HostPreparationRefusal('unloading','unloading');return await load();}
      catch(error){if(signal?.aborted)throw signal.reason;throw error instanceof HostPreparationRefusal?error:new HostPreparationRefusal(name,'error');}
    });
    if(!spawn)return {projectId,coordinatorId,source:undefined,env:undefined,providers:undefined,signal};
    const sourced=read('source',()=>index.row(coordinatorId)).then(source=>{
      if(!source||source.projectId!==projectId||!source.environmentId)throw new HostPreparationRefusal('source','identity');
      const environmentId=source.environmentId;
      return read('environment',()=>environments.run(environmentId,()=>bb.sdk.environments.get({environmentId}))).then(env=>({source,env}));
    });
    const [{source,env},providers]=await Promise.all([sourced,
      read('providers',()=>providerReads.run('providers',()=>bb.sdk.providers.list())),
      read('board',async()=>{await boardDeliveries.get(bb)?.current(projectId);}),
    ]);
    return {projectId,coordinatorId,source,env,providers,signal};
  };
  const prepared=new AsyncLocalStorage<Awaited<ReturnType<typeof prepare>>>();
  const catalogs=new AsyncLocalStorage<{projectId:string;providers:import("./profiles-types").CatalogProvider[]}>();
  return {
    withProviderCatalog:<T>(projectId:string,providers:import("./profiles-types").CatalogProvider[],run:()=>Promise<T>)=>catalogs.run({projectId,providers},run),
    async prepareHostWrite(projectId,coordinatorId,spawn){
      const started=performance.now(),state=await toolStage('host.prepare',()=>prepare(projectId,coordinatorId,spawn)).catch(error=>{
        if(error instanceof HostPreparationRefusal)try{bb.log.info('wprojects-host-prepare '+JSON.stringify({operation:spawn?'spawn':'send',outcome:'refused',reason:error.reason,dependency:error.dependency,ms:performance.now()-started}));}catch{/* Diagnostics never affect preparation. */}
        throw error;
      });
      return {validate:async()=>{state.signal?.throwIfAborted();if(state.source){const source=index.peek(coordinatorId);if(source?.projectId!==projectId||source.environmentId!==state.source.environmentId)throw Error('Project chat environment changed during preparation');}},
        run:<T>(job:()=>Promise<T>)=>{
          state.signal?.throwIfAborted();if(closed)throw new HostPreparationRefusal('unloading','unloading');
          return prepared.run(state,job);
        }};
    },
    async providerCatalog(projectId, only) {
      const local=catalogs.getStore();if(local?.projectId===projectId)return only?local.providers.filter(p=>only.includes(p.id)):local.providers;
      const providers = (await bb.sdk.providers.list()).filter(p => !only || only.includes(p.id));
      return await Promise.all(providers.map(p => catalogEntry(p, p.available ? () => bb.sdk.providers.models({ providerId: p.id, projectId }) : undefined)));
    },
    // The catalog contract (model-catalog-plugin D2): the only cross-plugin call. The answer is validated in
    // `catalog-contract.ts`; a failed call keeps the SDK's code for the `catalog-unavailable` refusal.
    models: {
      async call(method, input, signal) {
        try {
          return await toolStage(`models.${method}`, () => bb.sdk.plugins.callRpc({ pluginId: MODELS_PLUGIN, method, input: input as Parameters<typeof bb.sdk.plugins.callRpc>[0]["input"], outputSchema: z.unknown(), ...(signal ? { signal } : {}) }));
        } catch (error) {
          if (signal?.aborted) throw error;
          const failure = experimental_PluginRpcCallError.from(error);
          throw new ModelsRpcError(failure.code, failure.message);
        }
      },
    },
    async spawnChild(args,fence) {
      const {attempt,tier,spawnArgs,offer,prompt,spawnBase,environmentId}=await toolStage('spawn.prepare',async()=>{
      const state=prepared.getStore(),context=state?.projectId===args.projectId&&state.coordinatorId===args.coordinatorThreadId?state:undefined;
      const source = context?.source??await index.row(args.coordinatorThreadId);
      if (!source?.environmentId) throw new Error("Project chat has no environment");
      const env = context?.env??await bb.sdk.environments.get({ environmentId: source.environmentId });
      const attempt = args.spawnAttemptId ?? randomUUID();
      const tier = await spawnTier(bb, args.providerId, args.serviceTier, args.metadata.profileId,context?.providers);
      const spawnArgs=buildChildSpawn({ ...args, ...tier, metadata: { ...args.metadata, spawnAttemptId: attempt } }, env.hostId);
      let offer:PreparedBoard={blocks:[]};
      try{offer=await boardDeliveries.get(bb)?.prepareFor(args.projectId,attempt,args.title??'',spawnArgs.parentThreadId,args.metadata)??offer;}catch(error){bb.log.error(String(error));}
      const {prompt,...spawnBase}=spawnArgs;
      return {attempt,tier,spawnArgs,offer,prompt,spawnBase,environmentId:source.environmentId};
      });
      // Fresh host authority for the parent chain the claim decided on; a Project chat parent must keep the prepared environment.
      if(fence)await verifyAuthority(bb,spawnArgs.parentThreadId,fence,spawnArgs.parentThreadId===args.coordinatorThreadId?environmentId:undefined)
        .catch(error=>{throw Object.assign(error,{spawnPreflightRefusal:true});});
      beginToolCommit(TOOL_NAMES.spawn);
      if(fence&&!fence())throw Object.assign(Error("Authority revoked before spawn"),{spawnPreflightRefusal:true,code:"fenced"});
      const child = await bb.sdk.threads.spawn(offer.blocks.length?{...spawnBase,input:[...input(prompt),...offer.blocks]}:spawnArgs)
        .catch(cause => recoverThrownSpawn(bb, args, attempt, cause));
      index.patched(child.id,spawnArgs.pluginMetadata,[],spawnArgs.pluginMetadata);
      try {
        // Everything after the native create shares the created-child failure path.
        // Spawn itself is not a sent receipt: its first dispatch may still be queued.
        await spawnBoardReceipt(bb,child.id,offer);
        const info = await threadInfo(bb, child.id);
        const {model:_model,effort:_effort,permissionMode:_permission,serviceTier:_tier,turn:_turn,...row}=info;index.apply(row);
        if (tier.serviceTier !== undefined && info.serviceTier !== tier.serviceTier) throw new Error(`Service tier readback mismatch: requested ${JSON.stringify(tier.serviceTier)}, actual ${JSON.stringify(info.serviceTier ?? null)}`);
        return info;
      }
      catch (cause) { return stopFailedChild(bb, child.id, cause); }
    },
    async threadGraph(projectId) {
      return (await index.graph(projectId)).map(t=>({id:t.id,projectId:t.projectId,parentThreadId:t.parentThreadId,archivedAt:t.archivedAt,...(t.title?{title:t.title}:{})}));
    },
    /** Thread storage is located through the SDK; a bb without `storageLocation` leaves the Library with its brain folders only. */
    threadStorageSupported() { return typeof bb.sdk.threads.storageLocation === "function"; },
    /** A thread that never started has no environment yet, so bb answers `thread_environment_unavailable`: that is "no files", not a failure. */
    async threadStorageRoot(threadId) {
      try { return (await bb.sdk.threads.storageLocation({ threadId })).storageRootPath || null; }
      catch (error) { if (/thread_environment_unavailable|environment is unavailable/i.test(`${(error as { code?: unknown })?.code ?? ""} ${error instanceof Error ? error.message : ""} ${JSON.stringify((error as { details?: unknown })?.details ?? "")}`)) return null; throw error; }
    },
    async listRootThreads() {
      const rows: RootThread[] = [];
      for (let offset = 0; ; offset += 200) {
        const page = await bb.sdk.threads.list({ archived: false, hasParent: false, offset, limit: 200 });
        rows.push(...page.map(rootThreadRow));
        if (page.length < 200) break;
      }
      return rows;
    },
    async rootThread(id) {
      try { return rootThreadRow(await bb.sdk.threads.get({ threadId: id })); } catch { return null; }
    },
    async listLiveThreads() {
      const rows: RootThread[] = [];
      for (let offset = 0; ; offset += 200) {
        const page = await bb.sdk.threads.list({ archived: false, includeHidden: true, offset, limit: 200 });
        rows.push(...page.map(rootThreadRow));
        if (page.length < 200) break;
      }
      return rows;
    },
  };
}

// Wraps every handler with unload and refusal translation, then registers the contract.
function registerRpcHandlers(bb: BbPluginApi, handlers: Parameters<ServerAdapter["registerRpc"]>[0]): void {
  let closing = false;
  // Registered after the protocol dispose hook, so this runs first (LIFO).
  bb.onDispose(() => { closing = true; });
  const wrapped = Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, async (input: never) => {
    const unloading = () => new experimental_PluginRpcRefusal({code:'conflict',message:'WProjects is unloading. Retry after reload.'});
    if (closing) throw unloading();
    try { return jsonResult(await handler(input)); }
    catch (error) {
      if (error instanceof RpcRefusal) throw new experimental_PluginRpcRefusal({code:error.code,message:error.message});
      // Only known disposal failures are expected; transport/programming failures remain visible.
      if (closing && error instanceof Error &&
          error.message.startsWith('plugin "wprojects" used a stale API handle')) throw unloading();
      throw error;
    }
  }])) as typeof handlers;
  bb.rpc.register(rpcContract, wrapped);
}

type LifecycleKeys = "releaseCoordinator" | "restartCoordinator" | "worktreeState" | "prepareReopen" | "archiveReadPage" | "archiveWorkspace";

// Coordinator hand-off and reopen/archive safety checks.
function createLifecycleOps(bb: BbPluginApi, { sendToThread, patchMetadata, sendFrom, sendPlugin, enabled }: Pick<ServerAdapter, "sendToThread" | "patchMetadata"> & { enabled: (projectId: string) => boolean; sendPlugin: (args:PluginSend,beforeSend?:()=>Promise<void>) => Promise<unknown>; sendFrom: (args: Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0], senderThreadId: string) => Promise<unknown> }): Pick<ServerAdapter, LifecycleKeys> {
  startArchiveClose(bb, patchMetadata, enabled);
  return {
    async releaseCoordinator(threadId, prompt) {
      const meta = metadataSchema.parse(await bb.sdk.threads.getPluginMetadata({ threadId }));
      if (!meta.coordinatorAttemptId) return;
      const queue = await bb.sdk.threads.queuedMessages.list({ threadId });
      const retained = queue.some(row => {const d=deliveryDescriptor(row);return meta.coordinatorBootstrapToken ? d?.deliveryId === meta.coordinatorBootstrapToken : d?.reason === "coordinator-background";});
      if (retained) await bb.experimental_hooks.recheck("message.dispatch");
      else {
        let info = await threadInfo(bb, threadId);
        if (meta.coordinatorBootstrapReleased && (info.turn !== null || ["active", "starting", "stopping"].includes(info.status))) return;
        if (["active", "starting", "stopping"].includes(info.status)) {
          await bb.sdk.threads.wait({ threadId, status: "idle", timeoutMs: 30000 });
          info = await threadInfo(bb, threadId);
        }
        if (info.turn !== null) {
          await pluginStop(bb, threadId);
          await clearContext(bb, threadId);
        await boardClear(bb,threadId);
        }
        const token=randomUUID();
        await sendPlugin({threadId,input:input(prompt),reason:"coordinator-background",deliveryId:token},()=>patchMetadata(threadId,{coordinatorBootstrapToken:token}));
      }
      await patchMetadata(threadId, { coordinatorBootstrapReleased: true });
    },
    async restartCoordinator(id, text) {
      const envelope=parseRestartEnvelope(JSON.parse(text));
      const pending={threadId:id,projectId:(await bb.sdk.threads.get({threadId:id})).projectId,envelope,deliveryId:randomUUID(),cleared:false};
      const key=RESTART_SEED_PREFIX+id;
      await pluginKv(bb).set(key,pending);
      try {
        await pluginStop(bb,id);
        const stopped=await bb.sdk.threads.get({threadId:id});
        if(stopped.status!=="idle"&&stopped.status!=="error")await bb.sdk.threads.wait({threadId:id,status:"idle",timeoutMs:30000});
        await clearContext(bb, id);
        await boardClear(bb,id);
        await pluginKv(bb).set(key,{...pending,cleared:true});
        await resumeRestartSeed(bb,{...pending,cleared:true});
      } catch(error) {
        const retained=restartSeedSchema.safeParse(await pluginKv(bb).get(key)).data;
        if(retained?.deliveryId===pending.deliveryId&&!retained.cleared)await pluginKv(bb).delete(key);
        throw error;
      }
    },
    async archiveReadPage(projectId,archived,offset,limit) {
      if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>20)throw Error('Invalid archive page bound');
      const rows=await bb.sdk.threads.list({projectId,archived,includeHidden:true,offset,limit:limit+1});
      return {rows:rows.slice(0,limit).map(t=>({id:t.id,parentThreadId:t.parentThreadId,archivedAt:t.archivedAt})),hasMore:rows.length>limit};
    },
    async archiveWorkspace(id) {
      const thread=await bb.sdk.threads.get({threadId:id});
      if(!thread.environmentId)return {holds:[],incomplete:['environment-lifecycle']};
      const env=await bb.sdk.environments.get({environmentId:thread.environmentId});
      if(env.workspaceProvisionType==='unmanaged')return {holds:['unmanaged-workspace'],incomplete:[]};
      if(env.status==='destroyed')return {holds:['workspace-destroyed: recovery required'],incomplete:['source']};
      if(!env.isGitRepo||!env.path)return {holds:['unidentified-workspace'],incomplete:['source']};
      // SDK 0.6.94 exposes host identity but no attested local execution/source
      // custody. A remote path that happens to exist locally is not evidence.
      return {holds:['source-host-unverified'],incomplete:['source','exclusive-source-custody','environment-generation']};
    },
    async worktreeState(id) {
      const thread = await bb.sdk.threads.get({ threadId: id });
      if (!thread.environmentId) return { safe: true };
      const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      if (env.workspaceProvisionType === "unmanaged" || env.status === "destroyed") return { safe: true }; // bb never tears down the owner's own checkout
      if (!env.isGitRepo || !env.path) return { safe: false, reason: "its workspace is not a git worktree bb can check" };
      try { const held = await unlandedWork(env.path); return held ? { safe: false, reason: held.reason } : { safe: true }; }
      catch { return { safe: false, reason: "its worktree could not be checked" }; }
    },
    async prepareReopen(id, scope) {
      let thread = await bb.sdk.threads.get({ threadId: id });
      if (thread.archivedAt != null) {
        if(scope) await verifyResolutionProject(bb,scope.rootId,id,scope.projectId);
        await bb.sdk.threads.unarchive({ threadId: id });
        thread = await bb.sdk.threads.get({ threadId: id });
      }
      if (!thread.environmentId) {
        if (thread.canRestoreEnvironment) {
          if(scope) await verifyResolutionProject(bb,scope.rootId,id,scope.projectId);
          await bb.sdk.threads.restoreEnvironment({ threadId: id });
        }
        return;
      }
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      if (environment.status === 'destroyed') {
        if (!thread.canRestoreEnvironment) throw Error('Thread environment cannot be restored');
        if(scope) await verifyResolutionProject(bb,scope.rootId,id,scope.projectId);
        await bb.sdk.threads.restoreEnvironment({ threadId: id });
      } else if (environment.status !== 'ready') throw Error('Thread environment is not ready');
    },
  };
}

/** close-custody host reads behind `custodyFacts` (`server/close-custody.ts`): SDK reads, read-only file reads (`server/custody-local.ts`) and the git helper; no other subprocess. */
function createCustodyFacts(bb: BbPluginApi): NonNullable<ServerAdapter["custodyFacts"]> {
  return subject => {
    let primary: Promise<string | null> | undefined;
    const primaryHost = () => primary ??= bb.sdk.system.config().then(c => c.primaryHostId);
    const io: CustodyIO = {
      async storageRoot(threadId) { return (await bb.sdk.threads.storageLocation({ threadId })).storageRootPath || null; },
      // Stock bb has no persistent question cards: an open question is a pending interaction (ask-user, approval).
      async openQuestions(threadId) { return (await bb.sdk.threads.interactions.list({ threadId })).map(r => r.id); },
      async worktree(threadId, signal) {
        const thread = await bb.sdk.threads.get({ threadId });
        if (!thread.environmentId) return { kind: "none" };
        const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
        if (env.status === "destroyed") return { kind: "none" };
        const host = await primaryHost();
        if (!host) return { kind: "unreadable", reason: "the primary host is unknown" };
        if (env.hostId !== host) return { kind: "remote", hostId: env.hostId };
        if (!env.isGitRepo || !env.path) return env.workspaceProvisionType === "unmanaged" ? { kind: "none" } : { kind: "unreadable", reason: "its workspace is not a git worktree bb can check" };
        const common = (await gitOutput(["-C", env.path, "rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).trim();
        const repo = common.endsWith("/.git") ? common.slice(0, -"/.git".length) : common;
        if (env.workspaceProvisionType === "unmanaged") return { kind: "clean", repo }; // the owner's own checkout: its main is read, its work is his
        const held = await unlandedWork(env.path, signal);
        if (!held) return { kind: "clean", repo };
        const preserved = !!held.commits && (await gitOutput(["-C", env.path, "rev-list", "--count", "HEAD", "--not", WORKTREE_BASE, "--glob=refs/tags/preserve/*"], signal)).trim() === "0";
        return { kind: "unlanded", repo, ...(env.branchName ? { branch: env.branchName } : {}), reason: held.reason, preserved };
      },
      // Shape pinned from bb-core plugins/automations/src/rpc-types.ts at ffafedba; parsed tolerantly by close-custody.
      automations: signal => bb.sdk.plugins.callRpc({ pluginId: "automations", method: "automations_overview", input: null, outputSchema: z.unknown(), signal }),
      async scriptTokens(path, tokens, signal) { const body = await readBounded(path, signal); return body === null ? null : matchTokens(body, tokens); },
      units: (tokens, signal) => scanUnits(tokens, signal, unitDirs()),
      repoRefs: (repo, roots, signal) => repoRefs(gitOutput, repo, roots, signal),
      brainRefs,
      realPath,
    };
    return collectCustody(io, subject);
  };
}

/**
 * A WProjects task by its own metadata: a child the plugin spawned under a coordinator, never the coordinator chat itself
 * (nor a coordinator attempt) and never a thread without WProjects metadata.
 */
export const isArchiveCloseTask = (thread: { id: string; parentThreadId?: string | null }, meta: { projectChild?: boolean; coordinator?: boolean; coordinatorAttemptId?: string; coordinatorThreadId?: string | null } | undefined) =>
  !!meta && meta.projectChild === true && meta.coordinator !== true && meta.coordinatorAttemptId === undefined &&
  typeof meta.coordinatorThreadId === "string" && meta.coordinatorThreadId !== thread.id && !!thread.parentThreadId;

/** Archive close path (disk-retention R3): host reads for `server/archive-close.ts`, driven by archive, unarchive, delete and provider-removal events. Reads throw on failure; the module defers instead of guessing. */
function startArchiveClose(bb: BbPluginApi, patchMetadata: ServerAdapter["patchMetadata"], enabled: (projectId: string) => boolean) {
  const close = createArchiveClose({
    async thread(threadId) {
      const [t, raw] = await Promise.all([bb.sdk.threads.get({ threadId }), bb.sdk.threads.getPluginMetadata({ threadId })]);
      const meta = metadataSchema.safeParse(raw).data;
      return { archived: t.archivedAt != null, environmentId: t.environmentId ?? null, task: isArchiveCloseTask(t, meta), enabled: enabled(t.projectId) };
    },
    async environment(environmentId) {
      const e = await bb.sdk.environments.get({ environmentId });
      return { managedWorktree: e.workspaceProvisionType === "managed-worktree", removed: e.status === "destroyed" || e.lifecycle.phase === "destroyed", path: e.path, branch: e.branchName };
    },
    async storageRoot(threadId) { return (await bb.sdk.threads.storageLocation({ threadId })).storageRootPath || null; },
    kv: pluginKv(bb),
    notice: (threadId, text) => patchMetadata(threadId, { archiveBlockedReason: text, archiveBlockedAt: Date.now() }),
    log: line => bb.log.info("wprojects-archive-close " + line),
  });
  let live = true;
  bb.onDispose(() => { live = false; close.dispose(); });
  const guarded = (what: string, work: () => Promise<void>) => { if (live) void work().catch(error => bb.log.warn(`wprojects-archive-close ${what} failed: ${error instanceof Error ? error.message : String(error)}`)); };
  bb.events.on("thread.archived", ({ thread }) => guarded("archived", () => close.archived(thread.id)));
  bb.events.on("thread.unarchived", ({ thread }) => guarded("unarchived", () => close.forget(thread.id)));
  bb.events.on("thread.deleted", ({ thread }) => guarded("deleted", () => close.forget(thread.id)));
  bb.events.on("experimental_environment.removed", ({ removal }) => guarded("removed", () => close.removed(removal.environmentId)));
  guarded("reconcile", () => close.reconcile()); // records whose removal happened while the plugin was not running
}

/** The owner's own message: typed by the user in the app or CLI, no sender thread, no plugin. Null identity fields are explicit (0.48 native follow-ups and steers have a null origin). */
const isOwnerRow = (row: {initiator?:string;senderThreadId?:string|null;origin?:string|null;originPluginId?:string|null}) =>
  row.initiator==='user' && row.senderThreadId===null && row.originPluginId===null && (row.origin===null || row.origin==='app' || row.origin==='cli');
const rowText = (row: {content: readonly {type:string;text?:string;visibility?:string}[]}) => row.content.filter(part=>part.type==='text'&&part.visibility!=='agent-only').map(part=>part.text??'').join('\n');

/** The brain lives on the bb server; a thread's host can use a path into it only when it reads the same bytes at that path (the bb host itself, or a shared mount). */
const brainSeen = new Map<string, boolean>();
async function hostSeesBrain(bb: BbPluginApi, hostId: string, path: string): Promise<boolean> {
  const key = `${hostId}|${path}`;
  const known = brainSeen.get(key);
  if (known !== undefined) return known;
  let seen = false;
  try {
    const local = createHash("sha256").update(await readFile(path)).digest("hex");
    const remote = await bb.sdk.files.read({ hostId, path });
    seen = "sha256" in remote && remote.sha256 === local;
  } catch { seen = false; }
  if (seen) brainSeen.set(key, true); // a failure is not remembered: the host may only be briefly unreachable
  return seen;
}
export const NAMED_ROW_CONCURRENCY = 4;

export const createServerAdapter: CreateServerAdapter = (bb, stateEnabled=()=>true,stateProjects=()=>[],catalogChanged,catalogOpen): ServerAdapter => {
  bb = hostBoundary(bb); // R2: SDK calls inside a scheduler commit throw HostIoInCommit.
  const { index, getThread, getThreadIdentity, threadRow, isDescendant, listChildren, listChildFacts, readIdleSignals, listingPass, outsideListingPass, observationPass, rowPass, passRow, freshPassRow, isSnapshot, completedTurn: turnOf, clearExecutionDefaults } = createThreadReads(bb);
  // Plan reads (README § Plan reads): kept per thread until a host signal names it.
  const planCache=createPlanCache(async(threadIds:readonly string[])=>{
    const response:NativePlanResponse={plans:{},errors:{}};
    await readBatches(threadIds,async threadId=>{
      try{
        const [head,pending]=await Promise.all([bb.sdk.threads.experimental_headState({threadId}),bb.sdk.threads.interactions.list({threadId})]);
        response.plans[threadId]=todoPlanView(threadId,head.pendingTodos,pending.map(r=>r.id));
      }catch{response.errors[threadId]='plan-unavailable';}
    },8);
    return response;
  });
  bb.onDispose(()=>planCache.clear());
  const publishStateChanged = createStatePublisher(bb,stateEnabled,async(id,fresh)=>{
    if(fresh){const row=await hostRow(bb,id);if(row)index.apply(row);else index.drop(id);}
    return threadRow(id);
  },stateProjects,catalogChanged,catalogOpen,kind=>{if(kind==='config')clearExecutionDefaults();},planCache);
  const ownerQuestions=(threadId:string)=>readOwnerQuestions(async()=>{
    const requests=await bb.sdk.threads.interactions.list({threadId});
    const request=requests[0],question=request&&nativeQuestion(request.payload);
    return {prompts:requests.flatMap(nativeOwnerPrompts),...(question?{question:{...question,...(request?.createdAt!==undefined?{createdAt:request.createdAt}:{})}}:{})};
  });
  const sendPluginBound = (args:PluginSend,beforeSend?:()=>Promise<void>,fence?:()=>boolean) => sendPlugin(bb,args,beforeSend,fence);
  const requested = async (threadId:string, requestId?:string) => {
    let beforeSeq:string|undefined;
    for (;;) {
      const events = await bb.sdk.threads.events.list({threadId, types:["client/turn/requested"], order:"desc", limit:"100", ...(beforeSeq ? {beforeSeq} : {})});
      const found = events.find(e => e.type === "client/turn/requested" && (!requestId || e.data.requestId === requestId));
      if (found?.type === "client/turn/requested") return found;
      if (events.length < 100) return null;
      beforeSeq = String(events[events.length-1]!.seq);
    }
  };
  // Durable readers wait for admitted stamp writes before loading their cursor.
  type ObservationState={tokens:Set<ObservationToken>;seq:number};
  type ObservationToken={valid:boolean;state:ObservationState};
  const outcomeObservers=new Map<string,ObservationState>();
  const stampWrites=new Map<string,Promise<void>>();
  const outcomeReads=new Map<string,Promise<HostJournal>>();
  // Observations cannot write KV, so their replay progress beyond the stored cursor lives here, never a shared promise.
  const replayAhead=new ReplayAhead();
  bb.onDispose(()=>replayAhead.close());
  // Native reads can resolve at once: full replay pages share one 8 ms slice across reads and attempts.
  const replayPace=recoveryCheckpoint(()=>{});
  // A direct native read, never joined to a replay in flight: the newest seq a replay must reach.
  const outcomeHead=async(threadId:string)=>Number((await bb.sdk.threads.events.list({threadId,order:'desc',limit:'1',types:REPLAY_TYPES}))[0]?.seq??0);
  const REPLAY_TYPES=['client/turn/requested','client/turn/rejected','turn/started','turn/input/accepted','turn/completed','system/thread/interrupted'] as const;
  // Each observation owns replay promises; no other observation or durable writer can supply them.
  const archiveObservations=new AsyncLocalStorage<{reads:Map<string,Promise<HostJournal>>;display?:boolean;displayReads?:Map<string,{rowAt:number;read:Promise<Pick<HostJournal,'latestWork'>>}>}>();
  const outcomeHost=(threadId:string,stampAt?:number,loaded?:{journal:HostJournal|undefined;token:ObservationToken}):Promise<HostJournal>=>{
    const session=archiveObservations.getStore(), observation=!!session;
    const reads=session?.reads??outcomeReads, readKey=threadId;
    const inFlight=reads.get(readKey);if(inFlight)return inFlight;
    if(!observation)for(const token of outcomeObservers.get(threadId)?.tokens??[])token.valid=false;
    const read=(async()=>{
      const key=outcomeKey(OUTCOME_PREFIXES.observed,'host',threadId);
      if(!observation)await stampWrites.get(threadId)?.catch(()=>{});
      let journal=loaded?loaded.journal:await pluginKv(bb).get(key) as HostJournal|undefined;
      if(journal)delete journal.rowAt; // Authority replay never carries a display stamp forward.
      let stored=journal?.seq??0;
      journal=replayAhead.start(threadId,stored)??journal;
      // Read queue before replay: an owner row consumed during this await must
      // be caught by its persisted request/accepted events, rather than vanish
      // between a completed replay and a later empty queue snapshot.
      const queuedOwner=(await bb.sdk.threads.queuedMessages.list({threadId})).some(isOwnerRow);
      for(let page=0;page<10;page++){
        const events=await bb.sdk.threads.events.list({threadId,afterSeq:String(journal?.seq??0),order:'asc',limit:'100',types:REPLAY_TYPES});
        journal=reduceOutcomeEvents(journal,(events as unknown as OutcomeEvent[]).map(e=>({...e,data:{...e.data,threadId}})));
        if(!observation&&journal.seq>stored){await pluginKv(bb).set(key,journal);stored=journal.seq;replayAhead.retire(threadId,stored);}
        if(observation)replayAhead.keep(threadId,stored,journal);
        if(events.length<100){
          const thread=await bb.sdk.threads.get({threadId});
          if(stampAt!==undefined&&(!observation||session?.display&&!queuedOwner&&!journal.active)){
            const {queuedOwner:_queuedOwner,...stable}=journal;
            if(!observation)await pluginKv(bb).set(key,{...stable,rowAt:stampAt});
            else {
              const {active:_active,...prefix}=stable;
              const value={...prefix,rowAt:stampAt};
              const write=(stampWrites.get(threadId)??Promise.resolve()).catch(()=>{}).then(async()=>{
                const token=loaded?.token;
                if(token?.valid&&token.state.seq<=value.seq){
                  await pluginKv(bb).set(key,value);
                  token.state.seq=value.seq;
                }
              }).catch(()=>{});
              stampWrites.set(threadId,write);
              try{await write;}finally{if(stampWrites.get(threadId)===write)stampWrites.delete(threadId);}
            }
          }
          journal={...journal,queuedOwner};
          if(!['active','starting','stopping'].includes(thread.status))return {...journal,active:undefined};
          return journal;
        }
        await replayPace();
      }
      throw new NativeReplayIncomplete(journal?.seq??0);
    })();
    reads.set(readKey,read);void read.finally(()=>{if(reads.get(readKey)===read)reads.delete(readKey);}).catch(()=>{});return read;
  };
  // Display alone may reuse a journal. Only a row read by this invocation's named
  // pass can stamp it, and active inputs are not covered by updatedAt (lab gate).
  const displayOutcomeHost=async(threadId:string):Promise<Pick<HostJournal,'latestWork'>>=>{
    const observation=archiveObservations.getStore();
    if(observation&&(!observation.display||observation.reads.has(threadId)))return outcomeHost(threadId);
    let row=await passRow(threadId);
    // A kept archived snapshot shows the journal stamped at that same row; anything else (a replay, a new stamp) needs
    // the host's row, read now (operation-scheduling: a stamp needs an idle row this invocation read).
    if(row&&isSnapshot(row)){
      const cached=row.status==='idle'?await pluginKv(bb).get(outcomeKey(OUTCOME_PREFIXES.observed,'host',threadId)) as HostJournal|undefined:undefined;
      if(cached?.rowAt!==undefined&&cached.rowAt===row.updatedAt)return {latestWork:cached.latestWork};
      row=await freshPassRow(threadId);
    }
    const rowAt=row?.updatedAt;
    if(row?.status!=='idle'||rowAt===undefined)return outcomeHost(threadId);
    const previous=observation?.displayReads?.get(threadId);
    if(previous?.rowAt===rowAt)return previous.read;
    const observers=outcomeObservers.get(threadId)??{tokens:new Set<ObservationToken>(),seq:0};
    const token:ObservationToken={valid:!outcomeReads.has(threadId),state:observers};
    if(observation){observers.tokens.add(token);outcomeObservers.set(threadId,observers);}
    const read=(async()=>{
      const key=outcomeKey(OUTCOME_PREFIXES.observed,'host',threadId);
      const cached=await pluginKv(bb).get(key) as HostJournal|undefined;
      observers.seq=Math.max(observers.seq,cached?.seq??0);
      if(cached?.rowAt===rowAt)return {latestWork:cached.latestWork};
      // A joined replay may have read events before this row was captured.
      if(!observation&&outcomeReads.has(threadId))return outcomeHost(threadId);
      return outcomeHost(threadId,rowAt,observation?{journal:cached,token}:undefined);
    })();
    void read.finally(()=>{
      observers.tokens.delete(token);
      if(observation&&observers.tokens.size===0)outcomeObservers.delete(threadId);
    }).catch(()=>{});
    observation?.displayReads?.set(threadId,{rowAt,read});
    return read;
  };
  const matchesPayload=(parts:unknown,payload:string)=>Array.isArray(parts)&&parts.some(part=>{
    const text=part&&typeof part==='object'?(part as {text?:unknown}).text:undefined;
    if(typeof text!=='string')return false;
    if(text===payload)return true;
    try{return JSON.stringify(JSON.parse(text))===JSON.stringify(JSON.parse(payload));}catch{return false;}
  });
  const probeOnce=async(s:OnceState):Promise<OnceProbe>=>{
    if(s.payload===undefined||!s.sender)return {state:'uncertain'};
    // A queue row proves content AND plugin/sender provenance. An id-only accepted event never proves content.
    // A self-send carries no sender on stock bb (sender == target is dropped).
    const sender=s.sender===s.target?null:s.sender;
    const rows=await bb.sdk.threads.queuedMessages.list({threadId:s.target});
    for(const row of rows)if((row.senderThreadId??null)===sender&&deliveryDescriptor(row)?.deliveryId===s.key&&matchesPayload(row.content,s.payload))return {state:'accepted',queuedId:row.id};
    let after=s.probeAfterSeq??s.probeStartSeq??0;
    // Only trusted native request metadata can join a content-bearing user item.
    // Persist the small join across page boundaries/restart; text alone is inert.
    const requestIds=new Set(s.probeRequestIds??[]);
    const incomplete=():OnceProbe=>({state:'uncertain',afterSeq:after,...(requestIds.size?{requestIds:[...requestIds].slice(-16)}:{})});
    for(let page=0;page<10;page++){
      const events=await bb.sdk.threads.events.list({threadId:s.target,afterSeq:String(after),order:'asc',limit:'100',types:['client/turn/requested','item/completed']});
      for(const e of events){
        after=e.seq;
        if(e.type==='client/turn/requested'&&(e.data.senderThreadId??null)===sender&&deliveryDescriptor(e.data)?.deliveryId===s.key){
          if(matchesPayload(e.data.input,s.payload))return {state:'accepted'};
          requestIds.add(e.data.requestId);
        }
        if(e.type==='item/completed'&&e.data.item.type==='userMessage'&&e.data.item.clientRequestId&&requestIds.has(e.data.item.clientRequestId)&&matchesPayload(e.data.item.content,s.payload))return {state:'accepted'};
      }
      // Neither a short page nor sequence continuity attests retained-history
      // completeness. Missing request metadata/content never authorizes resend.
      if(events.length<100)return incomplete();
    }
    return incomplete();
  };

  const resumeRestartSeeds = async (keys:readonly string[], projectId?:string) => {
    for(const key of keys) {
      try {
        const value=await pluginKv(bb).get(key);
        if(value===undefined)continue;
        const pending=restartSeedSchema.safeParse(value);
        if(!pending.success){await pluginKv(bb).delete(key);continue;}
        if(!projectId||pending.data.projectId===projectId)await resumeRestartSeed(bb,pending.data);
      } catch(error) {bb.log.warn(`Restart seed recovery failed for ${key}: ${String(error).slice(0,500)}`);}
    }
  };
  const sendToThread: ServerAdapter['sendToThread'] = async (id, text) => {
    await sendOwnerVisible(bb,{threadId:id, input:input(text), mode:'auto'});
  };
  // The only writer of WProjects plugin metadata: the index applies each successful write and forgets a failed one.
  const patchMetadata: ServerAdapter["patchMetadata"] = async (id, set, remove, scope) => {
    const previous=await index.metadata(id).catch(()=>undefined);
    const changed=!previous||Object.entries(set).some(([key,value])=>JSON.stringify(previous[key])!==JSON.stringify(value))||(remove??[]).some(key=>key in previous);
    if(scope) await verifyResolutionProject(bb,scope.rootId,id,scope.projectId);
    index.writing(id);
    let result: Record<string, unknown>;
    try { result = await bb.sdk.threads.updatePluginMetadata({ threadId: id, set: { ...set }, remove }); }
    catch (error) { index.forget(id); throw error; }
    index.patched(id, set, remove, result);
    if(changed&&!archiveObservations.getStore())try {
      const thread=await threadRow(id);if(thread&&stateEnabled(thread.projectId))publishStateChanged(thread.projectId,'publish','metadata');
    } catch {try {bb.log.warn('WProjects metadata state notification unavailable');} catch {/* Notification diagnostics cannot fail the committed write. */}}
  };
  // A sender is mandatory for agent-originated work; an invalid one (deleted thread, deletion racing dispatch) fails the send, never downgrades it.
  const sendFrom = async (args: Parameters<BbPluginApi['sdk']['threads']['send']>[0], senderThreadId: string, signal?: AbortSignal,fence?:()=>boolean) => {
    try { return await sendOwnerVisible(bb,{ ...args, senderThreadId }, signal,fence); }
    catch (error) {
      if (error instanceof Error && error.message === 'HTTP 400: Sender thread is invalid') throw Object.assign(new Error('Sender thread is invalid'), { code: INVALID_SENDER });
      throw error;
    }
  };
  let onChildInput: ((event: import('./types').ChildInputEvent) => Promise<void>) | undefined;
  let outcomeDispatch:Parameters<ServerAdapter['guardOutcomeDispatch']>[0]|undefined;
  let isUpward: ((projectId: string, senderId: string, targetId: string) => Promise<boolean>) | undefined;
  let onResolvedCleared: (projectId: string, queueExecutor?: true) => void = () => {};
  // A user/agent message to a resolved thread reopens it. Never blocks a send: any failure keeps the mark.
  const clearResolvedMark = async (ctx: { initiator?: string; thread: { id: string; parentThreadId?: string | null }; project: { id: string } }) => {
    try {
      if (ctx.initiator === "system") return; // any new user or agent activity cancels auto-archive
      const meta = metadataSchema.safeParse(await bb.sdk.threads.getPluginMetadata({ threadId: ctx.thread.id }));
      if (!meta.success || meta.data.resolved !== true || meta.data.coordinator || meta.data.reopenPending) return;
      await patchMetadata(ctx.thread.id, { resolved: false, reopenedAt: Date.now() }, ["resolvedAt", "autoArchivedAt", "archiveBlockedReason", "archiveBlockedAt", "archiveNotifiedReason", "reopenRequestId", "reopenPending", ...CLOSE_KEYS]);
      if(meta.data.directionQueue)onResolvedCleared(ctx.project.id,true);else onResolvedCleared(ctx.project.id);
    } catch { /* keep the mark */ }
  };
  let prepareSession: (ctx: AgentThreadContext) => Promise<void> = async () => {};
  // The first signal of a quiet period goes out at once; signals during the next window collapse into one more.
  const adapter: ServerAdapter = {
    async waitingCoordinator(id) { const t=await bb.sdk.threads.get({threadId:id});return {id:t.id,projectId:t.projectId,parentThreadId:t.parentThreadId,title:t.title,providerId:t.providerId,status:t.status,environmentId:t.environmentId,archivedAt:t.archivedAt,updatedAt:t.updatedAt,model:null,permissionMode:null,turn:null}; },
    // The indexed project graph, archived rows included, with the raw host status (a failed service turn stays Failed).
    async readBoardThreads(projectId) {
      return (await index.graph(projectId)).map(({hostStatus,...t})=>({...t,status:hostStatus??t.status,model:null,permissionMode:null,turn:null}));
    },
    settled: settledReadsOf(bb),
    // Stock has no plan history: an active thread's `pendingTodos` (null otherwise) and its pending interactions, read on demand (L7).
    readThreadPlans:threadIds=>planCache.read(threadIds) as Promise<NativePlanResponse>,
    deliveryLog:message=>bb.log.info(message),
    stateGeneration:projectId=>publishStateChanged.generation(projectId),
    announceState:projectId=>publishStateChanged.announce(projectId),
    getThread, getThreadIdentity, threadRow, isDescendant, listChildren, listChildFacts, listingPass, outsideListingPass, rowPass,
    completedTurn: turnOf,
    outcomeHost, outcomeHead, displayOutcomeHost,
    commitScope:run=>outsideListingPass(()=>archiveObservations.exit(run)),
    displayObservation:read=>observationPass(()=>archiveObservations.run({reads:new Map(),display:true,displayReads:new Map()},read)),
    archiveObservation:read=>outsideListingPass(()=>archiveObservations.run({reads:new Map()},read)),
    onceDelivery:{
      async sequence(threadId){
        const events=await bb.sdk.threads.events.list({threadId,order:'desc',limit:'1'});
        return events[0]?.seq??0;
      },
      probe:probeOnce,
      async send(s,beforeSend,fence){
        if(s.payload===undefined)throw Object.assign(Error('Delivery payload already dropped'),{notSent:true});
        const result=await sendPluginBound({threadId:s.target,input:serviceInput(s.payload),reason:s.reason,...(s.sender?{senderThreadId:s.sender}:{}),deliveryId:s.key},beforeSend,fence);
        return result.delivery==='queued'?{queuedId:result.queuedMessage.id}:{};
      },
    },
    // coordinator-rhythm (task 1.2c): the requests core accepted into a running turn, read from its own records. A request the
    // page does not hold, or no accepted input for the turn, is unknown (undefined), never guessed.
    async turnRequests(threadId,turnId){
      const events=await bb.sdk.threads.events.list({threadId,order:'desc',limit:'100',types:['turn/input/accepted','client/turn/requested']});
      const ids=new Set<string>();
      for(const e of events)if(e.type==='turn/input/accepted'&&e.scope.kind==='turn'&&e.scope.turnId===turnId&&e.data.clientRequestId)ids.add(e.data.clientRequestId);
      if(!ids.size)return undefined;
      const requests=events.flatMap(e=>e.type==='client/turn/requested'&&ids.has(e.data.requestId)?[e.data]:[]);
      if(requests.length!==ids.size)return undefined;
      // An owner request passes the same strict test as an owner queue row; anything else is unknown and counted.
      return requests.map(data=>{const d=deliveryDescriptor(data);return d?{reason:d.reason,owner:false}:{owner:isOwnerRow({initiator:data.initiator,senderThreadId:data.senderThreadId,origin:null,originPluginId:data.originPluginId??null})};});
    },
    // A leaf is spawned with the stock parent notice: its final message is its report, so no plugin result follows it.
    async usesNativeChildNotice(threadId){
      const [thread,meta]=await Promise.all([bb.sdk.threads.get({threadId}),bb.sdk.threads.getPluginMetadata({threadId})]);
      const parsed=metadataSchema.safeParse(meta).data;
      return thread.parentNotifications==='auto'&&parsed?.projectChild===true&&parsed.parentRole==='direction';
    },
    async ensureOutcomePolicy(threadId){
      const [thread,meta]=await Promise.all([bb.sdk.threads.get({threadId}),bb.sdk.threads.getPluginMetadata({threadId})]);
      const parsed=metadataSchema.safeParse(meta).data;
      if(thread.parentNotifications==='auto'&&parsed?.projectChild&&parsed.parentRole==='direction')return true;
      await bb.sdk.threads.update({threadId,parentNotifications:'off'});
      return (await bb.sdk.threads.get({threadId})).parentNotifications==='off';
    },
    async sendOutcomeReminder(threadId,turnId,fence){
      const result=await sendPluginBound({threadId,input:input('This work turn ended without an outcome. Call wprojects_outcome to report a real result, failure, question or scope change, or action pause with a short reason. This reminder is local; do not send an ancestor message.'),reason:'self-reminder',deliveryId:'reminder/'+turnId},undefined,fence);
      return {delivery:result.delivery,...(result.delivery==='queued'?{queuedId:result.queuedMessage.id}:{})};
    },
    ...createThreadOps(bb, index, { getThread, sendToThread }),
    warmThreadIndex: projectId => index.warm(projectId),
    ...createLifecycleOps(bb, { sendToThread, patchMetadata, sendFrom, sendPlugin:sendPluginBound, enabled: stateEnabled }),
    custodyFacts: createCustodyFacts(bb),
    guardOutcomeDispatch(check){outcomeDispatch=check;},
    guardUpwardInput(check) { isUpward = check; },
    guardCoordinatorDispatch(guard) {
      bb.experimental_hooks.on("message.dispatch", async ctx => {
        const descriptors=(ctx.queuedMessages.length?ctx.queuedMessages:[{originPluginId:ctx.originPluginId,input:ctx.input.blocks}]).map(deliveryDescriptor);
        const meta = descriptors.some(Boolean) ? metadataSchema.parse(await bb.sdk.threads.getPluginMetadata({threadId:ctx.thread.id})) : {};
        const bootstrap=meta.coordinatorBootstrapReleased!==true && descriptors.some(d=>meta.coordinatorBootstrapToken ? d?.deliveryId===meta.coordinatorBootstrapToken : d?.reason==="coordinator-background");
        if (bootstrap && meta.coordinatorAttemptId) {
          const action=await guard(ctx.project.id,ctx.thread.id,meta.coordinatorAttemptId);
          if(action==='wait')return {action,reason:'Project chat replacement pending; use wprojects coordinator --recover'};
          if(action==='reject')return {action,message:'This Project chat bootstrap was cancelled or replaced'};
        }
        // Routing observation only. Keep it separate from guidance preparation and agent binding.
        type Row = {initiator?:string;senderThreadId?:string|null;origin?:string|null;originPluginId?:string|null};
        const rows: Row[] = ctx.queuedMessages.length ? ctx.queuedMessages : [ctx as Row];
        // Upward guard: an agent never sends to its own ancestor; the plugin's own digests (origin wprojects) are the only upward path.
        // A mixed batch (a drained queue) is never rejected whole: the enqueue-time pass already refused its upward rows, and rejecting here would drop the owner's message with them.
        const upwardCheck = isUpward;
        if (upwardCheck) {
          const upward = await Promise.all(rows.map(async row => typeof row.senderThreadId === 'string' && row.originPluginId !== 'wprojects' && await upwardCheck(ctx.project.id, row.senderThreadId, ctx.thread.id).catch(() => false)));
          if (upward.every(Boolean)) return { action: "reject", message: UPWARD_REFUSAL };
        }
        const replyPart=(ctx.queuedMessages.length?ctx.queuedMessages.flatMap(row=>row.content):(ctx.input.blocks??[])).find(part=>{
          if(part.type!=='text')return false;try{return !!JSON.parse(part.text).consultationReply;}catch{return false;}
        });
        let consultationReply:{outcomeId:string;token:string}|undefined;
        if(ctx.originPluginId==='wprojects'&&replyPart?.type==='text'){
          try{consultationReply=z.object({consultationReply:z.object({outcomeId:z.string(),token:z.string()}).strict()}).strict().parse(JSON.parse(replyPart.text)).consultationReply;}catch{}
        }
        if(outcomeDispatch)for(const row of rows)if(row.senderThreadId&&row.senderThreadId!==ctx.thread.id){const refusal=await outcomeDispatch(ctx.project.id,row.senderThreadId,ctx.thread.id,row.originPluginId==='wprojects'?consultationReply:undefined);if(refusal)return {action:'reject',message:refusal};}
        const rowTexts = ctx.queuedMessages.length ? ctx.queuedMessages.map(rowText) : [ctx.input.text];
        const classify = (row: Row, i: number) => {
          // The plugin's own deliveries to the thread itself (stock drops a sender equal to the target); the bootstrap is work.
          const d=descriptors[i];
          if(d && (!row.senderThreadId || row.senderThreadId===ctx.thread.id) && d.reason!=='coordinator-background') return 'wake' as const;
          if(row.initiator==='system') return 'internal' as const;
          // 0.48 native follow-ups/steers have null origin; null identity fields are explicit, not missing.
          return isOwnerRow(row) ? 'owner' as const : 'work' as const;
        };
        const kinds = rows.map(classify);
        const kind = (['work', 'owner', 'wake'] as const).find(k => kinds.includes(k)) ?? 'internal';
        const sender = kind === 'work' ? rows[kinds.indexOf('work')]?.senderThreadId ?? null : null;
        // Enqueued, not awaited: the serial queue order is enough and a busy queue must not delay the send.
        // `wait`: core will queue it behind a turn that is running or changing state; the drain re-runs this hook.
        const turn = ctx.attempt === 'join-turn' ? 'join' as const : ['active','starting','stopping'].includes(ctx.thread.status) ? 'wait' as const : 'start' as const;
        const texts = rowTexts.filter((_,i)=>kinds[i]==='owner');
        void onChildInput?.({projectId:ctx.project.id,threadId:ctx.thread.id,kind,sender,ownerInput:texts.length>0,texts,turn,...(consultationReply?{consultationReply}:{})}).catch(() => {});
        // Bounded: a slow metadata call must not delay the send.
        await Promise.race([clearResolvedMark(ctx), new Promise<void>(done => setTimeout(done, 1500).unref?.())]);
        await prepareSession({ projectId: ctx.project.id, threadId: ctx.thread.id,
          parentThreadId: ctx.thread.parentThreadId, sourceThreadId: ctx.thread.sourceThreadId, originKind: ctx.thread.originKind });
        return { action: "proceed" };
      });
    },
    async recheckCoordinatorDispatch() { await bb.experimental_hooks.recheck("message.dispatch"); },
    createCoordinator: (config, prompt, attempt) => serverRuntime(bb).createCoordinator(config, prompt, attempt),
    async findCoordinatorAttempt(projectId, attempt) {
      for (let offset = 0; ; offset += 200) {
        const page = await bb.sdk.threads.list({ projectId, includeHidden: true, offset, limit: 200 });
        for (const thread of page) if ((await bb.sdk.threads.getPluginMetadata({ threadId: thread.id })).coordinatorAttemptId === attempt) return thread.id;
        if (page.length < 200) return null;
      }
    },
    async projectName(projectId) { return (await bb.sdk.projects.get({ projectId })).name; },
    async renameThread(threadId, title) { index.apply(indexedRow(await bb.sdk.threads.update({ threadId, title }))); },
    async updateCoordinatorExecution(threadId, model, effort) { await bb.sdk.threads.update({ threadId, model, reasoningLevel: effort }); },
    async reparentThread(threadId, parentId) { index.apply(indexedRow(await bb.sdk.threads.update({ threadId, parentThreadId: parentId }))); },
    async forwardToChild(id,text,senderThreadId,reply,signal,fence,queue) { const sent=await sendFrom({threadId:id,input:[...input(text),...(reply?[{type:'text' as const,text:JSON.stringify({consultationReply:reply}),mentions:[],visibility:'agent-only' as const}]:[])],mode:queue?'queue-if-active' as const:'auto'},senderThreadId,signal,fence); return {delivery:sent.delivery}; },
    sendToThread,
    // Restart seeds left by a process that died between clearing a context and sending its seed; one project or all.
    async resumeRestartSeeds(projectId) { await resumeRestartSeeds(await pluginKv(bb).list(RESTART_SEED_PREFIX),projectId); },
    async sendUserMessage(threadId, text, senderThreadId, reason,fence) {
      if (reason) {
        const result=await sendPluginBound({threadId,input:input(text),reason,...(senderThreadId ? {senderThreadId} : {})},undefined,fence);
        return {delivery:result.delivery,...(result.delivery === "queued" ? {queuedId:result.queuedMessage.id} : {})};
      }
      const args = {threadId,input:input(text),mode:'queue-if-active' as const};
      const result = senderThreadId ? await sendFrom(args, senderThreadId,undefined,fence) : await sendOwnerVisible(bb,args,undefined,fence);
      return { delivery: result.delivery, ...(result.delivery === "queued" ? { queuedId: result.queuedMessage.id } : {}) };
    },
    async recentInputs(threadId, senderThreadId, limit) {
      // Only the message text: no agent-only blocks, no host "[bb message from thread:<id>]" wrapper.
      const head = (input: readonly { type: string; text?: string; visibility?: string }[]) => input.flatMap(b => b.type === "text" && b.text && b.visibility !== "agent-only" ? [b.text] : []).join("\n").replace(SENDER_WRAPPER, "").slice(0, RECENT_INPUT_HEAD);
      const mine = (initiator: string, sender: string | null) => initiator === "agent" && sender === senderThreadId;
      // Queue first, then events: the host moves a row from the queue to a turn request in one transaction, so a message in motion between the two reads shows in at least one (a repeat is harmless, a miss makes the caller resend).
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId });
      const events = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: String(RECENT_INPUT_WINDOW) });
      const rows: RecentInput[] = [
        ...queued.filter(q => mine(q.initiator, q.senderThreadId)).map(q => ({ at: q.createdAt, initiator: q.initiator, senderThreadId: q.senderThreadId, state: "queued" as const, text: head(q.content) })),
        ...events.flatMap(e => e.type === "client/turn/requested" && mine(e.data.initiator, e.data.senderThreadId) ? [{ at: e.createdAt, initiator: e.data.initiator, senderThreadId: e.data.senderThreadId, state: "accepted" as const, text: head(e.data.input) }] : []),
      ];
      return rows.sort((x, y) => y.at - x.at).slice(0, limit);
    },
    async isAcceptanceRework(threadId, workTurnId, outcomeId) {
      const work=(await outcomeHost(threadId)).latestWork;
      if(!work||work.id!==workTurnId)throw Error('Work turn changed; refresh queue');
      // A retry or background-wake continuation carries its own request (or none); the work was started by the origin request.
      const requestId=work.originRequestId??work.requestId;
      if(!requestId)throw Error('Work request unavailable; refresh queue');
      const event=await requested(threadId,requestId);
      if(!event)throw Error('Work request unavailable; refresh queue');
      if(event.data.initiator!=='user'||event.data.senderThreadId!=null)return false;
      return event.data.input.some(part=>{
        if(part.type!=='text'||part.visibility!=='agent-only')return false;
        try{const value=JSON.parse(part.text);return value?.schema===1&&value.kind==='acceptance-return'&&value.outcomeId===outcomeId;}catch{return false;}
      });
    },
    async stalledTurn(threadId) {
      try {
        const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "30" });
        return readStalledTurn(events.map(e => ({
          seq: e.seq, createdAt: e.createdAt, type: e.type, ...(e.scope.kind === "turn" ? { turnId: e.scope.turnId } : {}),
          ...(e.type === "provider/error" ? { willRetry: e.data.willRetry === true, detail: e.data.detail ?? undefined, httpStatusCode: e.data.errorInfo?.httpStatusCode ?? undefined, category: e.data.errorInfo?.category } : {}),
          ...(e.type === "turn/input/accepted" ? { clientRequestId: e.data.clientRequestId } : {}),
        })));
      } catch { return null; }
    },
    async candidateFailure(threadId) {
      const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "100", types: ["turn/completed", "turn/input/accepted"] });
      const end = events.find(e => e.type === "turn/completed");
      if (!end || end.type !== "turn/completed" || end.data.status === "completed" || end.scope.kind !== "turn") return null;
      const turnId = end.scope.turnId;
      const accepted = events.find(e => e.seq < end.seq && e.scope.kind === "turn" && e.scope.turnId === turnId && e.type === "turn/input/accepted");
      return accepted?.type === "turn/input/accepted" && accepted.data.clientRequestId ? { requestId: accepted.data.clientRequestId, createdAt: end.createdAt,turnId,...(end.data.error?.message?{reason:end.data.error.message.slice(0,2000)}:{}) } : null;
    },
    async scheduleSend(threadId, text, sendAt, senderThreadId) {
      await sendPluginBound({threadId,input:input(JSON.stringify(parseWakeEnvelope({schema:"wprojects.wake/1",...(text ? {note:text} : {})}))),reason:"self-reminder",sendAt,senderThreadId});
    },
    async retryTurn(threadId, turnRequestId, sendAt) {
      await bb.sdk.threads.retry({ threadId, turnRequestId, sendAt, reason: 'WProjects: one automatic retry after a failed turn' });
    },
    onChildFailed(handler) {
      let active = true;
      bb.events.on("turn.failed", async e => { if (active) await handler({ threadId: e.threadId, requestId: e.requestId, attemptNumber: e.attemptNumber,...(e.turnId?{turnId:e.turnId}:{}),...(e.errorInfo?{reason:JSON.stringify(e.errorInfo).slice(0,2000)}:{}) }); });
      return () => { active = false; };
    },
    async ownerActivity(threadId) {
      try {
        const queue=await bb.sdk.threads.queuedMessages.list({threadId});
        const events=await bb.sdk.threads.events.list({threadId,order:'desc',limit:'100',types:['client/turn/requested','turn/started','turn/input/accepted','turn/completed','system/thread/interrupted']});
        return ownerActivityFromEvents(queue.some(isOwnerRow),events.map(e=>({seq:e.seq,createdAt:e.createdAt,type:e.type,
          ...(e.scope.kind==='turn'?{turnId:e.scope.turnId}:{}),
          ...(e.type==='client/turn/requested'?{requestId:e.data.requestId,owner:isOwnerRequest(e.data)}:{}),
          ...(e.type==='turn/input/accepted'?{requestId:e.data.clientRequestId}:{}),
        })));
      } catch { return undefined; }
    },
    idleSignals: async threadId => (await readIdleSignals([threadId]))[threadId]!,
    idleSignalsMany: (ids, queueScope) => readIdleSignals(ids, queueScope ?? true),
    statusSignalsMany: ids => readIdleSignals(ids, false),
    async stopThread(id) { await pluginStop(bb,id); },
    async contextUsage(id) {
      try { return (await bb.sdk.threads.context({ threadId: id })).usage?.usedTokens ?? null; } catch { return null; } // a failed read is "unavailable", never a guess
    },
    async probeQueueClaims(projectId, coordinatorId, since) {
      const matches: Record<string,string> = {};
      let complete = true;
      try {
        for(let offset=0;offset<2000;offset+=200){
          const page=await bb.sdk.threads.list({projectId,includeHidden:true,offset,limit:200});
          for(const row of page) if(row.parentThreadId===coordinatorId && row.createdAt>=since){
            try {
              const parsed=metadataSchema.safeParse(await bb.sdk.threads.getPluginMetadata({threadId:row.id}));
              if(!parsed.success){complete=false;continue;}
              if(parsed.data.directionQueue)matches[parsed.data.directionQueue.claimId]=row.id;
            } catch { complete=false; }
          }
          if(page.length<200)return {matches,complete};
        }
      }catch { return {matches:{},complete:false}; }
      return {matches:{},complete:false};
    },
    async getMetadata(id) { return metadataSchema.parse(await index.metadata(id)); },
    patchMetadata,
    async metadataBatch(threadIds) {
      const metadata: Record<string, ThreadMetadata | null> = {};
      for (const [id, raw] of Object.entries(await index.metadataBatch(threadIds))) if (Object.keys(raw).length) {
        const parsed = metadataSchema.safeParse(raw);
        metadata[id] = parsed.success ? parsed.data : null;
      }
      return metadata;
    },
    async pendingOwnerPrompts(threadId) {
      return ownerQuestions(threadId);
    },
    async pendingQuestion(threadId) {
      return ownerQuestions(threadId);
    },
    async pendingRequests(threadId) { return (await bb.sdk.threads.interactions.list({ threadId })).map(r => ({ id: r.id, kind: r.payload.kind })); },
    // The SDK rpc context tells `plugin` from `client` only (the app, the bb CLI and agents are all `client`), so RPC resolves default to `unknown`.
    async markResolved(id, resolved, by = "unknown", extra, scope) {
      // One write per thread: a close carries its keys in the same patch (`extra`); every close key it does not carry is cleared.
      if (resolved) await patchMetadata(id, { resolved, resolvedAt: Date.now(), resolvedBy: by, ...extra }, ["reopenRequestId", "reopenPending", "reopenedBy", "reopenedAt", ...CLOSE_KEYS.filter(key => extra?.[key] === undefined)],scope);
      else await patchMetadata(id, { resolved, reopenedBy: by, reopenedAt: Date.now() }, ["resolvedAt", "resolvedBy", "autoArchivedAt", "archiveBlockedReason", "archiveBlockedAt", "archiveNotifiedReason", "reopenRequestId", "reopenPending", ...CLOSE_KEYS],scope);
    },
    async archiveThread(id) { await bb.sdk.threads.archive({ threadId: id }); },
    clearResolvedOnUserMessage(onCleared) { onResolvedCleared = onCleared; },
    onChildInput(handler) { onChildInput=handler; return () => { if(onChildInput===handler)onChildInput=undefined; }; },
    onChildIdle(handler) {
      let active = true;
      bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
        if (!active) return;
        await handler({ thread: { id: thread.id, projectId: thread.projectId,
          parentThreadId: thread.parentThreadId, title: thread.title, providerId: thread.providerId,
          model: null, permissionMode: null, status: thread.status,
          environmentId: thread.environmentId, updatedAt: thread.updatedAt, turn: Date.now() }, lastAssistantText });
      });
      return () => { active = false; };
    },
    onOwnerTurnSignal(handler) {
      let active = true;
      bb.events.on("thread.active", ({thread}) => { if (active) handler({kind:'active',threadId:thread.id}); });
      bb.events.on("thread.failed", ({thread}) => { if (active) handler({kind:'failed',threadId:thread.id,updatedAt:thread.updatedAt}); });
      bb.events.on("message.queued", ({entry}) => { if (active && isOwnerRow(entry)) handler({kind:'queued',threadId:entry.threadId,text:rowText(entry)}); });
      return () => { active = false; };
    },
    registerTool(def) { bb.agents.registerTool({ name: def.name, description: def.description,
      parameters: def.parameters as z.ZodObject, execute: async (args, ctx) => {
        // Stock tool context names no turn: a turn-scoped tool binds to the turn running when the call arrives (L5).
        const turnId=def.turnScoped?await outcomeHost(ctx.threadId).then(host=>host.active?.running?host.active.id:undefined):undefined;
        const stages=toolStageSettlement(line=>bb.log.info(line),{invocationId:randomUUID(),tool:def.name,threadId:ctx.threadId,projectId:ctx.projectId});
        const result = await withToolDeadline(def.name, { threadId: ctx.threadId, projectId: ctx.projectId, signal:ctx.signal,
          ...(turnId ? {turnId} : {}) }, scoped => def.execute(args, scoped),TOOL_TIMEOUT_MS,
          timing=>stages.observe(timing)).then(value=>{stages.settle('ok');return value;},error=>{stages.settle('error');throw error;}).catch(error => {
            if(def.name===TOOL_NAMES.send&&typeof error==='object'&&error!==null&&'preCommitSend' in error&&error.preCommitSend===true)return JSON.stringify({ok:false,refusal:'failed',delivery:'not-sent',phase:'send',message:error instanceof Error?error.message:'Send expired before the host call'});
            bb.log.warn(`${def.name}: ${error instanceof Error ? error.message : 'Tool cancelled'}`);
            return { error: error instanceof Error ? error.message : 'Tool cancelled' };
          });
        return typeof result === "string" ? result : { content: [{ type: "text" as const, text: result.error }], isError: true };
      } }); },
    configureAgents(select, prepare) {
      prepareSession = prepare;
      bb.agents.configure(ctx => select({ projectId: ctx.project.id, threadId: ctx.thread.id,
        parentThreadId: ctx.thread.parentThreadId, sourceThreadId: ctx.thread.sourceThreadId,
        originKind: ctx.origin.kind, metadata: metadataSchema.safeParse(ctx.pluginMetadata).data ?? {} }));
    },
    contributePointer(provider) { bb.agents.contributeInstructions(provider); },
    registerCli(def) { bb.cli.register({ ...def, commands: ["enable", "disable", "coordinator", "state", "invoke", "profiles"].map(name => ({ name, summary: cliHelp.commandSummary(name), usage: cliHelp.commandUsage(name) })) }); },
    registerRpc(handlers) { registerRpcHandlers(bb, handlers); },
    async redirectAutoMemory(threadId, directory, sameFileAs) {
      const target = await claudeSettingsFile(bb, threadId, sameFileAs);
      return typeof target === "string" ? target : mergeAutoMemoryDirectory(target.file, directory);
    },
    async releaseCoordinatorSourceGuard(threadId) {
      const target = await claudeSettingsFile(bb, threadId);
      return typeof target === "string" ? target : dropDenyRules(target.file, sourceGuardRuleMatcher(target.envPath));
    },
    async writeBrainFile(root, path, text, expectedSha256) {
      const result = await bb.sdk.files.write({ rootPath: root, path, content: text, expectedSha256, mode: 0o600 });
      return result.outcome === 'written';
    },
    publishStateChanged: id=>{if(!archiveObservations.getStore())publishStateChanged(id);},
    kvGet: key => pluginKv(bb).get(key), kvSet: (key, value) => {if(archiveObservations.getStore())throw Error('P4 discovery cannot write KV');return pluginKv(bb).set(key, value);},
    kvList: prefix => pluginKv(bb).list(prefix), kvDelete: key => {if(archiveObservations.getStore())throw Error('P4 discovery cannot delete KV');return pluginKv(bb).delete(key);},
  };
  // Claims capture the indexed rows they decide on; a row that changes parent, project or archive state revokes them.
  const fence = authorityFence(adapter);
  fence.chain = (projectId, ids) => index.chain(projectId, ids);
  index.changed = id => fence.observed(id);
  return adapter;
};

/** The thread's environment `.claude/settings.local.json` as a file port (Claude threads with a readable environment only). With `sameFileAs`, also requires that the host reads that brain file with the same bytes as the plugin, so a brain path means the same place there. */
async function claudeSettingsFile(bb: BbPluginApi, threadId: string, sameFileAs?: string): Promise<{ file: SettingsFile; envPath: string; hostId: string } | "not-applicable" | "unavailable"> {
  const thread = await bb.sdk.threads.get({ threadId });
  if (thread.providerId !== "claude-code") return "not-applicable";
  if (!thread.environmentId) return "unavailable";
  const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
  if (!env.path || env.status === "destroyed" || (sameFileAs !== undefined && !await hostSeesBrain(bb, env.hostId, sameFileAs))) return "unavailable";
  const rootPath = env.path, path = join(rootPath, SETTINGS_RELATIVE);
  return { envPath: rootPath, hostId: env.hostId, file: {
    async read() {
      try { const file = await bb.sdk.files.read({ hostId: env.hostId, rootPath, path }); if (!("content" in file && file.contentEncoding === "utf8")) throw new Error("settings file is not utf8 text"); return file.content; }
      catch (error) { if (error instanceof Error && /not found|HTTP 404/i.test(error.message)) return null; throw error; } // only a missing file counts as absent; any other failure leaves the thread on defaults
    },
    async write(text, expectedSha256) {
      const result = await bb.sdk.files.write({ hostId: env.hostId, rootPath, path, content: text, createParents: true, expectedSha256, mode: 0o600 });
      return result.outcome === "written";
    },
  } };
}

// Extra server-only primitives; the shared contract deliberately stays frozen.
export function serverRuntime(bb: BbPluginApi) {
  bb = hostBoundary(bb);
  return {
    dataDir: bb.server.experimental_dataDir,
    async auditProfilePromotion(threadId: string, projectId: string, proposal: import("./server/profiles-sync").PromoteProposal, interactionId: string | null, outcome: string) {
      const audit = { projectId, threadId, profileId: proposal.id, interactionId, responder: "unknown", source: "unknown", outcome, globalHash: proposal.globalHash, forkHash: proposal.forkHash, time: new Date().toISOString() };
      const handle = await open(join(bb.server.experimental_dataDir, "profile-promote-audit.jsonl"), "a", 0o600);
      try { await handle.chmod(0o600); await handle.writeFile(JSON.stringify(audit) + "\n"); } finally { await handle.close(); }
    },
    async confirmProfilePromotion(threadId: string, projectId: string, proposal: import("./server/profiles-sync").PromoteProposal) {
      const nonce = randomUUID();
      const promise = bb.ui.requestInput({ threadId, rendererId: "promote-profile", title: "Confirm profile promotion", payload: { nonce, projectId, id: proposal.id, global: JSON.parse(JSON.stringify(proposal.global)), fork: JSON.parse(JSON.stringify(proposal.fork)) } });
      let settled = false;
      void promise.then(() => { settled = true; }, () => { settled = true; });
      let match: Awaited<ReturnType<typeof bb.sdk.threads.interactions.list>>[number] | undefined;
      for (let attempt = 0; attempt < 50 && !settled; attempt++) {
        try {
          const pending = await bb.sdk.threads.interactions.list({ threadId });
          match = pending.find(item => item.origin?.kind === "plugin" && item.origin.pluginId === bb.pluginId && item.origin.rendererId === "promote-profile" && item.payload.kind === "plugin" && typeof item.payload.data === "object" && item.payload.data !== null && !Array.isArray(item.payload.data) && item.payload.data.nonce === nonce);
          if (match) break;
        } catch { /* Refuse confirmation if the host cannot establish an interaction identity. */ }
        await Promise.race([promise.then(() => undefined, () => undefined), new Promise<void>(resolve => setTimeout(resolve, 100))]);
      }
      const result = await (match ? waitForToolOwner(() => promise) : promise);
      const answer = result.outcome === "submitted" ? z.object({ confirmed: z.literal(true), interactionId: z.string().min(1) }).strict().safeParse(result.value) : null;
      const interactionId = match?.id ?? (answer?.success ? answer.data.interactionId : null);
      let verified = !!match;
      if (interactionId && !verified) {
        try {
          const item = await bb.sdk.threads.interactions.get({ threadId, interactionId });
          verified = !!item && item.origin?.kind === "plugin" && item.origin.pluginId === bb.pluginId && item.origin.rendererId === "promote-profile" && item.payload.kind === "plugin" && typeof item.payload.data === "object" && item.payload.data !== null && !Array.isArray(item.payload.data) && item.payload.data.nonce === nonce;
        } catch { verified = false; }
      }
      const confirmed = result.outcome === "submitted" && !!answer?.success && answer.data.interactionId === interactionId && verified;
      const audit = { projectId, threadId, profileId: proposal.id, interactionId, responder: "unknown", source: "unknown", outcome: confirmed ? "confirmed" : result.outcome === "cancelled" ? "cancelled" : "invalid", globalHash: proposal.globalHash, forkHash: proposal.forkHash, time: new Date().toISOString() };
      const handle = await open(join(bb.server.experimental_dataDir, "profile-promote-audit.jsonl"), "a", 0o600);
      try { await handle.chmod(0o600); await handle.writeFile(JSON.stringify(audit) + "\n"); } finally { await handle.close(); }
      return { confirmed, interactionId };
    },
    reportAt: (threadId: string, turn: number) => reportAtTurn(reportEvents(bb, threadId, turn), turn, REPORT_MAX_CHARS),
    dispose: (fn: () => void | Promise<void>) => bb.onDispose(fn),
    logError: (error: unknown) => bb.log.warn(`WProjects operation failed: ${String(error).slice(0, 500)}`),
    logNotice: (message: string) => bb.log.info(message),
    /** The shadow classifier wrote `stages/shadow.jsonl` under the plugin data directory (`routing-cleanup`). */
    async removeShadowLogs() {
      const dir = join(dirname(bb.storage.database().name), "stages");
      const existed = await stat(dir).then(() => true, () => false);
      await rm(dir, { recursive: true, force: true });
      return existed;
    },
    async projectExists(projectId: string) { return (await bb.sdk.projects.list()).some(p => p.id === projectId); },
    async defaultThreads(projectId: string): Promise<ModelChoice> {
      const options = await bb.sdk.projects.defaultExecutionOptions({ projectId });
      if (options) return { providerId: options.providerId, model: options.model, effort: options.reasoningLevel, permissionMode: options.permissionMode, serviceTier: options.serviceTier };
      const providers = await bb.sdk.providers.list();
      const provider = providers[0];
      if (!provider) throw new Error("No available provider; set project defaults before enabling WProjects");
      const catalog = await bb.sdk.providers.models({ providerId: provider.id, projectId });
      const model = catalog.models.find(m => m.isDefault) ?? catalog.models[0];
      if (!model) throw new Error("No available model; set project defaults before enabling WProjects");
      return { providerId: provider.id, model: model.model, effort: model.defaultReasoningEffort, permissionMode: "accept-edits" };
    },
    async createCoordinator(config: ProjectConfig, prompt: string, attempt?: string): Promise<string> {
      const project = await bb.sdk.projects.get({ projectId: config.projectId });
      const source = project.sources.find(s => s.isDefault) ?? project.sources[0];
      if (!source) throw new Error("Project has no local source");
      const tier = await spawnTier(bb, config.coordinator.providerId, config.coordinator.serviceTier);
      // Stock spawn needs a first message: the bootstrap is it, agent-only with its descriptor, so the dispatch guard
      // can hold it until the replaced Project chat is retired.
      const token=randomUUID();
      // The same composition as a child spawn: rules and board ride on the first message, custody is recorded after the create.
      let offer:PreparedBoard={blocks:[]};
      try{offer=await boardDeliveries.get(bb)?.prepareFor(config.projectId,token,'Project chat',null,{coordinator:true})??offer;}catch(error){bb.log.error(String(error));}
      const thread = await bb.sdk.threads.spawn({ projectId: config.projectId,
        environment: { type: "host", hostId: source.hostId, workspace: { type: "managed-worktree",
          baseBranch: config.baseBranch ? { kind: "named", name: config.baseBranch } : { kind: "default" } } },
        providerId: config.coordinator.providerId, model: config.coordinator.model,
        reasoningLevel: config.coordinator.effort, ...tier, permissionMode: config.coordinator.permissionMode,
        title: "Project chat", input: agentOnly([...input(prompt),descriptorPart({reason:"coordinator-background",deliveryId:token}),...offer.blocks]), parentNotifications: "off", pluginMetadata: { coordinatorBootstrapToken:token, coordinator: !attempt, ...(attempt ? { coordinatorAttemptId: attempt } : {}) } });
      try{await spawnBoardReceipt(bb,thread.id,offer);}catch(error){bb.log.error("Board receipt failed: "+String(error));}
      if (tier.serviceTier !== undefined) {
        const actual = await bb.sdk.threads.defaultExecutionOptions({ threadId: thread.id });
        if (actual?.serviceTier !== tier.serviceTier) {
          await pluginStop(bb, thread.id);
          throw new Error(`Project chat service tier readback mismatch: requested ${JSON.stringify(tier.serviceTier)}, actual ${JSON.stringify(actual?.serviceTier ?? null)}`);
        }
      }
      return thread.id;
    },
    async output(threadId: string) { return (await bb.sdk.threads.output({ threadId })).output; },
  };
}

/** Native plugin settings, defined once. */
export function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    viewLayout: {type:'select',label:'View / '+viewText('view.layout.label'),options:['tree','table'],experimental_optionLabels:{tree:viewText('view.layout.tree'),table:viewText('view.layout.table')},default:'tree',description:viewText('view.description')},
    viewGrouping: {type:'select',label:'View / '+viewText('view.grouping.label'),options:['grouped','tags','tabs'],experimental_optionLabels:{grouped:viewText('view.grouping.grouped'),tags:viewText('view.grouping.tags'),tabs:viewText('view.grouping.tabs')},default:'grouped',description:viewText('view.grouping.note')},
  });
}

/** Attention reads go through this adapter, not around it: no other module touches `bb.sdk`. */
export function attentionRuntime(bb: BbPluginApi): Omit<import("./server/attention/host").ThreadPort, "send"> {
  bb = hostBoundary(bb);
  return {
    async get(args, view) {
      if (view !== "inventory") return bb.sdk.threads.get(args);
      // Stock exposes the status clock on inventory rows, not on the detail endpoint.
      const rows = await bb.sdk.threads.list({threadIds:[args.threadId], includeHidden:true, limit:1});
      const row = rows.find(thread => thread.id === args.threadId);
      if (row) return row;
      // Archived/deleted rows may be absent from inventory. Preserve their exclusion;
      // never certify a visible row with clocks from another projection.
      return {...await bb.sdk.threads.get(args), latestAttentionAt:null};
    },
    listEvents: args => bb.sdk.threads.events.list(args as never) as never,
    listChildren: args => bb.sdk.threads.list(args as never) as never,
  };
}

/**
 * The one sender a continuation may use. It travels as a plugin delivery, so it never steers a
 * running turn (`queue-if-active`, not `auto`), it carries a delivery id keyed to the ending, and
 * the admission runs inside `beforeSend` — after ordering, immediately before the host call.
 */
export function continuationSender(bb: BbPluginApi): import("./server/attention/admission").ContinuationPort {
  bb = hostBoundary(bb);
  return async args => {
    const withheld: { current: { gate: string; reason: string } | null } = { current: null };
    const withhold = (verdict: { gate: string; reason: string }): never => {
      withheld.current = { gate: verdict.gate, reason: verdict.reason };
      throw Object.assign(new Error(`Attention continuation withheld at ${verdict.gate}`), { notSent: true });
    };
    try {
      await sendPlugin(bb, { threadId: args.threadId, input: input(args.text), reason: "attention-continuation", deliveryId: args.deliveryId, visible: true }, async () => {
        const verdict = await args.admit();
        if (!verdict.admit) withhold(verdict);
      }, undefined, () => {
        const revoked = args.revoked();
        if (revoked) withhold(revoked);
      });
      return { sent: true as const };
    } catch (error) {
      if (withheld.current) return { sent: false as const, ...withheld.current };
      throw error;
    }
  };
}

/** Plain project bridge for the shell; SDK argument construction stays in this adapter. */
export function shellRuntime(bb: BbPluginApi) {
  bb = hostBoundary(bb);
  return {
    projects: () => bb.sdk.projects.list(),
    async listSourceFiles(hostId: string, root: string) {
      const result = await bb.sdk.files.listPaths({ hostId, path: root, includeFiles: true, includeDirectories: false, limit: 1000, includeHidden: false });
      return {files:result.paths.filter(item => item.kind === 'file').map(item => item.path),truncated:result.truncated};
    },
    async readSourceFile(hostId: string, root: string, path: string) {
      const result = await bb.sdk.files.read({ hostId, rootPath: root, path });
      if (result.contentEncoding !== 'utf8') throw new Error('This file cannot be shown as text');
      return { text: result.content, size: result.sizeBytes };
    },
    async create(name: string, hostId: string, path: string) {
      try { return await bb.sdk.projects.create({ name, source: { type: 'local_path', hostId, path } }); }
      catch(error) {
        // A terminal client rejection is distinct from a lost/unknown request outcome.
        const status=typeof error==='object'&&error!==null&&'status' in error?error.status:undefined;
        const message=error instanceof Error?error.message:'Project creation failed';
        if([400,401,403,404,405,409,413,415,422].includes(Number(status))||/\bHTTP (400|401|403|404|405|409|413|415|422)\b/.test(message))throw new ProjectCreateRejected('Project creation rejected. Check the selected source and machine.');
        throw error;
      }
    },
    defaults: serverRuntime(bb).defaultThreads,
  };
}

export function agentActivityReader(bb: BbPluginApi) {
  bb = hostBoundary(bb);
  return createActivityReader(async threadId => activityFromEvents(await bb.sdk.threads.events.list({threadId,order:'desc',limit:'20',types:['turn/started','item/started','turn/plan/updated']})));
}


const completionClear = new WeakMap<BbPluginApi, (id: string, clear: () => Promise<void>) => Promise<void>>();
/** The only SDK clear entry point; registration installs the persistent epoch wrapper. */
async function clearContext(bb: BbPluginApi, threadId: string): Promise<void> {
  const perform = async () => { await bb.sdk.threads.clearContext({ threadId }); };
  const wrap = completionClear.get(bb);
  if (wrap) await wrap(threadId, perform); else await perform();
}

export function completionBridge(bb: BbPluginApi) {
  bb = hostBoundary(bb);
  const host = (): CompletionHost => ({
    get: key => pluginKv(bb).get(key), set: (key, value) => pluginKv(bb).set(key, value),
    latest: async threadId => (await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '1' }))[0]?.seq ?? 0,
    events: async (threadId, afterSeq, types, limit) => {
      const rows = await bb.sdk.threads.events.list({ threadId, afterSeq: String(afterSeq), order: 'asc', limit: String(limit), types: types as Parameters<BbPluginApi['sdk']['threads']['events']['list']>[0]['types'] });
      return rows.map(row => {
        const operation = row.type === 'system/operation' && row.data.operation === 'context_clear' && row.data.status === 'completed';
        return { seq: row.seq, at: row.createdAt, type: operation ? 'thread/context/cleared' : row.type,
          ...(row.scope.kind === 'turn' ? { turnId: row.scope.turnId } : {}),
          ...('item' in row.data ? { item: row.data.item as CompletionEvent['item'] } : {}) };
      });
    },
    running: async threadId => { const thread = await bb.sdk.threads.get({ threadId }); return thread.status !== 'idle' && thread.status !== 'error'; },
    // No probe-backed consumption journal shape exists for a real enabled row yet.
    consumed: async () => false,
    diagnostic: (id, message) => bb.log.warn(`Completion ${id}: ${message}`),
  });
  return {
    host,
    // The shared OnceDelivery implementation calls this primitive only after its intent/probe.
    /** `signal` runs synchronously in the host listener for every DTO, before coalescing (the stale counter signal). */
    onEvents(handler: (thread: CompletionThread) => Promise<void>, signal?: (thread: CompletionThread) => void): () => void {
      let active = true;
      const notifications = new CoalescedTrigger<CompletionThread>(async thread => {
        if (active) try { await handler(thread); } catch { bb.log.warn(`Completion ${thread.id}: journal handling failed; cursor retained`); }
      });
      // Records and schedules, then returns: the host event loop never waits on a coalesced job.
      bb.events.on('experimental_thread.events', ({ thread }) => {
        if (!active) return;
        try { signal?.(thread); } catch (error) { bb.log.warn(`Stale signal ${thread.id}: ${String(error)}`); }
        void notifications.notify(thread.id, thread).catch(error => bb.log.warn(`Completion ${thread.id}: ${String(error)}`));
      });
      return () => { active = false; };
    },
    wrapClear(handler: (id: string, clear: () => Promise<void>) => Promise<void>): () => void {
      completionClear.set(bb, handler);
      return () => { if (completionClear.get(bb) === handler) completionClear.delete(bb); };
    },
  };
}

/** One bounded archive window; SDK arguments stay at the adapter boundary. */
export async function readBoardArchive(bb:BbPluginApi,projectId:string,offset:number,limit:number):Promise<import('./types').ProjectThread[]> {
 bb=hostBoundary(bb);
 if(!Number.isInteger(offset)||offset<0||offset>BOARD_ARCHIVE_MAX||!Number.isInteger(limit)||limit<1||limit>BOARD_ARCHIVE_MAX)throw Error('Invalid Board archive window');
 const rows=await bb.sdk.threads.list({projectId,archived:true,includeHidden:true,offset,limit});
 return rows.map(t=>({id:t.id,href:threadHref(projectId,t.id),title:t.title??t.id,parentId:t.parentThreadId,archivedAt:t.archivedAt,pinnedAt:t.pinnedAt,environmentId:t.environmentId,latestAttentionAt:t.latestAttentionAt,status:'idle',hasPendingInteraction:t.hasPendingInteraction,isUnread:false,backgroundCommands:0,indicator:'none',indicatorLabel:null,providerId:t.providerId,createdAt:t.createdAt,updatedAt:t.updatedAt}));
}
