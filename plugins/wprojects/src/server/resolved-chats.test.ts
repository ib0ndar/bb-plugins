import { describe, expect, it, vi } from "vitest";
import { sweepResolvedChats } from "./resolved-sweep";
import { ResolutionService, ResolutionRefusal } from "./resolution";
import type { RootThread, ServerAdapter, ThreadMetadata, ThreadInfo } from "../types";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const root = (id: string, over: Partial<RootThread> = {}): RootThread => ({ id, projectId: "proj_a", parentThreadId: null, status: "idle", updatedAt: NOW - 10 * DAY, pinned: false, archivedAt: null, ...over });

function fake(rows: RootThread[], meta: Record<string, ThreadMetadata>, pending: Record<string, string[]> = {}) {
  const adapter = {
    threadGraph: vi.fn(async () => rows),
    worktreeState: vi.fn(async () => ({ safe: true })),
    isDescendant: vi.fn(async () => true),
    sendUserMessage: vi.fn(async () => {}),
    listLiveThreads: vi.fn(async () => rows.filter(r => r.archivedAt == null).map(r => ({ ...r }))),
    rootThread: vi.fn(async (id: string) => { const r = rows.find(x => x.id === id); return r ? { ...r } : null; }),
    metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(ids.map(id => [id, meta[id] ?? {}]))),
    getMetadata: vi.fn(async (id: string) => ({ ...meta[id] })),
    patchMetadata: vi.fn(async (id: string, set: object, remove?: string[]) => { meta[id] = { ...meta[id], ...set }; for (const k of remove ?? []) delete (meta[id] as Record<string, unknown>)[k]; }),
    markResolved: vi.fn(async (id: string, resolved: boolean) => { meta[id] = resolved ? { ...meta[id], resolved, resolvedAt: NOW } : { ...meta[id], resolved }; if (!resolved) delete meta[id].resolvedAt; }),
    pendingRequests: vi.fn(async (id: string) => (pending[id] ?? []).map(kind => ({ id: "r", kind }))),
    archiveThread: vi.fn(async (id: string) => { rows.find(r => r.id === id)!.archivedAt = NOW; }),
    getThread: vi.fn(async (id: string) => { const r = rows.find(x => x.id === id); return r ? { ...r, title: id, providerId: "codex", model: null, permissionMode: null, environmentId: null, turn: null } as ThreadInfo : null; }),
    prepareReopen: vi.fn(async (id: string) => { rows.find(r => r.id === id)!.archivedAt = null; }),
    publishStateChanged: vi.fn(),
  } as unknown as ServerAdapter;
  return adapter;
}

describe("root chat gate", () => {
  it("has no notice key for a never-blocked chat, so it survives the host's JSON check", async () => {
    const rows = [root("c")];
    const adapter = fake(rows, { c: {} });
    const service = new ResolutionService(adapter, { isEnabled: () => false, read: async () => ({}) } as never);
    const gate = await service.read("c");
    expect("notice" in gate).toBe(false);
    expect(JSON.parse(JSON.stringify(gate))).toEqual(gate);
    const batch = await service.batch(["c"]);
    expect(batch.errors).toEqual([]);
    expect("notice" in batch.gates.c!).toBe(false);
  });
});

// P4 apply explicitly replaces owner-resolved automatic archive with a held
// transition. Grace/custody rules live in safe-archive.test.ts; reopen tests below
// continue to exercise the acknowledged ResolutionService path.
describe("resolved chat sweep: P4 disabled transition", () => {
  it.each([{}, {closeReason:"quiet",closedAt:1}, {verifiedCloseId:"audit",closeReason:"quiet",closedAt:1}])("retains all resolved kinds without writes: %j",async extra=>{
    const meta:Record<string,ThreadMetadata>={t:{resolved:true,resolvedAt:1,...extra} as ThreadMetadata};
    const adapter=fake([root("t")],meta);
    for(const days of [1,3,10,"never"] as const)await sweepResolvedChats(adapter,days,NOW);
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    expect(adapter.patchMetadata).not.toHaveBeenCalled();
    expect(adapter.markResolved).not.toHaveBeenCalled();
    expect(adapter.sendUserMessage).not.toHaveBeenCalled();
  });
  it("does not stamp legacy clocks or reinterpret incomplete native unarchive as consent",async()=>{
    const meta:Record<string,ThreadMetadata>={legacy:{resolved:true},partial:{resolved:true,resolvedAt:1,autoArchivedAt:2,reopenPending:true}};
    const adapter=fake([root("legacy"),root("partial")],meta),before=structuredClone(meta);
    expect(await sweepResolvedChats(adapter,3,NOW)).toMatchObject({archived:0,stamped:0,reopened:0});
    expect(meta).toEqual(before);
  });
});

