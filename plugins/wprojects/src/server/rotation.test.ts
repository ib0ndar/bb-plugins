import { authorityFence } from './authority-fence';
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainStore } from "./brain";
import { Protocol } from "./protocol";
import { envelopeRecord } from "./outcome-delivery";
import { decideRotation, HANDOFF_MAX_BYTES, OWNER_QUIET_MS, pruneHandoffs, renderHandoff, resolveLimits, ROTATION_COOLDOWN_MS, ROTATION_THRESHOLD_TOKENS, writeHandoff, type HandoffFacts, type RotationFacts } from "./rotation";
import type { ChildInputEvent, ServerAdapter, ThreadInfo } from "../types";
import type { ContinuityDeps } from "./rotation-continuity";
import { OUTCOME_PREFIXES, type OutcomeRecord } from "./outcomes";

/** Every stored outcome record: a test-only full read. */
const records = (kv: Map<string, unknown>) => [...kv.entries()].filter(([k]) => k.startsWith(OUTCOME_PREFIXES.record)).map(([, v]) => v as OutcomeRecord);

const dirs: string[] = [];
const stores: BrainStore[] = [];
afterEach(async () => { stores.forEach(s => s.dispose()); stores.length = 0; for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), "wprojects-rotation-")); dirs.push(d); return d; };
const thread = (id: string, parentThreadId: string | null = null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_test", title: id === "coordinator" ? "Project chat" : `Title of ${id}`, providerId: "claude-code", model: "m", permissionMode: "full", status: "idle", environmentId: "env", turn: 10, updatedAt: 1000, createdAt: 1000 });

// ----- the decision --------------------------------------------------------------------------------------------------------------------

const safe: RotationFacts = { usedTokens: 162_000, pendingQuestion: false, ownerTurn: false, lastOwnerAt: null, lastRotatedAt: null, now: 10_000_000 };
describe("decideRotation", () => {
  it("rotates at 150,000 tokens and above when every condition holds", () => {
    expect(decideRotation(safe)).toEqual({ rotate: true });
    expect(decideRotation({ ...safe, usedTokens: ROTATION_THRESHOLD_TOKENS })).toEqual({ rotate: true });
  });
  it.each([
    ["below the threshold", { usedTokens: ROTATION_THRESHOLD_TOKENS - 1 }, "below-threshold"],
    ["usage unavailable", { usedTokens: null }, "unavailable"],
    ["a native question is pending", { pendingQuestion: true }, "owner-question"],
    ["an owner turn is in progress", { ownerTurn: true }, "owner-turn"],
    ["the owner wrote 3 minutes ago", { lastOwnerAt: safe.now - 3 * 60_000 }, "owner-recent"],
    ["the owner wrote just under 10 minutes ago", { lastOwnerAt: safe.now - OWNER_QUIET_MS + 1 }, "owner-recent"],
    ["a rotation ran 59 minutes ago", { lastRotatedAt: safe.now - ROTATION_COOLDOWN_MS + 60_000 }, "cooldown"],
  ] as const)("does not rotate when %s", (_name, patch, reason) => {
    expect(decideRotation({ ...safe, ...patch })).toEqual({ rotate: false, reason });
  });
  it("rotates once the quiet window and the cooldown have passed", () => {
    expect(decideRotation({ ...safe, lastOwnerAt: safe.now - OWNER_QUIET_MS, lastRotatedAt: safe.now - ROTATION_COOLDOWN_MS })).toEqual({ rotate: true });
  });
});

// ----- the handoff text and files -----------------------------------------------------------------------------------------------------

const facts = (patch: Partial<HandoffFacts> = {}): HandoffFacts => ({ at: new Date("2026-11-05T14:32:00Z"), usedTokens: 162_000,
  needsYou: [{ id: "thr_a", title: "Fix login", line: "a question" }],
  directions: [{ id: "thr_a", title: "Fix login", state: "needsYou", line: "Waiting on the owner" }, { id: "thr_b", title: "Docs", state: "working" }],
  undelivered: [{ id: "thr_b", title: "Docs", count: 2 }],
  inbox: 3, lastReply: "Done with the plan.",
  ownerMessages: [{ at: Date.parse("2026-11-05T14:00:00Z"), text: "first" }, { at: Date.parse("2026-11-05T14:10:00Z"), text: "second" }], ...patch });
describe("renderHandoff", () => {
  it("names every required part", () => {
    const text = renderHandoff(facts());
    expect(text).toContain("162,000 tokens");
    expect(text).toContain("## Needs you (1)");
    expect(text).toContain("- Fix login — a question @thread:thr_a");
    expect(text).toContain("- Fix login [needsYou] — Waiting on the owner @thread:thr_a");
    expect(text).toContain("## Undelivered digests (2)");
    expect(text).toContain("- Docs: 2 @thread:thr_b");
    expect(text).toContain("3 pending proposals");
    expect(text).toContain("Done with the plan.");
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
    expect(text).toContain("2 shown");
  });
  it("is deterministic", () => { expect(renderHandoff(facts())).toBe(renderHandoff(facts())); });
  it("cuts the oldest owner messages first and says how many", () => {
    const long = (n: number) => ({ at: 1_700_000_000_000 + n * 60_000, text: `message ${n} ` + "x".repeat(3000) });
    const text = renderHandoff(facts({ ownerMessages: Array.from({ length: 10 }, (_, i) => long(i)) }));
    expect(text.length).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
    expect(text).toMatch(/\d+ older cut for length/);
    expect(text).toContain("message 9 ");
    expect(text).not.toContain("message 0 ");
    const shown = Number(/(\d+) shown/.exec(text)![1]); const cut = Number(/(\d+) older cut/.exec(text)![1]);
    expect(shown + cut).toBe(10);
  });
  it("keeps the start of a newest message that alone exceeds the bound, and names the cut", () => {
    const text = renderHandoff(facts({ ownerMessages: [{ at: 1_700_000_000_000, text: "BEGIN " + "y".repeat(40_000) }] }));
    expect(text.length).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
    expect(text).toContain("BEGIN ");
    expect(text).toMatch(/\[cut: \d+ characters of this message\]/);
  });
  it("bounds a long reply and a long list of directions, each with its cut named", () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `thr_${i}`, title: `Direction ${i} ` + "t".repeat(100), state: "working" }));
    const text = renderHandoff(facts({ directions: rows, lastReply: "r".repeat(9000) }));
    expect(text.length).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
    expect(text).toMatch(/- … \d+ more cut/);
    expect(text).toMatch(/\[cut: 6000 characters of the reply\]/);
    expect(text).toContain("## Owner's last messages");
  });
});

