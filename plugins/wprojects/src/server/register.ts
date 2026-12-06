import {authorityFence} from './authority-fence';
import {disposalPhase} from './lifecycle-timing';
import { CompletionEvents, type CompletionThread } from "./completion-events";
import { BoardDelivery } from "./board-attach";
import { bindBoardDelivery } from "../bb-adapter-server";
import { adapterOnceDelivery } from "./once-delivery";
import type {WorkOutcomePort} from "./work-outcome-port";
import { KV_KEYS, type ServerAdapter } from "../types";
import { markDirectionCutover } from "./direction-cutover";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createServerAdapter, serverRuntime, defineSettings, shellRuntime, completionBridge, attentionRuntime, continuationSender } from "../bb-adapter-server";
import { BrainStore } from "./brain";
import { Protocol } from "./protocol";
import { transitionKey } from "./coordinator";
import { AgentContext } from "./agent-context";
import { ShellService } from "./shell";
import { SourceFiles } from "./context-files";
import { Library } from "./library";
import { collectLegacyRouting } from './routing-gc';
import { IdleSleeper } from './idle-sleep';
import { CloseSweep } from "./close-sweep";
import { sweepResolvedChats, SWEEP_INTERVAL_MS, DEFAULT_RESOLVED_ARCHIVE_DAYS } from "./resolved-sweep";
import { createLabelReconciler } from "./label-reconcile";
import { createProjectReads } from "./project-reads";
import { registerCli } from "./cli";
import { registerTools } from "./tools";
import { taskRpc } from "./rpc-tasks";
import { projectRpc } from "./rpc-project";
import { profileRpc } from "./rpc-profiles";
import type { ServerCtx } from "./server-context";
import { threadRow } from "./thread-row";
import { JournalEvents } from "./journal-events";
import { createStartupRecovery } from "./startup-recovery";
import { loadDeliveryKey } from "./delivery-descriptor";
import { createAttentionService } from "./attention/service";
import { createSdkHost } from "./attention/host";
import { createJudge } from "./attention/judge";
import { DEFAULT_JUDGE_ENDPOINT, JUDGE_MODEL } from "./attention/contract";