describe("root chat resolution", () => {
  const brain = { isEnabled: () => false, read: async () => ({}) } as never;
  it("resolves an idle chat and reopens it", async () => {
    const meta: Record<string, ThreadMetadata> = { c: {} };
    const adapter = fake([root("c")], meta);
    const service = new ResolutionService(adapter, brain);
    await service.set("c", true);
    expect(meta.c).toMatchObject({ resolved: true, resolvedAt: NOW });
    expect(await service.read("c")).toMatchObject({ resolved: true, coordinatorId: "" });
    await service.set("c", false);
    expect(meta.c!.resolved).toBe(false);
    expect(meta.c!.resolvedAt).toBeUndefined();
  });
  it("refuses a busy chat and keeps resolvedAt on repeated resolve", async () => {
    const meta: Record<string, ThreadMetadata> = { run: {}, ask: {}, done: { resolved: true, resolvedAt: 5 } };
    const adapter = fake([root("run", { status: "active" }), root("ask"), root("done")], meta, { ask: ["input"] });
    const service = new ResolutionService(adapter, brain);
    await expect(service.set("run", true)).rejects.toBeInstanceOf(ResolutionRefusal);
    await expect(service.set("ask", true)).rejects.toBeInstanceOf(ResolutionRefusal);
    await service.set("done", true);
    expect(meta.done!.resolvedAt).toBe(5);
  });
  it("unarchive path clears the mark and unarchives", async () => {
    const meta: Record<string, ThreadMetadata> = { z: { resolved: true, resolvedAt: 1 } };
    const rows = [root("z", { archivedAt: 9 })];
    const adapter = fake(rows, meta);
    await new ResolutionService(adapter, brain).set("z", false);
    expect(adapter.prepareReopen).toHaveBeenCalledWith("z");
    expect(meta.z!.resolved).toBe(false);
  });
  it("keeps root reopen pending after restoration failure and retries before clearing", async () => {
    const rows = [root("r", { archivedAt: 9 })];
    const meta: Record<string, ThreadMetadata> = { r: { resolved: true, resolvedAt: 1, autoArchivedAt: 2 } };
    const adapter = fake(rows, meta);
    vi.mocked(adapter.prepareReopen).mockImplementationOnce(async () => { rows[0]!.archivedAt = null; throw Error("restore failed"); });
    const service = new ResolutionService(adapter, brain);
    await expect(service.set("r", false)).rejects.toThrow("restore failed");
    expect((await sweepResolvedChats(adapter, 3, NOW)).reopened).toBe(0);
    expect(meta.r).toMatchObject({ resolved: true, reopenPending: true });
    await service.set("r", false);
    expect(adapter.prepareReopen).toHaveBeenCalledTimes(2);
    expect(meta.r!.resolved).toBe(false);
  });
  it("batch reports root chats and clears a mark when a request is pending", async () => {
    const meta: Record<string, ThreadMetadata> = { r: { resolved: true, resolvedAt: 1 }, q: { resolved: true, resolvedAt: 1 } };
    const adapter = fake([root("r"), root("q")], meta, { q: ["approval"] });
    const { gates, errors } = await new ResolutionService(adapter, brain).batch(["r", "q"]);
    expect(errors).toEqual([]);
    expect(gates.r!.resolved).toBe(true);
    expect(gates.q!.resolved).toBe(false);
  });
});

describe("root-chat resolve project scope", () => {
  it("refuses a root Chat of another project for an agent caller", async () => {
    const rows = [root("other", { projectId: "proj_b" })];
    const adapter = fake(rows, { other: {} });
    const brain = { isEnabled: () => false, read: vi.fn() } as never;
    const service = new ResolutionService(adapter, brain);
    await expect(service.set("other", true, "proj_a", "coord_a")).rejects.toMatchObject({ code: "not_found" });
    expect(adapter.markResolved).not.toHaveBeenCalled();
  });
});

it('P4 retains legacy blocked bytes and does not advance queues',async()=>{
 const meta:Record<string,ThreadMetadata>={t:{resolved:true,resolvedAt:1,archiveNotifiedReason:'legacy',archiveBlockedAt:123}};
 const adapter=fake([root('t')],meta),before=structuredClone(meta),changed=vi.fn();
 await sweepResolvedChats(adapter,3,NOW,undefined,async()=>'coord',changed);
 expect(meta).toEqual(before);expect(changed).not.toHaveBeenCalled();
});

describe("plugin close exemption (close-and-sweep)", () => {
  const closed = (over: ThreadMetadata = {}): ThreadMetadata => ({ resolved: true, resolvedAt: NOW - 10 * DAY, closeReason: "quiet", closedAt: NOW - 10 * DAY, coordinatorThreadId: "coord", ...over });
  it("skips a task closed ten days ago before any worktree check, notice or archive", async () => {
    const meta: Record<string, ThreadMetadata> = { t: closed() };
    const adapter = fake([root("t", { parentThreadId: "coord" })], meta);
    const result = await sweepResolvedChats(adapter, 3, NOW, undefined, async () => "coord");
    expect(result).toMatchObject({ archived: 0, skipped: 0, failed: [], blocked: [] });
    expect(adapter.worktreeState).not.toHaveBeenCalled();
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    expect(adapter.patchMetadata).not.toHaveBeenCalled();
  });
  it("also holds an owner-resolved clean task without a guarded batch", async () => {
    const meta: Record<string, ThreadMetadata> = { t: closed(), o: { resolved: true, resolvedAt: NOW - 10 * DAY, coordinatorThreadId: "coord" } };
    const adapter = fake([root("t", { parentThreadId: "coord" }), root("o", { parentThreadId: "coord" })], meta);
    const result = await sweepResolvedChats(adapter, 3, NOW, undefined, async () => "coord");
    expect(result.archived).toBe(0);
    expect(adapter.archiveThread).not.toHaveBeenCalled();
  });
  it("an approval request reopens a closed task: keys cleared, reopenedAt set", async () => {
    const meta: Record<string, ThreadMetadata> = { t: closed({ projectChild: true }) };
    const adapter = fake([root("t", { parentThreadId: "coord" })], meta, { t: ["approval"] });
    (adapter as unknown as { kvGet: unknown }).kvGet = async () => undefined;
    const brain = { isEnabled: () => true, read: async () => ({ coordinatorThreadId: "coord" }) } as never;
    const gate = await new ResolutionService(adapter, brain).read("t", "proj_a", "coord");
    expect(gate).toMatchObject({ resolved: false, notice: "reopened by a request" });
    expect(meta.t).toMatchObject({ resolved: false, reopenRequestId: "r", reopenedAt: expect.any(Number) });
    expect(meta.t).not.toHaveProperty("closeReason");
    expect(meta.t).not.toHaveProperty("closedAt");
  });
});
