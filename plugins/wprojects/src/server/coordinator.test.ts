import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainStore, configSchema } from "./brain";
import { CoordinatorService, parseCoordinatorFlags, maintainCoordinatorLabel } from "./coordinator";
import { authorityFence } from "./authority-fence";
import { Protocol } from "./protocol";
import { gateHost } from "./commit-context";
import { OperationScheduler } from "./operation-scheduler";
import type { ServerAdapter, ThreadInfo } from "../types";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "m46-coord-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const kv = new Map<string, unknown>(), meta = new Map<string, any>();
  const threads = new Map<string, ThreadInfo>();
  const make = (id: string, parentThreadId: string | null = null) => ({ id, parentThreadId, projectId: "proj_test", title: id, providerId: "codex", model: "cheap", effort: "low", permissionMode: "full" as const, status: "idle" as const, environmentId: "env", turn: 1 });
  threads.set("old", make("old")); threads.set("child", make("child", "old")); threads.set("nested", make("nested", "child"));
  for (const id of ["child", "nested"]) meta.set(id, { projectChild: true, coordinatorThreadId: "old", resolved: true });
  const adapter = {
    kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))), kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
    getThread: vi.fn(async (id: string) => threads.get(id) ?? null),
    projectName: vi.fn(async () => "Project"),
    renameThread: vi.fn(async (id: string, title: string) => { threads.get(id)!.title = title; }),
    listChildren: vi.fn(async () => [...threads.values()].filter(t => t.id === "child" || t.id === "nested")),
    providerCatalog: vi.fn(async () => ["codex", "claude-code"].map(id => ({ id, available: true, state: "ready", permissionModes: ["full"], models: [{ model: "cheap", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }))),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(ids.filter(id => meta.has(id)).map(id => [id, meta.get(id)]))),
    getMetadata: vi.fn(async (id: string) => meta.get(id) ?? {}), patchMetadata: vi.fn(async (id: string, patch: object, remove?: string[]) => { const value = { ...meta.get(id), ...patch }; for (const key of remove ?? []) delete value[key]; meta.set(id, value); }),
    releaseCoordinator: vi.fn(async () => {}), restartCoordinator: vi.fn(async () => {}), stopThread: vi.fn(async () => {}), publishStateChanged: vi.fn(),
    createCoordinator: vi.fn(async (_config, _prompt, attempt: string) => { const t = make("new"); threads.set(t.id, t); meta.set(t.id, { coordinatorAttemptId: attempt }); return t.id; }),
    findCoordinatorAttempt: vi.fn(async (_project: string, attempt: string) => [...meta].find(([, m]) => m.coordinatorAttemptId === attempt)?.[0] ?? null),
    reparentThread: vi.fn(async (id: string, parent: string | null) => { threads.get(id)!.parentThreadId = parent; }),
    isDescendant: vi.fn(async (id: string, root: string) => { for (let i = 0; i < 10; i++) { const p = threads.get(id)?.parentThreadId; if (p === root) return true; if (!p) return false; id = p; } return false; }),
    sendToThread: vi.fn(async () => {}),
  } as unknown as ServerAdapter;
  const brain = new BrainStore(dir, adapter); cleanup.push(async () => brain.dispose()); await brain.init();
  await brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
  const config = await brain.read("proj_test"); config.coordinatorThreadId = "old"; await brain.save(config);
  const protocol = new Protocol(adapter, brain, async () => "done");
  const service = new CoordinatorService(adapter, brain);
  const request = { replace: true, yes: true, providerId: "claude-code", model: "cheap", effort: "low", permissionMode: "full" as const };
  return { adapter, brain, service, protocol, kv, threads, meta, request, config };
}
it("accepts legacy contextCap but strips it from parsed configuration", async () => {
  const f = await fixture();
  const parsed = configSchema.parse({...f.config, coordinator:{...f.config.coordinator, contextCap:180000}});
  expect(parsed.coordinator).not.toHaveProperty("contextCap");
});
it("reads a legacy project file with an out-of-range context cap", async () => {
  const f = await fixture();
  const file = join(f.brain.path("proj_test"), "project.json");
  const original = JSON.parse(await readFile(file, "utf8"));
  original.coordinator.contextCap = 50;
  await writeFile(file, JSON.stringify(original));
  const parsed = await f.brain.read("proj_test");
  expect(parsed.coordinator).not.toHaveProperty("contextCap");
  expect(parsed.projectId).toBe("proj_test");
});
it("replaces once, preserves files/caps/counters/reports/marks, moves direct children and revokes old tools", async () => {
  const f = await fixture(); f.kv.set("counters:proj_test", { spawnsUsed: 7, reportsSent: 4 });
  const goal = await readFile(join(f.brain.path("proj_test"), "goal.md"), "utf8");
  expect(await f.service.run("proj_test", f.request)).toMatchObject({ threadId: "new" });
  expect(f.threads.get("child")?.parentThreadId).toBe("new"); expect(f.threads.get("nested")?.parentThreadId).toBe("child");
  expect(f.meta.get("nested")).toMatchObject({ coordinatorThreadId: "new", resolved: true });
  expect((await f.brain.read("proj_test")).caps).toEqual(f.config.caps);
  expect(f.kv.get("counters:proj_test")).toEqual({ spawnsUsed: 7, reportsSent: 4 });
  expect(await readFile(join(f.brain.path("proj_test"), "goal.md"), "utf8")).toBe(goal);
  expect(await f.protocol.invoke("wprojects_pause", {}, { projectId: "proj_test", threadId: "old" })).toMatchObject({ refusal: "not-coordinator" });
  await f.protocol.target({ projectId: "proj_test", threadId: "new" }, "nested");
  expect(f.meta.get("old").coordinator).toBe(false);
});
it("recovers after final persistence fails without creating another candidate", async () => {
  const f = await fixture(); const save = vi.spyOn(f.brain, "save").mockRejectedValueOnce(new Error("disk unavailable"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("--recover"); save.mockRestore();
  expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe("old");
  expect(await f.protocol.invoke("wprojects_pause", {}, { projectId: "proj_test", threadId: "old" })).toMatchObject({ ok: false });
  await new CoordinatorService(f.adapter, f.brain).run("proj_test", { recover: true });
  expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(1); expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe("new");
});
it("recovers lost create response and failed child transfer with the same receipt", async () => {
  const f = await fixture(); const original = vi.mocked(f.adapter.createCoordinator).getMockImplementation()!;
  vi.mocked(f.adapter.createCoordinator).mockImplementationOnce(async (...args) => { await original(...args); throw new Error("lost response"); });
  vi.mocked(f.adapter.reparentThread).mockRejectedValueOnce(new Error("transfer unavailable"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("--recover");
  await f.service.run("proj_test", { recover: true }); expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(1);
});
it("requires explicit replacement; transport read failure makes no receipt or candidate", async () => {
  const f = await fixture(); await expect(f.service.run("proj_test", { ...f.request, replace: false, new: true })).rejects.toThrow("--replace");
  vi.mocked(f.adapter.getThread).mockRejectedValueOnce(new Error("read denied"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("read denied");
  expect(f.adapter.createCoordinator).not.toHaveBeenCalled(); expect(f.kv.size).toBe(1); // enabled-projects only
});
it("explicit replacement of confirmed missing coordinator skips stop, preserves known descendants", async () => {
  const f = await fixture(); f.threads.delete("old");
  await f.service.run("proj_test", f.request); expect(f.adapter.stopThread).not.toHaveBeenCalled();
  expect(f.threads.get("child")?.parentThreadId).toBe("new");
});
it("recovers receipt-write failure after create using attempt metadata and refuses conflicting requests", async () => {
  const f = await fixture(); const set = vi.mocked(f.adapter.kvSet).getMockImplementation()!;
  vi.mocked(f.adapter.kvSet).mockImplementation(async (key, value: any) => { if (value?.candidateId) throw new Error("receipt write"); return set(key, value); });
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("--recover");
  await expect(f.service.run("proj_test", { ...f.request, model: "other" })).rejects.toThrow("--recover");
  vi.mocked(f.adapter.kvSet).mockImplementation(set);
  await f.service.run("proj_test", { recover: true }); expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(1);
});
it("preserves the missing fork API cause without retrying an unknown creation", async () => {
  const f = await fixture();
  vi.mocked(f.adapter.createCoordinator).mockRejectedValue(new Error("Hidden service turns v1 unavailable; delivery remains pending"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("Hidden service turns v1 unavailable; delivery remains pending");
  await expect(f.service.run("proj_test", { recover: true })).rejects.toThrow("Creation outcome unknown");
  expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(1);
});
it("unknown create blocks duplicate creation, keeps old running and permits explicit cancellation", async () => {
  const f = await fixture(); vi.mocked(f.adapter.createCoordinator).mockRejectedValue(new Error("provider rejected create"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("Creation outcome unknown");
  expect(f.adapter.stopThread).not.toHaveBeenCalled();
  await expect(f.service.run("proj_test", { recover: true })).rejects.toThrow("Creation outcome unknown");
  expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(1);
  await f.service.run("proj_test", { recover: true, cancel: true });
  expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe("old");
  expect(await f.protocol.invoke("wprojects_pause", {}, { projectId: "proj_test", threadId: "old" })).toMatchObject({ ok: true });
  vi.mocked(f.adapter.createCoordinator).mockImplementation(async (_c, _p, attempt) => { f.threads.set("new", { ...f.threads.get("old")!, id: "new" }); f.meta.set("new", { coordinatorAttemptId: attempt }); return "new"; });
  await f.service.run("proj_test", f.request); expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(2);
});
it("cancels partial transfer back to the original parents and keeps resolved marks", async () => {
  const f = await fixture(); const save = vi.spyOn(f.brain, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("--recover"); save.mockRestore();
  await f.service.run("proj_test", { recover: true, cancel: true });
  expect(f.threads.get("child")?.parentThreadId).toBe("old"); expect(f.threads.get("nested")?.parentThreadId).toBe("child");
  expect(f.meta.get("child")).toMatchObject({ resolved: true, coordinatorThreadId: "old" });
});

it("cancellation restores null parents after missing-coordinator recovery", async () => {
  const f = await fixture(); f.threads.delete("old"); f.threads.get("child")!.parentThreadId = null;
  const save = vi.spyOn(f.brain, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("--recover"); save.mockRestore();
  await f.service.run("proj_test", { recover: true, cancel: true });
  expect(f.threads.get("child")?.parentThreadId).toBeNull();
  expect(f.meta.get("child")).toMatchObject({ coordinatorThreadId: "old", resolved: true });
});
it("activates the working session only with committed authority and recovers failed activation without duplicate creation", async () => {
  const f = await fixture();
  f.adapter.releaseCoordinator = vi.fn(async (id) => { expect(f.brain.cachedConfig("proj_test")?.coordinatorThreadId).toBe(id); expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe(id); throw new Error("activation send unavailable"); });
  await expect(f.service.run("proj_test", f.request)).rejects.toThrow("activation send unavailable");
  expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe("new");
  await expect(f.service.run("proj_test", { recover: true, cancel: true })).rejects.toThrow("already committed");
  vi.mocked(f.adapter.releaseCoordinator).mockResolvedValue(undefined);
  await f.service.run("proj_test", { recover: true });
  expect(f.adapter.createCoordinator).toHaveBeenCalledTimes(1);
  expect(f.adapter.releaseCoordinator).toHaveBeenLastCalledWith("new", expect.not.stringContaining("Role: coordinator"));
});

it("native tool calls during activation serialize behind receipt removal", async () => {
  const f = await fixture(); let pending: ReturnType<Protocol["invoke"]> | undefined;
  f.adapter.releaseCoordinator = vi.fn(async (id) => {
    expect(f.brain.cachedConfig("proj_test")?.coordinatorThreadId).toBe(id);
    pending = f.protocol.invoke("wprojects_pause", {}, { projectId: "proj_test", threadId: id });
  });
  await f.protocol.mutate('proj_test',() => f.service.run("proj_test", f.request));
  expect(await pending).toMatchObject({ ok: true, paused: true });
});

it("recover without receipt preserves legacy and adopted coordinator context", async () => {
  const f = await fixture();
  expect(await f.service.run("proj_test", { recover: true })).toMatchObject({ threadId: "old", existing: true });
  expect(f.adapter.releaseCoordinator).not.toHaveBeenCalled(); expect(f.adapter.restartCoordinator).not.toHaveBeenCalled();
});

it("uses the current native coordinator effort rather than the creation seed on replacement", async () => {
  const f = await fixture();
  f.threads.set("old", { ...f.threads.get("old")!, effort: "high" } as ThreadInfo);
  vi.mocked(f.adapter.providerCatalog).mockResolvedValue([{ id: "codex", available: true, state: "ready", permissionModes: ["full"], models: [{ model: "cheap", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }] }]);
  await f.service.run("proj_test", { replace: true, yes: true, providerId: "codex", model: "cheap" });
  expect(f.adapter.createCoordinator).toHaveBeenCalledWith(expect.objectContaining({ coordinator: expect.objectContaining({ effort: "high" }) }), expect.any(String), expect.any(String));
});

it("replaces onto an ACP provider with an explicit mode and refuses one without (any-harness-coordinator)", async () => {
  const f = await fixture();
  const acp = { id: "acp-assistant", available: true, state: "ready", permissionModes: ["accept-edits", "full"], permissionEnforcement: "agent-enforced", reasoningLevels: ["low", "medium", "high"],
    models: [{ model: "custom:bb-pool:claude-opus-5-5", reasoningDiscovery: "unknown", defaultReasoningEffort: "medium", supportedReasoningEfforts: [] }] };
  vi.mocked(f.adapter.providerCatalog).mockResolvedValue([acp] as never);
  const config = await f.brain.read("proj_test"); config.coordinatorThreadId = null; delete config.coordinator.permissionMode; await f.brain.save(config);
  f.threads.delete("old");
  await expect(f.service.run("proj_test", { new: true, providerId: "acp-assistant", model: "custom:bb-pool:claude-opus-5-5", effort: "medium" })).rejects.toThrow(/needs an explicit permission mode: accept-edits or full/);
  expect(f.adapter.createCoordinator).not.toHaveBeenCalled();
  await f.service.run("proj_test", { new: true, providerId: "acp-assistant", model: "custom:bb-pool:claude-opus-5-5", effort: "medium", permissionMode: "full" });
  expect(f.adapter.createCoordinator).toHaveBeenCalledWith(expect.objectContaining({ coordinator: expect.objectContaining({ providerId: "acp-assistant", effort: "medium", permissionMode: "full" }) }), expect.any(String), expect.any(String));
});

it("does not carry the old provider's permission mode onto an agent-enforced replacement", async () => {
  const f = await fixture();
  const acp = { id: "acp-assistant", available: true, state: "ready", permissionModes: ["accept-edits", "full"], permissionEnforcement: "agent-enforced", reasoningLevels: ["low", "medium", "high"],
    models: [{ model: "opus", reasoningDiscovery: "unknown", defaultReasoningEffort: "medium", supportedReasoningEfforts: [] }] };
  const codex = { id: "codex", available: true, state: "ready", permissionModes: ["full"], models: [{ model: "cheap", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
  vi.mocked(f.adapter.providerCatalog).mockResolvedValue([acp, codex] as never);
  await expect(f.service.run("proj_test", { replace: true, yes: true, providerId: "acp-assistant", model: "opus", effort: "medium" })).rejects.toThrow(/needs an explicit permission mode/);
  expect(f.adapter.createCoordinator).not.toHaveBeenCalled();
  expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe("old");
  // A carried mode onto a provider that does not enforce it is still checked against that provider, as before.
  const claude = { ...codex, id: "claude-code", permissionModes: ["accept-edits"] };
  vi.mocked(f.adapter.providerCatalog).mockResolvedValue([acp, codex, claude] as never);
  await expect(f.service.run("proj_test", { replace: true, yes: true, providerId: "claude-code", model: "cheap" })).rejects.toThrow(/permission mode full is not supported by claude-code/);
  expect(f.adapter.createCoordinator).not.toHaveBeenCalled();
  // The same provider keeps its recorded mode, as before.
  await f.service.run("proj_test", { replace: true, yes: true, providerId: "codex", model: "cheap" });
  expect(f.adapter.createCoordinator).toHaveBeenCalledWith(expect.objectContaining({ coordinator: expect.objectContaining({ providerId: "codex", permissionMode: "full" }) }), expect.any(String), expect.any(String));
});

it("adopts the existing thread execution choice rather than the initial seed", async () => {
  const f = await fixture();
  const config = await f.brain.read("proj_test"); config.coordinatorThreadId = null; await f.brain.save(config);
  f.threads.set("old", { ...f.threads.get("old")!, effort: "high", model: "adopted" });
  await f.service.run("proj_test", { threadId: "old" });
  expect((await f.brain.read("proj_test")).coordinator).toMatchObject({ model: "adopted", effort: "high", permissionMode: "full" });
  expect(f.adapter.createCoordinator).not.toHaveBeenCalled();
});

it('preserves the configured permission mode when replacing a missing coordinator without one', async () => {
  const f = await fixture(); f.threads.delete('old');
  const config = await f.brain.read('proj_test'); config.coordinator.permissionMode = 'full'; await f.brain.save(config);
  await f.service.run('proj_test', {replace:true,yes:true,providerId:'codex',model:'cheap'});
  expect(f.adapter.createCoordinator).toHaveBeenCalledWith(expect.objectContaining({coordinator:expect.objectContaining({permissionMode:'full',effort:'low'})}),expect.any(String),expect.any(String));
});

it('accepts explicit replacement choices when live execution readback is incomplete', async () => {
  const f = await fixture();
  f.threads.set('old',{...f.threads.get('old')!,model:null,effort:null,permissionMode:null});
  await f.service.run('proj_test',{replace:true,yes:true,providerId:'codex',model:'cheap',effort:'low',permissionMode:'full'});
  expect(f.adapter.createCoordinator).toHaveBeenCalledWith(expect.objectContaining({coordinator:expect.objectContaining({providerId:'codex',model:'cheap',effort:'low',permissionMode:'full'})}),expect.any(String),expect.any(String));
});

it('heals labels and leaves missing or pending identities untouched', async () => {
  const f = await fixture();
  f.threads.set('former', { ...f.threads.get('old')!, id: 'former' });
  f.meta.set('former', { coordinator: true });
  (f.adapter as any).threadGraph = vi.fn(async () => [...f.threads.values()].map(({ id, projectId, parentThreadId }) => ({ id, projectId, parentThreadId })));
  const { reconcileCoordinatorLabel } = await import('./coordinator');
  await reconcileCoordinatorLabel(f.adapter, f.brain, 'proj_test');
  expect(f.meta.get('old')?.coordinator).toBe(true);
  expect(f.meta.get('former')?.coordinator).toBeUndefined();
  vi.mocked(f.adapter.patchMetadata).mockClear();
  await reconcileCoordinatorLabel(f.adapter, f.brain, 'proj_test');
  expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
  f.meta.set('former', { coordinator: true }); f.threads.delete('old');
  await reconcileCoordinatorLabel(f.adapter, f.brain, 'proj_test');
  expect(f.meta.get('former')?.coordinator).toBe(true);
  f.kv.set('coordinator-transition:proj_test', { attempt: 'pending' });
  f.threads.set('old', { ...f.threads.get('former')!, id: 'old' });
  await reconcileCoordinatorLabel(f.adapter, f.brain, 'proj_test');
  expect(f.meta.get('former')?.coordinator).toBe(true);
});

it('never clears labels when coordinator lookup fails or belongs to another project', async () => {
  const f = await fixture(); f.meta.set('former', { coordinator: true });
  (f.adapter as any).threadGraph = vi.fn(async () => [{id:'former',projectId:'proj_test',parentThreadId:null}]);
  const { reconcileCoordinatorLabel } = await import('./coordinator');
  vi.mocked(f.adapter.getThread).mockRejectedValueOnce(new Error('transport'));
  await expect(reconcileCoordinatorLabel(f.adapter, f.brain, 'proj_test')).rejects.toThrow('transport');
  expect(f.adapter.patchMetadata).not.toHaveBeenCalled();
  f.threads.set('old', {...f.threads.get('old')!, projectId:'proj_other'});
  await reconcileCoordinatorLabel(f.adapter, f.brain, 'proj_test');
  expect(f.meta.get('former')?.coordinator).toBe(true);
});

it('reconciles all former labels after replacement and receipt-free recovery', async () => {
  const f = await fixture();
  f.threads.set('former', { ...f.threads.get('old')!, id:'former' });
  (f.adapter as any).threadGraph = vi.fn(async () => [...f.threads.values()].map(({id,projectId,parentThreadId})=>({id,projectId,parentThreadId})));
  f.meta.set('former',{coordinator:true});
  await f.service.run('proj_test',f.request);
  expect(f.meta.get('new')?.coordinator).toBe(true);
  expect(f.meta.get('former')?.coordinator).toBeUndefined();
  f.meta.set('former',{coordinator:true}); f.meta.set('new',{});
  await f.service.run('proj_test',{recover:true});
  expect(f.meta.get('new')?.coordinator).toBe(true);
  expect(f.meta.get('former')?.coordinator).toBeUndefined();
});

it('reconciles the mirror after coordinator restart', async () => {
  const f=await fixture();
  (f.adapter as any).threadGraph = vi.fn(async () => [...f.threads.values()].map(({id,projectId,parentThreadId})=>({id,projectId,parentThreadId})));
  await mkdir(join(f.brain.path('proj_test'),'handoff'),{recursive:true});await writeFile(join(f.brain.path('proj_test'),'handoff/manual.md'),'Continue');
  const result=await f.protocol.invoke('wprojects_restart',{handoff:'handoff/manual.md'}, {projectId:'proj_test',threadId:'old'});
  expect(result).toMatchObject({ok:true});
  expect(f.meta.get('old')?.coordinator).toBe(true);
});


it('restores an unlabelled coordinator when a plain chat has no metadata row', async () => {
  const f=await fixture();
  f.threads.set('plain',{...f.threads.get('old')!,id:'plain'});
  f.threads.set('former',{...f.threads.get('old')!,id:'former'});
  f.meta.set('former',{coordinator:true});
  (f.adapter as any).threadGraph=vi.fn(async()=>[...f.threads.values()].map(({id,projectId,parentThreadId})=>({id,projectId,parentThreadId})));
  const {reconcileCoordinatorLabel}=await import('./coordinator');
  await reconcileCoordinatorLabel(f.adapter,f.brain,'proj_test');
  expect(f.meta.get('old')?.coordinator).toBe(true);
  expect(f.meta.get('former')?.coordinator).toBeUndefined();
  expect(f.meta.has('plain')).toBe(false);
});

it('limits scans to roots in chunks and skips malformed metadata without touching it', async () => {
  const f=await fixture();
  for(let i=0;i<105;i++) f.threads.set(`root${i}`, {...f.threads.get('old')!, id:`root${i}`});
  f.meta.set('root1',{coordinator:true}); f.meta.set('child',{coordinator:true});
  (f.adapter as any).threadGraph=vi.fn(async()=>[...f.threads.values()].map(({id,projectId,parentThreadId})=>({id,projectId,parentThreadId})));
  const batch=vi.mocked(f.adapter.metadataBatch); const original=batch.getMockImplementation()!;
  batch.mockImplementation(async ids=>({...await original(ids), ...(ids.includes('root0') ? {root0:null} : {})}));
  const {reconcileCoordinatorLabel}=await import('./coordinator');
  await expect(reconcileCoordinatorLabel(f.adapter,f.brain,'proj_test')).rejects.toThrow('metadata unavailable');
  expect(f.meta.get('old')?.coordinator).toBe(true);
  expect(f.meta.get('root1')?.coordinator).toBeUndefined();
  expect(f.meta.get('child')?.coordinator).toBe(true);
  expect(batch).toHaveBeenCalledTimes(2);
  expect(batch.mock.calls.every(([ids])=>ids.length<=100)).toBe(true);
  expect(vi.mocked(f.adapter.patchMetadata).mock.calls.some(([id])=>id==='root0'||id==='child')).toBe(false);
});

it.each(['identity','transition'])('stops clearing when %s changes during the scan', async kind => {
  const f=await fixture(); f.threads.set('former',{...f.threads.get('old')!,id:'former'}); f.meta.set('former',{coordinator:true});
  (f.adapter as any).threadGraph=vi.fn(async()=>[{id:'former',projectId:'proj_test',parentThreadId:null}]);
  vi.mocked(f.adapter.metadataBatch).mockImplementation(async()=>{
    if(kind==='identity'){const config=await f.brain.read('proj_test');config.coordinatorThreadId='former';await f.brain.save(config);}
    else f.kv.set('coordinator-transition:proj_test',{attempt:'pending'});
    return {former:{coordinator:true}};
  });
  const {reconcileCoordinatorLabel}=await import('./coordinator');
  await reconcileCoordinatorLabel(f.adapter,f.brain,'proj_test');
  expect(f.meta.get('former')?.coordinator).toBe(true);
});

it('keeps the configured label and removes a second root label', async () => {
  const f=await fixture(); f.threads.set('former',{...f.threads.get('old')!,id:'former'});
  f.meta.set('old',{coordinator:true});f.meta.set('former',{coordinator:true});
  (f.adapter as any).threadGraph=vi.fn(async()=>[{id:'old',projectId:'proj_test',parentThreadId:null},{id:'former',projectId:'proj_test',parentThreadId:null}]);
  const {reconcileCoordinatorLabel}=await import('./coordinator');
  await reconcileCoordinatorLabel(f.adapter,f.brain,'proj_test');
  expect(f.meta.get('old')?.coordinator).toBe(true);
  expect(f.meta.get('former')?.coordinator).toBeUndefined();
});

it("reconciles coordinator title after project and thread renames without redundant writes", async () => {
  const f = await fixture();
  (f.adapter as any).threadGraph = vi.fn(async () => []);
  const { reconcileCoordinatorLabel } = await import("./coordinator");
  await reconcileCoordinatorLabel(f.adapter, f.brain, "proj_test");
  expect(f.threads.get("old")?.title).toBe("Project");
  await reconcileCoordinatorLabel(f.adapter, f.brain, "proj_test");
  expect(f.adapter.renameThread).toHaveBeenCalledTimes(1);
  vi.mocked(f.adapter.projectName).mockResolvedValue("Renamed project");
  await reconcileCoordinatorLabel(f.adapter, f.brain, "proj_test");
  expect(f.threads.get("old")?.title).toBe("Renamed project");
  f.threads.get("old")!.title = "Auto title";
  await reconcileCoordinatorLabel(f.adapter, f.brain, "proj_test");
  expect(f.threads.get("old")?.title).toBe("Renamed project");
});

it("reports both tiers for a mismatching recovered Project chat without activating it", async () => {
  const f = await fixture();
  f.threads.set("candidate", {...f.threads.get("old")!,id:"candidate",serviceTier:"default"});
  await f.adapter.kvSet("coordinator-transition:proj_test", {attempt:"tier-test",oldId:"old",candidateId:"candidate",choice:{providerId:"codex",model:"cheap",effort:"low",permissionMode:"full",serviceTier:"fast"},children:[]});
  await expect(f.service.run("proj_test", {recover:true})).rejects.toThrow('Project chat service tier readback mismatch: requested "fast", actual "default"');
  expect(f.adapter.releaseCoordinator).not.toHaveBeenCalled();
  expect((await f.brain.read("proj_test")).coordinatorThreadId).toBe("old");
});

it('background label discovery yields between edits and rechecks coordinator and membership',async()=>{
 const f=await fixture();f.threads.set('other',{...f.threads.get('old')!,id:'other',title:'Other'});f.meta.set('other',{coordinator:true});
 f.adapter.threadGraph=vi.fn(async()=>[...f.threads.values()].map(t=>({...t,title:t.title??undefined})));
 let commits=0;
 await maintainCoordinatorLabel(f.adapter,f.brain,'proj_test',async job=>{
  commits++;
  // A reparent is a revoker: it lands after this edit's reads, before its write.
  if(commits===3) await authorityFence(f.adapter).revoke('thread','other',async()=>{f.threads.get('other')!.parentThreadId='old';});
  return f.protocol.mutate('proj_test',job,'coordinator-label','maintenance');
 });
 expect(f.adapter.renameThread).toHaveBeenCalledWith('old','Project');
 expect(f.meta.get('old')).toMatchObject({coordinator:true});expect(f.meta.get('other')).toMatchObject({coordinator:true});
 expect(commits).toBe(3);
});
it('R2 gate: coordinator-label commits only recheck brain and KV; reads and writes stay outside',async()=>{
 const f=await fixture();f.threads.set('other',{...f.threads.get('old')!,id:'other',title:'Other'});f.meta.set('other',{coordinator:true});
 f.adapter.threadGraph=vi.fn(async()=>[...f.threads.values()].map(t=>({...t,title:t.title??undefined})));
 // Strict gate (VITEST): any non-KV adapter call inside the keyed commit throws HostIoInCommit.
 const gated=gateHost(f.adapter,['kvGet','kvSet','kvList','kvDelete','publishStateChanged','deliveryLog']);
 const scheduler=new OperationScheduler();let commits=0;
 await maintainCoordinatorLabel(gated,f.brain,'proj_test',job=>scheduler.run(['project:proj_test'],()=>{commits++;return job();},{label:'coordinator-label',priority:'maintenance'}));
 expect(commits).toBe(3);expect(f.adapter.renameThread).toHaveBeenCalledWith('old','Project');
 expect(f.meta.get('old')).toMatchObject({coordinator:true});expect(f.meta.get('other')?.coordinator).toBeUndefined();
});
