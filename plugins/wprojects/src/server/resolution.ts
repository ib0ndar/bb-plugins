import {gateFamilies} from './gate-families';
import {authorityFence} from './authority-fence';
import { RpcRefusal } from './rpc-refusal';
import type { ResolutionScope, ResolverKind, ServerAdapter, ThreadInfo, ThreadMetadata } from '../types';
import { CLOSE_KEYS } from '../types';
import type { BrainStore } from './brain';
import { transitionKey } from './coordinator';

/** Close/audit metadata written atomically with an explicit plugin resolution. */
export type CloseExtra = Pick<ThreadMetadata, 'closeReason' | 'closedAt' | 'verifiedCloseId'>;
/** Written on the closing root only, merged over `extra` (close-custody pointer). */
export type RootPatch = Pick<ThreadMetadata, 'closeCustodyId'>;
/** Writes what the root patch points at; called after every refusal point, right before the root mark. */
export type RootWrite = () => Promise<RootPatch>;
export interface ResolutionGuard { scope?:ResolutionScope; beforeWrite(id: string): Promise<void>; written(id: string): void }
/** Stable refusal codes for callers; `message` is the English setResolved RPC text. */
export type ResolutionRefusalCode='task-unavailable'|'reopen-pending'|'helpers-busy';
export class ResolutionRefusal extends Error {constructor(message:string,readonly code?:ResolutionRefusalCode){super(message);}}
export interface TaskGate {
  projectId: string; coordinatorId: string; threadId: string; resolved: boolean;
  pending: boolean; notice?: string; error?: string;
}
export class SharedReadError extends Error {
  constructor(source:string,cause:unknown){
    super(source+' failed: '+(cause instanceof Error?cause.message:String(cause)),{cause});
    this.name='SharedReadError';
  }
}
type ProjectRead=<T>(source:string,read:()=>Promise<T>)=>Promise<T>;
const directRead:ProjectRead=(_source,read)=>read();
const sharedRead:ProjectRead=async(source,read)=>{
  try{return await read();}catch(cause){throw new SharedReadError(source,cause);}
};

/** Writers run after a short authority commit, serialized per target by the
 * caller's resolution lane; `guard` re-checks authority before each mark. No UI metadata writes. */