describe("handoff files", () => {
  it("writes handoff/<UTC time>.md and keeps the newest three", async () => {
    const brain = await tmp();
    const names: string[] = [];
    for (let i = 0; i < 4; i++) { names.push(await writeHandoff(brain, facts({ at: new Date(Date.UTC(2026, 10, 5, 14, 30 + i)) }))); await pruneHandoffs(brain); }
    expect(names[0]).toBe("20261105T143000Z.md");
    expect((await readdir(join(brain, "handoff"))).sort()).toEqual(names.slice(1));
    expect(await readFile(join(brain, "handoff", names[3]!), "utf8")).toContain("# Coordinator handoff");
  });
  it("gives two handoffs of the same second distinct names and prunes in time order", async () => {
    const brain = await tmp(); const at = new Date("2026-11-05T14:32:00Z");
    const a = await writeHandoff(brain, facts({ at })); const b = await writeHandoff(brain, facts({ at })); const c = await writeHandoff(brain, facts({ at: new Date("2026-11-05T14:33:00Z") }));
    const d = await writeHandoff(brain, facts({ at: new Date("2026-11-05T14:34:00Z") }));
    expect([a, b]).toEqual(["20261105T143200Z.md", "20261105T143200Z-1.md"]);
    expect(await pruneHandoffs(brain)).toEqual([a]);
    expect((await readdir(join(brain, "handoff"))).sort()).toEqual([b, c, d].sort());
  });
  it("never removes a file it did not name, and refuses a symlinked handoff folder", async () => {
    const brain = await tmp(); await mkdir(join(brain, "handoff"));
    await writeFile(join(brain, "handoff", "notes.md"), "mine");
    for (let m = 0; m < 5; m++) await writeHandoff(brain, facts({ at: new Date(Date.UTC(2026, 10, 5, 14, m)) }));
    await pruneHandoffs(brain);
    expect(await readdir(join(brain, "handoff"))).toContain("notes.md");
    const other = await tmp(); const target = await tmp(); await symlink(target, join(other, "handoff"));
    await expect(writeHandoff(other, facts())).rejects.toThrow();
    expect(await readdir(target)).toEqual([]);
  });
});

