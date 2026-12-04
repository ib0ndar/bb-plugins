import { adoptLegacyOutcomes } from './legacy-outcomes';
import { OperationScheduler } from './operation-scheduler';
import { authorityFence } from './authority-fence';
import { restartEnvelope } from "./service-events";
// Coordinator rotation (openspec/changes/coordinator-rotation): after a coordinator turn ends at 150,000 context tokens or more, the plugin
// writes a deterministic handoff into the brain and restarts the Project chat on the same thread, at the first safe point.
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { HANDOFF_MAX_BYTES, RUNNING_CHILD_STATUSES, KV_KEYS as K, type ChildInputEvent, type ProjectConfig, type RotationState, type ServerAdapter, type ThreadInfo } from "../types";
import type { BrainStore } from "./brain";
import { reconcileCoordinatorLabel, transitionKey } from "./coordinator";
import { countInbox } from "./memory-inbox";
import type { OwnerTurnLatch } from "./owner-turn";
import type { Router } from "./router";
import { collectContinuity, writeContinuity } from './rotation-continuity';
import type { DirectionQueueService } from './direction-queue';

export const ROTATION_THRESHOLD_TOKENS = 150_000;
/** The owner's last project-chat message must be at least this old. */
export const OWNER_QUIET_MS = 10 * 60_000;
export const ROTATION_COOLDOWN_MS = 60 * 60_000;
export { HANDOFF_MAX_BYTES } from "../types";
export const HANDOFF_KEEP = 3;
export const HANDOFF_DIR = "handoff";
export const OWNER_MESSAGES = 10;
const OWNER_TEXT_MAX = 8000;
const REPLY_MAX = 3000;
const STRUCTURE_MAX = 7000;
const LINE_MAX = 300;
const SAMPLES_MAX = 600;
const WINDOW_MS = 7 * 24 * 3600_000;

export interface RotationLimits { thresholdTokens: number; ownerQuietMs: number; cooldownMs: number }
const DEFAULT_LIMITS: RotationLimits = { thresholdTokens: ROTATION_THRESHOLD_TOKENS, ownerQuietMs: OWNER_QUIET_MS, cooldownMs: ROTATION_COOLDOWN_MS };

// ----- decision (pure) -------------------------------------------------------------------------------------------------------------------

export interface RotationFacts {
  /** Context tokens at turn end; null when the provider reports none. */
  usedTokens: number | null;
  /** A native question is pending on the coordinator. */
  pendingQuestion: boolean;
  /** The turn that ended carried the owner's own message. */
  ownerTurn: boolean;
  lastOwnerAt: number | null;
  lastRotatedAt: number | null;
  now: number;
}
export type RotationVerdict = { rotate: true } | { rotate: false; reason: "unavailable" | "below-threshold" | "owner-question" | "owner-turn" | "owner-recent" | "cooldown" };

/** The threshold alone says "rotate someday"; the other conditions pick the first turn end where losing the live dialogue costs nothing. */
export function decideRotation(f: RotationFacts, limits: RotationLimits = DEFAULT_LIMITS): RotationVerdict {
  if (f.usedTokens === null) return { rotate: false, reason: "unavailable" };
  if (f.usedTokens < limits.thresholdTokens) return { rotate: false, reason: "below-threshold" };
  if (f.pendingQuestion) return { rotate: false, reason: "owner-question" };
  if (f.ownerTurn) return { rotate: false, reason: "owner-turn" };
  if (f.lastOwnerAt !== null && f.now - f.lastOwnerAt < limits.ownerQuietMs) return { rotate: false, reason: "owner-recent" };
  if (f.lastRotatedAt !== null && f.now - f.lastRotatedAt < limits.cooldownMs) return { rotate: false, reason: "cooldown" };
  return { rotate: true };
}

const limitsSchema = z.object({ thresholdTokens: z.number().int().min(1), ownerQuietMs: z.number().int().min(0), cooldownMs: z.number().int().min(0) }).partial().strict();
/**
 * Lab-only test hook: the limits are constants everywhere except an isolated lab. A lab root (written by `scripts/lab.sh`) holds `runtime.env`
 * beside its `data/` directory; only there does `<data>/rotation-lab.json`, written by the lab e2e, lower the limits. No other install reads it.
 */