export class ResolutionService {
  onResolved?: (projectId: string, threadId: string, by: string) => Promise<void>;
  constructor(private adapter: ServerAdapter, private brain: BrainStore, private logError: (error: unknown) => void = () => {}) {}
  /** The sole resolved-write choke point. Reopens do not revoke; the special
   * pending patch must not call markResolved (which clears reopenPending). */
  async mark(id:string,value:boolean|{resolved:true;reopenPending:true},...args:[by?:ResolverKind,extra?:CloseExtra&RootPatch,scope?:ResolutionScope]):Promise<void>{
    const write=()=>{
      if(typeof value!=='boolean')return args[2]?this.adapter.patchMetadata(id,value,undefined,args[2]):this.adapter.patchMetadata(id,value);
      return this.adapter.markResolved(id,value,...args);
    };
    if(value===false)return write();
    return authorityFence(this.adapter).revoke('thread',id,write);
  }
  private scopedMark(guard:ResolutionGuard|undefined,id:string,value:boolean|{resolved:true;reopenPending:true},...args:[by?:ResolverKind,extra?:CloseExtra&RootPatch]) {
    return guard?.scope ? this.mark(id,value,args[0],args[1],guard.scope) : this.mark(id,value,...args);
  }
  async member(threadId: string, projectId?: string, coordinatorId?: string, projectRead=directRead) {
    const thread = await this.adapter.getThread(threadId);
    if (!thread || projectId && thread.projectId !== projectId) throw new RpcRefusal('not_found', 'Task unavailable');
    if (!this.brain.isEnabled(thread.projectId)) throw new RpcRefusal('forbidden', 'WProjects is off for this project');
    const config = await projectRead('brain.read',()=>this.brain.read(thread.projectId, false));
    if (!config.coordinatorThreadId || coordinatorId && config.coordinatorThreadId !== coordinatorId ||
        !await this.adapter.isDescendant(threadId, config.coordinatorThreadId)) throw new RpcRefusal('forbidden', 'Task does not belong to this Project chat');
    if (await projectRead('transitionKey',()=>this.adapter.kvGet(transitionKey(thread.projectId)))) throw new RpcRefusal('conflict', 'Project chat transition pending');
    return { thread, config };
  }
  /** A plain root Chat: no parent, not a Project chat. Null for anything else (managed tasks, coordinators, unknown). */
  async rootChat(threadId: string, known?: ThreadMetadata, projectId?: string, projectRead=directRead): Promise<ThreadInfo | null> {
    const thread = await this.adapter.getThread(threadId);
    if (!thread || thread.parentThreadId != null) return null;
    if (projectId && thread.projectId !== projectId) throw new RpcRefusal('not_found', 'Task unavailable'); // a caller never reaches another project's Chat
    if ((known ?? await this.adapter.getMetadata(threadId)).coordinator) return null;
    if (this.brain.isEnabled(thread.projectId) && (await projectRead('brain.read',()=>this.brain.read(thread.projectId, false))).coordinatorThreadId === threadId) return null;
    return thread;
  }
  private async readRoot(thread: ThreadInfo, meta: ThreadMetadata): Promise<TaskGate> {
    const requests = await this.adapter.pendingRequests(thread.id);
    const gate: TaskGate = { projectId: thread.projectId, coordinatorId: '', threadId: thread.id, resolved: meta.resolved === true, pending: requests.length > 0, ...(meta.archiveBlockedReason ? { notice: meta.archiveBlockedReason } : {}) };
    if (gate.resolved && gate.pending && thread.archivedAt == null && !meta.reopenPending) {
      // A pending interaction means the chat is live again: clear the mark.
      try { await this.mark(thread.id, false,undefined,undefined,{rootId:thread.id,projectId:thread.projectId}); this.adapter.publishStateChanged(thread.projectId); return { ...gate, resolved: false }; }
      catch { return { ...gate, error: 'Could not reopen for the pending request. Try again.' }; }
    }
    return gate;
  }
  async read(threadId: string, projectId?: string, coordinatorId?: string, projectRead=directRead): Promise<TaskGate> {
    const root = await this.rootChat(threadId, undefined, projectId,projectRead);
    if (root) return this.readRoot(root, await this.adapter.getMetadata(threadId));
    const { thread, config } = await this.member(threadId, projectId, coordinatorId,projectRead);
    const meta = await this.adapter.getMetadata(threadId);
    const requests = await this.adapter.pendingRequests(threadId);
    const pending = requests.some(r => r.kind === 'approval');
    const gate: TaskGate = { projectId: thread.projectId, coordinatorId: config.coordinatorThreadId!, threadId,
      resolved: meta.resolved === true || thread.archivedAt != null, pending, ...(meta.archiveBlockedReason ? { notice: meta.archiveBlockedReason } : meta.reopenRequestId ? { notice: 'reopened by a request' } : {}) };
    const request = requests.find(r => r.kind === 'approval');
    if (gate.resolved && request && thread.archivedAt == null && !meta.reopenPending) {
      try {
        // One metadata transaction is the acknowledgment; no intermediate input-open state.
        await this.adapter.patchMetadata(threadId, { resolved: false, reopenRequestId: request.id, reopenedAt: Date.now() }, ['resolvedAt', 'autoArchivedAt', 'archiveBlockedReason', 'archiveNotifiedReason', ...CLOSE_KEYS],{rootId:threadId,projectId:thread.projectId});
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
  async batch(threadIds: readonly string[]){
    const metadata=await sharedRead('metadataBatch',()=>this.adapter.metadataBatch(threadIds));
    // Location only (id, project, parent, archive): the plugin's thread index, not three host reads per thread.
    const locate=(id:string)=>(this.adapter.threadRow?this.adapter.threadRow(id):this.adapter.getThread(id)) as ReturnType<ServerAdapter['getThread']>;
    const coordinators=new Map<string,ReturnType<ServerAdapter['getThread']>>();
    const readProject=async(projectId:string)=>{
      const enabled=this.brain.isEnabled(projectId);
      const coordinator=enabled?(await sharedRead('brain.read',()=>this.brain.read(projectId,false))).coordinatorThreadId:null;
      const graph=await sharedRead('threadGraph',()=>this.adapter.threadGraph(projectId));
      return {coordinator,...gateFamilies(projectId,coordinator??null,graph)};
    };
    const projects=new Map<string,ReturnType<typeof readProject>>();
    const projectFacts=(projectId:string)=>{
      if(!projects.has(projectId))projects.set(projectId,readProject(projectId));
      return projects.get(projectId)!;
    };
    const transitions=new Map<string,Promise<unknown>>();
    const gates:Record<string,TaskGate>={};
    const errors:string[]=[];
    const reads=await Promise.allSettled(threadIds.map(async threadId=>{
      const meta=metadata[threadId]??{};
      let located=false;
      try{
        if(metadata[threadId]===null)throw Error('Resolution metadata unavailable');
        let owner;
        if(meta.coordinatorThreadId){
          const id=meta.coordinatorThreadId;
          if(!coordinators.has(id))coordinators.set(id,locate(id));
          owner=await coordinators.get(id);
        }else owner=await locate(threadId);
        if(!owner)throw Error('Task unavailable');
        const {projectId}=owner;
        located=true;
        const project=await projectFacts(projectId);
        let gate:TaskGate;
        if(!meta.coordinatorThreadId && owner.parentThreadId==null && !meta.coordinator && project.coordinator!==threadId){
          gate=await this.readRoot(owner,meta);
        }else{
          const coordinatorId=project.coordinator;
          if(!coordinatorId)throw Error('Project chat unavailable');
          if(!transitions.has(projectId))transitions.set(projectId,sharedRead('transitionKey',()=>this.adapter.kvGet(transitionKey(projectId))));
          if(await transitions.get(projectId))throw Error('Project chat unavailable');
          if(!project.managed.has(threadId))throw Error('Foreign task');
          gate={projectId,coordinatorId,threadId,resolved:meta.resolved===true,pending:false,...(meta.archiveBlockedReason?{notice:meta.archiveBlockedReason}:meta.reopenRequestId?{notice:'reopened by a request'}:{})};
          if(gate.resolved && (await this.adapter.pendingRequests(threadId)).some(r=>r.kind==='approval')){
            gate=await this.read(threadId,projectId,coordinatorId,sharedRead);
          }
        }
        gates[threadId]=gate;
        if(gate.error)errors.push(threadId);
      }catch(error){
        if(error instanceof SharedReadError)throw error;
        errors.push(threadId);
        // A former coordinator or unreadable metadata can refuse the row before
        // its project was located. Its own identity can still locate its family.
        if(!located && (meta.coordinatorThreadId || metadata[threadId]===null)){
          const thread=await locate(threadId).catch(()=>null);
          if(thread)await projectFacts(thread.projectId);
        }
      }
    }));
    for(const read of reads)if(read.status==='rejected')throw read.reason;
    const requested=new Set(threadIds);
    const families:Record<string,string[]>={};
    for(const project of projects.values()){
      for(const [root,members] of (await project).families){
        if(members.some(id=>requested.has(id)))families[root]=members;
      }
    }
    return {gates,errors,families};
  }
  /** Resolves or reopens. Returns a note when a resolved task was kept open (not archived) for a reason the owner should see. */
  async set(threadId: string, resolved: boolean, projectId?: string, coordinatorId?: string, by?: ResolverKind, extra?: CloseExtra, guard?: ResolutionGuard, rootPatch?: RootWrite): Promise<string | undefined> {
    const root = await this.rootChat(threadId, undefined, projectId);
    if (root) {
      const metadata = await this.adapter.getMetadata(threadId);
      if (resolved) return this.resolveTree(root, metadata, undefined, undefined, undefined, guard);
      if (metadata.resolved !== true && root.archivedAt == null && !metadata.verifiedCloseId) return;
      return this.reopen(root, metadata, guard);
    }
    const { thread, config } = await this.member(threadId, projectId, coordinatorId);
    const metadata = await this.adapter.getMetadata(threadId); // unreadable metadata fails closed, including explicit reopen
    if (resolved) return this.resolveTree(thread, metadata, config.coordinatorThreadId ?? undefined, by, extra, guard, rootPatch);
    return this.reopen(thread, metadata, guard, by);
  }
  private async reopen(thread:ThreadInfo, metadata:ThreadMetadata, guard?:ResolutionGuard, ...by:[by?:ResolverKind]):Promise<undefined> {
    if (metadata.resolved === false && thread.archivedAt == null && !metadata.verifiedCloseId) return;
    if (thread.archivedAt != null && !metadata.reopenPending) {
      await guard?.beforeWrite(thread.id);
      await this.scopedMark(guard,thread.id, {resolved:true,reopenPending:true});
      this.adapter.publishStateChanged(thread.projectId);
    }
    if (thread.archivedAt != null || metadata.reopenPending) {
      await guard?.beforeWrite(thread.id);
      if(guard?.scope)await this.adapter.prepareReopen(thread.id,guard.scope);
      else await this.adapter.prepareReopen(thread.id);
    }
    await guard?.beforeWrite(thread.id);
    await this.scopedMark(guard,thread.id,false,...by);
    this.adapter.publishStateChanged(thread.projectId);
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
      for (const id of targets.reverse()) { await guard?.beforeWrite(id); const patch = root && id === thread.id ? { ...extra, ...await root() } : extra; await (patch ? this.scopedMark(guard,id, true, by, patch) : this.scopedMark(guard,id, true, by)); changed = true; guard?.written(id); try { await this.onResolved?.(thread.projectId, id, coordinatorId ?? thread.id); } catch (error) { this.logError(error); } }
    } finally {
      if (changed) this.adapter.publishStateChanged(thread.projectId);
    }
    return undefined;
  }
}
