import {OperationScheduler} from './operation-scheduler';
import {authorityFence} from './authority-fence';
// Stale background signal (openspec/changes/stale-background-signal): an idle managed thread whose tracked background work has been
// quiet past a threshold is reported to the coordinator, whatever the parent-notification setting. The detector reads host counters only
// (a provider without counters never signals), keeps one episode record per thread in KV and sends one digest line per due thread.
// Commands-only work on a provider that resumes natively waits for the plugin policy `COMMAND_QUIET_POLICY_MS` instead (`commandBound`).
// Delivery uses the router's agent-sent path, so the signal never counts as owner input and never holds a direction.
import { KV_KEYS as K, providerFacts, settleContinuation, type IdleSignals, type ProviderFacts, type ProjectConfig, type ServerAdapter, type ThreadInfo, type ThreadRow } from "../types";
import type { BrainStore } from "./brain";
import { transitionKey } from "./coordinator";
import { KeyedChain } from "./keyed-chain";

export const STALE_AFTER_MS = 15 * 60_000;
/** A thread that stays stale is mentioned again after this long, at most `STALE_CAP` times per episode. */
export const STALE_REPEAT_MS = 30 * 60_000;
export const STALE_CAP = 3;
/** `turn` and `since` identify the episode; `sent` counts coordinator messages, `lastAt` the latest one. A send is recorded before
 * its delivery and rolled back only when nothing went out, so `sent` never trails a delivery and the cap holds (round 3 M2a).
 * `notified` is set after a confirmed delivery and never rolled back; the view's "notified" follows it (round 4 M-c). */
export interface StaleEpisode { projectId: string; turn: number | null; since: number; tasks: number; sent: number; lastAt: number; notified?: boolean }
/** A stored episode may predate `notified`. One saved before round 3 carries `fails`, and its `sent` counted deliveries; one saved
 * by round 3 recorded sends before delivery, so its `sent` proves nothing and a missing field means false (round 5 M-c). */
export type StoredEpisode = StaleEpisode & { fails?: number };
export function episodeNotified(ep: StoredEpisode): boolean { return ep.notified ?? (ep.fails !== undefined && ep.sent > 0); }

/** Lab-only knob: plugin KV `route-stale-config`, read at each evaluation; absent or out-of-range values fall back to the defaults. */
export function staleConfig(raw: unknown): { afterMs?: number; repeatMs?: number } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const minutes = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v * 60_000 : undefined;
  const afterMs = minutes(r.afterMinutes, 240), repeatMs = minutes(r.repeatMinutes, 720);
  return { ...(afterMs ? { afterMs } : {}), ...(repeatMs ? { repeatMs } : {}) };
}

export interface StaleOptions { afterMs?: number; repeatMs?: number; cap?: number }

/** What the detector needs from the router; the router owns holds, roots and delivery. */
export interface StaleDeps {
  held(directionId: string): Promise<boolean>;
  root(t: ThreadRow, coordinatorId: string): Promise<ThreadRow | null>;
  deliver(coordinatorId: string, text: string, directionIds: string[],fence?:()=>boolean): Promise<{ sender: string | null; transport: boolean;fenced?:boolean }>;
}

const oneLine = (s: string) => s.replace(/\s+/gu, " ").trim();
export const staleTasks = (s: IdleSignals | undefined) => (s?.background?.commands ?? 0) + (s?.background?.agents ?? 0);

/** Plugin policy, not a provider fact: commands-only background work on a provider whose settle continues the thread natively
 * is reported after this much quiet. It is Claude Code's default background-command maximum (120 min) plus the ordinary
 * threshold. That maximum is configurable per session (BASH_MAX_TIMEOUT_MS) and the host exposes no session's effective value,
 * so a longer command is still healthy: it gets the notice and nothing worse (no hold, no state change). */
export const COMMAND_QUIET_POLICY_MS = 120 * 60_000 + STALE_AFTER_MS;
/** Plugin policy: an idle thread's counters are first observed this long after its idle event (or after the configured threshold,
 * when that is shorter). A turn may have changed the counts and no further event follows its end; the quiet clock (`since`) starts
 * at the read that first sees new counts, so a change inside a turn is noticed no later than this plus the threshold after idle. */
