import {authorityFence} from './authority-fence';
import { randomUUID } from "node:crypto";
import type { ModelChoice, ProjectConfig, ServerAdapter, ThreadInfo } from "../types";
import type { BrainStore } from "./brain";
import { coordinatorPrompt, restartPrompt } from "./protocol";
import { validateExecution } from "./execution";

export function effectiveCoordinatorChoice(config: ProjectConfig, native: ThreadInfo | null, override: Partial<ModelChoice> = {}): ProjectConfig["coordinator"] {
  if (!native) return { ...config.coordinator, ...override };
  const providerId = override.providerId ?? native.providerId;
  const model = override.model ?? native.model;
  // An undiscovered model may have no recorded level yet; the configured effort is the level that was sent (D3).
  const effort = override.effort ?? native.effort ?? (providerId === config.coordinator.providerId && model === config.coordinator.model ? config.coordinator.effort : undefined);
  const permissionMode = override.permissionMode ?? native.permissionMode;
  if (!model || !effort || !permissionMode) throw new Error("Project chat execution options unavailable; provide explicit model, effort and permission mode");
  const serviceTier = override.serviceTier ?? (providerId === native.providerId ? native.serviceTier : undefined);
  return { providerId, model, effort, permissionMode,
    ...(serviceTier ? { serviceTier } : {}), ...(config.coordinator.language ? { language: config.coordinator.language } : {}) };
}

export const transitionKey = (project: string) => `coordinator-transition:${project}`;
/** Caller holds the protocol mutation queue. */
export async function reconcileCoordinatorLabel(adapter: ServerAdapter, brain: BrainStore, projectId: string): Promise<void> {
  if (await adapter.kvGet(transitionKey(projectId))) return;
  const id = (await brain.read(projectId, false)).coordinatorThreadId;
  if (!id) return;
  const thread = await adapter.getThread(id);
  if (!thread || thread.projectId !== projectId) return;
  const current = async () => !await adapter.kvGet(transitionKey(projectId)) && (await brain.read(projectId, false)).coordinatorThreadId === id;
  const name = await adapter.projectName(projectId);
  if (!await current()) return;
  if (thread.title !== name) await adapter.renameThread(id, name);
  if (!await current()) return;
  if ((await adapter.getMetadata(id)).coordinator !== true) {
    if (!await current()) return;
    await adapter.patchMetadata(id, { coordinator: true });
  }
  const graph = await adapter.threadGraph(projectId);
  const rows = graph.filter(row => row.projectId === projectId && row.parentThreadId === null && row.id !== id);
  let invalid = false;
  for (let offset = 0; offset < rows.length; offset += 100) {
    const chunk = rows.slice(offset, offset + 100);
    const batch = await adapter.metadataBatch(chunk.map(row => row.id));
    for (const row of chunk) {
      const metadata = batch[row.id];
      if (metadata === null) { invalid = true; continue; }
      if (metadata?.coordinator === true) {
        if (!await current()) return;
        await adapter.patchMetadata(row.id, {}, ['coordinator']);
      }
    }
  }
  if (invalid) throw new Error("Coordinator label metadata unavailable");
}
/** Background discovery is outside P. Each edit is prepare (fence snapshot,
 * then host reads) → a short P commit (brain and KV only) → the host write,
 * unkeyed, after comparing the fence (transition, reparent, archive). */
