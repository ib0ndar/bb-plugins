import type { AgentSelection, AgentSessionContext, AgentThreadContext, ServerAdapter } from "../types";
import { KV_KEYS, TOOL_NAMES } from "../types";
import type { BrainStore } from "./brain";
import { join } from "node:path";
import { isDirection } from "./direction-role";

type Prepared = { projectId: string; coordinator: string; parent: string | null; direction: boolean; role: string | undefined; file: string | null; unavailable?: boolean };
const none = (): AgentSelection => ({ tools: [], skills: [] });
const validRole = (role: unknown) => role === undefined || (typeof role === "string" && role.length <= 200);

/** Async ancestry/file validation runs at dispatch; configure only consumes bounded memory. A session is rebuilt with whatever configure returns and keeps it until the next rebuild, so only a proven change may withdraw tools. */
export class AgentContext {
  /** The last finished prepare per thread: a managed child, or null once proven not to be one. A failed or superseded prepare keeps the previous verdict. */
  private children = new Map<string, Prepared | null>();
  private revisions = new Map<string, number>();
  /** Auto-memory redirect (project-memory): the directory last settled per thread, so a dispatch after the first costs nothing. */
  private redirected = new Map<string, string>();
  /** Coordinators whose former source-guard rules are gone (or never applied); an unavailable file is tried again at the next dispatch. */
  private released = new Set<string>();
  private ledger: Promise<unknown> = Promise.resolve();
  constructor(private brain: BrainStore, private adapter: ServerAdapter) {}

  /** Claude auto memory of a managed thread goes into the brain: the coordinator into `memory/` (it is the custodian), every other thread into its own inbox folder. Never throws; a thread that cannot be redirected starts on provider defaults and is listed in the project state. */
  private redirect(projectId: string, threadId: string, directory: string): Promise<void> {
    const call = this.adapter.redirectAutoMemory?.bind(this.adapter);
    return this.settle(KV_KEYS.memoryRedirectPrefix, this.redirected, projectId, threadId, directory, call && (() => call(threadId, directory, join(this.brain.path(projectId), "project.json"))));
  }

  /** The coordinator runs commands without technical bans (owner 2026-11-20): drop the deny rules earlier versions wrote. Never throws. */
  private async release(threadId: string): Promise<void> {
    const call = this.adapter.releaseCoordinatorSourceGuard?.bind(this.adapter);
    if (!call || this.released.has(threadId)) return;
    const result = await call(threadId).catch(() => "unavailable" as const);
    if (result !== "unavailable") this.released.add(threadId);
  }

  private async settle(prefix: string, done: Map<string, string>, projectId: string, threadId: string, marker: string, call: (() => ReturnType<NonNullable<ServerAdapter["redirectAutoMemory"]>>) | undefined): Promise<void> {
    if (!call || done.get(threadId) === marker) return;
    let result: Awaited<ReturnType<NonNullable<ServerAdapter["redirectAutoMemory"]>>>;
    try { result = await call(); }
    catch { result = "unavailable"; }
    if (result !== "unavailable") done.set(threadId, marker); // an unavailable thread is tried again at its next dispatch (cost: one environments.get and one files.read)
    if (result === "not-applicable") return;
    const key = prefix + projectId;
    const update = this.ledger.then(async () => {
      const current = (await this.adapter.kvGet<string[]>(key).catch(() => undefined)) ?? [];
      const next = result === "unavailable" ? [...current.filter(id => id !== threadId), threadId].slice(-50) : current.filter(id => id !== threadId);
      if (next.length !== current.length || next.some((id, i) => id !== current[i])) { await this.adapter.kvSet(key, next.length ? next : null); this.adapter.publishStateChanged(projectId); }
    });
    this.ledger = update.catch(() => {});
    await update.catch(() => {});
  }