export const OBSERVE_AFTER_IDLE_MS = 5 * 60_000;

/** The quiet time for commands-only work (no agents) on a natively resuming provider (`COMMAND_QUIET_POLICY_MS`); null for
 * agents, mixed work, plugin-delivered continuation (stopped or killed items are not delivered) and unknown providers,
 * which keep the ordinary threshold. */
export function commandBound(providerId: string | undefined, s: IdleSignals | undefined, facts: Readonly<Record<string, ProviderFacts>> = providerFacts): number | null {
  const f = providerId === undefined ? undefined : facts[providerId], b = s?.background;
  return b && b.agents === 0 && b.commands > 0 && settleContinuation(f) === 'native' ? COMMAND_QUIET_POLICY_MS : null;
}

/** True when the thread is idle, has no pending question and its counted background work has not changed for `afterMs`. */
export function isStale(t: Pick<ThreadInfo, "status">, s: IdleSignals | undefined, now: number, afterMs = STALE_AFTER_MS): boolean {
  return t.status === "idle" && !s?.pending && staleTasks(s) > 0 && now - s!.background!.since >= afterMs;
}

/** An episode ends when the work finished, the thread ran a turn or is not idle; between ticks the router view applies the same rule. */
export function episodeLive(ep: StaleEpisode | undefined, t: Pick<ThreadInfo, "status" | "turn">): ep is StaleEpisode {
  return !!ep && t.status === "idle" && ep.turn === t.turn;
}

/** Event-driven: each idle thread has its own quiet timer, armed by its idle event, by a host counter signal and by its own
 * evaluation, cleared by input, each turn end (which re-arms it), archive or delete. No interval and no sweep of all threads; the
 * startup pass (`maintain`) evaluates a project once from its child listing and stored episodes.
 * Timing model (retirement design § Timing model): the next counter observation is kept apart from the next due notice, and the
 * timer is armed for the earlier of the two. Observation: the idle arm, a changed agent count on `experimental_thread.events`
 * (`signal`, compared with the in-memory watch entry), and a backstop at the configured threshold while the episode is uncapped. */
export class StaleBackground {
  schedule:(key:string,job:()=>Promise<void>)=>Promise<void>=(_key,job)=>job();
  private armed = new Map<string, { at: number; handle: ReturnType<typeof setTimeout> }>();
  /** Memory only, one per thread: the agent count the detector last read (`unknown` from the idle seed), for `signal`. */
  private watch = new Map<string, { projectId: string; agents: number | 'unknown' }>();
  /** Watch generations, kept only while a tick or armIdle holds one: clear() bumps a held generation, so that holder's late watch
   * write and arm are dropped (review M3). With no holder there is nothing to invalidate, so no entry (re-review Low). */
  private gens = new Map<string, { gen: number; holds: number }>();
  private gen(id: string) { return this.gens.get(id)?.gen ?? 0; }
  private hold(id: string) { const g = this.gens.get(id) ?? { gen: 0, holds: 0 }; g.holds++; this.gens.set(id, g); return g.gen; }
  private release(id: string) { const g = this.gens.get(id); if (g && --g.holds <= 0) this.gens.delete(id); }
  private disposed = false;
  private readonly o: Required<StaleOptions>;
  constructor(private a: ServerAdapter, private brain: BrainStore, private now: () => number, private log: (e: unknown) => void,
    private deps: StaleDeps, options: StaleOptions = {},private groups:Pick<OperationScheduler,'group'> = new OperationScheduler()) {
    this.o = { afterMs: STALE_AFTER_MS, repeatMs: STALE_REPEAT_MS, cap: STALE_CAP, ...options };
  }

  dispose(): void {
    this.disposed = true;
    for (const { handle } of this.armed.values()) clearTimeout(handle);
    this.armed.clear(); this.watch.clear();
  }

  /** Evaluates this one thread after `delayMs` (it went idle, or its work or repeat is due); the earliest pending arm wins. */
  arm(projectId: string, threadId: string, delayMs: number): void {
    const at = this.now() + delayMs, had = this.armed.get(threadId);
    if (this.disposed || (had && had.at <= at)) return;
    if (had) clearTimeout(had.handle);
    const handle = setTimeout(() => { this.armed.delete(threadId); void this.schedule('stale:'+threadId,()=>this.tick(projectId,[threadId])).catch(this.log); }, delayMs);
    handle.unref?.();
    this.armed.set(threadId, { at, handle });
  }

