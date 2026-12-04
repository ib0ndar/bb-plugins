import {authorityFence} from './authority-fence';
import { RpcRefusal } from './rpc-refusal';
import type { ResolverKind, ServerAdapter, ThreadInfo, ThreadMetadata } from '../types';
import { CLOSE_KEYS } from '../types';
import type { BrainStore } from './brain';
import { transitionKey } from './coordinator';

/** Close/audit metadata written atomically with an explicit plugin resolution. */
export type CloseExtra = Pick<ThreadMetadata, 'closeReason' | 'closedAt' | 'verifiedCloseId'>;
/** Written on the closing root only, merged over `extra` (close-custody pointer). */
export type RootPatch = Pick<ThreadMetadata, 'closeCustodyId'>;
/** Writes what the root patch points at; called after every refusal point, right before the root mark. */
export type RootWrite = () => Promise<RootPatch>;
export interface ResolutionGuard { beforeWrite(id: string): Promise<void>; written(id: string): void }
/** Stable refusal codes for callers; `message` is the English setResolved RPC text. */
export type ResolutionRefusalCode='task-unavailable'|'reopen-pending'|'helpers-busy';
export class ResolutionRefusal extends Error {constructor(message:string,readonly code?:ResolutionRefusalCode){super(message);}}
export interface TaskGate {
  projectId: string; coordinatorId: string; threadId: string; resolved: boolean;
  pending: boolean; notice?: string; error?: string;
}
/** Writers run after a short authority commit, serialized per target by the
 * caller's resolution lane; `guard` re-checks authority before each mark. No UI metadata writes. */
