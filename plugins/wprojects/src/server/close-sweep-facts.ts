import {authorityFence} from './authority-fence';
import {toolSignal,toolStage} from './tool-deadline';
import {orderedReads,type VerificationReadContext} from './verified-close';
// close-and-sweep host: reads SweepFacts from the persisted read model (2c waiting projection, 2a outcomes and delivery, 3a queues)
// Read-only observations; every fact comes from the module that owns it.
import {finishedOutcome} from './work-outcome-view';
import {activeVerifiedClose,auditKey,type WorkBinding} from './verified-close-proof';
import { RUNNING_CHILD_STATUSES, type ProjectConfig, type ServerAdapter, type ThreadMetadata } from '../types';
import type { BrainStore } from './brain';
import { transitionKey } from './coordinator';
import { subtreeQuietAt, type ModelNode } from './direction-model';
import type { DirectionQueueService } from './direction-queue';
import type { Router } from './router';
import type { CloseSweepPorts, ClosedRow, SweepFacts, SweepRow, TaskSnapshot } from './close-sweep';

const PARKED = ['needsYou', 'failed', 'working', 'waiting', 'ready', 'quiet', 'resolved'] as const;

export interface CloseSweepHostDeps {
  adapter: ServerAdapter; brain: BrainStore; router: Router; queues: DirectionQueueService;
  binding?: (projectId:string, coordinatorId:string, id:string,shared?:VerificationReadContext)=>Promise<WorkBinding>;
  bindingContext?: (projectId:string)=>Promise<VerificationReadContext>;
  now: () => number; logError: (error: unknown) => void;
}

export class CloseSweepHost {
  constructor(private d: CloseSweepHostDeps) {}

  async projects(): Promise<string[]> {
    const out: string[] = [];
    for (const id of this.d.brain.enabledIds()) {
      if (!this.d.brain.cachedConfig(id)?.coordinatorThreadId) continue;
      if (await this.d.adapter.kvGet(transitionKey(id))) continue;
      out.push(id);
    }
    return out;
  }

  /** One fresh read of the project; the daily pass and `wprojects_sweep` both call it. */
  async facts(projectId: string, config?: ProjectConfig, bindings = false): Promise<SweepFacts> {
    config ??= await this.d.brain.read(projectId, false);
    const {adapter}=this.d, coordinatorId=config.coordinatorThreadId;
    const read = () => this.factsPass(projectId, config, bindings);
    if(adapter.rowPass && coordinatorId && adapter.workOutcomes){
      const children=await (adapter.listChildFacts??adapter.listChildren).call(adapter,coordinatorId,projectId);
      return adapter.rowPass(projectId,[coordinatorId,...children.map(t=>t.id)],read);
    }
    return this.d.adapter.listingPass ? this.d.adapter.listingPass(read) : read();
  }