describe("resolveLimits (lab-only hook)", () => {
  it("lowers the limits only inside a lab root that holds runtime.env", async () => {
    const root = await tmp(); const data = join(root, "data"); await mkdir(data);
    await writeFile(join(data, "rotation-lab.json"), JSON.stringify({ thresholdTokens: 1, ownerQuietMs: 0 }));
    expect(await resolveLimits(data)).toMatchObject({ thresholdTokens: ROTATION_THRESHOLD_TOKENS, ownerQuietMs: OWNER_QUIET_MS });
    await writeFile(join(root, "runtime.env"), "x=1");
    expect(await resolveLimits(data)).toEqual({ thresholdTokens: 1, ownerQuietMs: 0, cooldownMs: ROTATION_COOLDOWN_MS });
  });
  it("ignores a malformed file", async () => {
    const root = await tmp(); const data = join(root, "data"); await mkdir(data); await writeFile(join(root, "runtime.env"), "x=1");
    await writeFile(join(data, "rotation-lab.json"), JSON.stringify({ thresholdTokens: "low", extra: 1 }));
    expect((await resolveLimits(data)).thresholdTokens).toBe(ROTATION_THRESHOLD_TOKENS);
  });
});

// ----- the service ---------------------------------------------------------------------------------------------------------------------