  /** The thread's quiet timer and watch entry are gone (input, a new turn, archive or delete). The generation bump makes a tick
   * already in flight drop its late watch write and arm for this thread (review M3). */
  clear(threadId: string): void {
    this.watch.delete(threadId); const g = this.gens.get(threadId); if (g) g.gen++;
    const had = this.armed.get(threadId);
    if (had) { clearTimeout(had.handle); this.armed.delete(threadId); }
  }

  /** A thread went idle: seed its watch entry (the idle event carries no agent count, so `unknown`) and observe its counters
   * `OBSERVE_AFTER_IDLE_MS` later, or after the configured threshold when that is shorter. */
  async armIdle(projectId: string, threadId: string): Promise<void> {
    if (this.disposed) return;
    if (!this.watch.has(threadId)) this.watch.set(threadId, { projectId, agents: 'unknown' });
    const g = this.hold(threadId);
    try {
      const afterMs = ({ ...this.o, ...staleConfig(await this.a.kvGet(K.routeStaleConfig)) }).afterMs;
      // A clear() during the config read (archive, delete, input) wins over this arm (re-review M3).
      if (this.gen(threadId) === g) this.arm(projectId, threadId, Math.min(OBSERVE_AFTER_IDLE_MS, afterMs));
    } finally { this.release(threadId); }
  }

  /** The host's counter signal (`experimental_thread.events` DTO), synchronous and without a host read: an idle watched thread
   * whose agent count differs from its watch entry is evaluated now. Under `unknown` any agent counts as a change. The command
   * count is not on the DTO; it is left to the idle arm and the backstop. The entry changes only with the evaluation's own read, so
   * a failed read leaves the old count and the next DTO re-evaluates (review H1). */
  signal(t: { id: string; status?: string; activeBackgroundAgentCount?: number }): void {
    const w = this.watch.get(t.id), n = t.activeBackgroundAgentCount;
    if (!w || this.disposed || typeof n !== 'number' || (t.status !== undefined && t.status !== 'idle')) return;
    if (w.agents === 'unknown' ? n === 0 : n === w.agents) return;
    this.arm(w.projectId, t.id, 0);
  }

  /** A turn ended or new work arrived: the thread's stale episode is over. */
  private epochs=new Map<string,number>();
  private digestInflight=new Set<string>();
  private epoch(id:string){return this.epochs.get(id)??0;}
  private bump(id:string){this.epochs.set(id,this.epoch(id)+1);}
  async reset(threadId: string): Promise<void> {
    this.bump(threadId);this.clear(threadId);
    await this.episodes.run(threadId, async () => {
      if (await this.a.kvGet<StaleEpisode>(K.routeStalePrefix + threadId)) await this.a.kvSet(K.routeStalePrefix + threadId, null);
    });
  }

  /** Episodes are rewritten by the project-keyed tick and cleared by thread-keyed idle/input; an update never revives one that was reset meanwhile. */
  private readonly episodes = new KeyedChain();
  private async update(threadId: string, next: StaleEpisode, mustExist: boolean): Promise<boolean> {
    const epoch=this.epoch(threadId);
    return this.episodes.run(threadId, async () => {
      if (mustExist && !await this.a.kvGet<StaleEpisode>(K.routeStalePrefix + threadId)) return false;
      if(this.epoch(threadId)!==epoch)return false;
      // Refreshing tasks preserves episode identity and an accepted digest
      // settles from this stored row. Only creation/replacement gets a new epoch.
      if(!mustExist)this.bump(threadId);
      await this.a.kvSet(K.routeStalePrefix + threadId, next);return true;
    });
  }