  private async factsPass(projectId: string, config: ProjectConfig | undefined, bindings: boolean): Promise<SweepFacts> {
    const { adapter, router } = this.d;
    config ??= await this.d.brain.read(projectId, false);
    const coordinatorId = config.coordinatorThreadId;
    if (!coordinatorId || !adapter.workOutcomes) return { tasks: [], closed: [], failed: [], endedWithoutReport: [], openQuestions: [], omitted: ['archiveBlocked', 'outcomes'] };
    const children = await toolStage('sweep.children',()=>(adapter.listChildFacts ?? adapter.listChildren).call(adapter, coordinatorId, projectId));
    const meta = await toolStage('sweep.metadata',()=>this.metadata(children.map(c => c.id)));
    const { model, nodes, turnOutcomes, projection } = await toolStage('sweep.readState',()=>router.readState(config!, children,async id=>meta.get(id)??adapter.getMetadata(id),undefined,{helperProgress:false,display:true}));
    const kids = new Map<string, ModelNode[]>();
    for (const n of nodes) if (n.parentId) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n]);
    const subtree = (id: string) => { const out: ModelNode[] = [], queue = [id], seen = new Set([id]); while (queue.length) for (const c of kids.get(queue.shift()!) ?? []) if (!seen.has(c.id)) { seen.add(c.id); out.push(c); queue.push(c.id); } return out; };
    const startingClaims = await toolStage('sweep.startingClaims',()=>this.startingClaims(projectId));
    const rowState = (id: string) => { for (const key of PARKED) { const row = model[key].find(r => r.id === id); if (row) return row.state; } return undefined; };
    const tasks: TaskSnapshot[] = [], failed: SweepRow[] = [], endedWithoutReport: SweepRow[] = [], openQuestions: SweepRow[] = [], closed: ClosedRow[] = [];
    // Tasks, not helpers: a task closed with two helpers is one row (the helpers are its detail).
    for (const child of children) {
      const m = meta.get(child.id);
      if (child.parentThreadId !== coordinatorId || !m?.closeReason || !m.resolved) continue;
      const operation = await activeVerifiedClose(key=>adapter.kvGet(key),projectId,child.id,m);
      closed.push({id:child.id,title:child.title??child.id,closedAt:m.closedAt??m.resolvedAt??0,kind:operation?'verified':'quiet',...(operation?{auditRef:auditKey(projectId,operation)}:{})});
    }
    for (const root of nodes.filter(n => n.parentId === coordinatorId)) {
      const m = meta.get(root.id) ?? {}, helpers = subtree(root.id), all = [root, ...helpers], live = all.filter(n => !n.archived && !n.resolved);
      const outcome = turnOutcomes[root.id], terminal = finishedOutcome(root.id, outcome), state = rowState(root.id) ?? (root.resolved ? 'resolved' : 'working');
      const at = subtreeQuietAt(root, helpers);
      const task: TaskSnapshot = {
        id: root.id, title: root.title, direction: model.roles[root.id]?.role === 'direction', resolved: root.resolved, archived: root.archived, state,
        pending: live.some(n => n.pending), unansweredQuestion: outcome?.outcome?.kind === 'question',
        queued: live.find(n => n.queued !== 'none')?.queued ?? 'none',
        backgroundWork: live.some(n => n.backgroundWork), helperRunning: helpers.some(n => !n.archived && !n.resolved && RUNNING_CHILD_STATUSES.includes(n.status)),
        retrying: live.some(n => n.route?.retrying === true), pinned: false,
        executorStarting: !!m.directionQueue && startingClaims.has(m.directionQueue.claimId),
        undelivered: projection.view(root.id).queued || projection.view(root.id).deliveryFailed,
        pendingVerification: !!terminal, ...(terminal ? { verificationSince: terminal.createdAt } : {}),
        lastActivityAt: at, ...(m.reopenedAt !== undefined ? { reopenedAt: m.reopenedAt } : {}),
      };
      tasks.push(task);
      if (root.resolved || root.archived || !task.direction) continue;
      const row = (when?: number): SweepRow => ({ id: root.id, title: root.title, at: when ?? at });
      if (state === 'failed' || outcome?.outcome?.kind === 'failure' && !outcome.running) failed.push(row(outcome?.outcome?.kind === 'failure' ? outcome.outcome.createdAt : undefined));
      if (outcome?.state === 'ended-without-report') endedWithoutReport.push(row());
      if (task.unansweredQuestion) openQuestions.push(row(outcome!.outcome!.createdAt));
    }
    const candidates=tasks.filter(t=>t.direction&&!t.resolved&&!t.archived&&t.pendingVerification&&turnOutcomes[t.id]?.outcome?.kind==='result');
    let bindingCoverage: 'complete' | 'partial' | 'omitted' = 'omitted';
    if(bindings && this.d.binding){
      bindingCoverage='complete';
      if(candidates.length) await toolStage('sweep.bindings',async()=>{
        // Optional proof enrichment has a fixed wall budget. Rows remain complete;
        // an unfinished proof never becomes close authority or a late response edit.
        const controller=new AbortController(),parent=toolSignal();
        const signal=parent?AbortSignal.any([parent,controller.signal]):controller.signal;
        let timer:ReturnType<typeof setTimeout>;
        const expired=new Promise<void>(resolve=>{timer=setTimeout(()=>{bindingCoverage='partial';controller.abort();resolve();},1000);});
        const read=async()=>{
          try{
            const context=await toolStage('sweep.bindingContext',()=>this.d.bindingContext?.(projectId)??Promise.resolve(undefined));
            if(signal.aborted)return;
            const shared=context?{...context,signal}:undefined;
            await orderedReads(candidates,4,async task=>{
              if(signal.aborted)return;
              try{
                const binding=await toolStage(`sweep.binding.${task.id}`,()=>this.d.binding!(projectId,coordinatorId,task.id,shared));
                if(!signal.aborted)task.binding=binding;
              }catch{if(!signal.aborted)bindingCoverage='partial';}
            });
          }catch{bindingCoverage='partial';}
        };
        try{await Promise.race([read(),expired]);}finally{clearTimeout(timer!);}
      });
    }
    // Pin is a thread-row fact: read it only for tasks old enough to matter.
    await toolStage('sweep.pins',()=>Promise.all(tasks.filter(t => t.direction && !t.resolved && !t.archived).map(async t => { const row=adapter.rowPass?children.find(c=>c.id===t.id):await adapter.rootThread(t.id);
      if(typeof row?.pinned!=='boolean')throw Error('Pin facts unavailable: '+t.id);
      t.pinned=row.pinned; })));
    let queueItems: SweepRow[] | undefined;
    try {
      const view = await toolStage('sweep.queues',()=>this.d.queues.view(projectId, config!.paused, new Map(nodes.map(n => [n.id, { resolved: n.resolved, archived: n.archived }]))));
      queueItems = view.queues.flatMap(q => q.items.filter(i => i.status === 'blocked' || i.unconfirmed).map(i => ({ id: i.id, title: i.title, at: i.refusal?.at ?? i.unconfirmedDetail?.at ?? 0, detail: q.name })));
    } catch (error) { this.d.logError(error); }
    return { tasks, closed, failed, endedWithoutReport, openQuestions, bindingCoverage, ...(bindings?{}:{verificationCandidates:candidates.map(t=>t.id)}), ...(queueItems ? { queueItems } : {}), omitted: ['archiveBlocked', ...(queueItems ? [] : ['queues'])] };
  }

  private async metadata(ids: string[]): Promise<Map<string, ThreadMetadata>> {
    const out = new Map<string, ThreadMetadata>();
    for (let offset = 0; offset < ids.length; offset += 200) {
      const slice = ids.slice(offset, offset + 200);
      let batch: Record<string, ThreadMetadata | null>;
      try { batch = await this.d.adapter.metadataBatch(slice); } catch { batch = Object.fromEntries(slice.map(id => [id, null])); }
      for (const id of slice) out.set(id, batch[id] ?? await this.d.adapter.getMetadata(id));
    }
    return out;
  }

  private async startingClaims(projectId: string): Promise<Set<string>> {
    try { return new Set((await this.d.queues.queues(projectId)).flatMap(q => q.items.filter(i => i.start && !i.start.executorThreadId).map(i => i.start!.claimId))); }
    catch { return new Set(); }
  }

  /** Port bundle for `CloseSweep`; `kvGet`/`kvSet` come from the adapter. */
  ports(logError: (error: unknown) => void): CloseSweepPorts {
    const { adapter } = this.d;
    return {
      now: this.d.now, kvGet: key => adapter.kvGet(key), kvSet: (key, value) => adapter.kvSet(key, value),
      projects: () => this.projects(), facts: projectId => this.facts(projectId),
      syncQueues: projectId => this.d.queues.syncClosed(projectId),
      // The unkeyed effect: authority is brain and KV after a fence snapshot,
      // compared again by the adapter right before the SDK call.
      deliver: async (projectId, envelope) => {
        const select = authorityFence(adapter).snapshot(projectId);
        if(!this.d.brain.isEnabled(projectId)||await adapter.kvGet(transitionKey(projectId)))throw new Error('Project unavailable');
        const coordinatorId = (await this.d.brain.read(projectId, false)).coordinatorThreadId;
        if (!coordinatorId) throw new Error('No Project chat');
        await adapter.sendUserMessage(coordinatorId, envelope, undefined, 'coordinator-background', select([coordinatorId]));
      },
      logError,
    };
  }
}