export async function resolveLimits(dataDir: string): Promise<RotationLimits> {
  try {
    await lstat(join(dataDir, "..", "runtime.env"));
    return { ...DEFAULT_LIMITS, ...limitsSchema.parse(JSON.parse(await readFile(join(dataDir, "rotation-lab.json"), "utf8"))) };
  } catch { return DEFAULT_LIMITS; }
}

// ----- handoff (pure render, then file) --------------------------------------------------------------------------------------------------

export interface HandoffRow { id: string; title: string; state?: string; line?: string }
export interface HandoffFacts {
  at: Date; usedTokens: number;
  needsYou: HandoffRow[]; directions: HandoffRow[];
  undelivered: { id: string; title: string; count: number }[];
  inbox: number;
  lastReply: string | null;
  /** Oldest first. */
  ownerMessages: { at: number; text: string }[];
  continuity?: { path: string; bytes: number; sha256: string };
}

const oneLine = (s: string) => s.replace(/\s+/gu, " ").trim();
const clamp = (s: string, max: number) => s.length <= max ? s : `${s.slice(0, max - 1)}…`;
const stamp = (at: Date) => at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const rowLine = (r: HandoffRow) => clamp(`- ${oneLine(r.title)}${r.state ? ` [${r.state}]` : ""}${r.line ? ` — ${oneLine(r.line)}` : ""} @thread:${r.id}`, LINE_MAX);

/** Lines that fit `budget` characters; the rest is replaced by one line naming how many were cut. */
function fit(lines: string[], budget: number): string[] {
  const out: string[] = []; let used = 0;
  for (let i = 0; i < lines.length; i++) {
    if (used + lines[i]!.length + 1 > budget) { out.push(`- … ${lines.length - i} more cut`); break; }
    out.push(lines[i]!); used += lines[i]!.length + 1;
  }
  return out;
}

/** The handoff text, at most `HANDOFF_MAX_BYTES`. Oldest owner messages are cut first; every cut is named in the file. */
export function renderHandoff(f: HandoffFacts): string {
  const head = [`# Coordinator handoff — ${f.at.toISOString()}`, "",
    `WProjects refreshed this chat because its context reached ${f.usedTokens.toLocaleString("en-US")} tokens. Built by the plugin from project state and chat messages; no model wrote it. Brain files, threads and routing are unchanged.`, "",
    ...(f.continuity ? ['## Complete continuity record', `Manifest: ${f.continuity.path}`, `SHA-256: ${f.continuity.sha256}; bytes: ${f.continuity.bytes}`, 'Read the full manifest for queue order, claims, open lines and native question references. This short view can be truncated.', ''] : [])];
  let budget = STRUCTURE_MAX;
  const structure: string[] = [];
  const section = (title: string, lines: string[], empty: string) => {
    const shown = fit(lines, Math.max(budget, 120));
    budget -= shown.reduce((n, l) => n + l.length + 1, 0);
    structure.push(`## ${title}`, ...(shown.length ? shown : [empty]), "");
  };
  section(`Needs you (${f.needsYou.length})`, f.needsYou.map(rowLine), "- none");
  section(`Directions (${f.directions.length})`, f.directions.map(rowLine), "- none");
  section(`Undelivered digests (${f.undelivered.reduce((n, d) => n + d.count, 0)})`, f.undelivered.map(d => clamp(`- ${oneLine(d.title)}: ${d.count} @thread:${d.id}`, LINE_MAX)), "- none");
  structure.push("## Memory inbox", `${f.inbox} pending proposal${f.inbox === 1 ? "" : "s"} (memory/inbox).`, "");
  const reply = f.lastReply?.trim()
    ? ["## Your last reply", f.lastReply.length > REPLY_MAX ? `${f.lastReply.trim().slice(0, REPLY_MAX)}\n[cut: ${f.lastReply.length - REPLY_MAX} characters of the reply]` : f.lastReply.trim(), ""]
    : ["## Your last reply", "none", ""];
  const fixed = [...head, ...structure, ...reply].join("\n").length + 1;
  let room = HANDOFF_MAX_BYTES - fixed - 200; // 200: the messages heading and the cut note
  const shown: string[] = []; let included = 0;
  for (let i = f.ownerMessages.length - 1; i >= 0; i--) {
    const m = f.ownerMessages[i]!;
    const block = `### ${new Date(m.at).toISOString()}\n${m.text.trim()}\n`;
    if (block.length <= room) { shown.unshift(block); room -= block.length + 1; included++; continue; }
    if (included === 0 && room > 200) { // the newest message alone is too long: keep its start, say so
      const keep = room - 120;
      shown.unshift(`### ${new Date(m.at).toISOString()}\n${m.text.trim().slice(0, keep)}\n[cut: ${m.text.trim().length - keep} characters of this message]\n`);
      included++;
    }
    break;
  }
  const cut = f.ownerMessages.length - included;
  const messages = [`## Owner's last messages (oldest first; ${included} shown${cut ? `, ${cut} older cut for length` : ""})`, ...(shown.length ? shown : ["none"])];
  const text = [...head, ...structure, ...reply, ...messages].join("\n");
  if (Buffer.byteLength(text, 'utf8') <= HANDOFF_MAX_BYTES) return text;
  const suffix='\n[cut: UTF-8 byte limit]';
  const limit=HANDOFF_MAX_BYTES-Buffer.byteLength(suffix,'utf8');
  const kept:string[]=[];let bytes=0;
  for(const character of text){const size=Buffer.byteLength(character,'utf8');if(bytes+size>limit)break;kept.push(character);bytes+=size;}
  return kept.join('')+suffix;
}