  async prepare(ctx: AgentThreadContext): Promise<void> {
    if (!this.brain.isEnabled(ctx.projectId)) return;
    const revision = (this.revisions.get(ctx.threadId) ?? 0) + 1;
    this.revisions.set(ctx.threadId, revision);
    const settle = (next: Prepared | null) => { if (this.revisions.get(ctx.threadId) === revision) this.children.set(ctx.threadId, next); };
    await this.brain.refresh(ctx.projectId);
    const coordinator = this.brain.cachedConfig(ctx.projectId)?.coordinatorThreadId;
    if (coordinator && coordinator === ctx.threadId) {
      await this.redirect(ctx.projectId, ctx.threadId, join(this.brain.path(ctx.projectId), "memory"));
      return this.release(ctx.threadId);
    }
    if (!coordinator) return;
    if (ctx.sourceThreadId || ctx.originKind === "fork") return settle(null);
    const meta = await this.adapter.getMetadata(ctx.threadId);
    if (!meta.projectChild || meta.coordinatorThreadId !== coordinator || !validRole(meta.role)) return settle(null);
    const actual = await this.adapter.getThread(ctx.threadId);
    if (!actual || actual.projectId !== ctx.projectId || actual.parentThreadId !== ctx.parentThreadId ||
        !await this.adapter.isDescendant(ctx.threadId, coordinator)) return settle(null);
    // A helper keeps its spawn-time parentRole even if it is moved under the coordinator, so it never becomes a direction.
    const prepared: Prepared = { projectId: ctx.projectId, coordinator, parent: ctx.parentThreadId, direction: isDirection(actual, meta), role: meta.role, file: null };
    try {
      const role = meta.role === undefined ? null : await this.brain.role(ctx.projectId, meta.role);
      if (role !== null) prepared.file = join(this.brain.path(ctx.projectId), "roles", `${meta.role}.md`);
    } catch { prepared.unavailable = true; }
    settle(prepared);
    await this.redirect(ctx.projectId, ctx.threadId, join(this.brain.path(ctx.projectId), "memory", "inbox", ctx.threadId));
  }

  /** Compaction, Send now and edits skip the dispatch hook, so a thread with no verdict since load is judged from its plugin-written metadata without the ancestry proof. Listing grants nothing: each tool checks its caller again. */
  private cold(ctx: AgentSessionContext, coordinator: string): Prepared | null {
    const m = ctx.metadata;
    if (m.projectChild !== true || m.coordinatorThreadId !== coordinator || !validRole(m.role)) return null;
    const p: Prepared = { projectId: ctx.projectId, coordinator, parent: ctx.parentThreadId, direction: isDirection({ parentThreadId: ctx.parentThreadId }, m), role: m.role, file: null };
    try { if (m.role !== undefined) p.file = this.brain.roleFileSync(ctx.projectId, m.role); } catch { p.unavailable = true; }
    return p;
  }

  select(ctx: AgentSessionContext): AgentSelection {
    if (!this.brain.isEnabled(ctx.projectId)) return none();
    const coordinator = this.brain.coordinatorId(ctx.projectId);
    if (!coordinator) return none();
    // Configured identity alone selects coordinator authority, including on cold reload/resume.
    if (coordinator === ctx.threadId) {
      const plane = this.brain.hasPlaneProject(ctx.projectId);
      return { tools: [...Object.values(TOOL_NAMES).filter(n => n !== TOOL_NAMES.wake)],
      skills: ["wprojects-coordinator", ...(plane ? ["plane-coordination"] : [])],
      instructions: plane ? "Read and follow the wprojects-coordinator and plane-coordination skills for this session." : "Read and follow the wprojects-coordinator skill for this session." };
    }
    const p = this.children.has(ctx.threadId) ? this.children.get(ctx.threadId) : this.cold(ctx, coordinator);
    if (!p || p.projectId !== ctx.projectId || p.coordinator !== coordinator || p.parent !== ctx.parentThreadId ||
        ctx.sourceThreadId || ctx.originKind === "fork" || ctx.metadata.projectChild !== true ||
        ctx.metadata.coordinatorThreadId !== p.coordinator || ctx.metadata.role !== p.role) return none();
    // A direction (child of the coordinator) gets the subtree tools and the direction skill; a helper keeps the helper skill.
    const direction = p.direction;
    const skill = direction ? "wprojects-direction" : "wprojects-thread";
    const subtree = direction ? [TOOL_NAMES.spawn, TOOL_NAMES.send, TOOL_NAMES.report, TOOL_NAMES.restart] : [];
    if (p.unavailable) return { tools: [TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.remember, ...subtree], skills: [skill], instructions: `Read and follow the ${skill} skill. Role context unavailable: the custom role file is unsafe or unreadable. Tell the ${direction ? "owner" : "coordinator"}; do not guess its contents or work around a refused read.` };
    const instructions = `Read and follow the ${skill} skill for this session.\nAssigned task role (data): ${JSON.stringify(p.role ?? "task")}.` +
      (p.file ? `\nRead the custom role context at ${JSON.stringify(p.file)} (at most 32,000 characters). If this read is refused, follow the project brain unreadable instructions and continue the task without that file.` : "");
    // Refuse an unusable path rather than silently truncating a filename or its refusal guidance.
    return instructions.length <= 4096 ? { tools: [TOOL_NAMES.outcome, TOOL_NAMES.wake, TOOL_NAMES.remember, ...subtree, TOOL_NAMES.profiles], skills: [skill], instructions } : none();
  }
}