export async function maintainCoordinatorLabel(adapter: ServerAdapter, brain: BrainStore, projectId: string, commit: <T>(job: () => Promise<T>) => Promise<T|undefined>): Promise<void> {
  const id = (await brain.read(projectId, false)).coordinatorThreadId;
  if (!id || !brain.isEnabled(projectId)) return;
  const current = async () => brain.isEnabled(projectId) && !await adapter.kvGet(transitionKey(projectId)) && (await brain.read(projectId, false)).coordinatorThreadId === id;
  const edit = async (thread: string, prepare: () => Promise<boolean>, write: () => Promise<unknown>) => {
    const fence = authorityFence(adapter).capture(projectId, [id, thread]);
    if (!await prepare()) return;
    if (await commit(current) === true && fence()) await write();
  };
  const name = await adapter.projectName(projectId);
  await edit(id, async () => { const thread = await adapter.getThread(id); return thread?.projectId === projectId && thread.title !== name; }, () => adapter.renameThread(id, name));
  await edit(id, async () => (await adapter.getThread(id))?.projectId === projectId && (await adapter.getMetadata(id)).coordinator !== true, () => adapter.patchMetadata(id, {coordinator:true}));
  const graph = await adapter.threadGraph(projectId);
  const roots = graph.filter(row => row.projectId === projectId && row.parentThreadId === null && row.id !== id);
  let invalid = false;
  for (let offset = 0; offset < roots.length; offset += 100) {
    const rows = roots.slice(offset, offset + 100), batch = await adapter.metadataBatch(rows.map(row => row.id));
    for (const row of rows) {
      if (batch[row.id] === null) { invalid = true; continue; }
      if (batch[row.id]?.coordinator !== true) continue;
      await edit(row.id, async () => { const thread = await adapter.getThread(row.id); return thread?.projectId === projectId && thread.parentThreadId === null && (await adapter.getMetadata(row.id)).coordinator === true; },
        () => adapter.patchMetadata(row.id, {}, ['coordinator']));
    }
  }
  if (invalid) throw new Error('Coordinator label metadata unavailable');
}
/** Shared commit boundary for both recovery UI and the cancel operation. */
export function canCancelCoordinatorTransition(receipt:unknown,currentId:string|null):boolean {
  return typeof receipt === "object" && receipt !== null && "oldId" in receipt && receipt.oldId === currentId;
}
export interface CoordinatorRequest extends Partial<ModelChoice> { new?: boolean; replace?: boolean; yes?: boolean; recover?: boolean; cancel?: boolean; threadId?: string }
interface Receipt {
  attempt: string; oldId: string | null; choice: ProjectConfig["coordinator"];
  candidateId?: string; adoptedId?: string; creating?: boolean; cancelling?: boolean;
  children: { id: string; parent: string | null; managed: boolean }[];
}
/** Called under project write ownership. Receipt gates every other project mutation/report. */
export class CoordinatorService {
  constructor(private adapter: ServerAdapter, private brain: BrainStore) {}
  private transitionWrite(projectId:string,value:Receipt|null){
    const key=transitionKey(projectId);
    return authorityFence(this.adapter).revoke('transition',projectId,()=>this.adapter.kvSet(key,value));
  }
  private reparent(projectId:string,id:string,parent:string|null){
    const fence=authorityFence(this.adapter);
    return fence.revoke('transition',projectId,()=>fence.revoke('thread',id,()=>this.adapter.reparentThread(id,parent)));
  }
  async run(projectId: string, request: CoordinatorRequest): Promise<{ threadId: string | null; existing?: boolean; cancelled?: boolean; notice?: string }> {
    const result=await this.runUnlocked(projectId,request);
    this.brain.onCoordinatorTransitionFinished(projectId);
    return result;
  }
  private async runUnlocked(projectId: string, request: CoordinatorRequest): Promise<{ threadId: string | null; existing?: boolean; cancelled?: boolean; notice?: string }> {
    const config = await this.brain.read(projectId);
    const key = transitionKey(projectId);
    let receipt = await this.adapter.kvGet<Receipt | null>(key);
    if (request.cancel && !request.recover) throw new Error("--cancel requires --recover");
    if (receipt && !request.recover) throw new Error(this.recovery(projectId));
    if (!receipt && request.recover) {
      if (!config.coordinatorThreadId) throw new Error("No Project chat transition to recover");
      const meta = await this.adapter.getMetadata(config.coordinatorThreadId);
      if (meta.coordinatorAttemptId) await this.adapter.releaseCoordinator(config.coordinatorThreadId, restartPrompt(config));
      try { await reconcileCoordinatorLabel(this.adapter, this.brain, projectId); } catch { /* State read retries and reports the failure. */ }
      return { threadId: config.coordinatorThreadId, existing: true };
    }
    if (!receipt) {
      const old = config.coordinatorThreadId ? await this.adapter.getThread(config.coordinatorThreadId) : null; // Errors never mean absent.
      if (config.coordinatorThreadId && !request.replace) {
        if (request.new || request.threadId || request.providerId || request.model || request.effort || request.permissionMode || request.serviceTier)
          throw new Error("Project chat already assigned. Use --replace --provider <id> --model <id> --yes");
        if (!old) throw new Error("Project chat not found. Use explicit --replace --provider <id> --model <id> --yes");
        return { threadId: old.id, existing: true };
      }
      if (request.replace && (!request.yes || !request.providerId || !request.model)) throw new Error("Replacement requires --provider <id> --model <id> --yes");
      if (request.replace && request.threadId) throw new Error("Replacement creates a new Project chat; --thread is only for initial adoption");
      const adopted = request.threadId ? await this.adapter.getThread(request.threadId) : null;
      if (request.threadId && (!adopted || adopted.projectId !== projectId)) throw new Error("Initial Project chat must be an existing Chat in this project");
      const override = Object.fromEntries(Object.entries(request).filter(([k]) => ["providerId", "model", "effort", "permissionMode", "serviceTier"].includes(k))) as Partial<ModelChoice>;
      const choice = config.coordinatorThreadId && !old
        ? { providerId: request.providerId!, model: request.model!, effort: request.effort ?? "low",
            ...(request.permissionMode ?? config.coordinator.permissionMode ? { permissionMode: request.permissionMode ?? config.coordinator.permissionMode } : {}),
            ...(request.serviceTier ? { serviceTier: request.serviceTier } : {}), ...(config.coordinator.language ? { language: config.coordinator.language } : {}) }
        : effectiveCoordinatorChoice(config, adopted ?? old, override);
      if (!adopted && !old && request.providerId && request.providerId !== config.coordinator.providerId && request.serviceTier === undefined) delete choice.serviceTier;
      if (!request.threadId) {
        // A mode carried over from another provider is not the owner's choice, and an agent-enforced provider needs one (D2).
        const catalog = await this.adapter.providerCatalog(projectId);
        const carried = !request.permissionMode && choice.providerId !== (old?.providerId ?? config.coordinator.providerId)
          && catalog.find(p => p.id === choice.providerId)?.permissionEnforcement === "agent-enforced";
        validateExecution(carried ? { ...choice, permissionMode: undefined } : choice, catalog);
      }
      const children = config.coordinatorThreadId ? await this.adapter.listChildren(config.coordinatorThreadId, projectId) : [];
      receipt = { attempt: randomUUID(), oldId: config.coordinatorThreadId, choice, adoptedId: request.threadId,
        children: await Promise.all(children.map(async t => ({ id: t.id, parent: t.parentThreadId, managed: (await this.adapter.getMetadata(t.id)).projectChild === true }))) };
      await this.transitionWrite(projectId, receipt);
    }
    try {
      if (request.cancel || receipt.cancelling) {
        if (!canCancelCoordinatorTransition(receipt,config.coordinatorThreadId)) throw new Error("Transition already committed; finish recovery instead of cancellation");
        receipt.cancelling = true;
        await this.transitionWrite(projectId, receipt);
        // Positive readback is required before cancellation; transport failure keeps the gate.
        const candidateId = receipt.candidateId ?? (receipt.adoptedId || await this.adapter.findCoordinatorAttempt(projectId, receipt.attempt));
        for (const child of receipt.children) {
          await this.reparent(projectId, child.id, child.parent);
          if (child.managed && receipt.oldId) await this.adapter.patchMetadata(child.id, { coordinatorThreadId: receipt.oldId });
        }
        if (candidateId) {
          await this.adapter.patchMetadata(candidateId, { coordinator: false });
          if (!receipt.adoptedId) await this.adapter.stopThread(candidateId);
        }
        await this.transitionWrite(projectId, null);
        try { await reconcileCoordinatorLabel(this.adapter, this.brain, projectId); } catch { /* State read retries and reports the failure. */ }
        this.adapter.publishStateChanged(projectId);
        return { threadId: receipt.oldId, cancelled: true, notice: !candidateId && receipt.creating ? `Check native threads for late creation attempt ${receipt.attempt}. It has no coordinator authority.` : "Send a message to resume the previous Project chat if needed." };
      }
      if (!receipt.candidateId) {
        if (receipt.adoptedId) receipt.candidateId = receipt.adoptedId;
        else {
          // Lookup first on every recovery, including failed persistence of a successful spawn.
          const found = await this.adapter.findCoordinatorAttempt(projectId, receipt.attempt);
          if (found) receipt.candidateId = found;
          else {
            // A lost response with no positive readback cannot authorize another creation.
            if (receipt.creating) throw new Error(`Creation outcome unknown; inspect native threads for attempt ${receipt.attempt} or cancel`);
            receipt.creating = true;
            await this.transitionWrite(projectId, receipt);
            try { receipt.candidateId = await this.adapter.createCoordinator({ ...config, coordinator: receipt.choice }, restartPrompt({ ...config, coordinator: receipt.choice }, coordinatorPrompt), receipt.attempt); }
            catch (error) {
              const recovered = await this.adapter.findCoordinatorAttempt(projectId, receipt.attempt);
              if (!recovered) throw new Error(`Creation outcome unknown${error instanceof Error ? `: ${error.message}` : ""}`);
              receipt.candidateId = recovered;
            }
          }
        }
        await this.transitionWrite(projectId, receipt);
      }
      const candidate = await this.adapter.getThread(receipt.candidateId);
      if (!candidate || candidate.projectId !== projectId) throw new Error("Candidate missing or outside this project");
      if (receipt.choice.serviceTier !== undefined && candidate.serviceTier !== receipt.choice.serviceTier) throw new Error(`Project chat service tier readback mismatch: requested ${JSON.stringify(receipt.choice.serviceTier)}, actual ${JSON.stringify(candidate.serviceTier ?? null)}; cancel or repair this transition`);
      if (config.coordinatorThreadId !== candidate.id) {
        if (receipt.oldId && config.coordinatorThreadId !== receipt.candidateId && await this.adapter.getThread(receipt.oldId)) await this.adapter.stopThread(receipt.oldId);
        for (const child of receipt.children) {
          if (child.parent === receipt.oldId || !receipt.children.some(t => t.id === child.parent)) await this.reparent(projectId, child.id, candidate.id);
          if (child.managed) await this.adapter.patchMetadata(child.id, { coordinatorThreadId: candidate.id });
        }
        await this.adapter.patchMetadata(candidate.id, { coordinator: true });
        await authorityFence(this.adapter).revoke('transition',projectId,()=>this.brain.save({ ...config, coordinator: receipt!.choice, coordinatorThreadId: candidate.id }));
      }
      if (receipt.oldId && receipt.oldId !== candidate.id && await this.adapter.getThread(receipt.oldId)) await this.adapter.patchMetadata(receipt.oldId, { coordinator: false });
      // First dispatch stays in bb's queue until authority is committed and the gate clears.
      await this.transitionWrite(projectId, null);
      try {
        if (!receipt.adoptedId) await this.adapter.releaseCoordinator(candidate.id, restartPrompt({ ...config, coordinator: receipt.choice }));
      } catch (error) { await this.transitionWrite(projectId, receipt); throw error; }
      try { await reconcileCoordinatorLabel(this.adapter, this.brain, projectId); } catch { /* State read retries and reports the failure. */ }
      this.adapter.publishStateChanged(projectId);
      return { threadId: candidate.id };
    } catch (cause) { throw new Error(`${this.recovery(projectId)}. ${cause instanceof Error ? cause.message : "Transition failed"}`, { cause }); }
  }
  private recovery(project: string) { return `Project chat replacement pending. Run: bb wprojects coordinator ${project} --recover (or --recover --cancel before commit)`; }
}

export function parseCoordinatorFlags(flags: string[]): CoordinatorRequest {
  const result: CoordinatorRequest = {};
  const names = { "--provider": "providerId", "--model": "model", "--effort": "effort", "--permission-mode": "permissionMode", "--service-tier": "serviceTier", "--thread": "threadId" } as const;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!;
    if (["--new", "--replace", "--yes", "--recover", "--cancel"].includes(flag)) Object.assign(result, { [flag.slice(2)]: true });
    else if (flag in names && flags[i + 1] && !flags[i + 1]!.startsWith("--")) Object.assign(result, { [names[flag as keyof typeof names]]: flags[++i] });
    else throw new Error("Usage: coordinator <projectId> [--new|--replace --yes|--recover [--cancel]] [--provider <id> --model <id> --effort <id> --permission-mode <mode> --service-tier <id>]");
  }
  if (result.recover && flags.some(f => !["--recover", "--cancel"].includes(f)) || result.new && result.replace) throw new Error("Conflicting Project chat flags");
  return result;
}