  /** The bounded startup pass (activation only). Enumeration and each page's host snapshot run without ownership.
   * Episode KV is reread only after page admission; host snapshots never authorize delivery. Each page arms the
   * timers of its own threads, so later evaluations are per thread. */
  async maintain(projectId:string):Promise<void>{
    if(this.disposed||!this.brain.isEnabled(projectId))return;
    const coordinator=(await this.brain.read(projectId,false)).coordinatorThreadId;if(!coordinator)return;
    const ids=new Set((await (this.a.listChildFacts??this.a.listChildren).call(this.a,coordinator,projectId)).map(t=>t.id));
    for(const key of await this.a.kvList(K.routeStalePrefix)){const ep=await this.a.kvGet<StaleEpisode>(key);if(ep?.projectId===projectId)ids.add(key.slice(K.routeStalePrefix.length));}
    const rows=[...ids];for(let n=0;n<rows.length&&!this.disposed;n+=20)await this.tick(projectId,rows.slice(n,n+20));
  }

  /** One pass over some threads of a project: end or drop episodes, open new ones for idle threads, send one line per
   * due thread in one message, then re-arm each thread whose work or repeat will be due. */
  async tick(projectId: string, onlyIds?:readonly string[]): Promise<void> {
    if(!onlyIds)return this.maintain(projectId);
    // The watch generations this pass expects, held from its start to its last arm.
    const ids=[...new Set(onlyIds)],gens=new Map(ids.map(id=>[id,this.hold(id)]));
    try{await this.pass(projectId,onlyIds,gens);}finally{for(const id of ids)this.release(id);}
  }
  private async pass(projectId:string,onlyIds:readonly string[],gens:Map<string,number>):Promise<void>{
    const next=new Map<string,number>(),later=(id:string,ms:number)=>next.set(id,Math.min(next.get(id)??Infinity,ms));
    // `decided`: the claim (or an empty prepare) ran to its end, so `next` is complete. Otherwise every thread this pass was fired
    // for is re-armed unless the pass settled it (dropped, capped): its own timer was consumed by the firing (round 3 M2b).
    let decided=false,retryMs=this.o.afterMs;const settled=new Set<string>();
    try{
    const prepared=await this.owned(async()=>{
      if(this.disposed||!this.brain.isEnabled(projectId))return;
      const capture=authorityFence(this.a).snapshot(projectId);
      const epochs=new Map(onlyIds.map(id=>[id,this.epoch(id)]));
      const coordinatorId=(await this.brain.read(projectId,false)).coordinatorThreadId;
      if(!coordinatorId)return;
      const rows=(await Promise.all(onlyIds.map(id=>this.a.getThread(id)))).filter((t):t is ThreadInfo=>!!t&&t.projectId===projectId);
      const members=await Promise.all(rows.map(async t=>await this.a.isDescendant(t.id,coordinatorId)?t:null));
      const children=new Map(members.filter((t):t is ThreadInfo=>!!t&&t.archivedAt==null).map(t=>[t.id,t]));
      const candidates=[...children.values()].filter(t=>t.status==='idle');
      // Idle rows outside the tree are read too, for their watch entry only (review M4): back in the tree, a changed DTO re-evaluates.
      const ids=rows.filter(t=>t.status==='idle'&&t.archivedAt==null).map(t=>t.id);
      const signals:Record<string,IdleSignals>=!ids.length?{}:this.a.idleSignalsMany?await this.a.idleSignalsMany(ids):Object.fromEntries(await Promise.all(ids.map(async id=>[id,await this.a.idleSignals(id)])));
      const facts=new Map(await Promise.all(candidates.map(async t=>{
        const s=signals[t.id];
        if(!s||s.queuedWork===undefined||s.pending||!staleTasks(s))return [t.id,{managed:false,root:null,resolved:true,held:false}] as const;
        const meta=await this.a.getMetadata(t.id),root=await this.deps.root(t,coordinatorId);
        return [t.id,{managed:!!meta.projectChild&&!meta.resolved,root,
          resolved:!root||!!(await this.a.getMetadata(root.id)).resolved,
          held:root?await this.deps.held(root.id):false}] as const;
      })));
      return {coordinatorId,capture,epochs,rows,children,candidates,signals,facts};
    });
    if(!prepared){decided=true;return;}
    // Generations and epochs this pass expects (from its start; its own drops re-take them): any other clear() since then (input,
    // archive, delete) wins over the pass's late watch write and arm (review M3).
    const epochs=new Map(prepared.epochs);
    await this.groups.group({label:'stale-page',priority:'maintenance',
     claim:{keys:[`project:${projectId}`],run:()=>this.owned(async()=>{const claimed=await (async()=>{
    if (this.disposed || !this.brain.isEnabled(projectId)) return;
    const config: ProjectConfig = await this.brain.read(projectId, false), coordinatorId = config.coordinatorThreadId;
    if (!coordinatorId || coordinatorId!==prepared.coordinatorId || await this.a.kvGet(transitionKey(projectId))) return;
    const fence=prepared.capture([coordinatorId,...onlyIds,...[...prepared.facts.values()].flatMap(f=>f.root?[f.root.id]:[])]);
    if(!fence())return;
    const o = { ...this.o, ...staleConfig(await this.a.kvGet(K.routeStaleConfig)) };retryMs=o.afterMs;
    const {rows,children,candidates,signals,facts}=prepared;
    const now = this.now(), due: Due[] = [];
    let changed = false;
    // The pass's own drop re-takes the generation and epoch it bumps, unless a clear() came first (re-review M3): its read stays usable (re-review M4).
    const drop = async (id: string) => {
      const mine = this.gen(id) === gens.get(id), done = this.reset(id);
      if (mine) { gens.set(id, this.gen(id)); epochs.set(id, this.epoch(id)); }
      await done; settled.add(id); changed = true; // a failed write leaves it to the re-arm of a failed pass (round 4 M-b)
    };
    // The one next-arm rule: the earlier of the due time and the next observation (the configured threshold after this read).
    const rearm = (id: string, dueAt: number | null, observe: boolean) => { const at = Math.min(dueAt ?? Infinity, observe ? now + o.afterMs : Infinity); if (at < Infinity) later(id, at - now); };
    // Watch entries come from this evaluation's own read, written after its drops (a drop resets the entry); an input meanwhile wins.
    const seen = new Map<string, { agents: number; epoch: number; gen: number }>();
    // Records first: a thread that left the tree, was archived or is running again has no episode (a pending question keeps it).
    const stored = new Map<string, StaleEpisode>();
    for (const key of (onlyIds?onlyIds.map(id=>K.routeStalePrefix+id):await this.a.kvList(K.routeStalePrefix)).filter(k => k.startsWith(K.routeStalePrefix))) {
      const id = key.slice(K.routeStalePrefix.length), raw = await this.a.kvGet<StoredEpisode>(key);
      if (!raw || raw.projectId !== projectId) continue;
      // Saved before round 3: `fails` counted transport failures that may have delivered, so they count as sends (round 4 M-a).
      // Adjusted in memory only: a dormant episode stays unchanged, and the next normal write stores the adjusted form (round 5 M-a).
      const { fails, ...rest } = raw, ep: StaleEpisode = { ...rest, sent: fails === undefined ? rest.sent : Math.max(rest.sent, Math.min(o.cap, rest.sent + fails)), notified: episodeNotified(raw) };
      if(this.epoch(id)!==prepared.epochs.get(id))continue;
      const t = children.get(id);
      if (!t || (t.status !== "idle" && t.status !== "pending")) await drop(id); else stored.set(id, ep);
    }
    const evaluate = async (t: ThreadInfo, s: IdleSignals | undefined): Promise<void> => {
      const ep0 = stored.get(t.id);
      // A row the host read could not fill in (no `queuedWork`) is unknown, not quiet: keep the episode and its cap,
      // and look again after the quiet threshold so a failed read cannot silence the thread until reload.
      if (!s || s.queuedWork === undefined) { rearm(t.id, null, true); return; }
      if (s.pending) return;
      // Eligible: a managed, unresolved thread under a live, unresolved direction. Anything else ends its episode and never re-arms.
      const fact = facts.get(t.id)!, root = fact.root, eligible = fact.managed && !!root && root.archivedAt == null && !fact.resolved;
      const bound = commandBound(t.providerId, s);
      // An eligible thread with a deadline still ahead: due at the deadline, observed by the backstop before it.
      const recheck = (deadline: number) => { if (eligible && deadline > now) rearm(t.id, deadline, true); };
      const stale = eligible && isStale(t, s, now, bound ?? o.afterMs);
      // Bounded commands of an eligible thread before the policy deadline: an episode from the ordinary threshold (an earlier
      // release) stays dormant, unchanged and undelivered, so its cap and repeat time survive a rollback.
      // An episode is of this quiet period only while the observed quiet clock is not later than its own: a later one is a new period
      // (an episode a failed drop left behind), which starts fresh from the observed counters (round 5 M-b).
      const ours = !!ep0 && ep0.turn === t.turn && ep0.since >= (s.background?.since ?? ep0.since);
      if (!stale && bound !== null && eligible && s.background!.since + bound > now && ours && isStale(t, s, now, o.afterMs)) { if (ep0.sent < o.cap) recheck(s.background!.since + bound); else settled.add(t.id); return; }
      // Finished, resolved, a turn ran, or progress renewed the quiet clock: the episode is over.
      if (!stale || (ep0 && ep0.turn !== t.turn)) {
        if (ep0) await drop(t.id);
        if (!stale) {
          // Counted work of an eligible thread that is not yet old enough: look again when it will be (never for a past deadline).
          if (staleTasks(s) > 0) recheck(s.background!.since + (bound ?? o.afterMs));
          return;
        }
      }
      if (!root) return; // unreachable: stale implies eligible
      const tasks = staleTasks(s), live = ours && episodeLive(ep0, t) ? ep0 : undefined;
      const ep: StaleEpisode = live ? { ...live, tasks } : { projectId, turn: t.turn, since: s.background!.since, tasks, sent: 0, lastAt: 0, notified: false };
      if (!live || ep.tasks !== live.tasks) { if(!await this.update(t.id, ep, !!live))return; changed = true; }
      // The owner works in or waits on this direction: the fact stays on the row, the coordinator hears nothing.
      // A capped episode has no timer; only the counter signal re-evaluates it.
      if (ep.sent >= o.cap) { settled.add(t.id); return; }
      if (this.digestInflight.has(t.id) || fact.held) return;
      if (ep.sent === 0 || now - ep.lastAt >= o.repeatMs) due.push({ t, root, ep, epoch:this.epoch(t.id),tasks, quiet: Math.floor((now - ep.since) / 60_000) });
      else rearm(t.id, ep.lastAt + o.repeatMs, true);
    };
    for (const t of candidates) {
      if(this.epoch(t.id)!==prepared.epochs.get(t.id))continue;
      const s = signals[t.id];
      await evaluate(t, s);
      // Eligible or not (the negative entry), a known read records the agent count it saw.
      if (s && s.queuedWork !== undefined) seen.set(t.id, { agents: s.background?.agents ?? 0, epoch: this.epoch(t.id), gen: gens.get(t.id)! });
    }
    for (const t of rows) {
      const s = signals[t.id];
      if (!children.has(t.id) && s && s.queuedWork !== undefined && this.epoch(t.id) === epochs.get(t.id)) seen.set(t.id, { agents: s.background?.agents ?? 0, epoch: this.epoch(t.id), gen: gens.get(t.id)! });
    }
    for (const t of rows) {
      const w = seen.get(t.id);
      // A read that shows the thread running or archived ends its entry; a failed or missing read keeps it.
      if (!w) { if ((t.status !== 'idle' || t.archivedAt != null) && this.epoch(t.id) === epochs.get(t.id) && this.gen(t.id) === gens.get(t.id)) this.watch.delete(t.id); }
      else if (this.epoch(t.id) === w.epoch && this.gen(t.id) === w.gen) this.watch.set(t.id, { projectId, agents: w.agents });
    }
    const sending:Due[]=[];
    if(due.length&&!fence())for(const d of due)rearm(d.t.id,null,true); // authority moved: nothing recorded, observed again
    else if(due.length){
      // Each send is recorded before delivery (round 3 M2a), thread by thread: a failed write leaves only that thread out of the
      // message, and the observation timer retries it. Armed by the recorded count: none at the cap.
      for(const d of due){
        const ep:StaleEpisode={...d.ep,sent:d.ep.sent+1,lastAt:now,notified:d.ep.notified??false}; // captured before the increment (round 5 M-c)
        let ok=false;
        try{ok=await this.update(d.t.id,ep,true);}catch(error){this.log(error);}
        if(!ok){rearm(d.t.id,null,true);continue;}
        changed=true;sending.push({...d,epoch:this.epoch(d.t.id)});
        if(ep.sent>=o.cap)settled.add(d.t.id);else rearm(d.t.id,now+o.repeatMs,true);
      }
    }
    if (changed) this.a.publishStateChanged(projectId);
    if(!sending.length)return;
    for(const d of sending)this.digestInflight.add(d.t.id);
    return {coordinatorId,due:sending,now,fence,afterMs:o.afterMs};
     })();decided=true;return claimed;})},
     effect:({coordinatorId,due,fence})=>this.send(coordinatorId,due,fence),
     finalize:{keys:[`project:${projectId}`],run:({due,now,afterMs},result)=>this.owned(async()=>{
      try{
       // Nothing went out (no live sender, the coordinator mid-turn, fenced): the send did not happen, so its record is undone and
       // the thread is observed again. A transport error or a throw may have delivered: the record stands (at most one lost notice).
       if(result.status==='fulfilled'&&(result.value.fenced||!result.value.sender&&!result.value.transport))
        for(const id of await this.unsend(projectId,due,now)){settled.delete(id);later(id,afterMs);}
       else if(result.status==='fulfilled'&&result.value.sender)await this.delivered(projectId,due);
      }finally{for(const d of due)this.digestInflight.delete(d.t.id);}
     })},
    });
    }finally{
      if(!decided)for(const id of new Set(onlyIds))if(!settled.has(id))later(id,retryMs);
      for (const [id, ms] of next) if (this.gen(id) === gens.get(id)) this.arm(projectId, id, Math.max(1000, ms));
    }
  }
  private owned<T>(job:()=>Promise<T>):Promise<T>{
    return this.a.commitScope?this.a.commitScope(job):this.a.outsideListingPass?this.a.outsideListingPass(job):job();
  }
  /** One unkeyed message. The Router/adapter compare authority at the SDK boundary. */
  private async send(coordinatorId:string,due:Due[],fence:()=>boolean){
    const text = due.map(d => `Stale background: ${oneLine(d.t.title ?? d.t.id)} — idle, ${d.tasks} background ${d.tasks === 1 ? "task" : "tasks"}, quiet ${d.quiet} min. @thread:${d.t.id}`).join("\n");
    return this.deps.deliver(coordinatorId,text,[...new Set(due.map(d=>d.root.id))],fence);
  }
  /** Undoes the send record of each thread whose episode still holds this pass's record; returns those threads. A failed undo
   * keeps the record: one notice is lost, the cap is not (round 3 M2a). Each thread is undone alone. */
  private async unsend(projectId:string,due:Due[],now:number):Promise<string[]>{
    const undone:string[]=[];
    for(const d of due)try{await this.episodes.run(d.t.id,async()=>{
      if(this.epoch(d.t.id)!==d.epoch)return;
      const stored=await this.a.kvGet<StaleEpisode>(K.routeStalePrefix+d.t.id);
      if(!stored||this.epoch(d.t.id)!==d.epoch||stored.sent!==d.ep.sent+1||stored.lastAt!==now)return;
      await this.a.kvSet(K.routeStalePrefix+d.t.id,{...stored,sent:d.ep.sent,lastAt:d.ep.lastAt});undone.push(d.t.id);
    });}catch(error){this.log(error);}
    if(undone.length)this.a.publishStateChanged(projectId);
    return undone;
  }
  /** Marks a confirmed delivery on each episode still in this pass's epoch (round 4 M-c); a mark that fails twice leaves the view's "notified" false. */
  private async delivered(projectId:string,due:Due[]):Promise<void>{
    let changed=false;
    for(const d of due)try{await this.episodes.run(d.t.id,async()=>{
      if(this.epoch(d.t.id)!==d.epoch)return;
      const stored=await this.a.kvGet<StaleEpisode>(K.routeStalePrefix+d.t.id);
      if(!stored||stored.notified||this.epoch(d.t.id)!==d.epoch)return;
      // Retried once in the same step; a second failure falls under the failure model (round 5 M-c).
      const next={...stored,notified:true};
      try{await this.a.kvSet(K.routeStalePrefix+d.t.id,next);}catch(error){this.log(error);await this.a.kvSet(K.routeStalePrefix+d.t.id,next);}
      changed=true;
    });}catch(error){this.log(error);}
    if(changed)this.a.publishStateChanged(projectId);
  }
}

interface Due { t: ThreadInfo; root: ThreadRow; ep: StaleEpisode; epoch:number; tasks: number; quiet: number }