export async function registerServer(bb: BbPluginApi, workOutcomes?: (adapter:ServerAdapter)=>WorkOutcomePort|undefined): Promise<void> {
  if(!workOutcomes)throw new Error("WProjects router requires workOutcomes: wire the canonical 2a read port before registration");
  const phase = async <T>(name:string, run:()=>Promise<T>,kind='startup'):Promise<T> => {
    if(kind==='dispose')return disposalPhase(line=>bb.log.info(line),name,run);
    const start=performance.now();
    bb.log.info(`wprojects-${kind} ${name} start`);
    try { return await run(); } finally { bb.log.info(`wprojects-${kind} ${name} ${Math.round(performance.now()-start)}ms`); }
  };
  let brain: BrainStore;
  let protocol: Protocol;
  const adapter = createServerAdapter(bb,id=>brain?.isEnabled(id) ?? false,()=>brain?.enabledIds()??[],kind=>protocol?.catalogSignal(kind),()=>protocol?.catalogOpen()??true);
  adapter.workOutcomes = workOutcomes(adapter);
  if(!adapter.workOutcomes)throw new Error("WProjects router requires workOutcomes: wire the canonical 2a read port before registration");
  // Before anything sends or classifies a request: plugin deliveries are signed and verified with this key.
  await phase('delivery-key',()=>loadDeliveryKey({get:k=>adapter.kvGet(k),set:(k,v)=>adapter.kvSet(k,v)}));
  const runtime = serverRuntime(bb);
  // SDK0.6.94 exposes both post-commit events, including cascade archives.
  const fence=authorityFence(adapter);
  bb.events.on('thread.archived',({thread})=>{fence.observed(thread.id);});
  bb.events.on('thread.deleted',({thread})=>{fence.observed(thread.id);});
  brain = new BrainStore(runtime.dataDir, adapter);
  runtime.dispose(()=>phase('brain',async()=>brain.dispose(),'dispose'));
  await phase('brain',()=>brain.init());

  const board=new BoardDelivery(adapter,brain);
  // A changed project.json (the watcher's refresh) re-arms the rhythm slot; at init protocol is not built yet and activation arms it.
  brain.refreshed=id=>{void board.refresh(id);void protocol?.router.slots.rearm(id).catch(runtime.logError);};
  // Offers already await BoardDelivery.initializing; the factory needs no board snapshot.
  for(const id of brain.enabledIds())void phase('board',()=>board.initialize(id,false)).catch(runtime.logError);
  runtime.dispose(()=>phase('board',async()=>board.close(),'dispose'));
  bindBoardDelivery(bb,board);
  adapter.guardCoordinatorDispatch(async (projectId, threadId, attempt) => {
    const pending = await adapter.kvGet<{ attempt: string } | null>(transitionKey(projectId));
    if (pending?.attempt === attempt) return "wait";
    return brain.isEnabled(projectId) && brain.cachedConfig(projectId)?.coordinatorThreadId === threadId ? "proceed" : "reject";
  });
  await phase('dispatch',()=>adapter.recheckCoordinatorDispatch());
  defineSettings(bb);
  // One once-only delivery service: typed outcome batches and completion events share its per-key order.
  const once = adapterOnceDelivery(adapter, () => Date.now());
  protocol = new Protocol(adapter, brain, runtime.output, undefined, runtime.logError, once);
  const bridge = completionBridge(bb);
  const completions = new CompletionEvents(bridge.host(), once);
  runtime.dispose(async () => {
    completions.close();await phase('protocol',()=>protocol.dispose(),'dispose');
    await phase('completions',()=>completions.drainPending(),'dispose');await phase('delivery',()=>once.drain(),'dispose');
  });
  // R4: journal recovery runs on terminal thread events only, with their facts; handlers record and return.
  const journal = new JournalEvents((key, job) => protocol.maintenance.run(key, job),
    async (projectId, ids, failures) => { await protocol.router.maintain(projectId, false, ids, failures); for (const id of new Set(failures.map(f => f.threadId))) await protocol.queueThreadChanged(id); },
    async id => (await threadRow(adapter, id))?.projectId, runtime.logError);
  let terminalActive = true;
  const terminal = (thread: { id: string; projectId: string }, gone = false) => {
    if (!terminalActive) return;
    if (gone) protocol.router.stale.clear(thread.id);
    if (brain.isEnabled(thread.projectId)) journal.notify(thread.id, thread.projectId);
  };
  bb.events.on('thread.failed', ({ thread }) => { terminal(thread); });
  bb.events.on('thread.archived', ({ thread }) => { terminal(thread, true); });
  bb.events.on('thread.deleted', ({ thread }) => { terminal(thread, true); });
  runtime.dispose(() => { terminalActive = false; journal.close(); });
  const managed = async (thread: CompletionThread) => {
    if (!brain.isEnabled(thread.projectId)) return false;
    const coordinator = brain.cachedConfig(thread.projectId)?.coordinatorThreadId;
    if (!coordinator) return false;
    if (thread.id === coordinator) return true;
    const metadata = await adapter.getMetadata(thread.id);
    return metadata.projectChild === true && metadata.coordinatorThreadId === coordinator && await adapter.isDescendant(thread.id, coordinator);
  };
  runtime.dispose(bridge.wrapClear((id, clear) => completions.clear(id, clear)));
  // The DTO's agent count is the stale detector's counter signal: compared in memory in the host listener, before coalescing
  // and the managed check, so a slow drain of an earlier event cannot delay it (retirement § 9.3, review H2).
  runtime.dispose(bridge.onEvents(async thread => { if (await managed(thread)) await completions.notify(thread); }, thread => protocol.router.stale.signal(thread)));
  const activateCompletions = async () => {
    const threads: CompletionThread[] = [];
    for (const id of brain.enabledIds()) {
      const coordinator = brain.cachedConfig(id)?.coordinatorThreadId;
      if (!coordinator) continue;
      const root = await adapter.getThread(coordinator);
      if (root) threads.push(root);
      for (const child of await adapter.listChildren(coordinator, id)) if (await managed(child)) threads.push(child);
    }
    await completions.activate(threads);
  };

  adapter.guardOutcomeDispatch((projectId,sender,target,reply)=>protocol.router.checkDispatch(projectId,sender,target,reply));
  adapter.guardUpwardInput((projectId, senderId, targetId) => protocol.router.isUpward(projectId, senderId, targetId));
  // The owner-turn latch is fed synchronously (the hook runs this before its decision returns), outside the serial queue.
  runtime.dispose(adapter.onChildInput(event => { protocol.ownerTurn.input(event); return protocol.mutateThread(event.threadId,async () => { await protocol.rotation.recordOwnerInput(event); await protocol.router.input(event); }, 'thread-input','maintenance').catch(runtime.logError); }));
  runtime.dispose(adapter.onChildFailed(event => { journal.notify(event.threadId, undefined, event); }));
  runtime.dispose(adapter.onChildIdle(event => { protocol.ownerTurn.onIdle(event); }));
  runtime.dispose(adapter.onOwnerTurnSignal(event => { protocol.ownerTurn.signal(event); if (event.kind === 'active') protocol.router.watchStalled(event.threadId); }));
  const labels = createLabelReconciler(adapter, brain, protocol, runtime);
  const reconcile = labels.reconcile;
  brain.onCoordinatorTransitionFinished=id=>protocol.queues.kick(id);
  brain.onCoordinatorChanged = (id, previous) => { protocol.queues.kick(id); reconcile(id, brain.cachedConfig(id)?.coordinatorThreadId ?? null, true); };
  // Start host-wide reads only after mandatory startup work has settled.
  for(const id of brain.enabledIds())void phase('thread-index',async()=>{await adapter.warmThreadIndex?.(id);}).catch(runtime.logError);
  void phase('completions',activateCompletions).catch(runtime.logError);
  for(const id of brain.enabledIds())protocol.queues.kick(id);
  for (const id of brain.enabledIds()) { reconcile(id, brain.cachedConfig(id)?.coordinatorThreadId ?? null, true); }

  adapter.contributePointer(ctx => brain.pointer(ctx.projectId, ctx.threadId));
  const agents = new AgentContext(brain, adapter);
  adapter.configureAgents(ctx => agents.select(ctx), ctx => agents.prepare(ctx).catch(() => runtime.logError(new Error("WProjects role context preparation failed"))));
  registerTools(adapter, runtime, protocol);
  void protocol.write(['direction-cutover'],()=>markDirectionCutover(adapter),'direction-cutover','maintenance').catch(runtime.logError);
  void protocol.write(['legacy-routing-gc'],()=>collectLegacyRouting({ kvGet: adapter.kvGet, kvSet: adapter.kvSet, kvList: adapter.kvList, kvDelete: adapter.kvDelete, removeShadowLogs: runtime.removeShadowLogs, log: runtime.logNotice }),'routing-gc','maintenance').catch(runtime.logError);
  // Shared boundary for background project passes: unload stops the pass; other failures spare the next project.
  // Resolves false when unload stopped the pass.
  const maintainProjects = async (key:string,job:(id:string)=>Promise<void>,ids:readonly string[]=brain.enabledIds()):Promise<boolean> => {for(const id of ids){
    try {
      await protocol.maintenance.checkpoint();
      await protocol.maintenance.run(key+id,()=>job(id));
    } catch(error) {if(protocol.maintenance.isUnload(error))return false;runtime.logError(error);}
  } return true;};
  const logUnlessUnload = (error:unknown) => { if(!protocol.maintenance.isUnload(error))runtime.logError(error); };
  // Startup recovery (README § Startup recovery): one pass per start (restart seeds, then the router's activation work:
  // a lost retry, an undelivered outbox), joined by project-state reads.
  const recovery = createStartupRecovery({
    enabledIds:()=>brain.enabledIds(),
    coordinator:id=>brain.cachedConfig(id)?.coordinatorThreadId ?? null,
    eachProject:(key,ids,job)=>maintainProjects(key,job,ids),
    checkpoint:()=>protocol.maintenance.checkpoint(),
    seeds:async id=>{await adapter.resumeRestartSeeds?.(id);},
    maintain:id=>protocol.router.maintain(id,true),
    phase,
  });
  const unsubscribe = adapter.onChildIdle(event => { terminal(event.thread); return protocol.idle(event).catch(runtime.logError); });
  void recovery.start().catch(logUnlessUnload);
  runtime.dispose(unsubscribe);
  // Idle threads release their agent runtime after 15 minutes; any later message starts it again.
  const sleeper = new IdleSleeper(adapter, projectId => brain.isEnabled(projectId), runtime.logError);
  runtime.dispose(adapter.onChildIdle(event => { sleeper.arm(event.thread); }));
  runtime.dispose(() => sleeper.dispose());
  void phase('idle-sleeper',()=>sleeper.scan()).catch(runtime.logError);
  // One shared timer. P4 archive remains held; daily observations and delivery never resolve threads.
  const sweep = () => protocol.observe(async () => {
    const days = (await shell.prefs()).resolvedArchiveDays ?? DEFAULT_RESOLVED_ARCHIVE_DAYS;
    const done = await sweepResolvedChats(adapter, days, Date.now(),
      async (projectId, id) => brain.isEnabled(projectId) && (await brain.read(projectId, false)).coordinatorThreadId === id,
      async projectId => brain.isEnabled(projectId) ? (await brain.read(projectId, false)).coordinatorThreadId ?? null : null,
      projectId=>protocol.queues.kick(projectId));
    if (done.archived || done.reopened) adapter.publishStateChanged('');
    if (done.failed.length) runtime.logError(new Error(`Resolved-chat sweep failed for ${done.failed.join(', ')}`));
  }).catch(runtime.logError);
  // Daily close pass: rides this hourly timer (no new timer) as its own serial job, so a failure here never stops the archive pass.
  const closePorts=protocol.closeSweep.ports(runtime.logError);
  const closeSweep = new CloseSweep({...closePorts,commit:(id,job)=>protocol.mutate(id,job,'close-sweep-commit','maintenance'),facts:id=>protocol.observe(()=>closePorts.facts(id)),syncQueues:id=>protocol.queues.maintainClosed(id,job=>protocol.mutate(id,job,'queue-close','maintenance'))}, KV_KEYS.closeSweepPrefix, KV_KEYS.closeConfig);
  const daily = () => maintainProjects('daily:',async id=>{await closeSweep.dailyPass(id);});
  adapter.clearResolvedOnUserMessage((projectId,queueExecutor) => {adapter.publishStateChanged(projectId);if(queueExecutor)protocol.queues.kick(projectId);});
  const sweepTimer = setInterval(() => { void sweep(); void daily(); }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  const sweepStart = setTimeout(() => { void sweep(); void daily(); }, 30_000);
  sweepStart.unref?.();
  runtime.dispose(() => { clearInterval(sweepTimer); clearTimeout(sweepStart); });
  const sourcesRuntime = shellRuntime(bb);
  const shell = new ShellService(sourcesRuntime, adapter, brain);
  protocol.archiveRootDays=async()=>(await shell.prefs()).resolvedArchiveDays??DEFAULT_RESOLVED_ARCHIVE_DAYS;
  const sourceFiles = new SourceFiles(sourcesRuntime, id => brain.isEnabled(id));
  const library = new Library({
    isEnabled: id => brain.isEnabled(id),
    brainPath: id => brain.path(id),
    coordinatorId: async id => (await brain.read(id, false)).coordinatorThreadId ?? null,
    threads: async id => (await adapter.threadGraph(id)).filter(t => t.projectId === id).map(t => ({ id: t.id, parentThreadId: t.parentThreadId, title: t.title ?? "Untitled" })),
    threadFilesSupported: () => adapter.threadStorageSupported(),
    storageRoot: id => adapter.threadStorageRoot(id),
  });
  const reads = createProjectReads({ adapter, runtime, brain, protocol, reconcile, labelNotice: labels.notice, recoverCoordinator: (id, coordinatorId) => recovery.forCoordinator(id, coordinatorId), board });
  // Attention: Nudger's engine folded in. It judges a stopped ending and continues it only when the
  // judge says the work simply stopped; see spec/nudge-engine-s1/notes.md.
  const attentionSettings = bb.settings.define({
    attentionEnabled: { type: 'boolean', label: 'Attention / automatic continuation', default: false,
      description: 'Send "please continue" when the judge reads a stopped ending as unfinished work. Off: endings are not judged and nothing is sent.' },
    attentionApiKey: { type: 'string', label: 'Attention / judge API key', secret: true,
      description: 'A System One compatible provider key. Saving a key does not turn continuation on by itself.' },
    attentionEndpoint: { type: 'string', label: 'Attention / judge endpoint', default: DEFAULT_JUDGE_ENDPOINT,
      description: 'POST target that answers with typed decisions. TypeSafe: https://api.typesafe.ai/v1/systemone · OpenRouter: https://openrouter.ai/api/alpha/decisions' },
    attentionModel: { type: 'string', label: 'Attention / judge model', default: JUDGE_MODEL,
      description: 'Model id sent with every request. TypeSafe: jev-1.13.0 · OpenRouter: typesafe/jev-1.13, liquid/d1-ultra' },
  });
  let attentionJudge: ReturnType<typeof createJudge> | null = null;
  const loadAttentionJudge = async () => {
    const config = await attentionSettings.get();
    attentionJudge = config.attentionApiKey
      ? createJudge({ apiKey: config.attentionApiKey, endpoint: config.attentionEndpoint, model: config.attentionModel })
      : null;
  };
  void loadAttentionJudge().catch(runtime.logError);
  const attentionHost = createSdkHost({
    threads: attentionRuntime(bb),
    // The continuation leaves through the adapter's own typed send: a plugin delivery keyed to the
    // ending, never a steering `auto` send, with the admission re-made at dispatch.
    send: continuationSender(bb),
    kv: { get: key => adapter.kvGet(key), set: (key, value) => adapter.kvSet(key, value), delete: key => adapter.kvDelete(key), list: (prefix = '') => adapter.kvList(prefix) },
    settings: { get: async () => { const config = await attentionSettings.get(); return { enabled: config.attentionEnabled, typesafeApiKey: config.attentionApiKey, apiEndpoint: config.attentionEndpoint, model: config.attentionModel }; } },
    ownPluginId: bb.pluginId,
    log: message => bb.log.info(message),
  });
  const attention = createAttentionService({ host: attentionHost, judge: () => attentionJudge }, runtime.logError);
  attentionSettings.onChange((next, previous) => {
    if (next.attentionEnabled !== previous.attentionEnabled) attention.settingsChanged();
    void loadAttentionJudge().catch(runtime.logError);
  });
  // Kept display state: build every enabled project once in the background, after startup work, so the first view is instant.
  reads.prewarm?.(() => brain.enabledIds());
  runtime.dispose(() => reads.close?.());
  const ctx: ServerCtx = { bb, adapter, runtime, brain, protocol, shell, sourceFiles, library, attentionHost, ...reads };
  adapter.registerRpc({ ...taskRpc(ctx), ...projectRpc(ctx), ...profileRpc(ctx) });
  registerCli(ctx);
  bb.events.on('thread.idle', ({ thread }) => { void attention.observeIdle(thread.id); });
  bb.background.service('wprojects-attention-v1', { start: attention.start });
  runtime.dispose(attention.dispose);
  bb.log.info('wprojects-startup factory-ready');
}