export class ResolutionService {
  onResolved?: (projectId: string, threadId: string, by: string) => Promise<void>;
  constructor(private adapter: ServerAdapter, private brain: BrainStore, private logError: (error: unknown) => void = () => {}) {}
  /** The sole resolved-write choke point. Reopens do not revoke; the special
   * pending patch must not call markResolved (which clears reopenPending). */
  async mark(id:string,value:boolean|{resolved:true;reopenPending:true},...args:[by?:ResolverKind,extra?:CloseExtra&RootPatch]):Promise<void>{
    const write=()=>{
      if(typeof value!=='boolean')return this.adapter.patchMetadata(id,value);
      return this.adapter.markResolved(id,value,...args);
    };
    if(value===false)return write();
    return authorityFence(this.adapter).revoke('thread',id,write);
  }
  async member(threadId: string, projectId?: string, coordinatorId?: string) {
    const thread = await this.adapter.getThread(threadId);
    if (!thread || projectId && thread.projectId !== projectId) throw new RpcRefusal('not_found', 'Task unavailable');
    if (!this.brain.isEnabled(thread.projectId)) throw new RpcRefusal('forbidden', 'WProjects is off for this project');
    const config = await this.brain.read(thread.projectId, false);
    if (!config.coordinatorThreadId || coordinatorId && config.coordinatorThreadId !== coordinatorId ||
        !await this.adapter.isDescendant(threadId, config.coordinatorThreadId)) throw new RpcRefusal('forbidden', 'Task does not belong to this Project chat');
    if (await this.adapter.kvGet(transitionKey(thread.projectId))) throw new RpcRefusal('conflict', 'Project chat transition pending');
    return { thread, config };
  }
  /** A plain root Chat: no parent, not a Project chat. Null for anything else (managed tasks, coordinators, unknown). */
  async rootChat(threadId: string, known?: ThreadMetadata, projectId?: string): Promise<ThreadInfo | null> {
    const thread = await this.adapter.getThread(threadId);
    if (!thread || thread.parentThreadId != null) return null;
    if (projectId && thread.projectId !== projectId) throw new RpcRefusal('not_found', 'Task unavailable'); // a caller never reaches another project's Chat
    if ((known ?? await this.adapter.getMetadata(threadId)).coordinator) return null;
    if (this.brain.isEnabled(thread.projectId) && (await this.brain.read(thread.projectId, false)).coordinatorThreadId === threadId) return null;
    return thread;
  }
  private async readRoot(thread: ThreadInfo, meta: ThreadMetadata): Promise<TaskGate> {
    const requests = await this.adapter.pendingRequests(thread.id);
    const gate: TaskGate = { projectId: thread.projectId, coordinatorId: '', threadId: thread.id, resolved: meta.resolved === true, pending: requests.length > 0, ...(meta.archiveBlockedReason ? { notice: meta.archiveBlockedReason } : {}) };
    if (gate.resolved && gate.pending && thread.archivedAt == null && !meta.reopenPending) {
      // A pending interaction means the chat is live again: clear the mark.
      try { await this.mark(thread.id, false); this.adapter.publishStateChanged(thread.projectId); return { ...gate, resolved: false }; }
      catch { return { ...gate, error: 'Could not reopen for the pending request. Try again.' }; }
    }
    return gate;
  }
  async read(threadId: string, projectId?: string, coordinatorId?: string): Promise<TaskGate> {
    const root = await this.rootChat(threadId, undefined, projectId);
    if (root) return this.readRoot(root, await this.adapter.getMetadata(threadId));
    const { thread, config } = await this.member(threadId, projectId, coordinatorId);
    const meta = await this.adapter.getMetadata(threadId);
    const requests = await this.adapter.pendingRequests(threadId);
    const pending = requests.some(r => r.kind === 'approval');
    const gate: TaskGate = { projectId: thread.projectId, coordinatorId: config.coordinatorThreadId!, threadId,
      resolved: meta.resolved === true || thread.archivedAt != null, pending, ...(meta.archiveBlockedReason ? { notice: meta.archiveBlockedReason } : meta.reopenRequestId ? { notice: 'reopened by a request' } : {}) };
    const request = requests.find(r => r.kind === 'approval');
    if (gate.resolved && request && thread.archivedAt == null && !meta.reopenPending) {
      try {
        // One metadata transaction is the acknowledgment; no intermediate input-open state.
        await this.adapter.patchMetadata(threadId, { resolved: false, reopenRequestId: request.id, reopenedAt: Date.now() }, ['resolvedAt', 'autoArchivedAt', 'archiveBlockedReason', 'archiveNotifiedReason', ...CLOSE_KEYS]);
        this.adapter.publishStateChanged(thread.projectId);
        return { ...gate, resolved: false, notice: 'reopened by a request' };
      } catch { return { ...gate, error: 'Could not reopen for the pending request. Try again.' }; }
    }
    return gate;
  }
  /** Resolved root-Chat marks (value: resolvedAt, null for a legacy mark). One metadata batch; callers pass root Chat ids only. */
  async chatMarks(threadIds: readonly string[]): Promise<{ resolved: Record<string, number | null> }> {
    const metadata = await this.adapter.metadataBatch(threadIds);
    const resolved: Record<string, number | null> = {};
    for (const id of threadIds) { const meta = metadata[id]; if (meta?.resolved === true && !meta.coordinator && !meta.coordinatorThreadId) resolved[id] = meta.resolvedAt ?? null; }
    return { resolved };
  }
  async batch(threadIds: readonly string[]): Promise<{gates:Record<string,TaskGate>;errors:string[]}> {
    const metadata=await this.adapter.metadataBatch(threadIds);
    const coordinators=new Map<string,ReturnType<ServerAdapter['getThread']>>();
    const projects=new Map<string,Promise<{coordinatorId:string;members:Set<string>}>>();
    const project=async(projectId:string)=>{
      if(!projects.has(projectId))projects.set(projectId,(async()=>{
        if(!this.brain.isEnabled(projectId))throw Error('Project disabled');
        const config=await this.brain.read(projectId,false);
        if(!config.coordinatorThreadId||await this.adapter.kvGet(transitionKey(projectId)))throw Error('Project chat unavailable');
        const graph=await this.adapter.threadGraph(projectId);const members=new Set([config.coordinatorThreadId]);
        let changed=true;while(changed){changed=false;for(const row of graph)if(row.projectId===projectId&&row.parentThreadId&&members.has(row.parentThreadId)&&!members.has(row.id)){members.add(row.id);changed=true;}}
        members.delete(config.coordinatorThreadId);return {coordinatorId:config.coordinatorThreadId,members};
      })());
      return projects.get(projectId)!;
    };
    const gates:Record<string,TaskGate>={};const errors:string[]=[];
    await Promise.all(threadIds.map(async threadId=>{try{
      const meta=metadata[threadId]??{};if(metadata[threadId]===null)throw Error('Resolution metadata unavailable');
      if(!meta.coordinatorThreadId){const root=await this.rootChat(threadId,meta);if(root){gates[threadId]=await this.readRoot(root,meta);if(gates[threadId].error)errors.push(threadId);return;}}
      let owner;
      if(meta.coordinatorThreadId){if(!coordinators.has(meta.coordinatorThreadId))coordinators.set(meta.coordinatorThreadId,this.adapter.getThread(meta.coordinatorThreadId));owner=await coordinators.get(meta.coordinatorThreadId);}
      else owner=await this.adapter.getThread(threadId);
      if(!owner)throw Error('Task unavailable');
      const current=await project(owner.projectId);if(!current.members.has(threadId))throw Error('Foreign task');
      let gate:TaskGate={projectId:owner.projectId,coordinatorId:current.coordinatorId,threadId,resolved:meta.resolved===true,pending:false,...(meta.archiveBlockedReason?{notice:meta.archiveBlockedReason}:meta.reopenRequestId?{notice:'reopened by a request'}:{})};
      if(gate.resolved){const requests=await this.adapter.pendingRequests(threadId);if(requests.some(r=>r.kind==='approval'))gate=await this.read(threadId,owner.projectId,current.coordinatorId);}
      gates[threadId]=gate;if(gate.error)errors.push(threadId);
    }catch{errors.push(threadId);}}));
    return {gates,errors};
  }
  /** Resolves or reopens. Returns a note when a resolved task was kept open (not archived) for a reason the owner should see. */
  async set(threadId: string, resolved: boolean, projectId?: string, coordinatorId?: string, by?: ResolverKind, extra?: CloseExtra, guard?: ResolutionGuard, rootPatch?: RootWrite): Promise<string | undefined> {
    const root = await this.rootChat(threadId, undefined, projectId);
    if (root) return this.setRoot(root, resolved);
    const { thread, config } = await this.member(threadId, projectId, coordinatorId);
    const metadata = await this.adapter.getMetadata(threadId); // unreadable metadata fails closed, including explicit reopen
    if (resolved) return this.resolveTree(thread, metadata, config.coordinatorThreadId ?? undefined, by, extra, guard, rootPatch);
    if (!resolved) {
      if (metadata.resolved === false && thread.archivedAt == null && !metadata.verifiedCloseId) return;
      await guard?.beforeWrite(threadId);
      if (thread.archivedAt != null && !metadata.reopenPending) {
        await this.mark(threadId, { resolved:true, reopenPending:true });
        this.adapter.publishStateChanged(thread.projectId);
      }
      if (thread.archivedAt != null || metadata.reopenPending) await this.adapter.prepareReopen(threadId);
    }
    await this.mark(threadId, resolved, by);
    this.adapter.publishStateChanged(thread.projectId);
    return undefined;
  }
  /** Resolve descendants first; durable resolvedAt drives the shared delayed archive sweep. */
  private async resolveTree(thread: ThreadInfo, metadata: ThreadMetadata, coordinatorId?: string, by?: ResolverKind, extra?: CloseExtra, guard?: ResolutionGuard, root?: RootWrite): Promise<string | undefined> {
    const graph = await this.adapter.threadGraph(thread.projectId);
    const children = new Map<string, string[]>();
    for (const row of graph) {
      if (row.projectId !== thread.projectId || !row.parentThreadId) continue;
      const ids = children.get(row.parentThreadId) ?? [];
      ids.push(row.id); children.set(row.parentThreadId, ids);
    }
    const queue = [thread.id], seen = new Set(queue);
    for (let index = 0; index < queue.length; index++) for (const child of children.get(queue[index]!) ?? []) if (!seen.has(child)) { seen.add(child); queue.push(child); }
    // Revoke first, then read: every member's fence is revoked before its state
    // is read, so a send, spawn or reminder fenced on it from here on is refused
    // before its SDK call. The caller's claim already revoked the root.
    const fence = authorityFence(this.adapter), ends = queue.map(id => fence.begin('thread', id));
    try { return await this.walk(thread, metadata, queue, coordinatorId, by, extra, guard, root); } finally { for (const end of ends) end(); }
  }
  private async walk(thread: ThreadInfo, metadata: ThreadMetadata, queue: readonly string[], coordinatorId?: string, by?: ResolverKind, extra?: CloseExtra, guard?: ResolutionGuard, root?: RootWrite): Promise<string | undefined> {
    const targets: string[] = [];
    for (const id of queue) {
      const current = id === thread.id ? thread : await this.adapter.getThread(id);
      if (!current || current.projectId !== thread.projectId) throw new ResolutionRefusal('Task unavailable. Try again.','task-unavailable');
      const meta = id === thread.id ? metadata : await this.adapter.getMetadata(id);
      if (meta.reopenPending) throw new ResolutionRefusal('Finish reopening the task before resolving.','reopen-pending');
      if (current.archivedAt != null) continue;
      // A resolve that is not a quiet close clears the leftover close keys of helpers a reopen of the root left resolved.
      // The root of a custody close always takes its pointer, even when it is already resolved.
      if (meta.resolved === true) { if (!extra && (meta.closeReason || meta.verifiedCloseId) || root && id === thread.id) targets.push(id); continue; }
      if (['active','starting','stopping','pending'].includes(current.status) ||
          (await this.adapter.pendingRequests(id)).length > 0) throw new ResolutionRefusal('Finish current work or answer the request before resolving.','helpers-busy');
      targets.push(id);
    }
    let changed = false;
    try {
      for (const id of targets.reverse()) { await guard?.beforeWrite(id); const patch = root && id === thread.id ? { ...extra, ...await root() } : extra; await (patch ? this.mark(id, true, by, patch) : this.mark(id, true, by)); changed = true; guard?.written(id); try { await this.onResolved?.(thread.projectId, id, coordinatorId ?? thread.id); } catch (error) { this.logError(error); } }
    } finally {
      if (changed) this.adapter.publishStateChanged(thread.projectId);
    }
    return undefined;
  }
  private async setRoot(thread: ThreadInfo, resolved: boolean): Promise<string | undefined> {
    const metadata = await this.adapter.getMetadata(thread.id); // unreadable metadata fails closed
    if (!resolved) {
      if (metadata.resolved !== true && thread.archivedAt == null && !metadata.verifiedCloseId) return;
      if (thread.archivedAt != null && !metadata.reopenPending) await this.mark(thread.id, { resolved: true, reopenPending: true });
      if (thread.archivedAt != null || metadata.reopenPending) await this.adapter.prepareReopen(thread.id);
    } else return this.resolveTree(thread, metadata);
    await this.mark(thread.id, resolved);
    this.adapter.publishStateChanged(thread.projectId);
    return undefined;
  }
}