const HANDOFF_FILE = /^(\d{8}T\d{6}Z)(-\d+)?\.md$/;
async function handoffDir(brain: string): Promise<string> {
  const dir = join(brain, HANDOFF_DIR);
  try { if (!(await lstat(dir)).isDirectory()) throw new Error("Handoff path is not a directory"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; await mkdir(dir, { mode: 0o700 }); }
  return dir;
}

/** Writes `handoff/<UTC time>.md` and returns its file name. */
export async function writeHandoff(brain: string, facts: HandoffFacts): Promise<string> {
  const dir = await handoffDir(brain);
  const body = renderHandoff(facts);
  for (let n = 0; n < 100; n++) {
    const name = `${stamp(facts.at)}${n ? `-${n}` : ""}.md`;
    try {
      const file = await open(join(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(body); } finally { await file.close(); }
      return name;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  throw new Error("Could not allocate a handoff file name");
}

/** Keeps the newest `keep` handoff files; only files this module names are ever removed. */
export async function pruneHandoffs(brain: string, keep = HANDOFF_KEEP): Promise<string[]> {
  const dir = join(brain, HANDOFF_DIR);
  const names = (await readdir(dir, { withFileTypes: true })).filter(e => e.isFile() && HANDOFF_FILE.test(e.name)).map(e => e.name)
    .sort((a, b) => { const [x, y] = [HANDOFF_FILE.exec(a)!, HANDOFF_FILE.exec(b)!]; return x[1]! < y[1]! ? -1 : x[1]! > y[1]! ? 1 : Number((x[2] ?? "-0").slice(1)) - Number((y[2] ?? "-0").slice(1)); });
  const old = names.slice(0, Math.max(0, names.length - keep));
  for (const name of old) await unlink(join(dir, name));
  return old;
}

// ----- service ---------------------------------------------------------------------------------------------------------------------------

interface OwnerMessage { at: number; text: string }
interface RotationRecord { lastRotatedAt?: number; lastHandoff?: string; rotationTimes?: number[]; unavailable?: boolean }
type Sample = [at: number, usedTokens: number];

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;

export interface RotationDeps {
  adapter: ServerAdapter; brain: BrainStore; router: Router; ownerTurn: OwnerTurnLatch;
  now: () => number; logError: (error: unknown) => void;
  queues: DirectionQueueService['queues'];
  scheduler: OperationScheduler;
  closing: () => boolean;
}

/** Preparation is unkeyed; the scheduler retains its lifetime through final commit. */
export class Rotation {
  /** The latest owner message or owner-turn end per thread, in memory; a reload forgets it and the stored message ring still guards the quiet window. */
  private readonly ownerSeen = new Map<string, number>();
  private readonly active = new Set<string>();
  private readonly generations = new Map<string,number>();
  private readonly pending = new Map<string,{thread:ThreadInfo;lastReply:string|null}>();

  noteThreadActivity(threadId:string) {
    if(this.active.has(threadId))this.generations.set(threadId,(this.generations.get(threadId)??0)+1);
  }

  private fresh<T>(run:()=>Promise<T>):Promise<T> {
    return this.a.commitScope?this.a.commitScope(run):this.a.outsideListingPass?this.a.outsideListingPass(run):run();
  }
  constructor(private d: RotationDeps) {}

  private async stage<T>(thread: ThreadInfo, stage: string, run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    const emit = (phase: string) => { try { this.a.deliveryLog?.('wprojects-rotation-stage '+JSON.stringify({threadId:thread.id,projectId:thread.projectId,stage,phase,at:Date.now(),ms:performance.now()-start})); } catch { /* Diagnostics cannot affect custody. */ } };
    emit('start');
    try { const result = await run(); emit('end'); return result; } catch (error) { emit('error'); throw error; }
  }
  private get a() { return this.d.adapter; }

  private record(projectId: string): Promise<RotationRecord> { return this.a.kvGet<RotationRecord>(K.rotationPrefix + projectId).then(r => r ?? {}); }
  private async ownerMessages(projectId: string): Promise<OwnerMessage[]> { return await this.a.kvGet<OwnerMessage[]>(K.rotationOwnerPrefix + projectId) ?? []; }

  /** Called synchronously (outside the serial queue) by the owner-turn latch: an owner message and the end of an owner's turn both restart the quiet window. */
  noteOwnerActivity(threadId: string): void { this.ownerSeen.set(threadId, this.d.now()); }

  /** The owner's own project-chat messages, kept for the handoff and the quiet check. A message queued behind a turn is recorded when it is dispatched. */
  async recordOwnerInput(event: ChildInputEvent): Promise<void> {
    if (!event.ownerInput || event.turn === "wait" || !event.texts?.length) return;
    if (this.d.brain.cachedConfig(event.projectId)?.coordinatorThreadId !== event.threadId) return;
    const at = this.d.now();
    const ring = [...await this.ownerMessages(event.projectId), ...event.texts.map(text => ({ at, text: text.length > OWNER_TEXT_MAX ? `${text.slice(0, OWNER_TEXT_MAX)} [cut at ${OWNER_TEXT_MAX} characters]` : text }))].slice(-OWNER_MESSAGES);
    await this.a.kvSet(K.rotationOwnerPrefix + event.projectId, ring);
  }

  /** Keep the latest idle; a changed native turn invalidates preparation and gets a trailing pass. */
  async afterTurn(thread: ThreadInfo, lastReply: string | null): Promise<void> {
    this.noteThreadActivity(thread.id);
    this.pending.set(thread.id,{thread,lastReply});
    if (this.active.has(thread.id)) return;
    this.active.add(thread.id);
    try {
      while(this.pending.has(thread.id) && !this.d.closing()) {
        const next=this.pending.get(thread.id)!;this.pending.delete(thread.id);
        const generation=this.generations.get(thread.id)??0;
        const keys=[`project:${thread.projectId}`];
        try {
          await this.d.scheduler.group({label:'rotation',priority:'maintenance',
            claim:{keys,run:()=>this.fresh(async()=>{
              const epoch=authorityFence(this.a).capture(thread.projectId,[thread.id]);
              return {current:()=>epoch()&&(this.generations.get(thread.id)??0)===generation};
            })},
            effect:async claim=>({claim,prepared:await this.prepare(next.thread,next.lastReply,claim.current)}),
            finalize:{keys,run:async (_claim,result)=>this.fresh(async()=>{
              if(result.status==='fulfilled')await this.stage(thread,'finalize',()=>this.commit(next.thread,result.value.prepared,result.value.claim.current));
            })},
          });
        } catch(error){this.d.logError(error);}
      }
    } finally { this.active.delete(thread.id);this.pending.delete(thread.id);this.generations.delete(thread.id); }
  }

  private async prepare(thread: ThreadInfo, lastReply: string | null, current:()=>boolean) {
    const projectId = thread.projectId;
    const config = await this.d.brain.read(projectId, false);
    if (!this.d.brain.isEnabled(projectId) || config.coordinatorThreadId !== thread.id || await this.a.kvGet(transitionKey(projectId))) return;
    const used = await this.stage(thread,'context',()=>this.a.contextUsage(thread.id));
    if(this.d.closing() || !current())return;
    const now = this.d.now(), record = await this.record(projectId);
    const base = {used,now,record};
    if (used === null || config.paused) return base;
    const messages = await this.ownerMessages(projectId);
    const lastOwnerAt = Math.max(messages.at(-1)?.at ?? -Infinity, this.ownerSeen.get(thread.id) ?? -Infinity);
    const verdict = decideRotation({ usedTokens: used, pendingQuestion: false, ownerTurn: this.d.ownerTurn.active(thread.id),
      lastOwnerAt: Number.isFinite(lastOwnerAt) ? lastOwnerAt : null, lastRotatedAt: record.lastRotatedAt ?? null, now }, await resolveLimits(this.d.brain.dataDir));
    if (!verdict.rotate || !await this.stage(thread,'quiet',()=>this.quiet(thread.id))) return base;
    await this.stage(thread,'legacy',()=>adoptLegacyOutcomes(this.d.router.outcomes,this.a,projectId,thread.id,
      job=>this.d.scheduler.run([`project:${projectId}`],()=>this.fresh(async()=>{
        if(!current() || !this.d.brain.isEnabled(projectId) || (await this.d.brain.read(projectId,false)).coordinatorThreadId!==thread.id || await this.a.kvGet(transitionKey(projectId)))throw Error('Rotation preparation revoked');
        await job();
      }),{label:'rotation-legacy',priority:'maintenance'})));
    if(this.d.closing() || !current())return;
    const facts = await this.stage(thread,'facts',()=>this.facts(config,thread,used,lastReply,messages,new Date(now)));
    if(this.d.closing() || !current())return;
    const name = await this.stage(thread,'handoff',()=>writeHandoff(this.d.brain.path(projectId),facts));
    await pruneHandoffs(this.d.brain.path(projectId)).catch(this.d.logError);
    const seed = await restartEnvelope(this.d.brain.path(projectId),join(this.d.brain.path(projectId),HANDOFF_DIR,name),{usedTokens:used,language:config.coordinator.language});
    return {...base,name,seed};
  }

  private async commit(thread: ThreadInfo, prepared: Awaited<ReturnType<Rotation['prepare']>>, current:()=>boolean) {
    if (!prepared || this.d.closing() || !current() || !this.d.brain.isEnabled(thread.projectId)) return;
    const projectId=thread.projectId, config=await this.d.brain.read(projectId,false);
    if (config.coordinatorThreadId!==thread.id || await this.a.kvGet(transitionKey(projectId))) return;
    const {used,now}=prepared;
    let record=await this.record(projectId);
    if (used===null) {
      if (!record.unavailable) { await this.a.kvSet(K.rotationPrefix+projectId,{...record,unavailable:true}); this.a.publishStateChanged(projectId); }
      return;
    }
    const previousSamples=await this.a.kvGet<Sample[]>(K.rotationSamplesPrefix+projectId)??[];
    const samples=[...previousSamples,[now,used] as Sample].slice(-SAMPLES_MAX);
    await this.a.kvSet(K.rotationSamplesPrefix+projectId,samples);
    if(previousSamples.at(-1)?.[1]!==used)this.a.publishStateChanged(projectId);
    if(record.unavailable){const {unavailable:_gone,...rest}=record;record=rest;await this.a.kvSet(K.rotationPrefix+projectId,rest);this.a.publishStateChanged(projectId);}
    if (!('name' in prepared) || config.paused) return;
    const messages=await this.ownerMessages(projectId);
    const lastOwnerAt=Math.max(messages.at(-1)?.at??-Infinity,this.ownerSeen.get(thread.id)??-Infinity);
    const verdict=decideRotation({usedTokens:used,pendingQuestion:false,ownerTurn:this.d.ownerTurn.active(thread.id),
      lastOwnerAt:Number.isFinite(lastOwnerAt)?lastOwnerAt:null,lastRotatedAt:record.lastRotatedAt??null,now:this.d.now()},await resolveLimits(this.d.brain.dataDir));
    if (!verdict.rotate || lastOwnerAt>now || !await this.stage(thread,'commit-quiet',()=>this.quiet(thread.id)) || !current()) return;
    const previous=await this.a.kvGet<RotationRecord>(K.rotationPrefix+projectId);
    await this.a.kvSet(K.rotationPrefix+projectId,{...record,lastRotatedAt:now,lastHandoff:`${HANDOFF_DIR}/${prepared.name}`,rotationTimes:[...record.rotationTimes??[],now].filter(t=>t>now-WINDOW_MS).slice(-100)} satisfies RotationRecord);
    if (!current() || this.d.closing() || this.d.ownerTurn.active(thread.id) || (this.ownerSeen.get(thread.id)??-Infinity)>now) {
      // No restart was attempted: restore the exact prior record while still owning project:.
      if(previous===undefined)await this.a.kvDelete(K.rotationPrefix+projectId);
      else await this.a.kvSet(K.rotationPrefix+projectId,previous);
      return;
    }
    // The mutating host restart retains project ownership through its actual receipt.
    try { await this.stage(thread,'restart',()=>this.a.restartCoordinator(thread.id,JSON.stringify(prepared.seed))); } catch(error){this.d.logError(error);}
    try { await reconcileCoordinatorLabel(this.a,this.d.brain,projectId); } catch(error){this.d.logError(error);}
    this.a.publishStateChanged(projectId);
  }

  private async quiet(threadId: string): Promise<boolean> {
    try {
      const signals = await this.a.idleSignals(threadId), live = await this.a.getThread(threadId);
      return !!live && !RUNNING_CHILD_STATUSES.includes(live.status) && !signals.pending && !signals.busy;
    } catch { return false; }
  }

  private async facts(config: ProjectConfig, thread: ThreadInfo, used: number, lastReply: string | null, ownerMessages: OwnerMessage[], at: Date): Promise<HandoffFacts> {
    const children = await this.stage(thread,'children',()=>this.a.listChildren(thread.id, thread.projectId, thread));
    // Read-only capture after separately admitted legacy adoption units.
    const { model, outcomes, projection } = await this.stage(thread,'state',()=>this.d.router.readState(config, children, undefined, undefined, { helperProgress: false }));
    const own = (rows: typeof model.needsYou) => rows.filter(r => !r.earlier);
    const row = (r: (typeof model.needsYou)[number], withState: boolean): HandoffRow => ({ id: r.id, title: r.title, ...(withState ? { state: r.state } : {}), ...(r.resultLine ? { line: r.resultLine } : {}) });
    const directions = own([...model.needsYou, ...model.failed, ...model.waiting, ...model.working, ...model.ready, ...model.quiet]);
    const titles = new Map([...directions, ...model.resolved].map(r => [r.id, r.title]));
    const counts = await this.d.router.outboxCounts(thread.id,new Set(),thread.projectId,projection);
    const continuity = await this.stage(thread,'continuity',async()=>writeContinuity(this.d.brain.path(thread.projectId), await collectContinuity({
      adapter: this.a, outcomes: this.d.router.outcomes, queues: this.d.queues,
      brain: this.d.brain.path(thread.projectId), coordinator: thread, children,
      directions: directions.map(r => row(r, true)), now: at.getTime(),
    })));
    return { at, usedTokens: used,
      continuity,
      needsYou: own(model.needsYou).map(r => ({ id: r.id, title: r.title, line: this.d.router.reason(r) })),
      directions: directions.map(r => row(r, true)),
      undelivered: Object.entries(counts).map(([id, count]) => ({ id, title: titles.get(id) ?? id, count })),
      inbox: await countInbox(this.d.brain.path(thread.projectId)).catch(() => 0),
      lastReply, ownerMessages };
  }

  /** Rotation facts for the project state and the seven-day metric. */
  async state(projectId: string): Promise<RotationState> {
    const [record, samples] = await Promise.all([this.record(projectId), this.a.kvGet<Sample[]>(K.rotationSamplesPrefix + projectId)]);
    const now = this.d.now();
    const recent = (samples ?? []).filter(s => s[0] >= now - WINDOW_MS).map(s => s[1]).sort((x, y) => x - y);
    const last = samples?.at(-1);
    return { status: record.unavailable ? "unavailable" : "ready", ...(last ? { usedTokens: last[1] } : {}),
      ...(record.lastRotatedAt !== undefined ? { lastRotatedAt: record.lastRotatedAt } : {}), ...(record.lastHandoff ? { lastHandoff: record.lastHandoff } : {}),
      rotations7d: (record.rotationTimes ?? []).filter(t => t >= now - WINDOW_MS).length, samples7d: recent.length,
      ...(recent.length ? { contextP50: percentile(recent, 0.5), contextP90: percentile(recent, 0.9) } : {}) };
  }
}