async function fixture() {
  const dir = await tmp();
  const kv = new Map<string, unknown>();
  const clock = { now: 1_800_000_000_000 };
  const usage = { value: 162_000 as number | null };
  const signals = { pending: false, busy: false, fail: false };
  const order: string[] = [];
  const brainDir = { path: "" };
  const threads = new Map([["coordinator", thread("coordinator")], ["dir1", thread("dir1", "coordinator")]]);
  const restartCoordinator = vi.fn(async (_id: string, text: string) => {
    const link = JSON.parse(text).handoff.path;
    order.push(`restart:${existsSync(link) ? "handoff-present" : "handoff-missing"}`);
  });
  const port = {
    kvList: vi.fn(async(prefix:string)=>[...kv.keys()].filter(k=>k.startsWith(prefix))),
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
    getThread: vi.fn(async (id: string) => threads.get(id) ?? null),
    listChildren: vi.fn(async () => [threads.get("dir1")!]),
    getMetadata: vi.fn(async (id?: string) => id === "dir1" ? { projectChild: true, coordinatorThreadId: "coordinator", role: "builder" } : { coordinator: true }),
    idleSignals: vi.fn(async () => { if (signals.fail) throw new Error("read failed"); return { pending: signals.pending, busy: signals.busy }; }), isDescendant: vi.fn(async (id:string,ancestor:string) => threads.get(id)?.parentThreadId===ancestor),
    kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
    ensureOutcomePolicy: vi.fn(async()=>true), outcomeHost: vi.fn(async () => ({ seq: 0 })), outcomeHead: vi.fn(async () => 0),
    onceDelivery: { sequence: vi.fn(async () => 0), probe: vi.fn(async () => ({ state: "absent" as const })),
      send: vi.fn(async (s: { target: string; payload?: string; sender?: string }, beforeSend: () => Promise<void>) => { await beforeSend(); await adapter.sendUserMessage(s.target, s.payload!, s.sender); return {}; }) },
    contextUsage: vi.fn(async () => usage.value),
    pendingRequests: vi.fn(async () => []),
    restartCoordinator,
    projectName: vi.fn(async () => "Project chat"), patchMetadata: vi.fn(), threadGraph: vi.fn(async () => []), metadataBatch: vi.fn(async () => ({})), renameThread: vi.fn(),
    publishStateChanged: vi.fn(),
  };
  // The rest of the port is unused here, but every member the continuity capture declares is required.
  const adapter = port satisfies ContinuityDeps['adapter'] as unknown as ServerAdapter;
  const brain = new BrainStore(dir, adapter); stores.push(brain); await brain.init();
  await brain.enable("proj_test", { providerId: "claude-code", model: "m", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "coordinator"; await brain.save(config);
  brainDir.path = brain.path("proj_test");
  const protocol = new Protocol(adapter, brain, async () => "", () => clock.now);
  const idle = (id = "coordinator", text: string | null = "All planned work is delivered.") => protocol.idle({ thread: thread(id), lastAssistantText: text });
  const ownerInput = (patch: Partial<ChildInputEvent> = {}) => protocol.mutate('proj_test',() => protocol.rotation.recordOwnerInput({ projectId: "proj_test", threadId: "coordinator", kind: "owner", ownerInput: true, texts: ["hello"], turn: "start", ...patch }));
  return { adapter, brain, protocol, kv, clock, usage, signals, order, restartCoordinator, idle, ownerInput, config, brainDir, threads };
}
const handoffs = async (f: Awaited<ReturnType<typeof fixture>>) => existsSync(join(f.brainDir.path, "handoff")) ? (await readdir(join(f.brainDir.path, "handoff"))).filter(n => n.endsWith('.md')).sort() : [];

describe('rotation preparation ownership', () => {
  it.each(['context', 'continuity'] as const)('allows project writes while %s is stalled without losing the rotation', async stage => {
    const f=await fixture(); let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    let entered=false;
    if(stage==='context')vi.mocked(f.adapter.contextUsage).mockImplementation(async()=>{entered=true;await gate;return f.usage.value;});
    else vi.mocked(f.adapter.pendingRequests).mockImplementation(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();
    await vi.waitFor(()=>expect(entered).toBe(true));
    let wrote=false;
    const write=f.protocol.mutate('proj_test',async()=>{wrote=true;});
    try { await vi.waitFor(()=>expect(wrote).toBe(true)); }
    finally { release(); }
    await Promise.all([write,idle]);
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
  });
  it.each(['native-hook','live-status'] as const)('does not interrupt an active outcome turn (%s) with empty idle signals',async mode=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(f.adapter.pendingRequests).mockImplementation(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    f.threads.get('coordinator')!.status='active';
    if(mode==='native-hook'){
      f.protocol.ownerTurn.input({threadId:'coordinator',ownerInput:false,turn:'start'});
      f.protocol.ownerTurn.signal({kind:'active',threadId:'coordinator'});
      // Its turn may already have ended before the asynchronous idle hook arrives.
      f.threads.get('coordinator')!.status='idle';
    }
    release();await idle;
    expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
  it('reruns the latest coalesced idle using the new reply and context sample',async()=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(f.adapter.pendingRequests).mockImplementationOnce(async()=>{entered=true;await gate;return [];});
    const idle=f.idle('coordinator','old reply');await vi.waitFor(()=>expect(entered).toBe(true));
    f.protocol.ownerTurn.input({threadId:'coordinator',ownerInput:false,turn:'start'});
    f.protocol.ownerTurn.signal({kind:'active',threadId:'coordinator'});
    f.usage.value=175000;
    await f.idle('coordinator','new outcome reply');
    release();await idle;
    expect(f.adapter.contextUsage).toHaveBeenCalledTimes(2);
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    const path=JSON.parse(f.restartCoordinator.mock.calls[0]![1]).handoff.path;
    const body=await readFile(path,'utf8');expect(body).toContain('new outcome reply');expect(body).not.toContain('old reply');
    expect(JSON.parse(f.restartCoordinator.mock.calls[0]![1]).usedTokens).toBe(175000);
  });
  it('does not apply an old automatic handoff after a manual restart',async()=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(f.adapter.pendingRequests).mockImplementationOnce(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    await mkdir(join(f.brainDir.path,'handoff'),{recursive:true});
    const manual=join(f.brainDir.path,'handoff','manual.md');await writeFile(manual,'manual handoff');
    const result=await f.protocol.invoke('wprojects_restart',{handoff:manual},{projectId:'proj_test',threadId:'coordinator'});
    expect(result).toMatchObject({ok:true});
    release();await idle;
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.restartCoordinator.mock.calls[0]![1]).handoff.path).toBe(manual);
  });
  it('awaits preparation during unload and does not restart from its late result',async()=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(f.adapter.pendingRequests).mockImplementation(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    let disposed=false;const closing=f.protocol.dispose().then(()=>{disposed=true;});
    await Promise.resolve();await Promise.resolve();expect(disposed).toBe(false);
    release();await Promise.all([idle,closing]);
    expect(disposed).toBe(true);expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
  it.each(['pause','replacement','disable'] as const)('rejects prepared rotation after %s',async change=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(f.adapter.pendingRequests).mockImplementationOnce(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    if(change==='disable')await f.brain.disable('proj_test');
    else {if(change==='pause')f.config.paused=true;else f.config.coordinatorThreadId='replacement';await f.brain.save(f.config);}
    release();await idle;expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
  it('keeps project ownership and unload custody until the actual restart receipt',async()=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    f.restartCoordinator.mockImplementationOnce(async()=>{entered=true;await gate;});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    expect(f.protocol.scheduler.owners(['project:proj_test']).map(o=>o.label)).toContain('rotation:final');
    let disposed=false;const closing=f.protocol.dispose().then(()=>{disposed=true;});
    await Promise.resolve();await Promise.resolve();expect(disposed).toBe(false);
    release();await Promise.all([idle,closing]);expect(disposed).toBe(true);
  });
  it('rejects a stale prepared rotation after a transition even when the coordinator ID returns',async()=>{
    const f=await fixture();let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});let entered=false;
    vi.mocked(f.adapter.pendingRequests).mockImplementation(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    await f.protocol.mutate('proj_test',()=>authorityFence(f.adapter).revoke('transition','proj_test',async()=>{}));
    release();await idle;
    expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
  it('runs one trailing pass and rechecks owner activity after preparation',async()=>{
    const f=await fixture();let release!:()=>void;let entered=false;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(f.adapter.pendingRequests).mockImplementation(async()=>{entered=true;await gate;return [];});
    const idle=f.idle();await vi.waitFor(()=>expect(entered).toBe(true));
    await f.idle();
    f.clock.now++;await f.ownerInput();
    release();await idle;
    expect(f.adapter.contextUsage).toHaveBeenCalledTimes(2);
    expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
});

describe('rotation continuity integration', () => {
  it('writes and references the complete manifest before restart', async () => {
    const f = await fixture();
    f.kv.set('dq:proj_test:q', { schema: 1, id: 'q', projectId: 'proj_test', name: 'Next work', createdAt: 1, version: 1,
      items: [{ id: 'queued', title: 'Queued task', role: 'builder', profile: 'builder', addedAt: 1 }] });
    await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    const handoff = JSON.parse(f.restartCoordinator.mock.calls[0]![1]).handoff.path;
    const text = await readFile(handoff, 'utf8');
    const path = /^Manifest: (.+)$/m.exec(text)?.[1];
    expect(path).toBeTruthy();
    const manifest = JSON.parse(await readFile(path!, 'utf8'));
    expect(manifest.queues[0].items[0].id).toBe('queued');
    expect(manifest.directions.map((r: { id: string }) => r.id)).toContain('dir1');
  });
  it('does not clear context if complete native question custody cannot be captured', async () => {
    const f = await fixture();
    vi.mocked(f.adapter.pendingRequests).mockRejectedValue(new Error('unreadable native requests'));
    await f.idle();
    expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
});

describe("Rotation service", () => {
  it("rotates at the threshold: the handoff exists before the restart, on the same thread, with a visible line that links it", async () => {
    const f = await fixture();
    await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    expect(f.order).toEqual(["restart:handoff-present"]);
    const [id, text] = f.restartCoordinator.mock.calls[0]!;
    expect(id).toBe("coordinator");
    const files = await handoffs(f);
    expect(files).toHaveLength(1);
    expect(JSON.parse(text)).toMatchObject({schema:'wprojects.restart/1',usedTokens:162000,handoff:{path:join(f.brainDir.path,'handoff',files[0]!)}});
    const body = await readFile(join(f.brainDir.path, "handoff", files[0]!), "utf8");
    expect(body).toContain("Title of dir1");
    expect(body).toContain("All planned work is delivered.");
    expect((await f.protocol.rotation.state("proj_test"))).toMatchObject({ status: "ready", lastHandoff: `handoff/${files[0]}`, rotations7d: 1, usedTokens: 162_000 });
    expect(f.brain.cachedConfig("proj_test")!.coordinatorThreadId).toBe("coordinator");
  });
  it("keeps Earlier rows in every state out of the coordinator handoff", async () => {
    const f = await fixture();
    const legacy = [
      {...thread("legacy-failed", "coordinator"), status:"error" as const},
      {...thread("legacy-working", "coordinator"), status:"active" as const},
      {...thread("legacy-review", "coordinator"), updatedAt:f.clock.now},
      thread("legacy-quiet", "coordinator"), thread("legacy-waiting", "coordinator"), thread("legacy-question", "coordinator"),
    ];
    for (const row of legacy) f.threads.set(row.id,row);
    vi.mocked(f.adapter.listChildren).mockResolvedValue([f.threads.get("dir1")!,...legacy]);
    vi.mocked(f.adapter.idleSignals).mockImplementation(async id => ({pending:id==="legacy-question",busy:false,queuedWork:id==="legacy-waiting"?"waiting":"none"}));
    await f.idle();
    const body = await readFile(join(f.brainDir.path,"handoff",(await handoffs(f))[0]!),"utf8");
    expect(body).toContain("Title of dir1");
    for (const row of legacy) expect(body).not.toContain(row.title);
  });
  it("adds the project's reply language to the first message", async () => {
    const f = await fixture(); f.config.coordinator.language = "Russian"; await f.brain.save(f.config);
    await f.idle();
    expect(JSON.parse(f.restartCoordinator.mock.calls[0]![1]).language).toBe("Russian");
  });
  it("does nothing below the threshold, but records the sample", async () => {
    const f = await fixture(); f.usage.value = 149_999;
    await f.idle();
    expect(f.restartCoordinator).not.toHaveBeenCalled();
    expect(await handoffs(f)).toEqual([]);
    expect(await f.protocol.rotation.state("proj_test")).toMatchObject({ samples7d: 1, contextP50: 149_999 });
  });
  it("ignores a direction's turn end", async () => {
    const f = await fixture();
    await f.idle("dir1");
    expect(f.adapter.contextUsage).not.toHaveBeenCalled(); expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
  it("waits while the owner is talking and rotates at a later turn end", async () => {
    const f = await fixture();
    await f.ownerInput(); f.clock.now += 3 * 60_000;
    await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.clock.now += 8 * 60_000;
    await f.idle(); expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    expect(await readFile(join(f.brainDir.path, "handoff", (await handoffs(f))[0]!), "utf8")).toContain("hello");
  });
  it("waits while a native question is pending or an owner turn is in progress", async () => {
    const f = await fixture();
    f.signals.pending = true; await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.signals.pending = false;
    f.protocol.ownerTurn.input({ threadId: "coordinator", ownerInput: true, turn: "start", texts: ["hi"] }); f.protocol.ownerTurn.signal({ kind: "active", threadId: "coordinator" });
    await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.protocol.ownerTurn.idle("coordinator", undefined);
    f.clock.now += 11 * 60_000; // the end of an owner turn restarts the quiet window
    await f.idle(); expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
  });
  it("counts the end of a long owner turn as owner activity, so the owner can read the reply", async () => {
    const f = await fixture();
    f.protocol.ownerTurn.input({ threadId: "coordinator", ownerInput: true, turn: "start", texts: ["long task"] }); f.protocol.ownerTurn.signal({ kind: "active", threadId: "coordinator" });
    f.clock.now += 40 * 60_000; // the owner's turn ran far longer than the quiet window
    f.protocol.ownerTurn.onIdle({ thread: { ...thread("coordinator"), updatedAt: f.clock.now }, lastAssistantText: "done" });
    await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.clock.now += 11 * 60_000;
    await f.idle(); expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
  });
  it("does not rotate while the coordinator has queued or background work, or when that cannot be read", async () => {
    const f = await fixture();
    f.signals.busy = true; await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.signals.busy = false; f.signals.fail = true; await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.signals.fail = false; await f.idle(); expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
  });
  it("reads the live thread only once the other conditions say rotate", async () => {
    const f = await fixture(); f.usage.value = 10_000;
    await f.idle(); expect(f.adapter.idleSignals).not.toHaveBeenCalled();
  });
  it("gives up the restart when the owner writes while the handoff is being prepared", async () => {
    const f = await fixture();
    vi.mocked(f.adapter.listChildren).mockImplementationOnce(async () => { f.clock.now += 1; f.protocol.ownerTurn.input({ threadId: "coordinator", ownerInput: true, turn: "wait", texts: ["wait"] }); return [f.threads.get("dir1")!]; });
    await f.idle();
    expect(f.restartCoordinator).not.toHaveBeenCalled();
    expect(f.kv.get("rotation:proj_test")).toBeUndefined();
  });
  it("does not write a stale unavailable flag back after the usage read recovers", async () => {
    const f = await fixture(); f.usage.value = null; await f.idle();
    f.usage.value = 162_000; await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    expect(await f.protocol.rotation.state("proj_test")).toMatchObject({ status: "ready", rotations7d: 1 });
  });
  it("names the cut when an owner message is stored shortened", async () => {
    const f = await fixture();
    await f.ownerInput({ texts: ["x".repeat(9000)] });
    expect(JSON.stringify(f.kv.get("rotation-owner:proj_test"))).toContain("[cut at 8000 characters]");
  });
  it("rotates at most once an hour", async () => {
    const f = await fixture();
    await f.idle(); f.clock.now += 59 * 60_000; await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    f.clock.now += 2 * 60_000; await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(2);
    expect(await handoffs(f)).toHaveLength(2);
  });
  it("does not rotate and reports unavailable when the provider reports no usage, and recovers", async () => {
    const f = await fixture(); f.usage.value = null;
    await f.idle();
    expect(f.restartCoordinator).not.toHaveBeenCalled(); expect(await handoffs(f)).toEqual([]);
    expect((await f.protocol.rotation.state("proj_test")).status).toBe("unavailable");
    f.usage.value = 10_000; await f.idle();
    expect((await f.protocol.rotation.state("proj_test")).status).toBe("ready");
  });
  it("does not rotate a paused project or while a replacement is pending", async () => {
    const f = await fixture(); f.config.paused = true; await f.brain.save(f.config);
    await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
    f.config.paused = false; await f.brain.save(f.config); f.kv.set("coordinator-transition:proj_test", { attempt: "a" });
    await f.idle(); expect(f.restartCoordinator).not.toHaveBeenCalled();
  });
  it("rotates nothing when the handoff cannot be written", async () => {
    const f = await fixture(); await writeFile(join(f.brainDir.path, "handoff"), "in the way");
    await f.idle();
    expect(f.restartCoordinator).not.toHaveBeenCalled();
    expect(f.kv.get("rotation:proj_test")).toBeUndefined();
  });
  it("keeps the cooldown when the restart fails, so a failing restart cannot repeat every turn", async () => {
    const f = await fixture(); f.restartCoordinator.mockRejectedValueOnce(new Error("stop failed"));
    await f.idle(); await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
  });
  it.each(['absent', 'empty', 'previous rotation'] as const)('restores the %s record when native activity cancels rotation during the cooldown write', async previous => {
    const f = await fixture(), key = 'rotation:proj_test';
    const at = f.clock.now - ROTATION_COOLDOWN_MS - 1;
    const record = previous === 'absent' ? undefined : previous === 'empty' ? {} : { lastRotatedAt: at, lastHandoff: 'handoff/previous.md', rotationTimes: [at] };
    if (record !== undefined) f.kv.set(key, record);
    const write = vi.mocked(f.adapter.kvSet).getMockImplementation()!;
    let interrupted = false;
    vi.mocked(f.adapter.kvSet).mockImplementation(async (k, value) => {
      await write(k, value);
      if (k === key && (value as { lastRotatedAt?: number }).lastRotatedAt === f.clock.now && !interrupted) {
        interrupted = true;
        f.protocol.ownerTurn.input({ threadId: 'coordinator', ownerInput: false, turn: 'start' });
      }
    });
    await f.idle('coordinator', 'old reply');
    expect(interrupted).toBe(true);
    expect(f.restartCoordinator).not.toHaveBeenCalled();
    expect(f.kv.has(key)).toBe(record !== undefined);
    expect(f.kv.get(key)).toEqual(record);
    f.clock.now += 1;
    await f.idle('coordinator', 'new reply');
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    const path = JSON.parse(f.restartCoordinator.mock.calls[0]![1]).handoff.path;
    expect(await readFile(path, 'utf8')).toContain('new reply');
    expect(f.kv.get(key)).toMatchObject({ lastRotatedAt: f.clock.now });
  });
  it("keeps the undelivered digest outbox and routing state across rotation", async () => {
    const f = await fixture();
    const outbox = { projectId: "proj_test", entries: [{ directionId: "dir1", key: "dir1@3", at: f.clock.now - 1000, result: "done" }] };
    f.kv.set("route-outbox:coordinator", outbox); f.kv.set("route-hold:dir1", true);
    await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1);
    expect(f.kv.get("route-outbox:coordinator")).toEqual(outbox);
    expect(f.kv.get("route-hold:dir1")).toBe(true);
    const body = await readFile(join(f.brainDir.path, "handoff", (await handoffs(f))[0]!), "utf8");
    expect(body).toContain("## Undelivered digests (1)");
    expect(body).toContain("- Title of dir1: 1 @thread:dir1");
    expect(body).not.toContain("Owner holds");
    expect(records(f.kv)).toMatchObject([{summary:"done",provenance:{kind:"legacy",key:"dir1@3"}}]);
  });
  it("delivers a pending digest once after rotation", async () => {
    const f = await fixture();
    const send = vi.fn(async (_target:string,_text:string,_sender?:string) => {}); (f.adapter as any).sendUserMessage = send;
    f.kv.set("route-outbox:coordinator", { projectId: "proj_test", entries: [{ directionId: "dir1", key: "dir1@3", at: f.clock.now - 600_000, result: "done" }] });
    await f.idle();
    expect(f.restartCoordinator).toHaveBeenCalledTimes(1); expect(send).not.toHaveBeenCalled();
    await f.protocol.router.flush("coordinator");
    await f.protocol.router.flush("coordinator");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("coordinator",expect.any(String),"dir1");
    const stored=records(f.kv);expect(stored).toHaveLength(1);
    expect(JSON.parse(send.mock.calls[0]![1]).records).toEqual(stored.map(r => envelopeRecord(r)));
    expect(stored[0]).toMatchObject({threadId:"dir1",parentId:"coordinator",summary:"done",provenance:{kind:"legacy",key:"dir1@3"}});
    expect(await f.adapter.kvGet("route-outcome-delivery:"+stored[0]!.outcomeId)).toMatchObject({state:"accepted"});
    expect(f.kv.get("route-outbox:coordinator")).toMatchObject({entries:[{key:"dir1@3",result:"done"}]});
  });
  it("keeps the owner's last ten messages, skips queued rows and other threads", async () => {
    const f = await fixture();
    for (let i = 0; i < 12; i++) { f.clock.now += 1000; await f.ownerInput({ texts: [`m${i}`] }); }
    await f.ownerInput({ turn: "wait", texts: ["queued"] });
    await f.ownerInput({ threadId: "dir1", texts: ["not the coordinator"] });
    await f.ownerInput({ ownerInput: false, texts: ["agent"] });
    const ring = f.kv.get("rotation-owner:proj_test") as { text: string }[];
    expect(ring.map(m => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 2}`));
  });
  it("reports the median and 90th percentile of the context at turn end over seven days", async () => {
    const f = await fixture();
    for (const used of [10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 80_000, 90_000, 100_000]) { f.usage.value = used; f.clock.now += 1000; await f.idle(); }
    expect(await f.protocol.rotation.state("proj_test")).toMatchObject({ samples7d: 10, contextP50: 50_000, contextP90: 90_000, rotations7d: 0 });
    f.clock.now += 8 * 24 * 3600_000;
    expect(await f.protocol.rotation.state("proj_test")).toMatchObject({ samples7d: 0 });
  });
});
it('2g generated Unicode handoffs satisfy the restart byte bound without broken UTF-8',async()=>{
 const brain=await tmp();
 const name=await writeHandoff(brain,facts({lastReply:'я'.repeat(3000),ownerMessages:Array.from({length:10},(_,i)=>({at:Date.now()+i,text:'🧠я'.repeat(3000)}))}));
 const bytes=await readFile(join(brain,'handoff',name));
 expect(bytes.length).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);expect(bytes.toString()).not.toContain('\uFFFD');expect(bytes.toString()).toContain('[cut:');
 const {restartEnvelope}=await import('./service-events');await expect(restartEnvelope(brain,join(brain,'handoff',name))).resolves.toMatchObject({handoff:{bytes:bytes.length}});
});

it('publishes a changed UI usage sample even below rotation threshold, without notifying equal samples',async()=>{
 const f=await fixture();f.usage.value=100;
 const notify=vi.mocked(f.adapter.publishStateChanged);notify.mockClear();
 await f.idle();expect((await f.protocol.rotation.state('proj_test')).usedTokens).toBe(100);expect(notify).toHaveBeenCalled();
 notify.mockClear();f.clock.now+=1000;await f.idle();expect(notify).not.toHaveBeenCalled();
 f.usage.value=200;await f.idle();expect(notify).toHaveBeenCalled();
});
