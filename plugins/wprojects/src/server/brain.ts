import {authorityFence} from './authority-fence';
import { mkdir, readFile, writeFile, rename, lstat, open } from "node:fs/promises";
import { constants, lstatSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { FileValidationError, parseFile, readJson } from "./file-errors";
import { readTextCached, StampCache } from "./file-cache";
import { deviationsHash } from "./deviations";
import { BRAIN_INSTRUCTIONS_MAX_CHARS, DEFAULT_CAPS, KV_KEYS, POINTER_MAX_CHARS, type ModelChoice, type ProjectConfig, type ServerAdapter } from "../types";

const idSchema = z.string().regex(/^proj_[a-zA-Z0-9]+$/);
const choice = z.object({ serviceTier: z.string().min(1).optional(), providerId: z.string().min(1), model: z.string().min(1), effort: z.string().min(1), permissionMode: z.enum(["accept-edits", "auto", "full"]).optional() });
export const configSchema = z.object({ board:z.object({indexLines:z.number().int().positive().optional(),cardChars:z.number().int().positive().optional(),startReadChars:z.number().int().positive().optional()}).passthrough().optional(), version: z.literal(1), projectId: idSchema,
  coordinator: choice.extend({ language: z.string().min(1).max(100).optional() }), threads: choice, coordinatorThreadId: z.string().nullable(), paused: z.boolean(),
  caps: z.object({ maxSpawns: z.number().int().nonnegative(), maxReports: z.number().int().nonnegative().default(2000), sendsPerWindow: z.number().int().min(0).max(10000).optional(), maxChildren: z.number().int().nonnegative().optional(), spawnsPerWindow: z.number().int().min(0).max(10000).optional(), windowMs: z.number().int().positive().optional() }),
  // Ignored since `routing-cleanup` (the idle nudge is gone); accepted so an existing project.json still validates.
  idleFollowUp: z.object({ enabled: z.boolean().default(true) }).optional(),
  limits: z.object({ perProvider: z.record(z.string(), z.number().int().nonnegative()).optional() }).optional(),
  baseBranch: z.string().optional(), createdAt: z.string().optional(),
  // Coordinator rhythm: kept raw so `save` preserves it and an invalid block never fails this read; `readRhythm` (server/rhythm.ts) parses it.
  rhythm: z.unknown().optional() });
export class BrainValidationError extends Error {}
const ENABLED = "enabled-projects";

export function brainPointer(path: string, unavailable = false): string {
  // Bound the path twice independently, keeping the refusal instruction even for unusual data dirs.
  const display = path.length > 800 ? `${path.slice(0, 799)}…` : path;
  return `Project brain for this project: ${display}
${unavailable ? "Brain directory or file watch unavailable. Report this to the owner; do not guess file contents.\n" : ""}Read at the start of every thread, in this order:
  goal.md            what the project is for
  instructions.md    rules for every thread (up to 16,000 characters)
  memory/MEMORY.md   index of notes; open the topic files it lists when relevant
Attached copies count as read (wprojects.rules.v1 = instructions.md, board
snapshot index = MEMORY.md): read only what a copy omits, or the file if none.
Do not edit these files unless you are the coordinator. Other threads
propose memory with wprojects_remember; the coordinator accepts it.
If a read is refused or blocked by permissions: do not guess the content,
do not work around the block with shell commands, and do not retry.
Start your first reply with this line, then continue the task without the brain:
  "Project brain unreadable: ${display}. Switch this thread to full permissions or tell me what you need."`.slice(0, POINTER_MAX_CHARS);
}

export class BrainStore {
  /** Only the enabled registry KV write owns this chain; file preparation and
   * project mutations never wait on another project's long operation here. */
  private registry:Promise<unknown>=Promise.resolve();
  private async setEnabled(id:string,enabled:boolean):Promise<void>{
    const write=this.registry.then(async()=>{
      const next=new Set(this.enabled);if(enabled)next.add(id);else next.delete(id);
      await this.adapter.kvSet(ENABLED,[...next]);this.enabled=next;
    });
    this.registry=write.catch(()=>{});return write;
  }

  private enabled = new Set<string>();
  onCoordinatorTransitionFinished: (id:string)=>void = ()=>{};
  onCoordinatorChanged: (id: string, previousThreadId: string | null) => void = () => {};
  private pointers = new Map<string, string>();
  private configs = new Map<string, ProjectConfig>();
  /** The coordinator of the last readable project.json, kept only while the file fails to parse (a write caught midway); any other read failure drops it. */
  private coordinators = new Map<string, string | null>();
  private disposed = false;
  private contexts = new StampCache<{ text: string; version: string }>();
  private refreshes = new Map<string, Promise<void>>();
  private waitingRefreshes = new Map<string, Promise<void>>();
  private revisions = new Map<string, number>();
  private watchers = new Map<string, FSWatcher>();
  constructor(readonly dataDir: string, private adapter: ServerAdapter) {}
  path(projectId: string): string { return join(this.dataDir, "projects", idSchema.parse(projectId)); }
  isEnabled(projectId: string): boolean { return this.enabled.has(projectId); }
  pointer(projectId: string, threadId?: string): string | null {
    const pointer = this.pointers.get(projectId);
    if (!pointer) return null;
    const config = this.configs.get(projectId);
    if (!threadId || config?.coordinatorThreadId !== threadId) return pointer;
    const language = config.coordinator.language ? `\nReply in ${config.coordinator.language}.` : "";
    const guidance = "\nOwner-facing terms: Project chat is the coordinator conversation, Chats are plain roots, Threads are its direct tasks and Subthreads are nested tasks. Resolved tasks require wprojects_resolve resolved:false acknowledgment before a new explicit wprojects_send. Never send while resolved.\nCoordinator profiles: call wprojects_profiles before choosing a profile. If setupRequired, offer the returned pack IDs with choice buttons, recommend the pack Models marks recommended, else the first returned pack, wait for the owner to select an exact ID, then call wprojects_apply_pack. On setup-required refusal offer setup again. Pick the profile whose recommendedUse fits the task. Set effort only when the task calls for it. Never choose an explicitOnly profile unless the owner asked. For other refusals propose the first usable profile in its chain that is not explicitOnly. Wait for the owner's yes. Do not spawn on another profile yourself.";
    return (pointer + language + guidance).slice(0, POINTER_MAX_CHARS);
  }
  enabledIds(): string[] { return [...this.enabled]; }
  cachedConfig(projectId: string): ProjectConfig | undefined { return this.configs.get(projectId); }
  /** Called after every successful brain refresh (watcher, save or enable); the board recomputes its snapshot. */
  refreshed: (projectId: string) => void = () => {};
  coordinatorId(projectId: string): string | null | undefined { const config = this.configs.get(projectId); return config ? config.coordinatorThreadId : this.coordinators.get(projectId); }
  /** Configure also runs without dispatch (cold resume/compaction); read the bounded opt-in at selection time. */
  hasPlaneProject(id: string): boolean {
    try {
      const file = join(this.path(id), "instructions.md");
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > BRAIN_INSTRUCTIONS_MAX_CHARS * 4) return false;
      const text = readFileSync(file, "utf8");
      return text.length <= BRAIN_INSTRUCTIONS_MAX_CHARS && /^Plane project:[ \t]+\S+[^\r\n]*$/m.test(text);
    } catch { return false; }
  }
  async init(): Promise<void> {
    const stored = z.array(idSchema).parse(await this.adapter.kvGet(ENABLED) ?? []);
    this.enabled = new Set(stored);
    for (const id of stored) await this.refresh(id);
  }
  /** Coalesced: one running and at most one waiting refresh per project. A caller (a watcher event, a dispatch, a
   * save) joins the waiting one, which starts after the call, so a burst of file events costs at most two reads. */
  refresh(id: string): Promise<void> {
    const waiting = this.waitingRefreshes.get(id);
    if (waiting) return waiting;
    const next: Promise<void> = (this.refreshes.get(id) ?? Promise.resolve()).catch(() => {}).then(() => {
      this.waitingRefreshes.delete(id); this.refreshes.set(id, next);
      return this.refreshSnapshot(id);
    }).finally(() => { if (this.refreshes.get(id) === next) this.refreshes.delete(id); });
    this.waitingRefreshes.set(id, next);
    return next;
  }
  private async refreshSnapshot(id: string): Promise<void> {
    if (this.disposed || !this.enabled.has(id)) return;
    const revision = (this.revisions.get(id) ?? 0) + 1;
    this.revisions.set(id, revision);
    const current = () => !this.disposed && this.enabled.has(id) && this.revisions.get(id) === revision;
    const previousConfig=this.configs.get(id),previousPointer=this.pointers.get(id);
    this.pointers.set(id, brainPointer(this.path(id)));
    try {
      const config = await this.read(id);
      if (!current()) return;
      const oldId = this.configs.get(id)?.coordinatorThreadId;
      this.configs.set(id, config);
      this.coordinators.set(id, config.coordinatorThreadId);
      if (oldId !== config.coordinatorThreadId) this.onCoordinatorChanged(id, oldId ?? null);
      if (!this.watchers.has(id)) {
        try {
          const watcher = watch(this.path(id), () => { void this.refresh(id).catch(() => {}); });
          watcher.on("error", () => {
            if(this.disposed||!this.enabled.has(id)||this.watchers.get(id)!==watcher)return;
            this.pointers.set(id, brainPointer(this.path(id), true));
            watcher.close(); this.watchers.delete(id); this.adapter.publishStateChanged(id);
          });
          watcher.unref(); this.watchers.set(id, watcher);
        } catch { this.pointers.set(id,brainPointer(this.path(id),true)); }
      }
      if(JSON.stringify(previousConfig)!==JSON.stringify(config)||previousPointer!==this.pointers.get(id))this.adapter.publishStateChanged(id);
      this.refreshed(id);
    } catch (error) {
      if (!current()) return;
      this.configs.delete(id); this.pointers.set(id, brainPointer(this.path(id), true));
      if (!((error as Error).cause instanceof SyntaxError)) this.coordinators.delete(id);
      if(previousConfig||previousPointer!==this.pointers.get(id))this.adapter.publishStateChanged(id);
    }
  }

  async read(id: string, checkInstructions = true): Promise<ProjectConfig> {
    const path = this.path(id);
    const file = join(path, "project.json");
    const config = parseFile(configSchema, await readJson(file), file);
    if (config.projectId !== id) throw new FileValidationError("project.json: projectId: Does not match the requested project");
    if (checkInstructions) {
      const instructions = await readTextCached(join(path, "instructions.md"));
      if (instructions.length > BRAIN_INSTRUCTIONS_MAX_CHARS) throw new BrainValidationError("Project brain instructions.md exceeds 16,000 characters; shorten it before continuing");
    }
    return config;
  }
  async save(config: ProjectConfig): Promise<void> {
    const dest = join(this.path(config.projectId), "project.json");
    parseFile(configSchema, config, dest);
    await writeFile(`${dest}.tmp`, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    await rename(`${dest}.tmp`, dest);
    // Invalidate in-flight watcher reads that may have captured the pre-rename file.
    this.revisions.set(config.projectId, (this.revisions.get(config.projectId) ?? 0) + 1);
    const oldId = this.configs.get(config.projectId)?.coordinatorThreadId;
    this.configs.set(config.projectId, config);
    this.coordinators.set(config.projectId, config.coordinatorThreadId);
    if (oldId !== config.coordinatorThreadId) this.onCoordinatorChanged(config.projectId, oldId ?? null);
    this.adapter.publishStateChanged(config.projectId);
  }
  private async contextFile(id: string, relative: string): Promise<{ text: string; version: string }> {
    if (!this.isEnabled(id)) throw new Error("WProjects is off for this project");
    const parts = relative.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) throw new Error("Invalid context path");
    let path = this.path(id);
    if ((await lstat(path)).isSymbolicLink()) throw new Error("Context root must not be a symlink");
    for (const part of parts) {
      path = join(path, part);
      if ((await lstat(path)).isSymbolicLink()) throw new Error("Context path must not contain symlinks");
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size > 1_000_000n) throw new Error("Context file is not a regular file or is too large");
      const known = this.contexts.get(path, stat); // unchanged since the last read: skip the read and the hash
      if (known) return { ...known };
      const text = await file.readFile("utf8");
      const read = { text, version: createHash("sha256").update(text).digest("hex") };
      this.contexts.set(path, stat, read);
      return { ...read };
    } finally { await file.close(); }
  }
  async readContext(id: string, kind: "goal" | "instructions" | "memory", topic?: string): Promise<{ text: string; version: string }> {
    if (kind === "goal") return this.contextFile(id, "goal.md");
    if (kind === "instructions") return this.contextFile(id, "instructions.md");
    const index = await this.contextFile(id, "memory/MEMORY.md");
    if (!topic) return index;
    const targets = [...index.text.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]);
    if (!targets.includes(topic)) throw new Error("Memory topic is not listed in the index");
    return this.contextFile(id, `memory/${topic}`);
  }
  /** Caller holds the corresponding project write owner, shared with the other project mutations. */
  async saveInstructions(id: string, baseVersion: string, text: string): Promise<{ text: string; version: string }> {
    if (text.length > BRAIN_INSTRUCTIONS_MAX_CHARS) throw new Error("Instructions exceed 16,000 characters");
    if ((await this.readContext(id, "instructions")).version !== baseVersion) throw new Error("Instructions changed on disk. Reload saved version before saving.");
    const dest = join(this.path(id), "instructions.md");
    if (!await this.adapter.writeBrainFile(this.path(id), dest, text, baseVersion)) throw new Error("Instructions changed on disk. Reload saved version before saving.");
    // The owner's save is the only writer of the deviations stamp; a coordinator edit of the file never reaches here. A stamp that cannot be written is cleared, so an older stamp cannot revive a removed entry (fail closed).
    const stampKey = KV_KEYS.deviationsStampPrefix + id;
    await this.adapter.kvSet(stampKey, deviationsHash(text)).catch(() => this.adapter.kvSet(stampKey, null).catch(() => { throw new Error("Instructions saved, but the deviations stamp could not be updated; waivers stay unreliable until the next save."); }));
    this.adapter.publishStateChanged(id);
    return this.readContext(id, "instructions");
  }
  /** Caller holds the corresponding project write owner; the adapter performs the final hash check and atomic write. */
  async saveGoal(id: string, baseVersion: string, text: string): Promise<{ text: string; version: string }> {
    if (text.length > 8000) throw new Error("Goal exceeds 8,000 characters");
    if ((await this.readContext(id, "goal")).version !== baseVersion ||
        !await this.adapter.writeBrainFile(this.path(id), join(this.path(id), "goal.md"), text, baseVersion))
      throw new Error("Goal changed on disk. Reload saved version before saving.");
    this.adapter.publishStateChanged(id);
    return this.readContext(id, "goal");
  }
  async enable(id: string, threads: ModelChoice): Promise<boolean> {
    if (this.isEnabled(id)) return false;
    const path = this.path(id);
    await mkdir(join(path, "memory"), { recursive: true, mode: 0o700 });
    await mkdir(join(path, "roles"), { recursive: true, mode: 0o700 });
    for (const [file, text] of [["goal.md", "# Project goal\n"], ["instructions.md", "# Project instructions\n"], ["memory/MEMORY.md", "# Memory index\n"]]) {
      try { await writeFile(join(path, file!), text!, { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    try { await lstat(join(path, "project.json")); await this.read(id); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.save({ version: 1, projectId: id, coordinator: { providerId: "claude-code", model: "claude-opus-5-5", effort: "low" },
        threads, coordinatorThreadId: null, paused: false, caps: { ...DEFAULT_CAPS }, createdAt: new Date().toISOString() });
    }
    await this.setEnabled(id,true);
    await this.refresh(id);
    return true;
  }
  async disable(id: string): Promise<void> {
    idSchema.parse(id);
    return authorityFence(this.adapter).revoke('transition',id,()=>this.disableOwned(id));
  }
  private async disableOwned(id:string):Promise<void>{
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    const previous = this.configs.get(id)?.coordinatorThreadId ?? null;
    await this.setEnabled(id,false);
    this.configs.delete(id); this.coordinators.delete(id); this.pointers.delete(id);
    this.watchers.get(id)?.close(); this.watchers.delete(id);
    if (previous) this.onCoordinatorChanged(id, previous);
    this.adapter.publishStateChanged(id);
  }
  // A role is free text. Only a simple identifier maps to a file.
  private roleFile(id: string, role: string): string | null { return /^[a-zA-Z0-9_-]+$/.test(role) ? join(this.path(id), "roles", `${role}.md`) : null; }
  async role(id: string, role: string): Promise<string | null> {
    const file = this.roleFile(id, role);
    if (!file) return null;
    try {
      if ((await lstat(file)).isSymbolicLink()) throw new Error("Role file must not be a symlink");
      const text = await readFile(file, "utf8");
      if (text.length > 32000) throw new Error("Role file exceeds 32,000 characters");
      return text;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  /** The same checks as `role` for a configure callback, which cannot await: the role file's path, null when there is none; throws when it is unsafe. */
  roleFileSync(id: string, role: string): string | null {
    const file = this.roleFile(id, role);
    if (!file) return null;
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error("Role file must not be a symlink");
      // Bound the synchronous read: 32,000 characters are at most 128,000 UTF-8 bytes.
      if (!stat.isFile() || stat.size > 128_000) throw new Error("Role file is not a regular file or is too large");
      if (readFileSync(file, "utf8").length > 32000) throw new Error("Role file exceeds 32,000 characters");
      return file;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  dispose(): void { this.disposed = true; for (const watcher of this.watchers.values()) watcher.close(); this.watchers.clear(); }
}
